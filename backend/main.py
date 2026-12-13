"""FastAPI app: REST API for the dashboard + static hosting of the frontend.

Run from the project root:
    uvicorn backend.main:app --reload
"""
from __future__ import annotations

import json
import logging
import threading
from datetime import datetime, timedelta, timezone
from typing import Optional

from fastapi import FastAPI, HTTPException, Query, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.staticfiles import StaticFiles

from . import config
from .packing import pack_locations
from .bundler import build_bundle, parse_ts
from .cache import Store, bundle_usable
from .jolpica import JolpicaClient, season_summary
from .prefetch import Prefetcher
from .season import attach_openf1, attach_weather, latest_past_session, season_pitstops
from .live import LiveSession, OpenF1LiveSource, SimulatedLiveSource
from .openf1_client import OpenF1Client, OpenF1Error

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("pitwall.api")


class _QuietPolling(logging.Filter):
    """The browser polls a few endpoints every second or two; keep them out of the terminal."""
    NOISY = ("/api/progress", "/api/live/delta", "/api/prefetch/status")

    def filter(self, record: logging.LogRecord) -> bool:
        return not any(p in record.getMessage() for p in self.NOISY)


logging.getLogger("uvicorn.access").addFilter(_QuietPolling())

store = Store(config.DB_PATH)
_purged = store.purge_empty()
if _purged["bundles"] or _purged["empty_answers"]:
    log.info("cleared %d blank saved sessions and %d empty API answers; they will download again",
             len(_purged["bundles"]), _purged["empty_answers"])
client = OpenF1Client(store)
jolpica = JolpicaClient(store)
prefetcher = Prefetcher(client, store)
LOGO_EXT = {".png", ".svg", ".webp", ".jpg", ".jpeg"}

app = FastAPI(title="PitWall Box API", version="0.4.0")
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_methods=["GET"], allow_headers=["*"])
# Session files are several MB of JSON; gzip makes them ~3-4x smaller on the wire.
app.add_middleware(GZipMiddleware, minimum_size=1024, compresslevel=5)


@app.middleware("http")
async def _cache_images(request, call_next):
    """Logos and headshots rarely change: let the browser keep them for a day."""
    resp = await call_next(request)
    path = request.url.path
    if path.startswith(("/logos/", "/drivers/")) and path.endswith((".png", ".jpg", ".svg", ".webp")):
        resp.headers["Cache-Control"] = "public, max-age=86400"
    return resp

# What the bridge is downloading right now, shown in the browser's loading overlay.
progress = {"message": ""}
_live: Optional[LiveSession] = None
_live_lock = threading.Lock()


def _set_progress(message: str) -> None:
    progress["message"] = message


def _is_finished(session: dict) -> bool:
    end = parse_ts(session.get("date_end"))
    return end is not None and datetime.now(timezone.utc) > end + timedelta(hours=1)


def _session(session_key: int) -> dict:
    session = store.get_session(session_key)
    if session is None:
        try:
            found = client.get("sessions", max_age_s=3600, session_key=session_key)
        except OpenF1Error as exc:
            raise HTTPException(502, str(exc)) from exc
        if not found:
            raise HTTPException(404, f"session {session_key} not found")
        store.upsert_sessions(found)
        session = store.get_session(session_key)
    return session


@app.get("/api/health")
def health() -> dict:
    return {"ok": True, "version": app.version, "authenticated": client.authenticated}


@app.get("/api/progress")
def get_progress() -> dict:
    return progress


@app.get("/api/sessions")
def list_sessions(year: int = Query(..., ge=2023, le=2100), session_name: Optional[str] = None) -> list[dict]:
    """Every session of a season (OpenF1 covers 2023 onward), or one kind via session_name."""
    try:
        sessions = client.sessions(year, session_name)
        store.upsert_sessions(sessions)
    except OpenF1Error as exc:
        log.warning("sessions fetch failed, serving cache: %s", exc)
    rows = store.list_sessions(year, session_name)
    if not rows:
        raise HTTPException(502, "OpenF1 unreachable and nothing cached for that season")
    return rows


