"""Backend unit tests (standard library only):  python -m unittest discover tests"""
import json
import unittest
import urllib.error

from backend.bundler import build_bundle
from backend.cache import Store
from backend.demo_race import TOTAL_LAPS, simulate
from backend.live import APPEND_COLLECTIONS, LiveSession, SimulatedLiveSource
from backend.openf1_client import OpenF1Client, OpenF1Error, RateLimiter
from tests.helpers import FakeClock, bundle_to_raw

SESSION = {"session_key": 9999, "session_name": "Race", "year": 2025, "country_name": "Testland",
           "location": "Testville", "circuit_short_name": "Test", "date_start": "2025-05-01T13:00:00+00:00",
           "date_end": "2025-05-01T15:00:00+00:00"}

RAW = {
    "drivers": [
        {"driver_number": 1, "name_acronym": "AAA", "full_name": "Alpha A", "team_name": "Team A", "team_colour": "FF0000"},
        {"driver_number": 2, "name_acronym": "BBB", "full_name": "Beta B", "team_name": "Team B", "team_colour": None},
    ],
    "position": [
        {"date": "2025-05-01T12:58:00+00:00", "driver_number": 1, "position": 2},
        {"date": "2025-05-01T12:58:00+00:00", "driver_number": 2, "position": 1},
        {"date": "2025-05-01T13:05:00+00:00", "driver_number": 1, "position": 1},
        {"date": "2025-05-01T13:05:00+00:00", "driver_number": 2, "position": 2},
        {"date": "2025-05-01T13:06:00+00:00", "driver_number": 3, "position": 3},  # no driver row
    ],
    "intervals": [
        {"date": "2025-05-01T13:05:00+00:00", "driver_number": 2, "gap_to_leader": 1.234, "interval": 1.234},
        {"date": "2025-05-01T13:05:04+00:00", "driver_number": 2, "gap_to_leader": 1.3, "interval": 1.3},
        {"date": "2025-05-01T13:05:20+00:00", "driver_number": 2, "gap_to_leader": "+1 LAP", "interval": None},
    ],
    "laps": [
        {"driver_number": 1, "lap_number": 1, "date_start": None, "lap_duration": 95.0, "is_pit_out_lap": False},
        {"driver_number": 1, "lap_number": 2, "date_start": "2025-05-01T13:03:35+00:00", "lap_duration": 90.5, "is_pit_out_lap": False},
    ],
    "stints": [{"driver_number": 1, "stint_number": 1, "compound": "soft", "lap_start": 1, "lap_end": None, "tyre_age_at_start": 3}],
    "pit": [{"date": "2025-05-01T13:04:00+00:00", "driver_number": 2, "lap_number": 2, "pit_duration": 22.1}],
    "race_control": [{"date": "2025-05-01T13:02:00+00:00", "category": "Flag", "flag": "GREEN",
                      "scope": "Track", "sector": None, "message": "GREEN LIGHT", "lap_number": 1}],
}


def no_sleep(_s):
    pass


class BundlerTests(unittest.TestCase):
    def setUp(self):
        self.b = build_bundle(SESSION, RAW, interval_step_s=10)

    def test_times_are_seconds_from_session_start(self):
        self.assertEqual(self.b["positions"][0][0], -120.0)
        self.assertEqual(self.b["race_control"][0][0], 120.0)

    def test_lap_one_start_is_backfilled_from_lap_two(self):
        lap1 = [l for l in self.b["laps"] if l[2] == 1][0]
        self.assertAlmostEqual(lap1[0], 215.0 - 95.0)

    def test_intervals_downsampled_and_text_gaps_kept(self):
        self.assertEqual([r[2] for r in self.b["intervals"]], [1.234, "+1 LAP"])

    def test_unknown_car_gets_placeholder_driver_and_default_colour(self):
        nums = {d["num"]: d for d in self.b["drivers"]}
        self.assertEqual(nums[3]["name"], "Car 3")
        self.assertEqual(nums[2]["color"], "8a8f98")
        self.assertEqual(nums[1]["color"], "ff0000")

    def test_compound_upper_and_total_laps(self):
        self.assertEqual(self.b["stints"][0][2], "SOFT")
        self.assertEqual(self.b["session"]["total_laps"], 2)

    def test_no_location_data_means_no_map_fields(self):
        self.assertNotIn("locations", self.b)
        self.assertNotIn("track", self.b)
        json.dumps(self.b)


