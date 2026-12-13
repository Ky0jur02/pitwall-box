"""Turn raw OpenF1 payloads into a compact "replay bundle" for the browser.

Every time-stamped row becomes a small array whose first element is
seconds since t0 (the session's start). The browser's replay engine
binary-searches these arrays to rebuild the race state at any moment.

Bundle format (version 1)
-------------------------
session       {key, name, year, country, location, circuit, total_laps}
t0            ISO-8601 timestamp that t = 0 refers to
duration      seconds from t0 to the last record
drivers       [{num, code, name, team, color}]
positions     [t, num, position]
intervals     [t, num, gap_to_leader, interval]   (number, "+1 LAP" text, or null)
laps          [t_start, num, lap_number, lap_duration_or_null, is_pit_out_lap]
stints        [num, stint_number, compound, lap_start, lap_end, tyre_age_at_start]
pits          [t, num, lap_number, pit_duration]
race_control  [t, category, flag, scope, sector, message, lap_number]
weather       [t, air_temp, track_temp, humidity, pressure, rainfall, wind_speed, wind_direction]  (about once a minute)
locations     [t, num, x, y]          (optional; downsampled car positions for the track map)
track         {outline: [[x, y], ...], source_lap: {...}}  (optional; circuit shape)
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Iterable, Optional

from . import config

BUNDLE_VERSION = 1
DEFAULT_COLOR = "8a8f98"


def parse_ts(value: Optional[str]) -> Optional[datetime]:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _offset(value: Optional[str], t0: datetime) -> Optional[float]:
    dt = parse_ts(value)
    return None if dt is None else round((dt - t0).total_seconds(), 3)


def _num(v: Any) -> Optional[float]:
    return round(float(v), 3) if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def _gap(v: Any) -> Any:
    """OpenF1 gaps are numbers, text like '+1 LAP', or null."""
    n = _num(v)
    if n is not None:
        return n
    return v if isinstance(v, str) and v.strip() else None


def _pick_t0(session: dict, raw: dict[str, list[dict]]) -> datetime:
    t0 = parse_ts(session.get("date_start"))
    if t0:
        return t0
    stamps = [
        parse_ts(row.get("date") or row.get("date_start"))
        for ep in ("position", "laps", "race_control")
        for row in raw.get(ep, [])
    ]
    stamps = [s for s in stamps if s]
    if not stamps:
        raise ValueError("session has no timestamps; cannot build a replay")
    return min(stamps)


def _drivers(rows: Iterable[dict]) -> list[dict]:
    seen: dict[int, dict] = {}
    for r in rows:
        num = r.get("driver_number")
        if num is None:
            continue
        seen[int(num)] = {
            "num": int(num),
            "code": r.get("name_acronym") or str(num),
            "name": r.get("full_name") or r.get("broadcast_name") or str(num),
            "team": r.get("team_name") or "Unknown",
            "color": (r.get("team_colour") or DEFAULT_COLOR).lstrip("#").lower(),
        }
    return sorted(seen.values(), key=lambda d: d["num"])


def _laps(rows: list[dict], t0: datetime) -> list[list]:
    by_driver: dict[int, list[dict]] = {}
    for r in rows:
        if r.get("driver_number") is None or r.get("lap_number") is None:
            continue
        by_driver.setdefault(int(r["driver_number"]), []).append(r)

    out: list[list] = []
    for num, laps in by_driver.items():
        laps.sort(key=lambda r: r["lap_number"])
        for i, r in enumerate(laps):
            t = _offset(r.get("date_start"), t0)
            dur = _num(r.get("lap_duration"))
            if t is None and i + 1 < len(laps) and dur is not None:
                # Lap 1 often has no date_start: back-fill from lap 2's start.
                nxt = _offset(laps[i + 1].get("date_start"), t0)
                t = None if nxt is None else round(nxt - dur, 3)
            if t is None:
                continue
            out.append([t, num, int(r["lap_number"]), dur, bool(r.get("is_pit_out_lap"))])
    return sorted(out)


def _intervals(rows: list[dict], t0: datetime, step_s: float) -> list[list]:
    rows = sorted(rows, key=lambda r: r.get("date") or "")
    last_kept: dict[int, float] = {}
    out: list[list] = []
    for r in rows:
        num, t = r.get("driver_number"), _offset(r.get("date"), t0)
        if num is None or t is None:
            continue
        num = int(num)
        if num in last_kept and t - last_kept[num] < step_s:
            continue
        last_kept[num] = t
        out.append([t, num, _gap(r.get("gap_to_leader")), _gap(r.get("interval"))])
    return out


def _location_points(rows: list[dict], t0: datetime) -> dict[int, list[tuple[float, int, int]]]:
    """Parse and sort raw location rows per car, dropping (0, 0) 'no fix' samples."""
    by_car: dict[int, list[tuple[float, int, int]]] = {}
    for r in rows:
        num, x, y = r.get("driver_number"), r.get("x"), r.get("y")
        if num is None or x is None or y is None or (x == 0 and y == 0):
            continue
        t = _offset(r.get("date"), t0)
        if t is not None:
            by_car.setdefault(int(num), []).append((t, int(round(x)), int(round(y))))
    for pts in by_car.values():
        pts.sort()
    return by_car


def _downsample_locations(by_car: dict[int, list[tuple[float, int, int]]], step_s: float) -> list[list]:
    out: list[list] = []
    for num, pts in by_car.items():
        # Keep the rule purely "first sample after each step" so that, in live
        # mode, adding newer samples never changes which older ones were kept.
        last = None
        for t, x, y in pts:
            if last is None or t - last >= step_s:
                out.append([round(t, 2), num, x, y])
                last = t
    return sorted(out)


def _track_outline(by_car: dict[int, list[tuple[float, int, int]]], laps: list[list],
                   max_points: int = 500) -> Optional[dict]:
    """Trace the circuit from the location samples of the fastest clean lap."""
    candidates = sorted(
        (lap for lap in laps if lap[3] and not lap[4] and lap[2] > 1 and lap[1] in by_car),
        key=lambda lap: lap[3],
    )
    for t_start, num, lap_no, dur, _ in candidates[:5]:
        pts = [(x, y) for t, x, y in by_car[num] if t_start <= t <= t_start + dur]
        dedup = [p for i, p in enumerate(pts) if i == 0 or p != pts[i - 1]]
        if len(dedup) < 40:
            continue  # too sparse (e.g. a data gap); try the next-fastest lap
        stride = max(1, len(dedup) // max_points)
        outline = [list(p) for p in dedup[::stride]]
        return {"outline": outline, "source_lap": {"driver": num, "lap": lap_no, "duration": dur}}
    return None


def add_track_sectors(bundle: dict, raw_laps: list[dict]) -> bool:
    """Mark where Sector 1 and Sector 2 end on the track outline (outline indices).

    Uses the sector times OpenF1 gives for the lap the outline was traced from: the car's
    GPS position at (lap start + S1) and (lap start + S1 + S2) is snapped to the nearest
    outline point. Works on new and already-saved bundles. Returns True if sectors were added.
    """
    track = bundle.get("track") or {}
    outline, src = track.get("outline"), track.get("source_lap") or {}
    if not outline or track.get("sectors") or not src.get("driver") or not src.get("lap"):
        return False
    num, lap_no = int(src["driver"]), int(src["lap"])
    row = next((r for r in raw_laps if r.get("driver_number") == num and r.get("lap_number") == lap_no), None)
    s1 = _num(row.get("duration_sector_1")) if row else None
    s2 = _num(row.get("duration_sector_2")) if row else None
    start = next((l[0] for l in bundle.get("laps", []) if l[1] == num and l[2] == lap_no), None)
    locs = bundle.get("locations")
    if s1 is None or s2 is None or start is None or not isinstance(locs, list):
        return False
    path = sorted((l[0], l[2], l[3]) for l in locs if l[1] == num and start - 5 <= l[0] <= start + src.get("duration", 0) + 5)
    if len(path) < 10:
        return False

    def pos_at(t: float):
        for (ta, xa, ya), (tb, xb, yb) in zip(path, path[1:]):
            if ta <= t <= tb:
                f = 0 if tb == ta else (t - ta) / (tb - ta)
                return xa + (xb - xa) * f, ya + (yb - ya) * f
        return None

    idx = []
    lo = 0
    for t in (start + s1, start + s1 + s2):
        p = pos_at(t)
        if p is None:
            return False
        # nearest outline point at or after the previous boundary (outline follows the lap in order)
        best = min(range(lo, len(outline)), key=lambda i: (outline[i][0] - p[0]) ** 2 + (outline[i][1] - p[1]) ** 2)
        idx.append(best)
        lo = best + 1
        if lo >= len(outline):
            return False
    track["sectors"] = idx
    return True


def _infer_type(name: Optional[str]) -> str:
    n = (name or "").lower()
    if "practice" in n:
        return "Practice"
    if "qualifying" in n or "shootout" in n:
        return "Qualifying"
    return "Race"


def build_bundle(session: dict, raw: dict[str, list[dict]],
                 interval_step_s: float = config.INTERVAL_DOWNSAMPLE_S,
                 location_step_s: float = config.LOCATION_STEP_S) -> dict:
    t0 = _pick_t0(session, raw)

    positions = sorted(
        [_offset(r.get("date"), t0), int(r["driver_number"]), int(r["position"])]
        for r in raw.get("position", [])
        if r.get("driver_number") is not None and r.get("position") is not None
        and _offset(r.get("date"), t0) is not None
    )
    laps = _laps(raw.get("laps", []), t0)
    intervals = _intervals(raw.get("intervals", []), t0, interval_step_s)
    stints = sorted(
        [
            int(r["driver_number"]), int(r.get("stint_number") or 0),
            (r.get("compound") or "UNKNOWN").upper(),
            r.get("lap_start"), r.get("lap_end"), r.get("tyre_age_at_start"),
        ]
        for r in raw.get("stints", [])
        if r.get("driver_number") is not None
    )
    pits = sorted(
        [_offset(r.get("date"), t0), int(r["driver_number"]), r.get("lap_number"), _num(r.get("pit_duration"))]
        for r in raw.get("pit", [])
        if r.get("driver_number") is not None and _offset(r.get("date"), t0) is not None
    )
    race_control = sorted(
        (
            [
                _offset(r.get("date"), t0), r.get("category") or "Other",
                (r.get("flag") or None), r.get("scope") or None, r.get("sector"),
                r.get("message") or "", r.get("lap_number"),
            ]
            for r in raw.get("race_control", [])
            if _offset(r.get("date"), t0) is not None
        ),
        key=lambda row: row[0],
    )

    drivers = _drivers(raw.get("drivers", []))
    # Make sure every car that appears in timing data has a driver entry.
    known = {d["num"] for d in drivers}
    for num in sorted({p[1] for p in positions} - known):
        drivers.append({"num": num, "code": str(num), "name": f"Car {num}",
                        "team": "Unknown", "color": DEFAULT_COLOR})

    all_t = [row[0] for coll in (positions, laps, intervals, pits, race_control) for row in coll]
    total_laps = max((lap[2] for lap in laps), default=0)

    weather = sorted(
        [
            _offset(r.get("date"), t0), _num(r.get("air_temperature")), _num(r.get("track_temperature")),
            _num(r.get("humidity")), _num(r.get("pressure")), 1 if (r.get("rainfall") or 0) else 0,
            _num(r.get("wind_speed")), _num(r.get("wind_direction")),
        ]
        for r in raw.get("weather", [])
        if _offset(r.get("date"), t0) is not None
    )

    extra: dict[str, Any] = {}
    if raw.get("location"):
        by_car = _location_points(raw["location"], t0)
        extra["locations"] = _downsample_locations(by_car, location_step_s)
        track = _track_outline(by_car, laps)
        if track:
            extra["track"] = track

    bundle = {
        "version": BUNDLE_VERSION,
        "source": "openf1",
        "session": {
            "key": session.get("session_key"),
            "name": session.get("session_name") or "Race",
            "type": session.get("session_type") or _infer_type(session.get("session_name")),
            "meeting_key": session.get("meeting_key"),
            "date_start": session.get("date_start"),
            "year": session.get("year"),
            "country": session.get("country_name"),
            "location": session.get("location"),
            "circuit": session.get("circuit_short_name") or session.get("circuit"),
            "total_laps": total_laps,
        },
        "t0": t0.isoformat(),
        "duration": max(all_t, default=0),
        "drivers": drivers,
        "positions": positions,
        "intervals": intervals,
        "laps": laps,
        "stints": stints,
        "pits": pits,
        "race_control": race_control,
        "weather": weather,
        **extra,
    }
    add_track_sectors(bundle, raw.get("laps", []))
    return bundle
