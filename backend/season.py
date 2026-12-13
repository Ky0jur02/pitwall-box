"""Join the Jolpica season summary with OpenF1: which OpenF1 sessions belong to
each round (so a click on the calendar opens FP1 … Race), team colours, and
which sessions are already downloaded (open instantly)."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Iterable, Optional

from .bundler import parse_ts

SHORT = {"Practice 1": "FP1", "Practice 2": "FP2", "Practice 3": "FP3", "Qualifying": "Qualifying",
         "Sprint Qualifying": "Sprint Quali", "Sprint Shootout": "Sprint Shootout", "Sprint": "Sprint", "Race": "Race"}


def attach_openf1(summary: dict, sessions: list[dict], drivers: list[dict],
                  cached_keys: Iterable[int] = (), now: Optional[datetime] = None) -> dict:
    now = now or datetime.now(timezone.utc)
    cached = set(cached_keys)

    # Group OpenF1 sessions by weekend, then match each weekend to the round whose
    # race date is closest (within 4 days).
    meetings: dict = {}
    for s in sessions:
        meetings.setdefault(s.get("meeting_key"), []).append(s)
    for r in summary["rounds"]:
        r["sessions"] = []
        rdt = parse_ts(r.get("date"))
        if not rdt:
            continue
        best, best_gap = None, timedelta(days=4)
        for key, ss in meetings.items():
            last = max((parse_ts(s.get("date_start")) for s in ss if parse_ts(s.get("date_start"))), default=None)
            if last and abs(last - rdt) < best_gap:
                best, best_gap = key, abs(last - rdt)
        if best is None:
            continue
        for s in sorted(meetings[best], key=lambda s: s.get("date_start") or ""):
            start = parse_ts(s.get("date_start"))
            r["sessions"].append({
                "session_key": s["session_key"], "name": s.get("session_name"),
                "label": SHORT.get(s.get("session_name"), s.get("session_name")),
                "date_start": s.get("date_start"),
                "available": bool(start and start + timedelta(minutes=30) < now),
                "cached": s["session_key"] in cached,
            })

    # Team colours come from OpenF1 (Jolpica has none). Match drivers by code.
    colour_by_code = {d.get("name_acronym"): (d.get("team_colour") or "").lower() for d in drivers if d.get("name_acronym")}
    for d in summary["drivers"]:
        d["color"] = colour_by_code.get(d["code"]) or None
    cons_colour = {}
    for d in summary["drivers"]:
        if d["color"] and d["constructor_id"] not in cons_colour:
            cons_colour[d["constructor_id"]] = d["color"]
    for c in summary["constructors"]:
        c["color"] = cons_colour.get(c["id"])
    for r in summary["rounds"]:
        for w in (r.get("winner"), r.get("sprint_winner")):
            if w:
                w["color"] = colour_by_code.get(w["code"]) or cons_colour.get(w["constructor_id"])
    # Official team names as the F1 timing feed uses them ("Racing Bulls", "Red Bull Racing"…);
    # Jolpica sometimes keeps older entry names such as "RB F1 Team".
    team_by_code = {d.get("name_acronym"): d.get("team_name") for d in drivers if d.get("name_acronym") and d.get("team_name")}
    number_by_code = {d.get("name_acronym"): d.get("driver_number") for d in drivers if d.get("name_acronym")}
    cons_display: dict = {}
    for d in summary["drivers"]:
        tn = team_by_code.get(d["code"])
        if tn:
            d["team_name"] = tn
            cons_display.setdefault(d["constructor_id"], tn)
        if d.get("number") is None and number_by_code.get(d["code"]):
            d["number"] = number_by_code[d["code"]]
    for c in summary["constructors"]:
        c["display_name"] = cons_display.get(c["id"], c["name"])
    for d in summary["drivers"]:
        d.setdefault("team_name", cons_display.get(d["constructor_id"], d.get("constructor")))
    for r in summary["rounds"]:
        for w in (r.get("winner"), r.get("sprint_winner")):
            if w:
                w["team_name"] = cons_display.get(w["constructor_id"], w.get("constructor"))
    summary["colours"] = {**{d["code"]: d["color"] for d in summary["drivers"] if d["color"]}}
    return summary


def weather_summary(bundle: dict) -> dict | None:
    """Wet or dry, and typical temperatures, from a saved race bundle's weather rows."""
    rows = bundle.get("weather") or []
    laps = bundle.get("laps") or []
    start = min((l[0] for l in laps if l[2] == 1), default=0.0)
    rows = [r for r in rows if r[0] >= start] or rows
    if not rows:
        return None
    temps = [r[2] for r in rows if r[2] is not None]
    airs = [r[1] for r in rows if r[1] is not None]
    return {"wet": any(r[5] for r in rows), "wet_minutes": sum(1 for r in rows if r[5]),
            "track_avg": round(sum(temps) / len(temps), 1) if temps else None,
            "air_avg": round(sum(airs) / len(airs), 1) if airs else None}


def attach_weather(summary: dict, load_bundle) -> dict:
    """Add a weather summary to each finished round whose race session is saved locally."""
    for r in summary["rounds"]:
        race = next((x for x in r.get("sessions", []) if x.get("name") == "Race" and x.get("cached")), None)
        if race:
            b = load_bundle(race["session_key"])
            if b:
                r["weather"] = weather_summary(b)
    return summary


def season_pitstops(summary: dict, load_bundle, top: int = 15) -> dict:
    """Pit-lane times from every saved race: fastest stops and each team's typical stop."""
    stops = []
    races = 0
    for r in summary["rounds"]:
        race = next((x for x in r.get("sessions", []) if x.get("name") in ("Race",) and x.get("cached")), None)
        b = load_bundle(race["session_key"]) if race else None
        if not b or not b.get("pits"):
            continue
        races += 1
        drv = {d["num"]: d for d in b.get("drivers", [])}
        for t, num, lap, dur in b["pits"]:
            d = drv.get(num)
            if d and dur and 10 < dur < 60:  # drop drive-throughs / red-flag pit-lane waits
                stops.append({"round": r["round"], "race": r.get("name"), "code": d["code"], "team": d["team"],
                              "color": d.get("color"), "lap": lap, "duration": round(dur, 3)})
    teams: dict[str, list] = {}
    for s in stops:
        teams.setdefault(s["team"], []).append(s)
    def med(xs):
        xs = sorted(xs)
        n = len(xs)
        return xs[n // 2] if n % 2 else (xs[n // 2 - 1] + xs[n // 2]) / 2
    team_rows = sorted(({"team": k, "color": v[0]["color"], "stops": len(v), "median": round(med([s["duration"] for s in v]), 3),
                         "best": min(s["duration"] for s in v)} for k, v in teams.items()), key=lambda r: r["median"])
    return {"races": races, "stops": len(stops), "fastest": sorted(stops, key=lambda s: s["duration"])[:top], "teams": team_rows}


def latest_past_session(sessions: list[dict], now: Optional[datetime] = None) -> Optional[dict]:
    now = now or datetime.now(timezone.utc)
    past = [s for s in sessions if parse_ts(s.get("date_start")) and parse_ts(s.get("date_start")) < now]
    return max(past, key=lambda s: s["date_start"]) if past else None