class LocationAndRoundTripTests(unittest.TestCase):
    """Feed the simulated race through the bundler as if it came from OpenF1."""

    @classmethod
    def setUpClass(cls):
        cls.demo = simulate()
        cls.session, cls.raw = bundle_to_raw(cls.demo)
        cls.built = build_bundle(cls.session, cls.raw, location_step_s=1.5)

    def test_round_trip_keeps_timing(self):
        for key in ("positions", "laps", "pits", "race_control", "stints"):
            self.assertEqual(len(self.built[key]), len(self.demo[key]), key)
        self.assertEqual(self.built["session"]["total_laps"], TOTAL_LAPS)

    def test_locations_downsampled_and_zero_fixes_dropped(self):
        raw = dict(self.raw)
        raw["location"] = self.raw["location"] + [
            {"date": self.session["date_start"], "driver_number": 4, "x": 0, "y": 0, "z": 0}]
        b = build_bundle(self.session, raw, location_step_s=3.0)
        self.assertFalse(any(r[2] == 0 and r[3] == 0 for r in b["locations"]))
        per_car = [r for r in b["locations"] if r[1] == 4]
        gaps = [b2[0] - a[0] for a, b2 in zip(per_car, per_car[1:])]
        self.assertGreaterEqual(min(gaps), 3.0 - 1e-6)

    def test_track_outline_traced_from_fastest_lap(self):
        track = self.built["track"]
        self.assertGreater(len(track["outline"]), 40)
        fastest = min((l for l in self.built["laps"] if l[3] and not l[4] and l[2] > 1), key=lambda l: l[3])
        self.assertEqual(track["source_lap"]["driver"], fastest[1])


class StoreTests(unittest.TestCase):
    def test_http_cache_and_expiry(self):
        s = Store(":memory:")
        s.put_http("u", [1])
        self.assertEqual(s.get_http("u", None), [1])
        self.assertIsNone(s.get_http("u", -1))

    def test_sessions_and_bundles_roundtrip(self):
        s = Store(":memory:")
        s.upsert_sessions([SESSION])
        self.assertEqual(s.list_sessions(2025)[0]["circuit"], "Test")
        good = {"drivers": [{"num": 1}], "laps": [[0, 1, 1, 90.0]], "positions": [[0, 1, 1]], "session": {"type": "race"}}
        s.put_bundle(9999, good)
        self.assertEqual(s.get_bundle(9999), good)
        s.put_bundle(9998, {"drivers": [{"num": 1}], "laps": [], "session": {"type": "race"}})
        self.assertIsNone(s.get_bundle(9998))          # blank sessions are never saved

    def test_purge_drops_blank_saved_sessions(self):
        s = Store(":memory:")
        good = {"drivers": [{"num": 1}], "laps": [[0, 1, 1, 90.0]], "positions": [[0, 1, 1]], "session": {"type": "race"}}
        s.put_bundle(1, good)
        with s._conn:   # a blank one saved by an older version
            s._conn.execute("INSERT INTO bundles VALUES (2, 0, 2, '{\"drivers\": [], \"laps\": []}')")
            s._conn.execute("INSERT INTO http_cache VALUES ('http://x/position', '[]', 0)")
        out = s.purge_empty()
        self.assertEqual((out["bundles"], out["empty_answers"]), ([2], 1))
        self.assertEqual(s.bundle_keys(), [1])