@app.get("/api/season")
def season(year: int = config.SEASON, refresh: bool = False) -> dict:
    """The season home screen: calendar, winners, standings, points progression,
    and the OpenF1 sessions of every weekend."""
    try:
        summary = season_summary(jolpica, year, max_age_s=300 if refresh else 3600)
    except (OpenF1Error, KeyError, IndexError, ValueError) as exc:
        raise HTTPException(502, f"season unavailable: {exc}") from exc
    sessions, drivers = [], []
    try:
        sessions = client.sessions(year)
        store.upsert_sessions(sessions)
        latest = latest_past_session(sessions)
        if latest:
            drivers = client.get("drivers", max_age_s=86400, session_key=latest["session_key"])
    except OpenF1Error as exc:
        log.warning("OpenF1 unavailable for season view: %s", exc)
        sessions = sessions or store.list_sessions(year)
        openf1_error = str(exc)
    else:
        openf1_error = None
    summary = attach_openf1(summary, sessions, drivers, store.bundle_keys())
    summary = attach_weather(summary, _weather_bundle)
    summary["pitstops"] = season_pitstops(summary, _weather_bundle)
    summary["openf1_error"] = openf1_error
    return summary


_wx_cache: dict[int, Optional[dict]] = {}


def _weather_bundle(key: int) -> Optional[dict]:
    """The light parts of a saved bundle (weather, laps, pits, drivers), memoised: bundles are a few MB."""
    if key not in _wx_cache:
        b = store.get_bundle(key)
        _wx_cache[key] = {k: b.get(k, []) for k in ("weather", "laps", "pits", "drivers")} if b else None
    return _wx_cache[key]


@app.get("/api/prefetch/start")
def prefetch_start(year: int = config.SEASON, only: str = "all", map: bool = True) -> dict:  # noqa: A002
    """Download every finished session of the season in the background (resumable)."""
    if config.PUBLIC:
        raise HTTPException(403, "Downloading the whole season is turned off on the public site.")
    return prefetcher.start(year, [k.strip() for k in only.split(",") if k.strip()], with_map=map)


@app.get("/api/prefetch/status")
def prefetch_status() -> dict:
    return prefetcher.snapshot()


@app.get("/api/prefetch/stop")
def prefetch_stop() -> dict:
    if config.PUBLIC:
        raise HTTPException(403, "Not available on the public site.")
    prefetcher.stop()
    return prefetcher.snapshot()


@app.get("/api/logos")
def logos() -> dict:
    """Team logo files in frontend/logos. File names are matched to team names
    (ferrari.png -> Ferrari, red-bull.png -> Red Bull Racing). logos.json can add extra names."""
    folder = config.FRONTEND_DIR / "logos"
    out: dict[str, str] = {}
    if folder.is_dir():
        for f in sorted(folder.iterdir()):
            if f.suffix.lower() in LOGO_EXT:
                out[f.stem.replace("-", " ").replace("_", " ")] = f"logos/{f.name}"
        manifest = folder / "logos.json"
        if manifest.exists():
            try:
                for name, file in json.loads(manifest.read_text(encoding="utf-8")).items():
                    if not name.startswith("_") and isinstance(file, str) and (folder / file).exists():
                        out[name] = f"logos/{file}"
            except ValueError:
                log.warning("logos.json is not valid JSON; ignoring it")
    return out


@app.get("/api/standings")
def standings(session_key: int, refresh: bool = False) -> dict:
    """Championship standings before this session + races/sprints left (from Jolpica).
    refresh=true re-checks Jolpica if the cached copy is over a minute old."""
    session = _session(session_key)
    try:
        return jolpica.championship_for(session, max_age_s=60 if refresh else 3600)
    except (OpenF1Error, KeyError, IndexError, ValueError) as exc:
        raise HTTPException(502, f"standings unavailable: {exc}") from exc


def _bundle_response(bundle: dict) -> Response:
    """Send a session as compact JSON with packed car locations.

    Serialising ourselves skips FastAPI's per-value encoder, which is slow on multi-MB files.
    """
    body = json.dumps(pack_locations(bundle), separators=(",", ":"), allow_nan=False)
    return Response(body, media_type="application/json")


