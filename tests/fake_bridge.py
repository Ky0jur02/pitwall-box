"""A stand-in for the FastAPI bridge, standard library only, for browser tests.

It serves the real frontend and answers the same /api routes using the real
bundler and live pipeline. The simulated weekend (FP1, Qualifying, Race),
converted to OpenF1-shaped rows, plays the part of OpenF1; its fictional
championship plays the part of Jolpica. Nothing here touches the internet.

    python -m tests.fake_bridge 8765
"""
from __future__ import annotations

import json
import re
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from backend import config
from backend.bundler import build_bundle
from backend.packing import pack_locations
from backend.demo_weekend import simulate_season_and_weekend
from backend.live import LiveSession, SimulatedLiveSource
from tests.helpers import bundle_to_raw

SEASON, WEEKEND = simulate_season_and_weekend()
SESSIONS, RAWS, BUNDLES, CHAMPS = {}, {}, {}, {}
for i, entry in enumerate(WEEKEND):
    key = 9001 + i
    session, raw = bundle_to_raw(entry["bundle"], key=key)
    for r in raw["laps"]:                      # OpenF1 also reports sector times per lap
        if r.get("lap_duration"):
            r["duration_sector_1"] = round(r["lap_duration"] * 0.31, 3)
            r["duration_sector_2"] = round(r["lap_duration"] * 0.35, 3)
    session.update(country_name="Testland", location="Fake Bridge Circuit", meeting_key=77)
    SESSIONS[key], RAWS[key] = session, raw
    BUNDLES[key] = build_bundle(session, raw)          # same path as real OpenF1 data
    CHAMPS[key] = entry["bundle"]["championship"]     # plays the part of Jolpica
SEASON["source"] = "jolpica"  # look like real data, so the offline panel shows
SEASON["fetched_at"] = "2026-11-24T05:00:00+00:00"
for r in SEASON["rounds"]:  # point the demo round at this server's session keys
    for x in r.get("sessions", []):
        x["session_key"] += 9000
        x["cached"] = x["session_key"] != 9001  # FP1 pretends it still needs downloading
live: LiveSession | None = None


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(config.FRONTEND_DIR), **kw)

    def log_message(self, *a):
        pass

    def send_json(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        global live
        u = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        p = u.path
        if p == "/api/health":
            return self.send_json({"ok": True, "version": "fake", "authenticated": False})
        if p == "/api/progress":
            return self.send_json({"message": ""})
        if p == "/api/sessions":
            return self.send_json([{**s, "circuit": s["circuit_short_name"]} for s in SESSIONS.values()])
        m = re.fullmatch(r"/api/sessions/(\d+)/bundle", p)
        if m:
            return self.send_json(pack_locations(BUNDLES[int(m.group(1))]))   # same wire format as the real server
        if p == "/api/standings":
            return self.send_json(CHAMPS[int(q["session_key"])])
        if p == "/api/logos":
            import json as _j
            m = config.FRONTEND_DIR / "logos" / "logos.json"
            return self.send_json({k: "logos/" + v for k, v in _j.loads(m.read_text()).items()} if m.exists() else {})
        if p == "/api/prefetch/status":
            return self.send_json({"running": False, "done": 0, "total": 0, "message": "", "errors": [], "finished_at": None})
        if p == "/api/season":
            return self.send_json(SEASON)
        if p == "/api/demo/weekend":
            return self.send_json(WEEKEND)
        if p == "/api/live/start":
            key, speed = int(q.get("session_key", 9003)), float(q.get("speed", 1))
            if live:
                live.stop()
            live = LiveSession(SESSIONS[key], lambda: SimulatedLiveSource(SESSIONS[key], RAWS[key], speed=speed, lead_in_s=20),
                               mode="simulate", poll_s=1.0)
            return self.send_json({"started": True})
        if p == "/api/live/delta":
            if not live:
                return self.send_json({"detail": "live mode is not running"}, 404)
            return self.send_json(live.delta(int(q.get("cursor", 0))))
        if p == "/api/live/stop":
            if live:
                live.stop()
            return self.send_json({"stopped": True})
        return super().do_GET()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
