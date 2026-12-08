"""SQLite cache utilities for competitor data."""
import sqlite3
import time
from pathlib import Path
from typing import List, Optional

DEFAULT_TTL_SECONDS = 3600


def init_cache(db_path: Optional[str] = None) -> str:
    """Initialize the SQLite cache database with 1-hour TTL support."""
    if db_path is None:
        db_path = str(Path("data/cache/competitors.db"))
    Path(db_path).parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db_path)
    cursor = conn.cursor()
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS competitor (
            id TEXT PRIMARY KEY,
            name TEXT,
            full_name TEXT,
            description TEXT,
            stars INTEGER,
            forks INTEGER,
            homepage TEXT,
            updated_at TEXT,
            provider_count INTEGER,
            api_count INTEGER,
            key_differentiator TEXT,
            last_updated TEXT,
            source_url TEXT,
            cached_at REAL
        )
    """)
    cursor.execute("PRAGMA table_info(competitor)")
    columns = {row[1] for row in cursor.fetchall()}
    if "cached_at" not in columns:
        cursor.execute("ALTER TABLE competitor ADD COLUMN cached_at REAL")
    conn.commit()
    conn.close()
    return db_path


def save_competitor(comp: dict, db_path: Optional[str] = None) -> None:
    """Save a single competitor row to the cache."""
    if db_path is None:
        db_path = init_cache()
    else:
        init_cache(db_path)
    conn = sqlite3.connect(db_path)
    cursor = conn.cursor()
    cursor.execute(
        """
        INSERT OR REPLACE INTO competitor
        (id, name, full_name, description, stars, forks, homepage, updated_at,
         provider_count, api_count, key_differentiator, last_updated, source_url, cached_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        [
            comp.get("id", ""),
            comp.get("name", ""),
            comp.get("full_name", ""),
            comp.get("description", ""),
            comp.get("stars", 0),
            comp.get("forks", 0),
            comp.get("homepage", ""),
            comp.get("updated_at", ""),
            comp.get("provider_count", 0),
            comp.get("api_count", 0),
            comp.get("key_differentiator", ""),
            comp.get("last_updated", ""),
            comp.get("source_url", ""),
            comp.get("cached_at", time.time()),
        ],
    )
    conn.commit()
    conn.close()


def is_cache_fresh(db_path: Optional[str] = None, ttl_seconds: int = DEFAULT_TTL_SECONDS) -> bool:
    """Return True if the cache has rows and the newest entry is within ttl_seconds."""
    if db_path is None:
        db_path = init_cache()
    else:
        init_cache(db_path)
    conn = sqlite3.connect(db_path)
    cursor = conn.cursor()
    cursor.execute("SELECT MAX(cached_at), COUNT(*) FROM competitor")
    row = cursor.fetchone()
    conn.close()
    if not row or not row[1] or row[0] is None:
        return False
    return (time.time() - float(row[0])) <= ttl_seconds


def load_all_competitors(db_path: Optional[str] = None) -> List[dict]:
    """Load all competitor rows from the cache."""
    if db_path is None:
        db_path = init_cache()
    else:
        init_cache(db_path)
    conn = sqlite3.connect(db_path)
    cursor = conn.cursor()
    cursor.execute("SELECT * FROM competitor")
    rows = cursor.fetchall()
    cols = [desc[0] for desc in cursor.description]
    conn.close()
    return [dict(zip(cols, row)) for row in rows]


def clear_cache(db_path: Optional[str] = None) -> None:
    """Clear all cached competitor data."""
    if db_path is None:
        db_path = init_cache()
    else:
        init_cache(db_path)
    conn = sqlite3.connect(db_path)
    cursor = conn.cursor()
    cursor.execute("DELETE FROM competitor")
    conn.commit()
    conn.close()
