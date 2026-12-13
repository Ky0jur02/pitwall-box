"""Download every finished session of the season now, so the app never makes you wait.

    python tools/prefetch.py                       # whole 2026 season (all sessions, with track map)
    python tools/prefetch.py --only race qualifying
    python tools/prefetch.py --no-map              # timing only: about 2x faster, no Track Map
    python tools/prefetch.py --year 2025

It's resumable: stop it any time with Ctrl+C and run it again later; sessions
already saved are skipped. The free OpenF1 tier allows ~30 requests a minute,
so a full season takes a while the first time; after that everything is instant.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from backend import config  # noqa: E402
from backend.cache import Store  # noqa: E402
from backend.openf1_client import OpenF1Client  # noqa: E402
from backend.prefetch import Prefetcher, estimate_minutes, finished_sessions, wanted  # noqa: E402


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--year", type=int, default=config.SEASON)
    ap.add_argument("--only", nargs="+", choices=["race", "qualifying", "practice"], help="only these session types")
    ap.add_argument("--no-map", action="store_true", help="skip car positions (no Track Map), about twice as fast")
    args = ap.parse_args()

    store = Store(config.DB_PATH)
    client = OpenF1Client(store)
    kinds = args.only or ["all"]
    sessions = client.sessions(args.year)
    todo = [s for s in finished_sessions(sessions) if wanted(s, kinds)]
    have = set(store.bundle_keys())
    missing = [s for s in todo if s["session_key"] not in have]
    print(f"{args.year}: {len(todo)} finished sessions, {len(todo) - len(missing)} already saved, {len(missing)} to download")
    if not missing:
        print("Nothing to do: everything is already saved.")
        return
    print(f"Estimated time: about {estimate_minutes(len(missing), not args.no_map):.0f} minutes "
          "(free OpenF1 limit). Ctrl+C to stop; run again to resume.\n")

    p = Prefetcher(client, store)
    last = [""]

    def show(snapshot=None):
        msg = p.snapshot()["message"]
        if msg != last[0]:
            print("  " + msg, flush=True)
            last[0] = msg

    original = p._set

    def patched(**kw):
        original(**kw)
        show()
    p._set = patched
    try:
        result = p.run(args.year, kinds, not args.no_map)
    except KeyboardInterrupt:
        print("\nStopped. Run the same command again to continue where it left off.")
        return
    print(f"\n{result['message']}")
    for e in result["errors"]:
        print(f"  ! {e}")


if __name__ == "__main__":
    main()
