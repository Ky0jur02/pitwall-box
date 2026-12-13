"""Generate a simulated race in the same bundle format as real OpenF1 data.

Teams, drivers and the circuit are fictional, so the demo can never be
mistaken for real results. The race has everything the dashboard can show:
tyre wear, pit stops (cheaper under the safety car), a sector yellow, a VSC,
a safety car after a collision, a crash that brings out a red flag and a
standing restart, a retirement, steward penalties and the chequered flag.

    python -m backend.demo_race            # writes data/demo_bundle.json
"""
from __future__ import annotations

import bisect
import json
import math
import random
from pathlib import Path

from . import config

TEAMS = [  # name, colour, (driver code, full name, number) x2
    ("Aurora Racing", "ff6b35", [("VAL", "Marco Valente", 4), ("KIR", "Hana Kirsch", 27)]),
    ("Nimbus GP", "3a86ff", [("OKA", "Ren Okafor", 9), ("SOL", "Lucia Solberg", 31)]),
    ("Vertex Motorsport", "e63946", [("DUM", "Theo Dumont", 7), ("REY", "Ana Reyes", 16)]),
    ("Halcyon F1 Team", "2ec4b6", [("BRA", "Jonas Brandt", 11), ("MAT", "Kai Matsuda", 22)]),
    ("Quartz Engineering", "c77dff", [("NOV", "Ilya Novak", 5), ("SAN", "Diego Santos", 18)]),
    ("Ironbark Racing", "8ac926", [("LIN", "Elsa Lindqvist", 3), ("ADE", "Femi Adeyemi", 44)]),
    ("Stratos Team", "ffbe0b", [("PAL", "Rafael Palma", 12), ("HOL", "Mia Holt", 63)]),
    ("Meridian Racing", "f4f1de", [("CRU", "Paolo Cruz", 20), ("WEI", "Lena Weiss", 81)]),
    ("Corvid Motorsport", "9aa3ad", [("BAR", "Sam Barker", 2), ("TAN", "Yuki Tanabe", 55)]),
    ("Solstice GP", "ff70a6", [("MOR", "Nico Moreau", 10), ("ESP", "Clara Espinoza", 77)]),
]

COMPOUNDS = {"SOFT": (-0.55, 0.085), "MEDIUM": (-0.25, 0.050), "HARD": (0.00, 0.032)}  # pace, wear/lap

TOTAL_LAPS = 30
BASE_LAP = 92.0
FUEL_GAIN = 0.035
PIT_LOSS = 20.5
PIT_LOSS_SC = 11.5        # pitting under the safety car costs much less
GRID_SLOT_S = 0.25
START_T = 60.0
YELLOW_LAP = 5
VSC_LAPS = (9, 10)
VSC_FACTOR = 1.32
SC_LAPS = (16, 18)
SC_LAP_TIME = 118.0
SC_GAP = 0.7
CRASH_LAP, CRASH_CODE, CRASH_AT = 23, "HOL", 0.55   # HOL crashes 55% round lap 23
RED_STOP_S = 600.0        # ten-minute stoppage before the restart
RESTART_GAP = 0.8
LOC_STEP_S = 1.5


# ---------------------------------------------------------------- circuit ----
def _circuit(n: int = 720) -> list[tuple[float, float]]:
    pts = []
    for i in range(n):
        a = 2 * math.pi * i / n
        r = 1 + 0.22 * math.sin(2 * a + 0.4) + 0.12 * math.sin(3 * a + 1.3) + 0.07 * math.cos(5 * a)
        pts.append((r * math.cos(a) * 6000, r * math.sin(a) * 3900))
    return pts


