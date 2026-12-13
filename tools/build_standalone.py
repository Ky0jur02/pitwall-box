"""Build a self-contained HTML page with one race embedded. No server needed,
so the page works on GitHub Pages or as a shareable link.

    python tools/build_standalone.py                          # simulated demo race
    python tools/build_standalone.py --year 2026 --country Mexico   # real race from OpenF1
    python tools/build_standalone.py --session 11404          # real race by session key
    python tools/build_standalone.py --year 2026 --country "Las Vegas" --weekend   # season home + FP1 … Race
    python tools/build_standalone.py --season 2026            # just the season home screen (fast)

Real races are downloaded once (about a minute, because of OpenF1's free rate
limit) and the bundle is saved to data/bundles/<session_key>.json.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from backend import config  # noqa: E402

FRONTEND = ROOT / "frontend"
DIST = ROOT / "dist"
BUNDLE_DIR = config.DATA_DIR / "bundles"


def embedded_logos() -> dict:
    """Team logos from frontend/logos as data: URIs. File names are team names
    (ferrari.png, red-bull.png); logos.json can map extra names to files."""
    import base64
    folder = FRONTEND / "logos"
    if not folder.is_dir():
        return {}
    mime = {".png": "image/png", ".svg": "image/svg+xml", ".webp": "image/webp", ".jpg": "image/jpeg", ".jpeg": "image/jpeg"}
    uri = lambda p: f"data:{mime[p.suffix.lower()]};base64," + base64.b64encode(p.read_bytes()).decode()  # noqa: E731
    out = {f.stem.replace("-", " ").replace("_", " "): uri(f) for f in sorted(folder.iterdir()) if f.suffix.lower() in mime}
    manifest = folder / "logos.json"
    if manifest.exists():
        for name, file in json.loads(manifest.read_text(encoding="utf-8")).items():
            path = folder / str(file)
            if not name.startswith("_") and path.exists() and path.suffix.lower() in mime:
                out[name] = uri(path)
    return out


def embedded_faces() -> dict:
    """Driver headshots from frontend/drivers (<CODE>.jpg) as data: URIs."""
    import base64
    folder = FRONTEND / "drivers"
    if not folder.is_dir():
        return {}
    return {f.stem.upper(): "data:image/jpeg;base64," + base64.b64encode(f.read_bytes()).decode()
            for f in sorted(folder.glob("*.jpg"))}


def make_page(bundles: list[dict], title: str, season: dict | None = None, logos: dict | None = None) -> str:
    """bundles: [{"label": "FP1", "bundle": {...}}, ...]; one entry = single session."""
    html = (FRONTEND / "index.html").read_text(encoding="utf-8")
    css = (FRONTEND / "css" / "style.css").read_text(encoding="utf-8")
    engine = (FRONTEND / "js" / "engine.js").read_text(encoding="utf-8")
    app = (FRONTEND / "js" / "app.js").read_text(encoding="utf-8")
    from backend.packing import pack_locations
    packed = [{**e, "bundle": pack_locations(e["bundle"])} for e in bundles]
    data = json.dumps(packed, separators=(",", ":")).replace("</", "<\\/")
    season_js = json.dumps(season, separators=(",", ":")).replace("</", "<\\/") if season else "null"

    html = html.replace('<link rel="stylesheet" href="css/style.css">', f"<style>\n{css}\n</style>")
    scripts = (
        f"<script>window.PITWALL_EMBEDDED_BUNDLES = {data};\nwindow.PITWALL_SEASON = {season_js};\n"
        f"window.PITWALL_LOGOS = {json.dumps(logos or {}, separators=(',', ':'))};"
        f"window.PITWALL_FACES = {json.dumps(embedded_faces() if logos else {}, separators=(',', ':'))};</script>\n"
        f"<script>\n{engine}\n</script>\n<script>\n{app}\n</script>"
    )
    html = re.sub(r'<script src="js/engine.js"></script>\s*<script src="js/app.js"></script>',
                  lambda _: scripts, html)
    html = html.replace("<title>PitWall Box</title>", f"<title>{title}</title>")
    if 'src="js/' in html or 'href="css/' in html:
        raise SystemExit("inlining failed: a local asset reference is left in the page")
    return html


SHORT = {"Practice 1": "FP1", "Practice 2": "FP2", "Practice 3": "FP3", "Qualifying": "Qualifying",
         "Sprint Qualifying": "Sprint Quali", "Sprint Shootout": "Sprint Shootout", "Sprint": "Sprint", "Race": "Race"}


def real_bundles(args: argparse.Namespace) -> list[dict]:
    from backend.bundler import build_bundle
    from backend.cache import Store
    from backend.jolpica import JolpicaClient
    from backend.openf1_client import OpenF1Client

    store = Store(config.DB_PATH)
    client = OpenF1Client(store)
    jolpica = JolpicaClient(store)
    if args.session:
        found = client.get("sessions", session_key=args.session)
        if not found:
            raise SystemExit(f"session {args.session} not found")
        target = found[0]
    else:
        target = client.find_session(args.year, args.country, args.session_name)

    sessions = [target]
    if args.weekend:
        sessions = sorted((s for s in client.sessions(target["year"]) if s.get("meeting_key") == target.get("meeting_key")),
                          key=lambda s: s.get("date_start") or "")

    out = []
    for session in sessions:
        key = session["session_key"]
        label = SHORT.get(session.get("session_name"), session.get("session_name"))
        print(f"session {key}: {session.get('year')} {session.get('location')} {session.get('session_name')}")
        cached = BUNDLE_DIR / f"{key}.json"
        saved_in_app = None if args.refresh else store.get_bundle(key)  # downloaded by the app or prefetch
        if cached.exists() and not args.refresh:
            print(f"  using saved bundle {cached}")
            bundle = json.loads(cached.read_text(encoding="utf-8"))
            if client.ensure_track_sectors(bundle, key):
                cached.write_text(json.dumps(bundle, separators=(",", ":")), encoding="utf-8")
        elif saved_in_app is not None:
            print("  using the copy saved by the app")
            bundle = saved_in_app
            if client.ensure_track_sectors(bundle, key):
                store.put_bundle(key, bundle)
        else:
            raw = client.race_payload(key, progress=lambda m: print(f"  downloading {m}…", flush=True))
            if not raw.get("position") and not raw.get("laps"):
                print("  no timing data yet, skipped")
                continue
            bundle = build_bundle(session, raw)
            BUNDLE_DIR.mkdir(parents=True, exist_ok=True)
            cached.write_text(json.dumps(bundle, separators=(",", ":")), encoding="utf-8")
            store.put_bundle(key, bundle)  # the app sees it too (opens instantly, ⚡ on the calendar)
            print(f"  saved {cached} ({cached.stat().st_size / 1e6:.1f} MB)")
        try:
            bundle["championship"] = jolpica.championship_for(session)
        except Exception as exc:  # noqa: BLE001 - standings are a bonus, not essential
            print(f"  (championship standings unavailable: {exc})")
        out.append({"label": label, "bundle": bundle})
    if not out:
        raise SystemExit("nothing to export")
    return out


def real_season(year: int, embedded_keys: list[int]) -> dict | None:
    """Season home screen data; sessions embedded in this page are marked as available here."""
    from backend.cache import Store
    from backend.jolpica import JolpicaClient, season_summary
    from backend.openf1_client import OpenF1Client
    from backend.season import attach_openf1, latest_past_session
    store = Store(config.DB_PATH)
    client = OpenF1Client(store)
    try:
        print(f"season {year}: downloading calendar, results and standings…")
        summary = season_summary(JolpicaClient(store), year)
        sessions = client.sessions(year)
        latest = latest_past_session(sessions)
        drivers = client.get("drivers", max_age_s=86400, session_key=latest["session_key"]) if latest else []
        summary = attach_openf1(summary, sessions, drivers, cached_keys=list(set(embedded_keys) | set(store.bundle_keys())))
        from backend.season import attach_weather, season_pitstops
        summary = attach_weather(summary, store.get_bundle)
        summary["pitstops"] = season_pitstops(summary, store.get_bundle)
        for r in summary["rounds"]:  # in a standalone page only the embedded sessions can open
            for x in r.get("sessions", []):
                x["cached"] = x["session_key"] in set(embedded_keys)
        summary["embedded_only"] = True  # in a standalone page only embedded sessions can open
        return summary
    except Exception as exc:  # noqa: BLE001 - the page still works without the season screen
        print(f"  (season overview unavailable: {exc})")
        return None


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--session", type=int, help="OpenF1 session_key")
    ap.add_argument("--year", type=int, help="season, used with --country")
    ap.add_argument("--country", help="country/location/circuit name, e.g. Mexico or 'Las Vegas'")
    ap.add_argument("--session-name", default="Race", help='"Race", "Qualifying", "Sprint", "Practice 1", …')
    ap.add_argument("--weekend", action="store_true", help="export every session of that weekend in one page")
    ap.add_argument("--refresh", action="store_true", help="re-download even if a saved bundle exists")
    ap.add_argument("--no-logos", action="store_true", help="leave team logos out of the page (colour badges only)")
    ap.add_argument("--season", type=int, nargs="?", const=config.SEASON,
                    help="also include the season home screen (default season: %(const)s); alone = season page only")
    args = ap.parse_args()

    season = None
    if args.season and not (args.session or args.country):
        season = real_season(args.season, [])
        if not season:
            raise SystemExit("could not build the season page")
        out = DIST / f"pitwall-{args.season}-season.html"
        DIST.mkdir(parents=True, exist_ok=True)
        out.write_text(make_page([], f"PitWall Box · {args.season} season", season, None if args.no_logos else embedded_logos()), encoding="utf-8")
        print(f"wrote {out} ({out.stat().st_size / 1e6:.1f} MB)")
        return
    if args.session or args.year:
        if not args.session and not args.country:
            ap.error("--year needs --country")
        bundles = real_bundles(args)
        if args.weekend or args.season:
            year = bundles[-1]["bundle"]["session"].get("year") or args.season or config.SEASON
            season = real_season(year, [b["bundle"]["session"]["key"] for b in bundles])
        s = bundles[-1]["bundle"]["session"]
        what = "weekend" if args.weekend else re.sub(r"[^a-z0-9]+", "-", (s.get("name") or "").lower())
        slug = re.sub(r"[^a-z0-9]+", "-", f"{s.get('year')}-{s.get('location') or s.get('country')}-{what}".lower()).strip("-")
        out = DIST / f"pitwall-{slug}.html"
        title = f"PitWall Box · {s.get('year')} {s.get('location') or s.get('country') or ''}"
    else:
        from backend.demo_weekend import simulate_season_and_weekend
        season, bundles = simulate_season_and_weekend()
        out, title = DIST / "pitwall-demo.html", "PitWall Box · Demo"

    DIST.mkdir(parents=True, exist_ok=True)
    logos = None if args.no_logos else embedded_logos()
    if logos:
        print(f"including {len(logos)} team logo(s) from frontend/logos (use --no-logos to leave them out)")
    out.write_text(make_page(bundles, title, season, logos), encoding="utf-8")
    print(f"wrote {out} ({out.stat().st_size / 1e6:.1f} MB)")


if __name__ == "__main__":
    main()
