"""Live mode.

A LiveSession runs a background thread that repeatedly asks a *source* for
all raw rows seen so far, rebuilds the replay bundle, and records a cursor.
Browsers poll /api/live/delta?cursor=N and receive only the rows added since
their cursor, so each poll is small even when the race is long.

Two sources share the same pipeline:

* OpenF1LiveSource: polls OpenF1 during a real session (Sponsor account
  needed while the session is live).
* SimulatedLiveSource: streams a finished race as if it were happening now,
  at 1x or faster. It is free, works any day of the week, and exercises
  exactly the same code path, so it doubles as the test harness for live mode.
"""
from __future__ import annotations

import bisect
import logging
import threading
import time
from collections import OrderedDict
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Optional

from . import config
from .bundler import build_bundle, parse_ts
from .openf1_client import OpenF1Client

log = logging.getLogger("pitwall.live")

APPEND_COLLECTIONS = ("positions", "intervals", "pits", "race_control", "locations", "weather")
REPLACE_KEYS = ("version", "source", "session", "t0", "duration", "drivers", "laps", "stints", "track")
TIMED_ENDPOINTS = ("position", "intervals", "pit", "race_control", "location", "weather")
HISTORY = 300  # cursors remembered; older clients get a full bundle


def _epoch(value: Optional[str]) -> Optional[float]:
    dt = parse_ts(value)
    return dt.timestamp() if dt else None


def _thin_locations(rows: list[dict], step_s: float) -> list[dict]:
    """Keep one location sample per car per step (same rule as the bundler)."""
    last: dict[Any, float] = {}
    out = []
    for r in sorted(rows, key=lambda r: r.get("date") or ""):
        t = _epoch(r.get("date"))
        num = r.get("driver_number")
        if t is None or num is None:
            continue
        if num not in last or t - last[num] >= step_s:
            last[num] = t
            out.append(r)
    return out


class SimulatedLiveSource:
    """Replays a finished session's raw data against a virtual clock."""

    def __init__(self, session: dict, raw: dict[str, list[dict]], speed: float = 1.0,
                 lead_in_s: float = 120.0, clock: Callable[[], float] = time.time):
        self.session, self.speed, self._clock = session, max(0.1, speed), clock
        self._timed: dict[str, tuple[list[float], list[dict]]] = {}
        for ep in TIMED_ENDPOINTS:
            rows = raw.get(ep, [])
            if ep == "location":
                rows = _thin_locations(rows, config.LOCATION_STEP_S)
            pairs = sorted(((_epoch(r.get("date")), r) for r in rows if _epoch(r.get("date")) is not None),
                           key=lambda p: p[0])
            self._timed[ep] = ([p[0] for p in pairs], [p[1] for p in pairs])

        # Laps: a lap becomes visible when it starts; its duration only once it ends.
        laps = sorted(raw.get("laps", []), key=lambda r: (r.get("driver_number") or 0, r.get("lap_number") or 0))
        self._laps: list[tuple[float, Optional[float], dict]] = []
        for i, r in enumerate(laps):
            start = _epoch(r.get("date_start"))
            if start is None and r.get("lap_duration") and i + 1 < len(laps) \
                    and laps[i + 1].get("driver_number") == r.get("driver_number"):
                nxt = _epoch(laps[i + 1].get("date_start"))
                start = nxt - r["lap_duration"] if nxt else None
            if start is not None:
                self._laps.append((start, r.get("lap_duration"), r))
        self._stints = raw.get("stints", [])
        self._drivers = raw.get("drivers", [])

        race_start = min((s for s, _, r in self._laps if r.get("lap_number") == 1), default=None) \
            or _epoch(session.get("date_start")) or 0.0
        all_times = [ts[-1] for ts, _ in self._timed.values() if ts] + [s + (d or 0) for s, d, _ in self._laps]
        self.end = max(all_times, default=race_start)
        self.v0 = race_start - lead_in_s
        self.wall0 = clock()

    def virtual_now(self) -> float:
        return min(self.end, self.v0 + (self._clock() - self.wall0) * self.speed)

    @property
    def finished(self) -> bool:
        return self.virtual_now() >= self.end

    def poll(self) -> dict[str, list[dict]]:
        v = self.virtual_now()
        out: dict[str, list[dict]] = {}
        for ep, (times, rows) in self._timed.items():
            out[ep] = rows[: bisect.bisect_right(times, v)]

        laps, cur_lap = [], {}
        for start, dur, r in self._laps:
            if start > v:
                continue
            row = dict(r)
            if dur is None or start + dur > v:
                row["lap_duration"] = None
            laps.append(row)
            num = r.get("driver_number")
            cur_lap[num] = max(cur_lap.get(num, 0), r.get("lap_number") or 0)
        out["laps"] = laps

        stints = []
        for s in self._stints:
            cur = cur_lap.get(s.get("driver_number"), 0)
            if s.get("lap_start") is not None and s["lap_start"] <= max(cur, 1):
                row = dict(s)
                if row.get("lap_end") is None or row["lap_end"] > cur:
                    row["lap_end"] = max(cur, row["lap_start"])
                stints.append(row)
        out["stints"] = stints
        out["drivers"] = self._drivers
        return out


