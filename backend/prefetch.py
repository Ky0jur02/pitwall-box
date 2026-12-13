"""Download every finished session of a season ahead of time, so opening any
of them later is instant. Resumable: sessions already saved are skipped.

Used by tools/prefetch.py (terminal) and by the "Download whole season" button.
"""
from __future__ import annotations

import logging
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Callable, Iterable, Optional

from .bundler import build_bundle, parse_ts
from .cache import Store
from .openf1_client import OpenF1Client, OpenF1Error

log = logging.getLogger("pitwall.prefetch")

KINDS = {
    "race": ("Race", "Sprint"),
    "qualifying": ("Qualifying", "Sprint Qualifying", "Sprint Shootout"),
    "practice": ("Practice 1", "Practice 2", "Practice 3"),
}


def wanted(session: dict, kinds: Iterable[str]) -> bool:
    kinds = set(kinds)
    if "all" in kinds:
        return True
    return any(session.get("session_name") in KINDS.get(k, ()) for k in kinds)


def finished_sessions(sessions: list[dict], now: Optional[datetime] = None) -> list[dict]:
    """Sessions that ended over an hour ago (their data is final and free to download)."""
    now = now or datetime.now(timezone.utc)
    out = []
    for s in sessions:
        end = parse_ts(s.get("date_end")) or (parse_ts(s.get("date_start")) or now) + timedelta(hours=3)
        if end + timedelta(hours=1) < now:
            out.append(s)
    return sorted(out, key=lambda s: s.get("date_start") or "")


def estimate_minutes(n_sessions: int, with_map: bool) -> float:
    # ~7 timing requests + ~9 location chunks per session at ~28 requests a minute (free tier)
    return n_sessions * (7 + (9 if with_map else 0)) / 28


class Prefetcher:
    """Runs the download in a background thread and reports progress."""

    def __init__(self, client: OpenF1Client, store: Store):
        self.client, self.store = client, store
        self.lock = threading.Lock()
        self.thread: Optional[threading.Thread] = None
        self.stop_flag = threading.Event()
        self.status = {"running": False, "done": 0, "total": 0, "skipped": 0, "current": "", "message": "",
                       "errors": [], "started_at": None, "finished_at": None, "eta_min": None}

    def _set(self, **kw):
        with self.lock:
            self.status.update(kw)

    def snapshot(self) -> dict:
        with self.lock:
            return dict(self.status, errors=list(self.status["errors"]))

    def start(self, year: int, kinds: Iterable[str] = ("all",), with_map: bool = True) -> dict:
        if self.thread and self.thread.is_alive():
            return self.snapshot()
        self.stop_flag.clear()
        self._set(running=True, done=0, total=0, skipped=0, current="", message="Listing sessions…",
                  errors=[], started_at=time.time(), finished_at=None, eta_min=None)
        self.thread = threading.Thread(target=self.run, args=(year, list(kinds), with_map), daemon=True)
        self.thread.start()
        return self.snapshot()

    def stop(self):
        self.stop_flag.set()

    def run(self, year: int, kinds: list[str], with_map: bool,
            on_progress: Optional[Callable[[dict], None]] = None) -> dict:
        try:
            sessions = self.client.sessions(year)
            self.store.upsert_sessions(sessions)
        except OpenF1Error as exc:
            self._set(running=False, message=f"Couldn't list the {year} sessions: {exc}", finished_at=time.time())
            return self.snapshot()
        have = set(self.store.bundle_keys())
        todo_all = [s for s in finished_sessions(sessions) if wanted(s, kinds)]
        todo = [s for s in todo_all if s["session_key"] not in have]
        self._set(total=len(todo), skipped=len(todo_all) - len(todo),
                  eta_min=round(estimate_minutes(len(todo), with_map)))
        for i, s in enumerate(todo, start=1):
            if self.stop_flag.is_set():
                self._set(message="Stopped. Run it again to continue where it left off.")
                break
            label = f"{s.get('location') or s.get('country_name')} · {s.get('session_name')}"
            self._set(current=label, message=f"[{i}/{len(todo)}] {label}")
            try:
                raw = self.client.race_payload(
                    s["session_key"], finished=True, with_locations=with_map,
                    progress=lambda m, i=i, label=label: self._set(message=f"[{i}/{len(todo)}] {label}: {m}"))
                self.store.put_bundle(s["session_key"], build_bundle(s, raw))
                if s["session_key"] not in self.store.bundle_keys():
                    raise RuntimeError("OpenF1 sent no usable timing yet (nothing saved; run again later)")
            except Exception as exc:  # noqa: BLE001 - keep going; report at the end
                log.warning("prefetch failed for %s: %s", label, exc)
                with self.lock:
                    self.status["errors"].append(f"{label}: {exc}")
            self._set(done=i, eta_min=round(estimate_minutes(len(todo) - i, with_map)))
            if on_progress:
                on_progress(self.snapshot())
        else:
            self._set(message=f"Done: {len(todo)} downloaded, {len(todo_all) - len(todo)} already saved.")
        self._set(running=False, current="", finished_at=time.time())
        return self.snapshot()
