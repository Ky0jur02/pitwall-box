"""Build a static website of the season for free hosting (GitHub Pages, Netlify…).

No server needed: the season and every exported session are plain JSON files
that the page loads on demand.

    python tools/prefetch.py --only race qualifying   # 1) download (once; resumable)
    python tools/build_site.py                        # 2) build dist/site from what's saved
    python tools/build_site.py --sessions all         #    …every saved session, not just race + qualifying
    python tools/build_site.py --demo                 #    simulated demo season (no internet needed)

Then publish dist/site, e.g. with GitHub Pages (see README: "Publish a public link").
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from backend import config  # noqa: E402
from backend.packing import pack_locations

FRONTEND = ROOT / "frontend"
NAMES = {"race": ("Race", "Sprint"), "qualifying": ("Qualifying", "Sprint Qualifying", "Sprint Shootout"),
         "practice": ("Practice 1", "Practice 2", "Practice 3")}


def dump(path: Path, obj) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, separators=(",", ":")), encoding="utf-8")
    return path.stat().st_size


def copy_app(out: Path, logos: bool) -> None:
    if out.exists():
        shutil.rmtree(out)
    shutil.copytree(FRONTEND, out, ignore=shutil.ignore_patterns("logos", "drivers") if not logos else None)
    html = (out / "index.html").read_text(encoding="utf-8")
    html = html.replace("<title>PitWall Box</title>",
                        '<title>PitWall Box</title>\n  <script>window.PITWALL_STATIC = "data/";</script>', 1)
    (out / "index.html").write_text(html, encoding="utf-8")
    (out / ".nojekyll").write_text("", encoding="utf-8")  # serve files as-is on GitHub Pages


def logo_map(out: Path) -> dict:
    folder = out / "logos"
    if not folder.is_dir():
        return {}
    ext = {".png", ".svg", ".webp", ".jpg", ".jpeg"}
    m = {f.stem.replace("-", " ").replace("_", " "): f"logos/{f.name}" for f in sorted(folder.iterdir()) if f.suffix.lower() in ext}
    manifest = folder / "logos.json"
    if manifest.exists():
        for name, file in json.loads(manifest.read_text(encoding="utf-8")).items():
            if not name.startswith("_") and (folder / str(file)).exists():
                m[name] = f"logos/{file}"
    return m


def build_demo(out: Path) -> tuple[dict, dict]:
    from backend.demo_weekend import simulate_season_and_weekend
    season, weekend = simulate_season_and_weekend()
    return season, {w["bundle"]["session"]["key"]: w["bundle"] for w in weekend}


def build_real(year: int, kinds: list[str]) -> tuple[dict, dict]:
    from backend.cache import Store
    from backend.jolpica import JolpicaClient, season_summary
    from backend.openf1_client import OpenF1Client
    from backend.season import attach_openf1, attach_weather, latest_past_session, season_pitstops
    store = Store(config.DB_PATH)
    client = OpenF1Client(store)
    jolpica = JolpicaClient(store)
    print(f"season {year}: calendar, results and standings…")
    season = season_summary(jolpica, year)
    sessions = client.sessions(year)
    latest = latest_past_session(sessions)
    drivers = client.get("drivers", max_age_s=86400, session_key=latest["session_key"]) if latest else []
    season = attach_openf1(season, sessions, drivers, store.bundle_keys())
    season = attach_weather(season, store.get_bundle)
    season["pitstops"] = season_pitstops(season, store.get_bundle)
    wanted = set(n for k in kinds for n in NAMES.get(k, ())) if "all" not in kinds else None
    bundles = {}
    for r in season["rounds"]:
        for x in r.get("sessions", []):
            if not x.get("cached") or (wanted and x.get("name") not in wanted):
                continue
            b = store.get_bundle(x["session_key"])
            if not b:
                continue
            if client.ensure_track_sectors(b, x["session_key"]):
                store.put_bundle(x["session_key"], b)
            try:
                s = next(s for s in sessions if s["session_key"] == x["session_key"])
                b["championship"] = jolpica.championship_for(s)
            except Exception as exc:  # noqa: BLE001 - standings are a bonus
                print(f"  (no standings for {x['label']} R{r['round']}: {exc})")
            bundles[x["session_key"]] = b
    return season, bundles


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--year", type=int, default=config.SEASON)
    ap.add_argument("--sessions", nargs="+", default=["race", "qualifying"],
                    choices=["race", "qualifying", "practice", "all"], help="which saved sessions to publish")
    ap.add_argument("--no-map", action="store_true", help="drop car positions (much smaller site, no Track Map)")
    ap.add_argument("--no-logos", action="store_true", help="leave team logo files out")
    ap.add_argument("--demo", action="store_true", help="the simulated demo season instead of real data")
    ap.add_argument("--out", default=str(ROOT / "dist" / "site"))
    args = ap.parse_args()

    out = Path(args.out)
    season, bundles = build_demo(out) if args.demo else build_real(args.year, args.sessions)
    copy_app(out, logos=not args.no_logos)
    total = 0
    for key, b in bundles.items():
        if args.no_map:
            b.pop("locations", None)
            b.pop("track", None)
        total += dump(out / "data" / "sessions" / f"{key}.json", pack_locations(b))
    for r in season["rounds"]:  # only what's in the site can be opened
        for x in r.get("sessions", []):
            x["cached"] = x["session_key"] in bundles
    season["static"] = True
    total += dump(out / "data" / "season.json", season)
    dump(out / "data" / "logos.json", {} if args.no_logos else logo_map(out))
    print(f"\nwrote {out}  ({len(bundles)} sessions, {total / 1e6:.1f} MB of data)")
    if not bundles and not args.demo:
        print("No saved sessions were found: run  python tools/prefetch.py  first.")
    print("Preview it:  python -m http.server 8080 --directory " + str(out) + "   then open http://localhost:8080")


if __name__ == "__main__":
    main()
