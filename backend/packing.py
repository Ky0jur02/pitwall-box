"""Compact on-the-wire format for car locations (the bulk of a session file).

Rows ``[t, car, x, y]`` become one entry per car holding the first sample and then
integer deltas: time in tenths of a second, x/y in track units. Small integers
compress far better than repeated full rows. The browser unpacks it on load.
"""
from __future__ import annotations

from collections import defaultdict

FORMAT = "loc-delta-1"


def pack_locations(bundle: dict) -> dict:
    """Return a shallow copy of ``bundle`` with locations packed (no-op if empty or done)."""
    rows = bundle.get("locations")
    if not isinstance(rows, list) or not rows:
        return bundle
    per_car: dict[int, list] = defaultdict(list)
    for row in rows:
        if len(row) < 4 or None in row[:4]:
            continue
        t, num, x, y = row[:4]
        per_car[int(num)].append((round(t * 10), int(round(x)), int(round(y))))
    cars = {}
    for num, pts in per_car.items():
        pts.sort()
        t0, x0, y0 = pts[0]
        flat = [t0, x0, y0]
        pt, px, py = t0, x0, y0
        for t, x, y in pts[1:]:
            flat += (t - pt, x - px, y - py)
            pt, px, py = t, x, y
        cars[str(num)] = flat
    out = dict(bundle)
    out["locations"] = {"format": FORMAT, "cars": cars}
    return out


def unpack_locations(bundle: dict) -> dict:
    """Inverse of pack_locations (used by tests and tools)."""
    loc = bundle.get("locations")
    if not isinstance(loc, dict):
        return bundle
    rows = []
    for num, flat in loc.get("cars", {}).items():
        t, x, y = flat[0], flat[1], flat[2]
        rows.append([t / 10, int(num), x, y])
        for i in range(3, len(flat), 3):
            t += flat[i]; x += flat[i + 1]; y += flat[i + 2]
            rows.append([t / 10, int(num), x, y])
    rows.sort(key=lambda r: (r[0], r[1]))
    out = dict(bundle)
    out["locations"] = rows
    return out