class OpenF1LiveSource:
    """Incrementally polls OpenF1 for a running session."""

    SLOW_REFRESH_S = 30  # drivers + stints change rarely

    def __init__(self, client: OpenF1Client, session: dict, clock: Callable[[], float] = time.time):
        self.client, self.session, self._clock = client, session, clock
        self.key = session["session_key"]
        self.raw: dict[str, list[dict]] = {ep: [] for ep in TIMED_ENDPOINTS}
        self.raw.update(laps=[], stints=[], drivers=[])
        self._last: dict[str, Optional[str]] = {ep: None for ep in TIMED_ENDPOINTS}
        self._seen: dict[str, set] = {ep: set() for ep in TIMED_ENDPOINTS}
        self._last_loc_t: dict[Any, float] = {}
        self._laps: dict[tuple, dict] = {}
        self._last_slow = 0.0

    @property
    def finished(self) -> bool:
        end = parse_ts(self.session.get("date_end"))
        return end is not None and datetime.now(timezone.utc) > end + timedelta(minutes=30)

    def poll(self) -> dict[str, list[dict]]:
        for ep in TIMED_ENDPOINTS:
            since = self._last[ep]
            if since is None and ep == "location":
                # Joining mid-race: start the map from one minute ago, not the whole session.
                since = (datetime.now(timezone.utc) - timedelta(seconds=60)).isoformat()
            filters = [("date", ">=", since)] if since else []
            for r in self.client.get(ep, cache=False, filters=filters, session_key=self.key):
                key = tuple(sorted((k, str(v)) for k, v in r.items()))
                if key in self._seen[ep]:
                    continue
                self._seen[ep].add(key)
                if ep == "location":
                    t, num = _epoch(r.get("date")), r.get("driver_number")
                    if t is None or (num in self._last_loc_t and t - self._last_loc_t[num] < config.LOCATION_STEP_S):
                        continue
                    self._last_loc_t[num] = t
                self.raw[ep].append(r)
                if r.get("date") and (self._last[ep] is None or r["date"] > self._last[ep]):
                    self._last[ep] = r["date"]

        max_lap = max((r.get("lap_number") or 0 for r in self._laps.values()), default=0)
        lap_filters = [("lap_number", ">=", max(1, max_lap - 1))] if max_lap else []
        for r in self.client.get("laps", cache=False, filters=lap_filters, session_key=self.key):
            self._laps[(r.get("driver_number"), r.get("lap_number"))] = r
        self.raw["laps"] = list(self._laps.values())

        if self._clock() - self._last_slow > self.SLOW_REFRESH_S:
            self.raw["drivers"] = self.client.get("drivers", cache=False, session_key=self.key)
            self.raw["stints"] = self.client.get("stints", cache=False, session_key=self.key)
            self._last_slow = self._clock()
        return {k: list(v) for k, v in self.raw.items()}


class LiveSession:
    def __init__(self, session: dict, source_factory: Callable[[], Any], mode: str,
                 poll_s: float = config.LIVE_POLL_S, autostart: bool = True):
        self.session, self.mode, self.poll_s = session, mode, poll_s
        self._factory = source_factory
        self.source: Any = None
        self.bundle: Optional[dict] = None
        self.cursor = 0
        self.error: Optional[str] = None
        self.state = "loading"
        self._history: "OrderedDict[int, dict[str, int]]" = OrderedDict()
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name="pitwall-live", daemon=True)
        if autostart:
            self._thread.start()
        else:  # tests drive step() by hand
            self.source, self.state = source_factory(), "running"

    def stop(self) -> None:
        self._stop.set()

    def step(self) -> None:
        """One poll -> rebuild -> publish cycle (called by the thread; handy in tests)."""
        raw = self.source.poll()
        if not raw.get("position") and not raw.get("laps"):
            return  # nothing yet (e.g. before the session starts)
        bundle = build_bundle(self.session, raw)
        bundle["source"] = "live" if self.mode == "openf1" else "live-sim"
        with self._lock:
            # Deltas assume older rows never move. If late data was inserted
            # mid-array, forget history so every client fetches a full bundle.
            if self.bundle is not None:
                for c in APPEND_COLLECTIONS:
                    old, new = self.bundle.get(c, []), bundle.get(c, [])
                    if old and (len(new) < len(old) or new[len(old) - 1] != old[-1]):
                        self._history.clear()
                        break
            self.cursor += 1
            self._history[self.cursor] = {c: len(bundle.get(c, [])) for c in APPEND_COLLECTIONS}
            while len(self._history) > HISTORY:
                self._history.popitem(last=False)
            self.bundle = bundle
            self.error = None

    def _run(self) -> None:
        try:
            self.source = self._factory()
        except Exception as exc:  # noqa: BLE001 - report any startup failure to the UI
            log.exception("live source failed to start")
            self.error, self.state = str(exc), "error"
            return
        self.state = "running"
        while not self._stop.is_set():
            try:
                self.step()
            except Exception as exc:  # noqa: BLE001 - keep polling through transient errors
                log.warning("live poll failed: %s", exc)
                self.error = str(exc)
            if getattr(self.source, "finished", False):
                try:
                    self.step()
                finally:
                    self.state = "finished"
                break
            self._stop.wait(self.poll_s)
        if self.state == "running":
            self.state = "stopped"

    def status(self) -> dict:
        s = {"mode": self.mode, "state": self.state, "error": self.error, "cursor": self.cursor,
             "session_key": self.session.get("session_key")}
        if isinstance(self.source, SimulatedLiveSource):
            s["speed"] = self.source.speed
        return s

    def delta(self, cursor: int) -> dict:
        with self._lock:
            status = self.status()
            if self.bundle is None:
                return {"cursor": 0, "status": status}
            if cursor == self.cursor:
                return {"cursor": cursor, "status": status}
            prev = self._history.get(cursor)
            if prev is None:
                return {"cursor": self.cursor, "full": self.bundle, "status": status}
            return {
                "cursor": self.cursor,
                "append": {c: self.bundle.get(c, [])[prev[c]:] for c in APPEND_COLLECTIONS},
                "replace": {k: self.bundle.get(k) for k in REPLACE_KEYS if k in self.bundle},
                "status": status,
            }
