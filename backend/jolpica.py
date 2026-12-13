"""Championship standings from Jolpica-F1 (the Ergast-compatible successor).

For any OpenF1 session this works out:
  * which championship round it belongs to,
  * the standings *before* that session (previous round, plus this weekend's
    sprint if it already happened),
  * how many races and sprints are still to come after it,
so the browser can project live points and the title fight.
"""
from __future__ import annotations

import logging
import time
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Optional

from . import config
from .bundler import parse_ts
from .cache import Store
from .openf1_client import OpenF1Error, RateLimiter, _default_fetch

log = logging.getLogger("pitwall.jolpica")

BASE_URL = "https://api.jolpi.ca/ergast/f1"
RACE_POINTS = [25, 18, 15, 12, 10, 8, 6, 4, 2, 1]
SPRINT_POINTS = [8, 7, 6, 5, 4, 3, 2, 1]


def _dt(obj: Optional[dict]) -> Optional[datetime]:
    """Ergast date + optional UTC time -> aware datetime."""
    if not obj or not obj.get("date"):
        return None
    time = (obj.get("time") or "12:00:00Z").replace("Z", "+00:00")
    return parse_ts(f"{obj['date']}T{time}")


class JolpicaClient:
    def __init__(self, store: Store, base_url: str = BASE_URL,
                 fetch: Optional[Callable[[str, float, dict], Any]] = None,
                 limiter: Optional[RateLimiter] = None):
        self.store = store
        self.base_url = base_url.rstrip("/")
        self._fetch = fetch or _default_fetch
        self.limiter = limiter or RateLimiter(0.5)
        self.max_age: float = 3600  # seconds; lowered for an explicit refresh

    def get(self, path: str, max_age_s: Optional[float] = 3600, offset: int = 0) -> dict:
        url = f"{self.base_url}/{path.strip('/')}.json?limit=100" + (f"&offset={offset}" if offset else "")
        cached = self.store.get_http(url, max_age_s)
        if cached is not None:
            return cached[0]
        data, last_exc = None, None
        for attempt in range(3):  # Jolpica is volunteer-run and occasionally slow: retry
            self.limiter.wait()
            try:
                data = self._fetch(url, max(config.HTTP_TIMEOUT_S, 45), {})
                break
            except Exception as exc:  # noqa: BLE001 - surfaced to the UI as a message
                last_exc = exc
                time.sleep(2 * (attempt + 1))
        if data is None:
            raise OpenF1Error(f"Jolpica {url}: {last_exc}") from last_exc
        self.store.put_http(url, [data])  # cache stores lists
        return data

    # ---- raw endpoints ------------------------------------------------------
    def schedule(self, year: int) -> list[dict]:
        return self.get(f"{year}/races", self.max_age)["MRData"]["RaceTable"]["Races"]

    def driver_standings(self, year: int, round_: int) -> list[dict]:
        lists = self.get(f"{year}/{round_}/driverStandings", self.max_age)["MRData"]["StandingsTable"]["StandingsLists"]
        return lists[0]["DriverStandings"] if lists else []

    def constructor_standings(self, year: int, round_: int) -> list[dict]:
        lists = self.get(f"{year}/{round_}/constructorStandings", self.max_age)["MRData"]["StandingsTable"]["StandingsLists"]
        return lists[0]["ConstructorStandings"] if lists else []

    def sprint_results(self, year: int, round_: int) -> list[dict]:
        races = self.get(f"{year}/{round_}/sprint", self.max_age)["MRData"]["RaceTable"]["Races"]
        return races[0].get("SprintResults", []) if races else []

    # ---- the useful bit -----------------------------------------------------
    def championship_for(self, session: dict, max_age_s: float = 3600) -> dict:
        """max_age_s: how old cached Jolpica answers may be (small = fresh from the API)."""
        self.max_age = max_age_s
        start = parse_ts(session.get("date_start"))
        year = int(session.get("year") or (start.year if start else 0))
        if not start or not year:
            raise OpenF1Error("session has no start date")
        races = self.schedule(year)
        if not races:
            raise OpenF1Error(f"no {year} schedule on Jolpica yet")

        # The round is the first race on or after this session (same weekend).
        def race_dt(r):
            return _dt(r) or datetime.max.replace(tzinfo=timezone.utc)
        upcoming = [r for r in races if race_dt(r) >= start - timedelta(hours=6)]
        current = min(upcoming, key=race_dt) if upcoming else races[-1]
        rnd = int(current["round"])
        if race_dt(current) - start > timedelta(days=5):
            log.warning("session %s is far from round %s; standings may be off", session.get("session_key"), rnd)

        drivers = self.driver_standings(year, rnd - 1) if rnd > 1 else []
        constructors = self.constructor_standings(year, rnd - 1) if rnd > 1 else []
        out_drivers = {
            d["Driver"]["driverId"]: {
                "id": d["Driver"]["driverId"],
                "code": d["Driver"].get("code"),
                "number": int(d["Driver"]["permanentNumber"]) if d["Driver"].get("permanentNumber") else None,
                "name": f"{d['Driver'].get('givenName', '')} {d['Driver'].get('familyName', '')}".strip(),
                "constructor_id": (d.get("Constructors") or [{}])[-1].get("constructorId"),
                "constructor": (d.get("Constructors") or [{}])[-1].get("name"),
                "points": float(d.get("points", 0)),
                "wins": int(d.get("wins", 0)),
            }
            for d in drivers
        }
        out_cons = {
            c["Constructor"]["constructorId"]: {
                "id": c["Constructor"]["constructorId"], "name": c["Constructor"]["name"],
                "points": float(c.get("points", 0)), "wins": int(c.get("wins", 0)),
            }
            for c in constructors
        }

        # This weekend's sprint already happened? Fold its points in.
        sprint_dt = _dt(current.get("Sprint"))
        sprint_counted = False
        if sprint_dt and sprint_dt + timedelta(hours=1) < start:
            for res in self.sprint_results(year, rnd):
                pts = float(res.get("points", 0))
                drv, con = res["Driver"], res["Constructor"]
                d = out_drivers.setdefault(drv["driverId"], {
                    "id": drv["driverId"], "code": drv.get("code"),
                    "number": int(drv["permanentNumber"]) if drv.get("permanentNumber") else None,
                    "name": f"{drv.get('givenName', '')} {drv.get('familyName', '')}".strip(),
                    "constructor_id": con["constructorId"], "constructor": con["name"], "points": 0.0, "wins": 0})
                d["points"] += pts
                c = out_cons.setdefault(con["constructorId"], {"id": con["constructorId"], "name": con["name"],
                                                               "points": 0.0, "wins": 0})
                c["points"] += pts
            sprint_counted = True

        # What's left after this session?
        after = start + timedelta(hours=1)
        remaining_races = sum(1 for r in races if race_dt(r) > after)
        remaining_sprints = sum(1 for r in races if _dt(r.get("Sprint")) and _dt(r.get("Sprint")) > after)

        def ranked(rows):
            rows = sorted(rows, key=lambda r: (-r["points"], -r["wins"]))
            for i, r in enumerate(rows, start=1):
                r["position"] = i
            return rows

        return {
            "year": year,
            "round": rnd,
            "rounds_total": len(races),
            "race_name": current.get("raceName"),
            "sprint_included": sprint_counted,
            "drivers": ranked(list(out_drivers.values())),
            "constructors": ranked(list(out_cons.values())),
            "remaining": {"races": remaining_races, "sprints": remaining_sprints},
            "points": {"race": RACE_POINTS, "sprint": SPRINT_POINTS},
            "source": "jolpica",
            "fetched_at": datetime.now(timezone.utc).isoformat(),
        }