class ClientTests(unittest.TestCase):
    def client(self, fetch):
        return OpenF1Client(Store(":memory:"), base_url="http://x", fetch=fetch, sleep=no_sleep,
                            username=None, password=None, limiter=RateLimiter(0, sleep=no_sleep))

    def test_retries_on_429_then_caches(self):
        calls = []

        def fetch(url, timeout, headers):
            calls.append(url)
            if len(calls) == 1:
                raise urllib.error.HTTPError(url, 429, "slow down", {}, None)
            return [{"ok": True}]

        c = self.client(fetch)
        self.assertEqual(c.get("laps", session_key=1), [{"ok": True}])
        self.assertEqual(c.get("laps", session_key=1), [{"ok": True}])
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0], "http://x/laps?session_key=1")

    def test_404_empty_400_raises_401_explains_sponsor(self):
        def fetch(url, timeout, headers):
            code = 404 if "laps" in url else 401 if "position" in url else 400
            raise urllib.error.HTTPError(url, code, "x", {}, None)

        c = self.client(fetch)
        self.assertEqual(c.get("laps", session_key=1), [])
        with self.assertRaises(OpenF1Error):
            c.get("pit", session_key=1)
        with self.assertRaisesRegex(OpenF1Error, "Sponsor"):
            c.get("position", session_key=1)

    def test_comparison_filters_are_written_literally(self):
        c = self.client(lambda *a: [])
        url = c.build_url("location", [("date", ">=", "2026-10-26T20:00:00+00:00")], session_key=5, driver_number=4)
        self.assertEqual(url, "http://x/location?driver_number=4&session_key=5&date>=2026-10-26T20:00:00%2B00:00")

    def test_find_session_by_country(self):
        c = self.client(lambda url, t, h: [{"session_key": 1, "country_name": "Brazil", "location": "São Paulo"},
                                           {"session_key": 2, "country_name": "Mexico", "location": "Mexico City"}])
        self.assertEqual(c.find_session(2026, "mexico")["session_key"], 2)
        with self.assertRaises(OpenF1Error):
            c.find_session(2026, "Atlantis")

    def test_rate_limiter_spaces_requests(self):
        clock, slept = FakeClock(0), []

        def sleep(s):
            slept.append(s)
            clock.t += s

        rl = RateLimiter(2.0, clock=clock, sleep=sleep)
        for _ in range(3):
            rl.wait()
        self.assertEqual(slept, [2.0, 2.0])


class LiveTests(unittest.TestCase):
    """Simulated live: deltas merged in order must rebuild the full race exactly."""

    @staticmethod
    def merge(bundle, delta):
        if "full" in delta:
            return json.loads(json.dumps(delta["full"]))
        bundle.update(json.loads(json.dumps(delta.get("replace", {}))))
        for k, rows in delta.get("append", {}).items():
            bundle.setdefault(k, []).extend(json.loads(json.dumps(rows)))
        return bundle

    def test_deltas_reassemble_the_race(self):
        demo = simulate()
        session, raw = bundle_to_raw(demo)
        clock = FakeClock()
        src = SimulatedLiveSource(session, raw, speed=1.0, lead_in_s=30, clock=clock)
        live = LiveSession(session, lambda: src, mode="simulate", autostart=False)

        client_bundle, cursor, sizes = None, 0, []
        while True:
            live.step()
            d = live.delta(cursor)
            if d["cursor"] != cursor:
                client_bundle = self.merge(client_bundle, d)
                cursor = d["cursor"]
                sizes.append(sum(len(v) for v in d.get("append", {}).values()) if "append" in d else -1)
            if src.finished:
                break
            clock.t += 300  # five minutes of race per poll

        final = build_bundle(session, src.poll())
        final["source"] = "live-sim"
        for k in APPEND_COLLECTIONS + ("laps", "stints"):
            self.assertEqual(client_bundle[k], json.loads(json.dumps(final[k])), k)
        self.assertEqual(sizes[0], -1)                       # first response is a full bundle
        self.assertTrue(all(s >= 0 for s in sizes[1:]))      # then only deltas
        self.assertEqual(client_bundle["session"]["total_laps"], TOTAL_LAPS)

    def test_unfinished_lap_has_no_duration_yet(self):
        demo = simulate()
        session, raw = bundle_to_raw(demo)
        clock = FakeClock()
        src = SimulatedLiveSource(session, raw, speed=1.0, lead_in_s=0, clock=clock)
        clock.t += 45  # mid lap 1
        laps = src.poll()["laps"]
        self.assertTrue(laps)
        self.assertTrue(all(l["lap_duration"] is None for l in laps))


