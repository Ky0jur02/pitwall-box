"""Central configuration. Override any value with an environment variable."""
import os
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent


def _load_dotenv(path: Path) -> None:
    """Read KEY=VALUE lines from a local .env file (real environment variables win)."""
    if not path.is_file():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        value = value.strip().strip('"').strip("'")
        if key.strip() and value:
            os.environ.setdefault(key.strip(), value)


_load_dotenv(ROOT_DIR / ".env")
FRONTEND_DIR = ROOT_DIR / "frontend"
DATA_DIR = Path(os.getenv("PITWALL_DATA_DIR", ROOT_DIR / "data"))
DB_PATH = Path(os.getenv("PITWALL_DB", DATA_DIR / "pitwall.sqlite3"))
DEMO_BUNDLE_PATH = DATA_DIR / "demo_bundle.json"

OPENF1_BASE_URL = os.getenv("OPENF1_BASE_URL", "https://api.openf1.org/v1")
HTTP_TIMEOUT_S = float(os.getenv("PITWALL_HTTP_TIMEOUT", "30"))
HTTP_MAX_RETRIES = int(os.getenv("PITWALL_HTTP_RETRIES", "4"))

# Cache lifetime for responses about sessions that are still running / recent.
# Finished sessions never change, so they are cached forever.
LIVE_CACHE_TTL_S = float(os.getenv("PITWALL_LIVE_TTL", "5"))

# The season the app opens on (the "home" screen).
SEASON = int(os.getenv("PITWALL_SEASON", "2026"))

# Free tier: 3 requests/s and 30 requests/min. Stay just under the per-minute cap.
# With Sponsor credentials the limits are lifted, so pace much faster.
MIN_REQUEST_GAP_S = float(os.getenv("PITWALL_REQUEST_GAP", "2.1"))
MIN_REQUEST_GAP_AUTH_S = float(os.getenv("PITWALL_REQUEST_GAP_AUTH", "0.2"))

# Optional OpenF1 Sponsor account (needed only for data during a live session).
OPENF1_USERNAME = os.getenv("OPENF1_USERNAME")
OPENF1_PASSWORD = os.getenv("OPENF1_PASSWORD")
OPENF1_TOKEN_URL = os.getenv("OPENF1_TOKEN_URL", "https://api.openf1.org/token")

# Car location samples arrive at ~3.7 Hz; keep one per car every N seconds.
# The browser interpolates between samples, so 1.5 s still looks smooth.
LOCATION_STEP_S = float(os.getenv("PITWALL_LOCATION_STEP", "1.5"))

# Location data is downloaded for all cars at once in windows of this many seconds.
LOCATION_CHUNK_S = float(os.getenv("PITWALL_LOCATION_CHUNK", "480"))

# Set PITWALL_PUBLIC=1 on a public server: visitors can browse and replay, but can't
# start the whole-season download (which would use up the shared OpenF1 rate limit).
PUBLIC = os.getenv("PITWALL_PUBLIC", "").lower() in ("1", "true", "yes")

# Live mode polling interval (seconds) for the bridge -> OpenF1 loop.
LIVE_POLL_S = float(os.getenv("PITWALL_LIVE_POLL", "4"))

# Intervals arrive every ~4 s per car; keep one sample per car per N seconds
# to keep bundles small enough for the browser.
INTERVAL_DOWNSAMPLE_S = float(os.getenv("PITWALL_INTERVAL_STEP", "10"))
