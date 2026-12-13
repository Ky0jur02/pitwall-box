"""Test helpers: turn a bundle back into raw OpenF1-shaped rows.

This lets the simulated demo race drive the real bundler and the real live
pipeline exactly as OpenF1 data would.
"""
from __future__ import annotations

from datetime import datetime, timedelta


def _iso(t0: datetime, t: float) -> str:
    return (t0 + timedelta(seconds=t)).isoformat()


def bundle_to_raw(bundle: dict, key: int = 4242) -> tuple[dict, dict]:
    t0 = datetime.fromisoformat(bundle["t0"])
    s = bundle["session"]
    session = {
        "session_key": key, "session_name": s.get("name", "Race"), "session_type": s.get("type", "Race"),
        "meeting_key": s.get("meeting_key", 1), "year": s["year"], "country_name": s["country"],
        "location": s["location"], "circuit_short_name": s["circuit"],
        "date_start": t0.isoformat(), "date_end": _iso(t0, bundle["duration"]),
    }
    raw = {
        "drivers": [{"driver_number": d["num"], "name_acronym": d["code"], "full_name": d["name"],
                     "team_name": d["team"], "team_colour": d["color"].upper()} for d in bundle["drivers"]],
        "position": [{"date": _iso(t0, t), "driver_number": n, "position": p} for t, n, p in bundle["positions"]],
        "intervals": [{"date": _iso(t0, t), "driver_number": n, "gap_to_leader": g, "interval": i}
                      for t, n, g, i in bundle["intervals"]],
        "laps": [{"date_start": _iso(t0, t), "driver_number": n, "lap_number": lap, "lap_duration": d,
                  "is_pit_out_lap": po} for t, n, lap, d, po in bundle["laps"]],
        "stints": [{"driver_number": n, "stint_number": st, "compound": c, "lap_start": a, "lap_end": b,
                    "tyre_age_at_start": age} for n, st, c, a, b, age in bundle["stints"]],
        "pit": [{"date": _iso(t0, t), "driver_number": n, "lap_number": lap, "pit_duration": d}
                for t, n, lap, d in bundle["pits"]],
        "race_control": [{"date": _iso(t0, t), "category": c, "flag": f, "scope": sc, "sector": sec,
                          "message": m, "lap_number": lap} for t, c, f, sc, sec, m, lap in bundle["race_control"]],
        "weather": [{"date": _iso(t0, w[0]), "air_temperature": w[1], "track_temperature": w[2], "humidity": w[3],
                     "pressure": w[4], "rainfall": w[5], "wind_speed": w[6], "wind_direction": w[7]}
                    for w in bundle.get("weather", [])],
        "location": [{"date": _iso(t0, t), "driver_number": n, "x": x, "y": y, "z": 0}
                     for t, n, x, y in bundle.get("locations", [])],
    }
    return session, raw


class FakeClock:
    def __init__(self, t: float = 1_000_000.0):
        self.t = t

    def __call__(self) -> float:
        return self.t