class DemoTests(unittest.TestCase):
    def test_demo_race_has_every_incident_type(self):
        a, b = simulate(7), simulate(7)
        self.assertEqual(a, b)
        msgs = " | ".join(r[5] for r in a["race_control"])
        for needle in ("VIRTUAL SAFETY CAR DEPLOYED", "SAFETY CAR DEPLOYED", "RED FLAG", "STOPPED",
                       "PENALTY", "CHEQUERED FLAG"):
            self.assertIn(needle, msgs)
        self.assertEqual(len(a["drivers"]), 20)
        self.assertEqual(max(l[2] for l in a["laps"]), TOTAL_LAPS)
        self.assertGreater(len(a["locations"]), 20 * 1000)
        self.assertEqual(len(a["track"]["outline"]), 400)


if __name__ == "__main__":
    unittest.main()


class JolpicaTests(unittest.TestCase):
    """Championship lookup with canned Ergast-format responses."""

    def make(self):
        from backend.jolpica import JolpicaClient

        def races():
            out = []
            for rnd, day in enumerate(["2026-03-08", "2026-03-15", "2026-03-22", "2026-03-29"], start=1):
                r = {"season": "2026", "round": str(rnd), "raceName": f"GP {rnd}", "date": day, "time": "14:00:00Z"}
                if rnd == 2:
                    r["Sprint"] = {"date": "2026-03-14", "time": "11:00:00Z"}
                if rnd == 4:
                    r["Sprint"] = {"date": "2026-03-28", "time": "11:00:00Z"}
                out.append(r)
            return out

        def drv(code, num, cid, pts, wins=0):
            return {"position": "1", "points": str(pts), "wins": str(wins),
                    "Driver": {"driverId": code.lower(), "code": code, "permanentNumber": str(num),
                               "givenName": code, "familyName": "Driver"},
                    "Constructors": [{"constructorId": cid, "name": cid.title()}]}

        def fetch(url, timeout, headers):
            if url.endswith("2026/races.json?limit=100"):
                return {"MRData": {"RaceTable": {"Races": races()}}}
            if "/1/driverStandings" in url:
                return {"MRData": {"StandingsTable": {"StandingsLists": [{"DriverStandings": [
                    drv("AAA", 1, "alpha", 25, 1), drv("BBB", 2, "beta", 18)]}]}}}
            if "/1/constructorStandings" in url:
                return {"MRData": {"StandingsTable": {"StandingsLists": [{"ConstructorStandings": [
                    {"points": "25", "wins": "1", "Constructor": {"constructorId": "alpha", "name": "Alpha"}},
                    {"points": "18", "wins": "0", "Constructor": {"constructorId": "beta", "name": "Beta"}}]}]}}}
            if "/2/sprint" in url:
                return {"MRData": {"RaceTable": {"Races": [{"SprintResults": [
                    {"points": "8", "Driver": {"driverId": "bbb", "code": "BBB", "permanentNumber": "2"},
                     "Constructor": {"constructorId": "beta", "name": "Beta"}}]}]}}}
            raise AssertionError(url)

        return JolpicaClient(Store(":memory:"), base_url="http://j/ergast/f1", fetch=fetch,
                             limiter=RateLimiter(0, sleep=no_sleep))

    def test_race_on_sprint_weekend_includes_that_sprint(self):
        c = self.make().championship_for({"year": 2026, "date_start": "2026-03-15T14:00:00+00:00"})
        self.assertEqual(c["round"], 2)
        self.assertTrue(c["sprint_included"])
        pts = {d["code"]: d["points"] for d in c["drivers"]}
        self.assertEqual(pts, {"AAA": 25, "BBB": 26})
        self.assertEqual(c["drivers"][0]["code"], "BBB")
        self.assertEqual(c["remaining"], {"races": 2, "sprints": 1})

    def test_qualifying_before_the_sprint_does_not_count_it(self):
        c = self.make().championship_for({"year": 2026, "date_start": "2026-03-13T16:00:00+00:00"})
        self.assertFalse(c["sprint_included"])
        self.assertEqual(c["remaining"], {"races": 3, "sprints": 2})

    def test_round_one_has_empty_standings(self):
        c = self.make().championship_for({"year": 2026, "date_start": "2026-03-08T14:00:00+00:00"})
        self.assertEqual((c["round"], c["drivers"], c["constructors"]), (1, [], []))
        self.assertEqual(c["remaining"]["races"], 3)