@app.get("/api/sessions/{session_key}/bundle")
def session_bundle(session_key: int, refresh: bool = False) -> Response:
    """The full replay bundle for one session (built once, then served from SQLite)."""
    session = _session(session_key)
    finished = _is_finished(session)
    if finished and not refresh:
        cached = store.get_bundle(session_key)
        if cached is not None:
            if client.ensure_track_sectors(cached, session_key):
                store.put_bundle(session_key, cached)   # saved sessions gain S1/S2/S3 once
            return _bundle_response(cached)

    try:
        raw = client.race_payload(session_key, finished=finished,
                                  progress=lambda m: _set_progress(f"Downloading {m}…"))
    except OpenF1Error as exc:
        raise HTTPException(502, str(exc)) from exc
    finally:
        _set_progress("")
    if not raw.get("position") and not raw.get("laps"):
        raise HTTPException(404, "OpenF1 returned no timing data for this session. It may still be "
                                 "processing it, or the API was busy: try again in a few minutes.")

    bundle = build_bundle(session, raw)
    if raw.get("_map_error"):
        bundle["map_missing"] = True
    if finished and not bundle_usable(bundle):
        raise HTTPException(502, "OpenF1 sent incomplete data for this session (no laps or positions). "
                                 "Nothing was saved, so try again in a few minutes.")
    if finished:
        store.put_bundle(session_key, bundle)
    log.info("built bundle for %s (%d positions, %d laps, %d locations)", session_key,
             len(bundle["positions"]), len(bundle["laps"]), len(bundle.get("locations", [])))
    return _bundle_response(bundle)


@app.get("/api/demo/bundle")
def demo_bundle() -> Response:
    """A simulated race, so the dashboard works with no internet connection."""
    if not config.DEMO_BUNDLE_PATH.exists():
        from .demo_race import write_demo_bundle
        write_demo_bundle(config.DEMO_BUNDLE_PATH)
    return _bundle_response(json.loads(config.DEMO_BUNDLE_PATH.read_text(encoding="utf-8")))


@app.get("/api/demo/weekend")
def demo_weekend() -> Response:
    """Simulated FP1 + Qualifying + Race with a fictional championship."""
    path = config.DATA_DIR / "demo_weekend.json"
    if not path.exists():
        from .demo_weekend import write_demo_weekend
        write_demo_weekend(path)
    items = json.loads(path.read_text(encoding="utf-8"))
    body = json.dumps([{**e, "bundle": pack_locations(e["bundle"])} for e in items], separators=(",", ":"))
    return Response(body, media_type="application/json")


# ---- live mode -------------------------------------------------------------
@app.get("/api/live/start")
def live_start(mode: str = Query("simulate", pattern="^(simulate|openf1)$"),
               session_key: Optional[int] = None,
               speed: float = Query(1.0, ge=0.1, le=60), lead_in: float = Query(120, ge=0, le=3600)) -> dict:
    """mode=simulate streams a finished race as if live (free, any time).
    mode=openf1 follows the running session (Sponsor account while live)."""
    global _live
    if mode == "simulate":
        if session_key is None:
            raise HTTPException(400, "simulate needs a session_key")
        session = _session(session_key)

        def factory():
            raw = client.race_payload(session_key, finished=True,
                                      progress=lambda m: _set_progress(f"Preparing simulated live: {m}…"))
            _set_progress("")
            return SimulatedLiveSource(session, raw, speed=speed, lead_in_s=lead_in)
        poll_s = 2.0
    else:
        try:
            found = client.get("sessions", cache=False, session_key=session_key or "latest")
        except OpenF1Error as exc:
            raise HTTPException(502, str(exc)) from exc
        if not found:
            raise HTTPException(404, "no current session found")
        store.upsert_sessions(found)
        session = found[0]

        def factory():
            return OpenF1LiveSource(client, session)
        poll_s = config.LIVE_POLL_S

    with _live_lock:
        if _live is not None:
            _live.stop()
        _live = LiveSession(session, factory, mode=mode, poll_s=poll_s)
    return {"started": True, "session": session, "status": _live.status()}


@app.get("/api/live/delta")
def live_delta(cursor: int = 0) -> dict:
    if _live is None:
        raise HTTPException(404, "live mode is not running")
    return _live.delta(cursor)


@app.get("/api/live/stop")
def live_stop() -> dict:
    global _live
    with _live_lock:
        if _live is not None:
            _live.stop()
            _live = None
    return {"stopped": True}


# Serve the dashboard itself at "/". Mounted last so /api routes win.
app.mount("/", StaticFiles(directory=config.FRONTEND_DIR, html=True), name="frontend")
