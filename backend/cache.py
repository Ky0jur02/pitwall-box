"""SQLite storage: an HTTP response cache plus a table of built replay bundles."""
from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Optional

SCHEMA = """
CREATE TABLE IF NOT EXISTS http_cache (
    url         TEXT PRIMARY KEY,
    body        TEXT NOT NULL,
    fetched_at  REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
    session_key   INTEGER PRIMARY KEY,
    meeting_key   INTEGER,
    year          INTEGER NOT NULL,
    session_name  TEXT NOT NULL,
    session_type  TEXT,
    country_name  TEXT,
    location      TEXT,
    circuit       TEXT,
    date_start    TEXT,
    date_end      TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_year ON sessions(year);

CREATE TABLE IF NOT EXISTS bundles (
    session_key  INTEGER PRIMARY KEY REFERENCES sessions(session_key),
    built_at     REAL NOT NULL,
    size_bytes   INTEGER NOT NULL,
    body         TEXT NOT NULL
);
"""


def bundle_usable(bundle: dict) -> bool:
    """A session worth saving: drivers and laps, plus positions for a race or sprint."""
    if not bundle or not bundle.get("drivers") or not bundle.get("laps"):
        return False
    kind = ((bundle.get("session") or {}).get("type") or "").lower()
    if kind in ("race", "sprint") and not bundle.get("positions"):
        return False
    return True


class Store:
    """Thread-safe wrapper around one SQLite file."""

    def __init__(self, db_path: Path | str):
        self.db_path = str(db_path)
        if self.db_path != ":memory:":
            Path(self.db_path).parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(self.db_path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.executescript(SCHEMA)

    # ---- HTTP cache -------------------------------------------------------
    def get_http(self, url: str, max_age_s: Optional[float]) -> Optional[Any]:
        """Return cached JSON for url, or None if missing/expired.
        max_age_s=None means "never expires"."""
        with self._lock:
            row = self._conn.execute(
                "SELECT body, fetched_at FROM http_cache WHERE url = ?", (url,)
            ).fetchone()
        if row is None:
            return None
        if max_age_s is not None and time.time() - row["fetched_at"] > max_age_s:
            return None
        return json.loads(row["body"])

    def put_http(self, url: str, payload: Any) -> None:
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT OR REPLACE INTO http_cache(url, body, fetched_at) VALUES (?, ?, ?)",
                (url, json.dumps(payload), time.time()),
            )

    # ---- Sessions ---------------------------------------------------------
    def upsert_sessions(self, sessions: list[dict]) -> None:
        rows = [
            (
                s.get("session_key"), s.get("meeting_key"), s.get("year"),
                s.get("session_name") or "", s.get("session_type"),
                s.get("country_name"), s.get("location"),
                s.get("circuit_short_name"), s.get("date_start"), s.get("date_end"),
            )
            for s in sessions
            if s.get("session_key") is not None and s.get("year") is not None
        ]
        with self._lock, self._conn:
            self._conn.executemany(
                """INSERT OR REPLACE INTO sessions
                   (session_key, meeting_key, year, session_name, session_type,
                    country_name, location, circuit, date_start, date_end)
                   VALUES (?,?,?,?,?,?,?,?,?,?)""",
                rows,
            )

    def list_sessions(self, year: int, session_name: Optional[str] = None) -> list[dict]:
        sql = "SELECT * FROM sessions WHERE year = ?"
        args: list[Any] = [year]
        if session_name:
            sql += " AND session_name = ?"
            args.append(session_name)
        sql += " ORDER BY date_start"
        with self._lock:
            return [dict(r) for r in self._conn.execute(sql, args).fetchall()]

    def get_session(self, session_key: int) -> Optional[dict]:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM sessions WHERE session_key = ?", (session_key,)
            ).fetchone()
        return dict(row) if row else None

    # ---- Bundles ----------------------------------------------------------
    def purge_empty(self) -> dict:
        """Drop saved sessions that have no timing in them, and empty API answers,
        so they are downloaded again instead of opening blank forever."""
        dropped = []
        with self._lock:
            rows = self._conn.execute("SELECT session_key, body FROM bundles").fetchall()
        for row in rows:
            try:
                ok = bundle_usable(json.loads(row["body"]))
            except ValueError:
                ok = False
            if not ok:
                dropped.append(row["session_key"])
        with self._lock, self._conn:
            for k in dropped:
                self._conn.execute("DELETE FROM bundles WHERE session_key = ?", (k,))
            n_http = self._conn.execute("DELETE FROM http_cache WHERE body = '[]'").rowcount
        return {"bundles": dropped, "empty_answers": n_http}

    def delete_bundle(self, session_key: int) -> None:
        with self._lock, self._conn:
            self._conn.execute("DELETE FROM bundles WHERE session_key = ?", (session_key,))

    def get_bundle(self, session_key: int) -> Optional[dict]:
        with self._lock:
            row = self._conn.execute(
                "SELECT body FROM bundles WHERE session_key = ?", (session_key,)
            ).fetchone()
        return json.loads(row["body"]) if row else None

    def bundle_keys(self) -> list[int]:
        with self._lock:
            return [r[0] for r in self._conn.execute("SELECT session_key FROM bundles").fetchall()]

    def put_bundle(self, session_key: int, bundle: dict) -> None:
        if not bundle_usable(bundle):
            return  # never save a blank session; it would block a proper download later
        body = json.dumps(bundle, separators=(",", ":"))
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT OR REPLACE INTO bundles(session_key, built_at, size_bytes, body) "
                "VALUES (?, ?, ?, ?)",
                (session_key, time.time(), len(body), body),
            )

    def close(self) -> None:
        self._conn.close()