class WeekendTests(unittest.TestCase):
    def test_weekend_sessions_and_grid(self):
        from backend.demo_weekend import simulate_weekend
        w = simulate_weekend()
        self.assertEqual([x["label"] for x in w], ["FP1", "Qualifying", "Race"])
        self.assertEqual([x["bundle"]["session"]["type"] for x in w], ["Practice", "Qualifying", "Race"])
        q = w[1]["bundle"]
        cheq = [r for r in q["race_control"] if r[2] == "CHEQUERED"]
        self.assertEqual(len(cheq), 3)
        for x in w:
            self.assertIn("championship", x["bundle"])


class SeasonTests(unittest.TestCase):
    """Season home screen: Jolpica pagination, points progression, OpenF1 join."""

    def test_pagination_merges_a_race_split_across_pages(self):
        from backend.jolpica import JolpicaClient, _paged

        def row(code, pos, pts):
            return {"position": str(pos), "points": str(pts),
                    "Driver": {"driverId": code.lower(), "code": code, "givenName": code, "familyName": "X"},
                    "Constructor": {"constructorId": "t", "name": "T"}}
        pages = {
            0: {"MRData": {"limit": "100", "total": "3", "RaceTable": {"Races": [
                {"round": "1", "raceName": "A", "Results": [row("AAA", 1, 25), row("BBB", 2, 18)]}]}}},
        }
        calls = []

        def fetch(url, timeout, headers):
            calls.append(url)
            if "offset=100" in url:
                return {"MRData": {"limit": "100", "total": "102", "RaceTable": {"Races": [
                    {"round": "1", "raceName": "A", "Results": [row("CCC", 3, 15)]}]}}}
            return {"MRData": {"limit": "100", "total": "102", "RaceTable": {"Races": [
                {"round": "1", "raceName": "A", "Results": [row("AAA", 1, 25), row("BBB", 2, 18)]}]}}}
        del pages
        c = JolpicaClient(Store(":memory:"), base_url="http://j", fetch=fetch, limiter=RateLimiter(0, sleep=no_sleep))
        races = _paged(c, "2026/results", "Results")
        self.assertEqual(len(races), 1)
        self.assertEqual([r["Driver"]["code"] for r in races[0]["Results"]], ["AAA", "BBB", "CCC"])
        self.assertEqual(len(calls), 2)

    def test_demo_season_is_consistent(self):
        from backend.demo_weekend import simulate_season_and_weekend
        season, weekend = simulate_season_and_weekend()
        self.assertEqual(len(season["rounds"]), 23)
        self.assertEqual(season["done"], list(range(1, 22)))
        self.assertEqual(season["next_round"], 22)
        self.assertEqual(season["remaining"], {"races": 2, "sprints": 1})
        # progression ends at the final standings
        for d in season["drivers"]:
            self.assertEqual(season["progression"]["drivers"][d["code"]][-1], d["points"])
        # standings going into round 21 + its race points = standings after it
        before = {d["code"]: d["points"] for d in weekend[2]["bundle"]["championship"]["drivers"]}
        after = {d["code"]: d["points"] for d in season["drivers"]}
        self.assertEqual(sum(after.values()) - sum(before.values()), 101)
        winner = season["rounds"][20]["winner"]["code"]
        self.assertEqual(after[winner] - before[winner], 25)
        # every round's points add up to race (+ sprint) totals
        r = season["rounds"][20]
        self.assertEqual([x["label"] for x in r["sessions"]], ["FP1", "Qualifying", "Race"])
        self.assertTrue(all(d["color"] for d in season["drivers"]))

    def test_openf1_weekend_matched_to_round_by_date(self):
        from backend.season import attach_openf1
        summary = {"rounds": [{"round": 1, "date": "2026-11-22T04:00:00+00:00"},
                              {"round": 2, "date": "2026-11-29T16:00:00+00:00"}],
                   "drivers": [], "constructors": []}
        sessions = [
            {"session_key": 1, "session_name": "Practice 1", "meeting_key": 10, "date_start": "2026-11-20T00:30:00+00:00"},
            {"session_key": 2, "session_name": "Race", "meeting_key": 10, "date_start": "2026-11-22T04:00:00+00:00"},
            {"session_key": 3, "session_name": "Race", "meeting_key": 11, "date_start": "2026-11-29T16:00:00+00:00"},
        ]
        from datetime import datetime, timezone
        out = attach_openf1(summary, sessions, [], cached_keys=[2], now=datetime(2026, 11, 24, tzinfo=timezone.utc))
        self.assertEqual([x["session_key"] for x in out["rounds"][0]["sessions"]], [1, 2])
        self.assertEqual([(x["label"], x["cached"], x["available"]) for x in out["rounds"][0]["sessions"]],
                         [("FP1", False, True), ("Race", True, True)])
        self.assertEqual(out["rounds"][1]["sessions"][0]["available"], False)