class Track:
    def __init__(self):
        self.pts = _circuit()
        self.cum = [0.0]
        loop = self.pts + [self.pts[0]]
        for (x1, y1), (x2, y2) in zip(loop, loop[1:]):
            self.cum.append(self.cum[-1] + math.hypot(x2 - x1, y2 - y1))
        self.length = self.cum[-1]

    def at(self, f: float) -> tuple[int, int]:
        d = (f % 1.0) * self.length
        i = min(bisect.bisect_right(self.cum, d) - 1, len(self.pts) - 1)
        seg = self.cum[i + 1] - self.cum[i] or 1
        k = (d - self.cum[i]) / seg
        (x1, y1), (x2, y2) = self.pts[i], self.pts[(i + 1) % len(self.pts)]
        return round(x1 + (x2 - x1) * k), round(y1 + (y2 - y1) * k)


# ------------------------------------------------------------- simulation ----
def demo_weather(duration: float, seed: int, air0: float = 24.0, track0: float = 38.0,
                 rain: tuple[float, float] | None = None, cooling: float = 0.0) -> list[list]:
    """One weather row a minute: slowly drifting temperatures, gusty wind, and an
    optional shower (rain=(start, end) in seconds), when the track cools quickly."""
    rng = random.Random(seed + 9000)
    rows, air, track, hum, wind, wdir = [], air0, track0, 48.0, 2.8, 140.0
    t = 0.0
    while t <= duration:
        wet = bool(rain and rain[0] <= t <= rain[1])
        air += rng.gauss(0, 0.05) - (0.04 if wet else 0) - cooling * 0.3
        track += rng.gauss(0, 0.12) - (0.35 if wet else 0) - cooling
        hum = min(98.0, max(25.0, hum + rng.gauss(0, 0.4) + (1.5 if wet else -0.05)))
        wind = max(0.2, wind + rng.gauss(0, 0.25))
        wdir = (wdir + rng.gauss(0, 6)) % 360
        rows.append([round(t, 3), round(air, 1), round(track, 1), round(hum, 1), 1012.4, 1 if wet else 0,
                     round(wind, 1), round(wdir)])
        t += 60.0
    return rows


def make_drivers(seed: int = 7) -> list[dict]:
    """The fictional field. Same seed -> same car pace across every session."""
    rng = random.Random(seed)
    drivers = []
    for team, color, pair in TEAMS:
        car_pace = rng.uniform(0.0, 1.4)
        for code, name, num in pair:
            drivers.append({"num": num, "code": code, "name": name, "team": team, "color": color,
                            "pace": car_pace + rng.uniform(-0.15, 0.25)})
    return drivers


