"""OpenF1 REST client: SQLite caching, rate limiting, retry/backoff, optional auth.

Standard library only, so the bridge has very few dependencies.

Rate limits: the free tier allows 3 requests/s and 30 requests/min, so every
request goes through a limiter. Sponsor credentials (OPENF1_USERNAME /
OPENF1_PASSWORD) lift the limits and unlock data during live sessions.
"""
from __future__ import annotations

import json
import logging
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Iterable, Optional

from . import config
from .cache import Store

log = logging.getLogger("pitwall.openf1")

# Endpoints needed to replay a race (location is fetched separately, per car).
RACE_ENDPOINTS = ("drivers", "position", "intervals", "laps", "stints", "pit", "race_control", "weather")

Filter = tuple[str, str, Any]  # (field, operator, value), e.g. ("date", ">=", "2026-10-26T20:00:00")


class OpenF1Error(RuntimeError):
    pass


def _parse(value: Optional[str]) -> Optional[datetime]:
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


class RateLimiter:
    """Enforces a minimum gap between requests, shared across threads."""

    def __init__(self, min_gap_s: float, clock: Callable[[], float] = time.monotonic,
                 sleep: Callable[[float], None] = time.sleep):
        self.min_gap_s = min_gap_s
        self._clock, self._sleep = clock, sleep
        self._next = 0.0
        self._lock = threading.Lock()

    def wait(self) -> None:
        with self._lock:
            now = self._clock()
            if now < self._next:
                self._sleep(self._next - now)
                now = self._next
            self._next = now + self.min_gap_s


def _default_fetch(url: str, timeout: float, headers: dict[str, str]) -> Any:
    req = urllib.request.Request(url, headers={"User-Agent": "PitWallBox/0.2 (portfolio project)", **headers})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


EMPTY_TTL_S = 3600