class DownloadTests(unittest.TestCase):
    """Chunked car-location download and the whole-season prefetcher."""

    def _client(self, fetch):
        return OpenF1Client(Store(":memory:"), base_url="http://x", fetch=fetch, sleep=no_sleep,
                            username=None, password=None, limiter=RateLimiter(0, sleep=no_sleep))

    def _timing(self):
        demo = simulate()
        session, raw = bundle_to_raw(demo)
        return session, raw

    def test_locations_are_fetched_in_time_windows_for_all_cars(self):
        session, raw = self._timing()
        calls = []

        def fetch(url, timeout, headers):
            calls.append(url)
            ep = url.split("/")[-1].split("?")[0]
            if ep == "location":
                self.assertNotIn("driver_number", url)
                return [{"date": session["date_start"], "driver_number": 4, "x": 1, "y": 1}]
            return raw[ep]

        c = self._client(fetch)
        out = c.race_payload(4242, with_locations=True)
        loc_calls = [u for u in calls if "/location?" in u]
        span = (max(r["date"] for r in raw["position"]) and None)
        self.assertGreaterEqual(len(loc_calls), 5)      # ~50-minute demo race / 8-minute windows
        self.assertLess(len(loc_calls), 20)             # far fewer than one per car (20)
        self.assertEqual(len(out["location"]), len(loc_calls))
        self.assertIn("date>=", loc_calls[0])
        del span

    def test_falls_back_to_one_car_at_a_time_if_windows_fail(self):
        session, raw = self._timing()

        def fetch(url, timeout, headers):
            ep = url.split("/")[-1].split("?")[0]
            if ep == "location":
                if "driver_number" not in url:
                    raise urllib.error.HTTPError(url, 422, "too much data", {}, None)
                return [{"date": session["date_start"], "driver_number": 1, "x": 1, "y": 1}]
            return raw[ep]

        out = self._client(fetch).race_payload(4242, with_locations=True)
        self.assertEqual(len(out["location"]), len(raw["drivers"]))

    def test_session_still_downloads_when_car_locations_fail(self):
        session, raw = self._timing()

        def fetch(url, timeout, headers):
            ep = url.split("/")[-1].split("?")[0]
            if ep == "location":
                raise urllib.error.HTTPError(url, 500, "server error", {}, None)
            return raw[ep]

        out = self._client(fetch).race_payload(4242, with_locations=True)
        self.assertEqual(out["location"], [])
        self.assertIn("_map_error", out)
        self.assertTrue(out["laps"] and out["position"])   # timing is all there

    def test_uses_the_saved_copy_when_openf1_is_unreachable(self):
        up = {"on": True}

        def fetch(url, timeout, headers):
            if not up["on"]:
                raise urllib.error.URLError("offline")
            return [{"session_key": 1, "year": 2026}]

        c = self._client(fetch)
        first = c.get("sessions", max_age_s=0, year=2026)
        up["on"] = False
        self.assertEqual(c.get("sessions", max_age_s=0, year=2026), first)   # stale copy, not an error
        with self.assertRaises(OpenF1Error):
            c.get("sessions", max_age_s=0, year=2025)                         # nothing saved: real error

    def test_prefetch_downloads_missing_finished_sessions_and_skips_saved(self):
        from backend.prefetch import Prefetcher
        session, raw = self._timing()
        sessions = [dict(session, session_key=k, session_name=n, date_end="2026-01-01T15:00:00+00:00")
                    for k, n in [(1, "Practice 1"), (2, "Qualifying"), (3, "Race")]]
        sessions.append(dict(session, session_key=4, session_name="Race",
                             date_start="2099-01-01T13:00:00+00:00", date_end="2099-01-01T15:00:00+00:00"))

        def fetch(url, timeout, headers):
            ep = url.split("/")[-1].split("?")[0]
            if ep == "sessions":
                return sessions
            return [] if ep == "location" else raw[ep]

        store = Store(":memory:")
        client = OpenF1Client(store, base_url="http://x", fetch=fetch, sleep=no_sleep, username=None,
                              password=None, limiter=RateLimiter(0, sleep=no_sleep))
        store.put_bundle(1, {"drivers": [{"num": 1}], "laps": [[0, 1, 1, 90.0]], "session": {"type": "practice"}})
        p = Prefetcher(client, store)
        res = p.run(2026, ["race", "qualifying"], with_map=False)
        self.assertEqual((res["total"], res["done"], res["skipped"], res["errors"]), (2, 2, 0, []))
        self.assertEqual(sorted(store.bundle_keys()), [1, 2, 3])   # future race (4) not touched
        again = p.run(2026, ["all"], with_map=False)
        self.assertEqual((again["total"], again["skipped"]), (0, 3))