def simulate(seed: int = 7, grid_codes: list[str] | None = None, t0: str = "2026-03-08T13:00:00+00:00") -> dict:
    """The race. grid_codes = starting order (e.g. from the simulated qualifying)."""
    drivers = make_drivers(seed)
    rng = random.Random(seed + 1000)
    track = Track()
    by_num = {d["num"]: d for d in drivers}
    by_code = {d["code"]: d for d in drivers}
    if grid_codes:
        grid = [by_code[c] for c in grid_codes if c in by_code]
        grid += [d for d in drivers if d not in grid]
    else:
        grid = sorted(drivers, key=lambda d: d["pace"] + rng.gauss(0, 0.2))
    for d in drivers:
        d["start_compound"] = rng.choice(["SOFT", "MEDIUM", "MEDIUM"])
        d["pit_lap"] = rng.randint(12, 19)
        d["end_compound"] = "HARD" if d["start_compound"] == "SOFT" else rng.choice(["HARD", "MEDIUM"])

    positions, intervals, laps, pits = [], [], [], []
    rc = [[0.0, "Other", None, None, None, "PIT EXIT OPEN", None],
          [START_T, "Flag", "GREEN", "Track", None, "GREEN LIGHT - RACE START", 1]]
    # Per-car lap plan for the track map: (lap, start, end_or_None, grid_offset, pause_or_None, stop_f_or_None)
    plan: dict[int, list[tuple]] = {d["num"]: [] for d in drivers}

    cum = {d["num"]: START_T + i * GRID_SLOT_S for i, d in enumerate(grid)}
    grid_off = {d["num"]: -i * 0.004 for i, d in enumerate(grid)}
    order = [d["num"] for d in grid]
    retired: set[int] = set()
    rain_window = None
    for pos, num in enumerate(order, start=1):
        positions.append([0.0, num, pos])

    def lap_time(d: dict, lap: int) -> float:
        on_second = lap > d["pit_lap"]
        compound = d["end_compound"] if on_second else d["start_compound"]
        age = (lap - d["pit_lap"]) if on_second else lap
        off, wear = COMPOUNDS[compound]
        t = BASE_LAP + d["pace"] + off + wear * age - FUEL_GAIN * lap + rng.gauss(0, 0.18)
        if lap == 1:
            t += 4.0
        if lap == YELLOW_LAP:
            t += 0.5
        if VSC_LAPS[0] <= lap <= VSC_LAPS[1]:
            t *= VSC_FACTOR
        return t

    for lap in range(1, TOTAL_LAPS + 1):
        sc = SC_LAPS[0] <= lap <= SC_LAPS[1]
        start = dict(cum)
        running = [n for n in order if n not in retired]
        lead_start = start[running[0]]
        natural = {n: lap_time(by_num[n], lap) for n in running}

        for num in running:
            d = by_num[num]
            t = natural[num]
            if lap == d["pit_lap"]:
                stop = round(rng.gauss(2.4, 0.3) + (1.5 if rng.random() < 0.1 else 0), 2)
                t += (PIT_LOSS_SC if sc else PIT_LOSS) + stop
                # Like OpenF1's pit_duration: time from pit entry to pit exit (includes the stop).
                pits.append([round(cum[num] + t - 18.0, 3), num, lap, round(17.5 + stop + rng.uniform(-0.4, 0.4), 3)])
            if sc:
                t = max(t, SC_LAP_TIME)
            cum[num] += t

        if sc:  # the field bunches up behind the safety car
            ordered = sorted(running, key=lambda n: cum[n])
            for i, num in enumerate(ordered):
                cum[num] = max(cum[num], cum[ordered[0]] + i * SC_GAP)

        pauses: dict[int, tuple] = {}
        if lap == CRASH_LAP:
            crasher = by_code[CRASH_CODE]["num"]
            crash_t = start[crasher] + CRASH_AT * natural[crasher]
            red_t = crash_t + 12
            rain_window = (crash_t - 240, red_t + RED_STOP_S - 120)  # a shower caught HOL out
            restart_t = red_t + RED_STOP_S
            retired.add(crasher)
            survivors = [n for n in running if n != crasher]
            for i, num in enumerate(survivors):  # everyone parks in the pit lane, then restarts in order
                arrive = max(start[num] + 0.97 * natural[num] * 1.1, red_t + 15)
                leave = restart_t - 20 + i * RESTART_GAP * 0.5
                cum[num] = restart_t + i * RESTART_GAP
                pauses[num] = (0.985 - i * 0.004, arrive, leave)  # queued nose-to-tail in the pit lane
            plan[crasher].append((lap, start[crasher], None, 0.0, None, (CRASH_AT, crash_t)))
            laps.append([round(start[crasher], 3), crasher, lap, None, False])
            # The stopped car drops to last place.
            old_pos = order.index(crasher) + 1
            for num in order[old_pos:]:
                positions.append([round(crash_t, 3), num, order.index(num)])
            positions.append([round(crash_t, 3), crasher, len(order)])
            order = [n for n in order if n != crasher] + [crasher]
            car = by_num[crasher]
            rc += [
                [round(crash_t + 3, 3), "Other", None, None, None, f"CAR {crasher} ({car['code']}) STOPPED AT TURN 11", lap],
                [round(red_t, 3), "Flag", "RED", "Track", None, "RED FLAG", lap],
                [round(red_t + 60, 3), "Other", None, None, None, "RACE WILL RESUME AT A STANDING START", lap],
                [round(restart_t - 30, 3), "Flag", "GREEN", "Track", None, "RESUMPTION - GREEN LIGHT - PIT EXIT OPEN", lap + 1],
            ]

        for num in running:
            if num in retired:
                continue
            pit_out = lap == by_num[num]["pit_lap"] + 1
            laps.append([round(start[num], 3), num, lap, round(cum[num] - start[num], 3), pit_out])
            plan[num].append((lap, start[num], cum[num], grid_off[num] if lap == 1 else 0.0, pauses.get(num), None))

        # Timing after the lap: classification of running cars, then retired ones.
        live = [n for n in order if n not in retired]
        new_order = sorted(live, key=lambda n: cum[n]) + [n for n in order if n in retired]
        leader_t = cum[new_order[0]]
        for pos, num in enumerate(new_order, start=1):
            if num in retired:
                continue
            prev = new_order[pos - 2] if pos > 1 else None
            intervals.append([round(cum[num], 3), num, round(cum[num] - leader_t, 3) if prev else 0.0,
                              round(cum[num] - cum[prev], 3) if prev else 0.0])
            if lap == 1 or order.index(num) + 1 != pos:
                positions.append([round(cum[num], 3), num, pos])
        order = new_order
        lead_end = round(leader_t, 3)

        if lap == YELLOW_LAP:
            rc += [[lead_end - 50, "Flag", "YELLOW", "Sector", 2, "YELLOW IN TRACK SECTOR 2", lap],
                   [lead_end - 25, "Flag", "CLEAR", "Sector", 2, "CLEAR IN TRACK SECTOR 2", lap]]
        if lap == VSC_LAPS[0]:
            rc += [[round(lead_start + 8, 3), "Other", None, None, None, "DEBRIS AT TURN 3", lap],
                   [round(lead_start + 15, 3), "SafetyCar", None, None, None, "VIRTUAL SAFETY CAR DEPLOYED", lap]]
        if lap == VSC_LAPS[1]:
            rc += [[lead_end - 12, "SafetyCar", None, None, None, "VIRTUAL SAFETY CAR ENDING", lap],
                   [lead_end, "Flag", "GREEN", "Track", None, "TRACK CLEAR", lap + 1]]
        if lap == SC_LAPS[0] - 1:
            a, b = by_code["DUM"], by_code["PAL"]
            rc += [[lead_end - 40, "Other", None, None, None,
                    f"INCIDENT INVOLVING CARS {a['num']} ({a['code']}) AND {b['num']} ({b['code']}) NOTED - CAUSING A COLLISION", lap],
                   [lead_end - 30, "Flag", "DOUBLE YELLOW", "Sector", 3, "DOUBLE YELLOW IN TRACK SECTOR 3", lap],
                   [lead_end - 5, "SafetyCar", None, None, None, "SAFETY CAR DEPLOYED", lap + 1]]
        if lap == SC_LAPS[1]:
            rc += [[lead_end - 60, "SafetyCar", None, None, None, "SAFETY CAR IN THIS LAP", lap],
                   [lead_end, "Flag", "GREEN", "Track", None, "TRACK CLEAR", lap + 1]]
        if lap == 20:
            a = by_code["DUM"]
            rc.append([lead_end - 40, "Other", None, "Driver", None,
                       f"FIA STEWARDS: 5 SECOND TIME PENALTY FOR CAR {a['num']} ({a['code']}) - CAUSING A COLLISION", lap])
        if lap == 26:
            car = by_num[order[7]]
            rc.append([lead_end - 30, "Other", None, "Driver", None,
                       f"CAR {car['num']} ({car['code']}) TIME 1:31.882 DELETED - TRACK LIMITS AT TURN 4", lap])
        if lap == TOTAL_LAPS:
            rc.append([lead_end, "Flag", "CHEQUERED", "Track", None, "CHEQUERED FLAG", lap])

    stints = []
    for d in drivers:
        last = CRASH_LAP if d["code"] == CRASH_CODE else TOTAL_LAPS
        stints.append([d["num"], 1, d["start_compound"], 1, min(d["pit_lap"], last), 0])
        if d["pit_lap"] < last:
            stints.append([d["num"], 2, d["end_compound"], d["pit_lap"] + 1, last, 0])

    finish_t = max(c for n, c in cum.items() if n not in retired)
    duration = round(finish_t + 150, 3)
    locations = _sample_locations(track, plan, grid_off, duration)

    all_t = [r[0] for coll in (positions, intervals, laps, pits, rc) for r in coll]
    return {
        "version": 1,
        "source": "demo",
        "session": {"key": 3, "name": "Race", "type": "Race", "year": 2026, "country": "Demo",
                    "location": "Simulated Circuit", "circuit": "Demo GP (simulated)", "total_laps": TOTAL_LAPS,
                    "meeting_key": 1, "date_start": t0},
        "t0": t0,
        "duration": max(duration, max(all_t)),
        "drivers": sorted([{k: d[k] for k in ("num", "code", "name", "team", "color")} for d in drivers],
                          key=lambda d: d["num"]),
        "positions": sorted(positions),
        "intervals": sorted(intervals),
        "laps": sorted(laps, key=lambda l: (l[0], l[1])),
        "stints": sorted(stints),
        "pits": sorted(pits),
        "race_control": sorted(rc, key=lambda r: r[0]),
        "locations": locations,
        "weather": demo_weather(duration, seed, rain=rain_window),
        "track": {"outline": [list(track.at(i / 400)) for i in range(400)], "sectors": [124, 264], "source_lap": None},
    }