class OpenF1Client:
    def __init__(
        self,
        store: Store,
        base_url: str = config.OPENF1_BASE_URL,
        fetch: Optional[Callable[[str, float, dict], Any]] = None,
        sleep: Callable[[float], None] = time.sleep,
        username: Optional[str] = config.OPENF1_USERNAME,
        password: Optional[str] = config.OPENF1_PASSWORD,
        limiter: Optional[RateLimiter] = None,
    ):
        self.store = store
        self.base_url = base_url.rstrip("/")
        self._fetch = fetch or _default_fetch
        self._sleep = sleep
        self._username, self._password = username, password
        self._token: Optional[str] = None
        self._token_expiry = 0.0
        gap = config.MIN_REQUEST_GAP_AUTH_S if self.authenticated else config.MIN_REQUEST_GAP_S
        self.limiter = limiter or RateLimiter(gap, sleep=sleep)

    @property
    def authenticated(self) -> bool:
        return bool(self._username and self._password)

    # ---- auth -------------------------------------------------------------
    def _auth_headers(self) -> dict[str, str]:
        if not self.authenticated:
            return {}
        if not self._token or time.time() > self._token_expiry - 60:
            body = urllib.parse.urlencode({"username": self._username, "password": self._password}).encode()
            req = urllib.request.Request(
                config.OPENF1_TOKEN_URL, data=body, method="POST",
                headers={"Content-Type": "application/x-www-form-urlencoded"},
            )
            try:
                with urllib.request.urlopen(req, timeout=config.HTTP_TIMEOUT_S) as resp:
                    payload = json.loads(resp.read().decode("utf-8"))
            except urllib.error.URLError as exc:
                raise OpenF1Error(f"OpenF1 login failed: {exc}") from exc
            self._token = payload.get("access_token")
            if not self._token:
                raise OpenF1Error("OpenF1 login failed: no access_token in response")
            self._token_expiry = time.time() + float(payload.get("expires_in", 3600))
            log.info("obtained OpenF1 access token")
        return {"Authorization": f"Bearer {self._token}"}

    # ---- requests ---------------------------------------------------------
    def build_url(self, endpoint: str, filters: Iterable[Filter] = (), **params: Any) -> str:
        clean = {k: v for k, v in params.items() if v is not None}
        parts = [urllib.parse.urlencode(sorted(clean.items()))] if clean else []
        # OpenF1 comparison filters are written literally: date>=2026-...&lap_number<=3
        for field, op, value in filters:
            parts.append(f"{field}{op}{urllib.parse.quote(str(value), safe=':-.T')}")
        return f"{self.base_url}/{endpoint}" + (f"?{'&'.join(parts)}" if parts else "")

    def ensure_track_sectors(self, bundle: dict, session_key: int) -> bool:
        """Add S1/S2/S3 boundaries to a bundle saved before they existed (uses the cached lap data)."""
        from .bundler import add_track_sectors
        track = bundle.get("track") or {}
        if not track.get("outline") or track.get("sectors") or not track.get("source_lap"):
            return False
        try:
            return add_track_sectors(bundle, self.get("laps", max_age_s=None, session_key=session_key))
        except OpenF1Error as exc:
            log.info("no sector data for %s: %s", session_key, exc)
            return False

    def get(self, endpoint: str, *, max_age_s: Optional[float] = None, cache: bool = True,
            filters: Iterable[Filter] = (), timeout: Optional[float] = None, **params: Any) -> list[dict]:
        """GET an endpoint. max_age_s=None caches forever (finished sessions)."""
        url = self.build_url(endpoint, filters, **params)
        if cache:
            cached = self.store.get_http(url, max_age_s)
            # An empty answer may only mean OpenF1 hadn't processed the session yet
            # (or was busy): trust it for at most an hour, never forever.
            if cached == [] and (max_age_s is None or max_age_s > EMPTY_TTL_S):
                cached = self.store.get_http(url, EMPTY_TTL_S)
            if cached is not None:
                return cached

        try:
            return self._fetch_with_retries(url, timeout, cache)
        except OpenF1Error:
            stale = self.store.get_http(url, None) if cache else None
            if stale:  # OpenF1 busy/unreachable: an older copy beats a blank screen
                log.warning("OpenF1 unreachable; using the saved copy of %s", url)
                return stale
            raise

    def _fetch_with_retries(self, url: str, timeout: Optional[float], cache: bool) -> list[dict]:
        delay = 2.0
        for attempt in range(1, config.HTTP_MAX_RETRIES + 1):
            self.limiter.wait()
            try:
                data = self._fetch(url, timeout or config.HTTP_TIMEOUT_S, self._auth_headers())
                break
            except urllib.error.HTTPError as exc:
                if exc.code == 404:
                    data = []  # OpenF1 answers 404 when a filter matches nothing
                    break
                if exc.code in (401, 403):
                    raise OpenF1Error(
                        f"{url} -> HTTP {exc.code}. During a live session OpenF1 requires a Sponsor "
                        "account: set OPENF1_USERNAME and OPENF1_PASSWORD."
                    ) from exc
                retryable = exc.code == 429 or exc.code >= 500
                if not retryable or attempt == config.HTTP_MAX_RETRIES:
                    raise OpenF1Error(f"{url} -> HTTP {exc.code}") from exc
            except (urllib.error.URLError, TimeoutError) as exc:
                if attempt == config.HTTP_MAX_RETRIES:
                    raise OpenF1Error(f"{url} -> {exc}") from exc
            log.warning("retrying %s in %.0fs (attempt %d)", url, delay, attempt)
            self._sleep(delay)
            delay *= 2

        if not isinstance(data, list):
            raise OpenF1Error(f"{url} -> unexpected payload: {str(data)[:200]}")
        if cache:
            self.store.put_http(url, data)
        return data

    # ---- convenience wrappers ---------------------------------------------
    def sessions(self, year: int, session_name: Optional[str] = None) -> list[dict]:
        """All sessions of a season (FP1 ... Race), or only one kind, e.g. "Qualifying"."""
        return self.get("sessions", max_age_s=3600, year=year, session_name=session_name)

    def find_session(self, year: int, country: str, session_name: str = "Race") -> dict:
        """Look up e.g. (2026, "Mexico") -> the race session dict."""
        needle = country.strip().lower()
        for s in self.sessions(year, session_name):
            hay = " ".join(str(s.get(k) or "") for k in ("country_name", "location", "circuit_short_name")).lower()
            if needle in hay:
                return s
        raise OpenF1Error(f"no {session_name} session matching '{country}' in {year}")

    def locations(self, session_key: int, driver_numbers: Iterable[int],
                  window: Optional[tuple[str, str]] = None,
                  progress: Optional[Callable[[str], None]] = None) -> list[dict]:
        """Car x/y positions for every driver. Fetched per car because one car's
        race is ~25k rows; raw rows are not cached (the built bundle is)."""
        rows: list[dict] = []
        nums = list(driver_numbers)
        for i, num in enumerate(nums, start=1):
            filters = [("date", ">=", window[0]), ("date", "<=", window[1])] if window else []
            if progress:
                progress(f"car locations {i}/{len(nums)} (car {num})")
            rows.extend(self.get("location", cache=False, filters=filters, session_key=session_key, driver_number=num))
        return rows

    def locations_chunked(self, session_key: int, start: datetime, end: datetime,
                          chunk_s: float = config.LOCATION_CHUNK_S,
                          progress: Optional[Callable[[str], None]] = None) -> list[dict]:
        """All cars at once, a few minutes at a time: ~8 requests for a one-hour
        session instead of one request per car (22). Same data, about half the wait."""
        rows: list[dict] = []
        n = max(1, int(((end - start).total_seconds() + chunk_s - 1) // chunk_s))
        for i in range(n):
            a = start + timedelta(seconds=i * chunk_s)
            b = min(end, a + timedelta(seconds=chunk_s))
            if progress:
                progress(f"car locations {i + 1}/{n}")
            rows.extend(self.get("location", cache=False, timeout=max(90.0, config.HTTP_TIMEOUT_S),
                                 filters=[("date", ">=", a.isoformat()), ("date", "<", b.isoformat())],
                                 session_key=session_key))
        return rows

    def race_payload(self, session_key: int, finished: bool = True, with_locations: bool = True,
                     progress: Optional[Callable[[str], None]] = None) -> dict[str, list[dict]]:
        """Fetch every endpoint needed to replay one session."""
        max_age = None if finished else config.LIVE_CACHE_TTL_S
        raw: dict[str, list[dict]] = {}
        for ep in RACE_ENDPOINTS:
            if progress:
                progress(ep)
            raw[ep] = self.get(ep, max_age_s=max_age, session_key=session_key)
        if with_locations:
            # The time window the session actually ran, from the timing data just fetched.
            stamps = [_parse(r.get("date")) for ep in ("position", "race_control") for r in raw.get(ep, [])]
            stamps += [_parse(r.get("date_start")) for r in raw.get("laps", [])]
            stamps = [t for t in stamps if t]
            try:
                if not stamps:
                    raise OpenF1Error("no timing data to place the location window")
                raw["location"] = self.locations_chunked(session_key, min(stamps) - timedelta(seconds=60),
                                                         max(stamps) + timedelta(seconds=180), progress=progress)
            except OpenF1Error as exc:
                log.warning("chunked location download failed (%s); falling back to one car at a time", exc)
                nums = sorted({int(d["driver_number"]) for d in raw["drivers"] if d.get("driver_number") is not None})
                try:
                    raw["location"] = self.locations(session_key, nums, progress=progress)
                except OpenF1Error as exc2:
                    # Timing is what matters; open the session without the track map.
                    log.warning("car locations unavailable (%s); the session opens without a track map", exc2)
                    raw["location"] = []
                    raw["_map_error"] = str(exc2)
        return raw