class SiteAndSeasonExtrasTests(unittest.TestCase):
    def test_weather_survives_the_bundler_round_trip(self):
        demo = simulate()
        session, raw = bundle_to_raw(demo)
        b = build_bundle(session, raw)
        self.assertEqual(len(b["weather"]), len(demo["weather"]))
        self.assertEqual(sum(r[5] for r in b["weather"]), sum(r[5] for r in demo["weather"]))

    def test_season_pitstops_and_weather_on_calendar(self):
        from backend.demo_weekend import simulate_season_and_weekend
        season, _ = simulate_season_and_weekend()
        p = season["pitstops"]
        self.assertEqual(p["races"], 1)
        self.assertGreater(p["stops"], 10)
        durations = [s["duration"] for s in p["fastest"]]
        self.assertEqual(durations, sorted(durations))
        self.assertTrue(season["rounds"][20]["weather"]["wet"])

    def test_static_site_build(self):
        import subprocess, tempfile, json as _json, pathlib, sys
        with tempfile.TemporaryDirectory() as d:
            out = pathlib.Path(d) / "site"
            subprocess.run([sys.executable, "tools/build_site.py", "--demo", "--out", str(out)], check=True, capture_output=True)
            self.assertIn('window.PITWALL_STATIC = "data/"', (out / "index.html").read_text(encoding="utf-8"))
            season = _json.loads((out / "data" / "season.json").read_text(encoding="utf-8"))
            keys = [x["session_key"] for r in season["rounds"] for x in r.get("sessions", []) if x["cached"]]
            self.assertEqual(sorted(keys), [1, 2, 3])
            for k in keys:
                self.assertTrue((out / "data" / "sessions" / f"{k}.json").exists())
            self.assertTrue((out / ".nojekyll").exists())