# ------------------------------------------------------------------ season ----
def _driver_info(row: dict) -> dict:
    d, c = row["Driver"], row.get("Constructor") or (row.get("Constructors") or [{}])[-1]
    return {
        "id": d["driverId"], "code": d.get("code") or d["driverId"][:3].upper(),
        "name": f"{d.get('givenName', '')} {d.get('familyName', '')}".strip(),
        "number": int(d["permanentNumber"]) if d.get("permanentNumber") else None,
        "constructor_id": c.get("constructorId"), "constructor": c.get("name"),
    }


def _int(v):
    try:
        return int(v)
    except (TypeError, ValueError):
        return None


def _season_from(races: list[dict], results: list[dict], sprints: list[dict],
                 year: int, now: datetime) -> dict:
    """Pure function: schedule + race/sprint results -> season summary."""
    res_by = {int(r["round"]): r.get("Results", []) for r in results}
    spr_by = {int(r["round"]): r.get("SprintResults", []) for r in sprints}
    info: dict[str, dict] = {}
    cons_name: dict[str, str] = {}
    cum_d: dict[str, float] = defaultdict(float)
    cum_c: dict[str, float] = defaultdict(float)
    wins_d: dict[str, int] = defaultdict(int)
    wins_c: dict[str, int] = defaultdict(int)
    snaps_d, snaps_c, done, rounds = [], [], [], []
    stats: dict[str, dict] = defaultdict(lambda: {"podiums": 0, "best": None, "dnfs": 0, "form": [], "starts": 0, "results": []})
    cstats: dict[str, dict] = defaultdict(lambda: {"podiums": 0, "best": None, "dnfs": 0})
    lineup: dict[str, list] = {}

    def finished(row) -> bool:
        st = (row.get("status") or "Finished").lower()
        return st.startswith("finished") or st.startswith("+") or "lap" in st

    def brief(row):
        i = _driver_info(row)
        return {"code": i["code"], "name": i["name"], "constructor": i["constructor"], "constructor_id": i["constructor_id"]}

    for race in sorted(races, key=lambda r: int(r["round"])):
        rnd = int(race["round"])
        sprint_rows, race_rows = spr_by.get(rnd, []), res_by.get(rnd, [])
        for rows in (sprint_rows, race_rows):
            for row in rows:
                i = _driver_info(row)
                info[i["id"]] = i
                cons_name[i["constructor_id"]] = i["constructor"]
                pts = float(row.get("points", 0) or 0)
                cum_d[i["id"]] += pts
                cum_c[i["constructor_id"]] += pts
        ordered = sorted(race_rows, key=lambda r: int(r.get("position", 99)))
        if race_rows:
            round_lineup: dict[str, list] = {}
            for row in ordered:
                i = _driver_info(row)
                pos = int(row.get("position", 99))
                ok = finished(row)
                s = stats[i["id"]]
                s["starts"] += 1
                entry = {"round": rnd, "pos": pos if ok else None, "grid": _int(row.get("grid")),
                         "points": float(row.get("points", 0) or 0), "status": None if ok else (row.get("status") or "DNF")}
                s["results"].append(entry)
                s["form"] = [{"round": e["round"], "pos": e["pos"]} for e in s["results"][-5:]]
                cs = cstats[i["constructor_id"]]
                if ok and pos <= 3:
                    s["podiums"] += 1
                    cs["podiums"] += 1
                if ok:
                    s["best"] = pos if s["best"] is None else min(s["best"], pos)
                    cs["best"] = pos if cs["best"] is None else min(cs["best"], pos)
                else:
                    s["dnfs"] += 1
                    cs["dnfs"] += 1
                round_lineup.setdefault(i["constructor_id"], []).append(i["code"])
            lineup.update(round_lineup)  # most recent race line-up per team
            done.append(rnd)
            snaps_d.append(dict(cum_d))
            snaps_c.append(dict(cum_c))
            w = _driver_info(ordered[0])
            wins_d[w["id"]] += 1
            wins_c[w["constructor_id"]] += 1
        rdt = _dt(race)
        rounds.append({
            "round": rnd, "name": race.get("raceName"),
            "circuit": race.get("Circuit", {}).get("circuitName"),
            "locality": race.get("Circuit", {}).get("Location", {}).get("locality"),
            "country": race.get("Circuit", {}).get("Location", {}).get("country"),
            "date": rdt.isoformat() if rdt else None,
            "sprint": "Sprint" in race,
            "status": "done" if race_rows else "upcoming",
            "winner": brief(ordered[0]) if ordered else None,
            "podium": [brief(r)["code"] for r in ordered[:3]],
            "sprint_winner": brief(sorted(sprint_rows, key=lambda r: int(r.get("position", 99)))[0]) if sprint_rows else None,
        })

    nxt = next((r for r in rounds if r["status"] != "done"), None)
    if nxt:
        nxt["status"] = "next"

    def ranked(rows, key="points"):
        rows.sort(key=lambda r: (-r[key], -r["wins"]))
        for i, r in enumerate(rows, start=1):
            r["position"] = i
        return rows

    drivers = ranked([{**info[k], "points": v, "wins": wins_d[k], **{x: stats[k][x] for x in ("podiums", "best", "dnfs", "form", "starts", "results")}}
                      for k, v in cum_d.items()])
    constructors = ranked([{"id": k, "name": cons_name.get(k, k), "points": v, "wins": wins_c[k],
                            "lineup": lineup.get(k, []), **cstats[k]} for k, v in cum_c.items()])
    remaining_races = sum(1 for r in rounds if r["status"] != "done")
    remaining_sprints = sum(1 for r in rounds if r["status"] != "done" and r["sprint"]
                            and not spr_by.get(r["round"]))
    return {
        "year": year, "rounds": rounds, "done": done, "next_round": nxt["round"] if nxt else None,
        "drivers": drivers, "constructors": constructors,
        "progression": {
            "rounds": done,
            "drivers": {info[k]["code"]: [snap.get(k, 0.0) for snap in snaps_d] for k in cum_d},
            "constructors": {k: [snap.get(k, 0.0) for snap in snaps_c] for k in cum_c},
        },
        "remaining": {"races": remaining_races, "sprints": remaining_sprints},
        "points": {"race": RACE_POINTS, "sprint": SPRINT_POINTS},
        "source": "jolpica", "fetched_at": now.isoformat(),
    }


def _paged(client: "JolpicaClient", path: str, key: str) -> list[dict]:
    """Ergast pages at 100 result rows; one race can span two pages. Merge them."""
    races: dict[str, dict] = {}
    offset = 0
    while True:
        data = client.get(path, client.max_age, offset)["MRData"]
        for r in data["RaceTable"]["Races"]:
            merged = races.setdefault(r["round"], {**{k: v for k, v in r.items() if k != key}, key: []})
            merged[key].extend(r.get(key, []))
        offset += int(data.get("limit", 100))
        if offset >= int(data.get("total", 0)):
            break
    return list(races.values())


def season_summary(client: "JolpicaClient", year: int, max_age_s: float = 3600,
                   now: Optional[datetime] = None) -> dict:
    client.max_age = max_age_s
    races = client.schedule(year)
    if not races:
        raise OpenF1Error(f"no {year} calendar on Jolpica yet")
    results = _paged(client, f"{year}/results", "Results")
    try:
        sprints = _paged(client, f"{year}/sprint", "SprintResults")
    except OpenF1Error:
        sprints = []
    return _season_from(races, results, sprints, year, now or datetime.now(timezone.utc))