def _fraction(entry: tuple, t: float) -> float:
    """How far round the lap (0..1) a car is at time t, for one planned lap."""
    _, start, end, g, pause, stop = entry
    if stop is not None:  # crashed: drive to the stop point, then stay there
        stop_f, stop_t = stop
        return stop_f * min(1.0, (t - start) / max(1e-6, stop_t - start))
    if pause is not None:  # red flag: drive to the pit lane, wait, then go to the line
        pf, arrive, leave = pause
        if t <= arrive:
            return pf * (t - start) / max(1e-6, arrive - start)
        if t <= leave:
            return pf
        return pf + (1 - pf) * min(1.0, (t - leave) / max(1e-6, end - leave))
    return g + (1 - g) * (t - start) / max(1e-6, end - start)


def _sample_locations(track: Track, plan: dict[int, list[tuple]], grid_off: dict[int, float],
                      duration: float, garage: dict[int, float] | None = None) -> list[list]:
    """Car positions every LOC_STEP_S. Race (garage=None): grid -> laps -> slow-down lap.
    Practice/qualifying (garage given): parked in the pit lane whenever not on a lap."""
    out = []
    steps = int(duration / LOC_STEP_S) + 1
    for num, entries in plan.items():
        starts = [e[1] for e in entries]
        for k in range(steps):
            t = k * LOC_STEP_S
            i = bisect.bisect_right(starts, t) - 1
            if i < 0:
                f = garage[num] if garage else grid_off[num]
            else:
                e = entries[i]
                if e[2] is not None and t > e[2]:
                    if garage:
                        f = garage[num]
                    else:  # chequered flag, slow-down lap, then stop
                        f = min(0.98, (t - e[2]) / 200)
                else:
                    f = _fraction(e, t)
            x, y = track.at(f)
            out.append([round(t, 2), num, x, y])
    return sorted(out)


def write_demo_bundle(path: Path = config.DEMO_BUNDLE_PATH, seed: int = 7) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(simulate(seed), separators=(",", ":")), encoding="utf-8")
    return path


if __name__ == "__main__":
    p = write_demo_bundle()
    print(f"wrote {p} ({p.stat().st_size / 1024:.0f} KB)")