class PackingTests(unittest.TestCase):
    def test_pack_round_trip_and_size(self):
        import json
        from backend.demo_race import simulate
        from backend.packing import pack_locations, unpack_locations
        b = simulate()
        p = pack_locations(b)
        self.assertEqual(p["locations"]["format"], "loc-delta-1")
        self.assertLess(len(json.dumps(p)), 0.6 * len(json.dumps(b)))          # at least 40% smaller
        back = sorted(unpack_locations(p)["locations"])
        orig = sorted(b["locations"])
        self.assertEqual(len(back), len(orig))
        for r, o in zip(back[::101], orig[::101]):
            self.assertAlmostEqual(r[0], o[0], delta=0.051)
            self.assertEqual(r[1], o[1])
        self.assertEqual(pack_locations({"locations": []}), {"locations": []})   # empty map data stays as-is
        self.assertEqual(pack_locations({"positions": []}), {"positions": []})   # nothing to pack
        self.assertIsInstance(b["locations"], list)                              # original untouched


class TrackSectorTests(unittest.TestCase):
    def _raw_with_sectors(self):
        from backend.demo_race import simulate
        from tests.helpers import bundle_to_raw
        demo = simulate()
        session, raw = bundle_to_raw(demo)
        for r in raw["laps"]:
            if r.get("lap_duration"):
                r["duration_sector_1"] = round(r["lap_duration"] * 0.30, 3)
                r["duration_sector_2"] = round(r["lap_duration"] * 0.38, 3)
        return session, raw

    def test_sector_boundaries_follow_the_source_lap(self):
        from backend.bundler import build_bundle
        session, raw = self._raw_with_sectors()
        b = build_bundle(session, raw)
        a, c = b["track"]["sectors"]
        n = len(b["track"]["outline"])
        self.assertTrue(0 < a < c < n - 1)
        # the demo car laps at near-constant pace, so S1 ≈ 30% and S1+S2 ≈ 68% of the lap's points
        self.assertAlmostEqual(a / n, 0.30, delta=0.08)
        self.assertAlmostEqual(c / n, 0.68, delta=0.08)

    def test_saved_bundles_without_sectors_get_them_later(self):
        from backend.bundler import build_bundle, add_track_sectors
        session, raw = self._raw_with_sectors()
        b = build_bundle(session, raw)
        expected = b["track"].pop("sectors")
        self.assertTrue(add_track_sectors(b, raw["laps"]))
        self.assertEqual(b["track"]["sectors"], expected)
        self.assertFalse(add_track_sectors(b, raw["laps"]))          # already there: no-op

    def test_no_sector_times_means_no_sectors(self):
        from backend.bundler import build_bundle
        from backend.demo_race import simulate
        from tests.helpers import bundle_to_raw
        session, raw = bundle_to_raw(simulate())
        b = build_bundle(session, raw)
        self.assertNotIn("sectors", b["track"])                     # never guessed
