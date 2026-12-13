"""A whole simulated race weekend: FP1, Qualifying (Q1/Q2/Q3 knockouts) and the
Race, which starts from the qualifying result, plus a fictional championship
going into the event. Everything is fictional and clearly labelled as such.

    python -m backend.demo_weekend      # writes data/demo_weekend.json
"""
from __future__ import annotations

import json
import random
from pathlib import Path

from . import config
from .demo_race import LOC_STEP_S, TEAMS, Track, _sample_locations, make_drivers, simulate  # noqa: F401

FP1_T0 = "2026-11-06T11:30:00+00:00"
QUALI_T0 = "2026-11-07T15:00:00+00:00"
RACE_T0 = "2026-11-08T13:00:00+00:00"
SESSION_START = 60.0
FP_LENGTH = 60 * 60
Q_SEGMENTS = [(SESSION_START, 18 * 60), (SESSION_START + 25 * 60, 15 * 60), (SESSION_START + 48 * 60, 12 * 60)]


def _fmt(t: float) -> str:
    m = int(t // 60)
    return f"{m}:{t - 60 * m:06.3f}"


def _garage_slots(drivers: list[dict]) -> dict[int, float]:
    """Each car's parking spot along the pit lane (teammates side by side)."""
    team_idx = {team: i for i, (team, _, _) in enumerate(TEAMS)}
    out = {}
    for d in drivers:
        mate = [x for x in drivers if x["team"] == d["team"]].index(d)
        out[d["num"]] = 0.995 - team_idx[d["team"]] * 0.0030 - mate * 0.0011
    return out


def _session_bundle(name: str, type_: str, key: int, t0: str, drivers: list[dict], laps: list, stints: list,
                    rc: list, plan: dict, duration: float, order: list[int]) -> dict:
    track = Track()
    positions = [[0.0, num, i + 1] for i, num in enumerate(sorted(d["num"] for d in drivers))]
    positions += [[round(duration - 60, 3), num, i + 1] for i, num in enumerate(order)]
    from .demo_race import demo_weather
    return {
        "version": 1, "source": "demo",
        "weather": demo_weather(duration, key, air0=22.0 if type_ == "Qualifying" else 25.0,
                                track0=31.0 if type_ == "Qualifying" else 40.0,
                                cooling=0.02 if type_ == "Qualifying" else 0.0),
        "session": {"key": key, "name": name, "type": type_, "year": 2026, "country": "Demo",
                    "location": "Simulated Circuit", "circuit": "Demo GP (simulated)", "total_laps": 0,
                    "meeting_key": 1, "date_start": t0},
        "t0": t0, "duration": duration,
        "drivers": sorted([{k: d[k] for k in ("num", "code", "name", "team", "color")} for d in drivers],
                          key=lambda d: d["num"]),
        "positions": sorted(positions), "intervals": [],
        "laps": sorted(laps, key=lambda l: (l[0], l[1])),
        "stints": sorted(stints), "pits": [],
        "race_control": sorted(rc, key=lambda r: r[0]),
        "locations": _sample_locations(track, plan, {}, duration, garage=_garage_slots(drivers)),
        "track": {"outline": [list(track.at(i / 400)) for i in range(400)], "sectors": [124, 264], "source_lap": None},
    }


class _Runner:
    """Books runs (out lap, timed laps, in lap) for each car and records everything."""

    def __init__(self, drivers):
        self.laps, self.stints, self.plan = [], [], {d["num"]: [] for d in drivers}
        self.lapno = {d["num"]: 0 for d in drivers}
        self.stintno = {d["num"]: 0 for d in drivers}

    def run(self, num: int, start: float, timed: list[float], compound: str, rng: random.Random,
            age: int = 0) -> list[tuple[float, float, int]]:
        """Returns [(start, duration, lap_number)] for the timed laps."""
        t, out = start, []
        first = self.lapno[num] + 1
        seq = [(rng.uniform(122, 132), True)] + [(x, False) for x in timed] + [(rng.uniform(108, 116), False)]
        for dur, pit_out in seq:
            self.lapno[num] += 1
            n = self.lapno[num]
            self.laps.append([round(t, 3), num, n, round(dur, 3), pit_out])
            self.plan[num].append((n, t, t + dur, 0.0, None, None))
            if not pit_out and dur < 105:
                out.append((t, dur, n))
            t += dur
        self.stintno[num] += 1
        self.stints.append([num, self.stintno[num], compound, first, self.lapno[num], age])
        return out


# --------------------------------------------------------------- practice ----
def simulate_practice(seed: int = 7) -> dict:
    drivers = make_drivers(seed)
    rng = random.Random(seed + 3000)
    end = SESSION_START + FP_LENGTH
    runner = _Runner(drivers)
    rc = [[SESSION_START, "Flag", "GREEN", "Track", None, "GREEN LIGHT - PIT EXIT OPEN", None],
          [round(SESSION_START + 1490, 3), "Flag", "YELLOW", "Sector", 3, "YELLOW IN TRACK SECTOR 3", None],
          [round(SESSION_START + 1530, 3), "Flag", "CLEAR", "Sector", 3, "CLEAR IN TRACK SECTOR 3", None],
          [end, "Flag", "CHEQUERED", "Track", None, "CHEQUERED FLAG", None]]
    best = {}
    for d in drivers:
        base = 90.6 + d["pace"]
        t = SESSION_START + rng.uniform(20, 240)
        plan = [("MEDIUM", 1, 2.5, 0.0), ("MEDIUM", 3, 0.6, 0.0),
                ("HARD", rng.randint(8, 11), 1.1, 0.045), ("SOFT", 1, -0.8, 0.0)]
        for compound, n_laps, offset, deg in plan:
            timed = [base + offset + deg * i + rng.gauss(0, 0.2) for i in range(n_laps)]
            if t + 130 + sum(timed) > end - 5:
                break
            for s, dur, n in runner.run(d["num"], t, timed, compound, rng):
                if dur < best.get(d["num"], (9e9,))[0]:
                    best[d["num"]] = (dur, n, s)
            t = runner.laps[-1][0] + runner.laps[-1][3] + rng.uniform(300, 650)
    # One lap time deleted for track limits.
    victim = sorted(best, key=lambda n: best[n][0])[6]
    vd = next(d for d in drivers if d["num"] == victim)
    dur, _, s = best[victim]
    rc.append([round(s + dur + 20, 3), "Other", None, "Driver", None,
               f"CAR {victim} ({vd['code']}) TIME {_fmt(dur)} DELETED - TRACK LIMITS AT TURN 4", None])
    order = sorted(best, key=lambda n: best[n][0])
    return _session_bundle("Practice 1", "Practice", 1, FP1_T0, drivers, runner.laps, runner.stints,
                           rc, runner.plan, end + 120, order)


# ------------------------------------------------------------- qualifying ----
def simulate_qualifying(seed: int = 7) -> tuple[dict, list[str]]:
    drivers = make_drivers(seed)
    by_num = {d["num"]: d for d in drivers}
    rng = random.Random(seed + 2000)
    runner = _Runner(drivers)
    elim = (len(drivers) - 10) // 2
    rc, active, knocked = [], [d["num"] for d in drivers], []
    for k, (s0, length) in enumerate(Q_SEGMENTS, start=1):
        s1 = s0 + length
        rc.append([s0, "Flag", "GREEN", "Track", None, "GREEN LIGHT - PIT EXIT OPEN", None])
        rc.append([s1, "Flag", "CHEQUERED", "Track", None, "CHEQUERED FLAG", None])
        seg_best: dict[int, tuple] = {}
        for num in active:
            d = by_num[num]
            for r, rs in enumerate([s0 + rng.uniform(40, 260), s1 - rng.uniform(255, 330)]):
                push = 88.7 + d["pace"] - 0.22 * (k - 1) - 0.18 * r + rng.gauss(0, 0.12)
                for s, dur, n in runner.run(num, rs, [push], "SOFT", rng):
                    if dur < seg_best.get(num, (9e9,))[0]:
                        seg_best[num] = (dur, n, s)
        if k == 1:  # a lap deleted for track limits, right on the bubble
            ranked = sorted(seg_best, key=lambda n: seg_best[n][0])
            victim = ranked[len(active) - elim - 2]
            dur, _, s = seg_best[victim]
            rc.append([round(s + dur + 25, 3), "Other", None, "Driver", None,
                       f"CAR {victim} ({by_num[victim]['code']}) TIME {_fmt(dur)} DELETED - TRACK LIMITS AT TURN 7", None])
            others = [(x[3], x[2]) for x in runner.laps if x[1] == victim and s0 <= x[0] < s1
                      and not x[4] and x[3] < 105 and abs(x[3] - dur) > 1e-6]
            seg_best[victim] = (min(others)[0], 0, 0) if others else (9e9, 0, 0)
        if k == 2:
            rc.append([round(s0 + 410, 3), "Flag", "YELLOW", "Sector", 1, "YELLOW IN TRACK SECTOR 1", None])
            rc.append([round(s0 + 445, 3), "Flag", "CLEAR", "Sector", 1, "CLEAR IN TRACK SECTOR 1", None])
        ranked = sorted(active, key=lambda n: seg_best.get(n, (9e9,))[0])
        if k < 3:
            knocked = ranked[-elim:] + knocked
            active = ranked[:-elim]
        else:
            active = ranked
    order = active + knocked
    duration = Q_SEGMENTS[-1][0] + Q_SEGMENTS[-1][1] + 180
    bundle = _session_bundle("Qualifying", "Qualifying", 2, QUALI_T0, drivers, runner.laps, runner.stints,
                             rc, runner.plan, duration, order)
    return bundle, [by_num[n]["code"] for n in order]


# ------------------------------------------------------- season + championship ----
DEMO_ROUNDS = [  # fictional calendar: (name, circuit, locality, country, date)
    ("Aurora Bay Grand Prix", "Aurora Bay Street Circuit", "Aurora Bay", "Demo", "2026-03-08"),
    ("Coral Coast Grand Prix", "Coral Coast Raceway", "Port Coral", "Demo", "2026-03-22"),
    ("Highland Grand Prix", "Highland Park Circuit", "Glenmoor", "Demo", "2026-04-05"),
    ("Desert Sun Grand Prix", "Sunfield International", "Sunfield", "Demo", "2026-04-19"),
    ("Riviera Grand Prix", "Circuit de la Riviera", "Marivelle", "Demo", "2026-05-03"),
    ("Northern Lights Grand Prix", "Polar Ring", "Nordvik", "Demo", "2026-05-17"),
    ("Grand Prix of the Lakes", "Lakeside Autodrome", "Lakeshore", "Demo", "2026-05-31"),
    ("Canyon Grand Prix", "Red Canyon Circuit", "Mesa Verde", "Demo", "2026-06-14"),
    ("Old Town Grand Prix", "Old Town Circuit", "Altstadt", "Demo", "2026-06-28"),
    ("Forest Grand Prix", "Greenwood Ring", "Greenwood", "Demo", "2026-07-05"),
    ("Harbour Grand Prix", "Harbour Front Circuit", "Harbourton", "Demo", "2026-07-19"),
    ("Midsummer Grand Prix", "Midsummer Raceway", "Solby", "Demo", "2026-07-26"),
    ("Valley Grand Prix", "Vine Valley Circuit", "Vinedale", "Demo", "2026-08-30"),
    ("Capital Grand Prix", "Capital City Circuit", "Capitolia", "Demo", "2026-09-06"),
    ("Island Grand Prix", "Island Bay Circuit", "Isla Clara", "Demo", "2026-09-20"),
    ("Monsoon Grand Prix", "Monsoon Park", "Rainport", "Demo", "2026-10-04"),
    ("Twilight Grand Prix", "Twilight Marina Circuit", "Duskhaven", "Demo", "2026-10-11"),
    ("Prairie Grand Prix", "Prairie Speedway Circuit", "Wheatfield", "Demo", "2026-10-25"),
    ("Volcano Grand Prix", "Ember Ridge Circuit", "Ashford", "Demo", "2026-11-01"),
    ("Grand Prix of the Bay", "Bayline Circuit", "Bayline", "Demo", "2026-11-04"),
    ("Demo Grand Prix", "Simulated Circuit", "Simulated Circuit", "Demo", "2026-11-08"),
    ("Neon Night Grand Prix", "Neon Strip Circuit", "Neonville", "Demo", "2026-12-06"),
    ("Season Finale Grand Prix", "Sunset Marina Circuit", "Sunset Bay", "Demo", "2026-12-13"),
]
DEMO_SPRINTS = {6, 12, 18, 22}
RACE_PTS = [25, 18, 15, 12, 10, 8, 6, 4, 2, 1]
SPRINT_PTS = [8, 7, 6, 5, 4, 3, 2, 1]


def _ergast_row(d: dict, pos: int, pts: float, status: str = "Finished") -> dict:
    given, family = d["name"].split(" ", 1)
    return {"position": str(pos), "points": str(pts), "status": status,
            "Driver": {"driverId": d["code"].lower(), "code": d["code"], "permanentNumber": str(d["num"]),
                       "givenName": given, "familyName": family},
            "Constructor": {"constructorId": d["team"].lower().replace(" ", "_"), "name": d["team"]}}


def _final_order(race: dict) -> tuple[list[int], set[int]]:
    """Finishing order of a simulated race bundle (cars that stopped go last)."""
    last = {}
    for t, num, pos in sorted(race["positions"]):
        last[num] = pos
    finished_laps = {l[1] for l in race["laps"] if l[2] == race["session"]["total_laps"] and l[3]}
    order = sorted(last, key=lambda n: (n not in finished_laps, last[n]))
    return order, set(last) - finished_laps


def demo_season_raw(drivers: list[dict], race: dict, seed: int = 7) -> tuple[list, list, list]:
    """Fictional season in Ergast (Jolpica) format: rounds 1-20 simulated from car
    pace, round 21 = the simulated Demo Grand Prix, rounds 22-23 still to come."""
    rng = random.Random(seed + 5000)
    by_num = {d["num"]: d for d in drivers}
    races, results, sprints = [], [], []

    def classify(noise: float) -> list[tuple[dict, str]]:
        order = sorted(drivers, key=lambda d: d["pace"] + rng.gauss(0, noise))
        dnf = [d for d in order if rng.random() < 0.04]
        return [(d, "Finished") for d in order if d not in dnf] + [(d, "Retired") for d in dnf]

    for rnd, (name, circuit, loc, country, day) in enumerate(DEMO_ROUNDS, start=1):
        race_row = {"season": "2026", "round": str(rnd), "raceName": name, "date": day, "time": "13:00:00Z",
                    "Circuit": {"circuitName": circuit, "Location": {"locality": loc, "country": country}}}
        if rnd in DEMO_SPRINTS:
            race_row["Sprint"] = {"date": day, "time": "09:00:00Z"}
        races.append(race_row)
        if rnd in DEMO_SPRINTS and rnd <= 20:
            sres = [_ergast_row(d, i + 1, SPRINT_PTS[i] if i < 8 and st == "Finished" else 0, st)
                    for i, (d, st) in enumerate(classify(0.5))]
            sprints.append({**race_row, "SprintResults": sres})
        if rnd <= 20:
            res = [_ergast_row(d, i + 1, RACE_PTS[i] if i < 10 and st == "Finished" else 0, st)
                   for i, (d, st) in enumerate(classify(0.55))]
            results.append({**race_row, "Results": res})
        elif rnd == 21:
            order, dnf = _final_order(race)
            res = [_ergast_row(by_num[n], i + 1, RACE_PTS[i] if i < 10 and n not in dnf else 0,
                               "Retired" if n in dnf else "Finished") for i, n in enumerate(order)]
            results.append({**race_row, "Results": res})
    return races, results, sprints


def demo_championship(races: list, results: list, sprints: list, before_race: bool) -> dict:
    """Standings going into round 21 (the demo weekend), same shape as Jolpica's."""
    from .jolpica import _season_from
    from datetime import datetime, timezone
    upto = [r for r in results if int(r["round"]) <= 20]
    s = _season_from(races, upto, sprints, 2026, datetime.now(timezone.utc))
    return {"year": 2026, "round": 21, "rounds_total": len(races), "race_name": "Demo Grand Prix (simulated)",
            "sprint_included": False,
            "drivers": [{**d} for d in s["drivers"]], "constructors": [{**c} for c in s["constructors"]],
            "remaining": {"races": 3 if before_race else 2, "sprints": 1},
            "points": {"race": RACE_PTS, "sprint": SPRINT_PTS}, "source": "demo"}


def demo_season(weekend: list[dict], drivers: list[dict], races: list, results: list, sprints: list) -> dict:
    """The season home screen for the demo, built by the same code as the real one."""
    from .jolpica import _season_from
    from .season import attach_openf1
    from datetime import datetime, timezone
    summary = _season_from(races, results, sprints, 2026, datetime.now(timezone.utc))
    sessions = [{"session_key": w["bundle"]["session"]["key"], "session_name": w["bundle"]["session"]["name"],
                 "meeting_key": 1, "date_start": w["bundle"]["t0"]} for w in weekend]
    of1 = [{"name_acronym": d["code"], "team_colour": d["color"], "team_name": d["team"], "driver_number": d["num"]} for d in drivers]
    summary = attach_openf1(summary, sessions, of1, cached_keys=[s["session_key"] for s in sessions])
    from .season import attach_weather
    by_key = {w["bundle"]["session"]["key"]: w["bundle"] for w in weekend}
    summary = attach_weather(summary, by_key.get)
    from .season import season_pitstops
    summary["pitstops"] = season_pitstops(summary, by_key.get)
    summary["source"] = "demo"
    return summary


def simulate_weekend(seed: int = 7) -> list[dict]:
    drivers = make_drivers(seed)
    fp1 = simulate_practice(seed)
    quali, grid = simulate_qualifying(seed)
    race = simulate(seed, grid_codes=grid, t0=RACE_T0)
    races, results, sprints = demo_season_raw(drivers, race, seed)
    fp1["championship"] = demo_championship(races, results, sprints, before_race=True)
    quali["championship"] = demo_championship(races, results, sprints, before_race=True)
    race["championship"] = demo_championship(races, results, sprints, before_race=False)
    return [{"label": "FP1", "bundle": fp1}, {"label": "Qualifying", "bundle": quali},
            {"label": "Race", "bundle": race}]


def simulate_season_and_weekend(seed: int = 7) -> tuple[dict, list[dict]]:
    drivers = make_drivers(seed)
    weekend = simulate_weekend(seed)
    races, results, sprints = demo_season_raw(drivers, weekend[2]["bundle"], seed)
    return demo_season(weekend, drivers, races, results, sprints), weekend


def write_demo_weekend(path: Path = config.DATA_DIR / "demo_weekend.json") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(simulate_weekend(), separators=(",", ":")), encoding="utf-8")
    return path


if __name__ == "__main__":
    p = write_demo_weekend()
    print(f"wrote {p} ({p.stat().st_size / 1e6:.1f} MB)")
