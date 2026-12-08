"""Unit tests for MonitoringService and SQLite cache TTL."""
import time

from src.models.competitor import Competitor
from src.services.monitoring import MonitoringService
from src.utils.cache import clear_cache, init_cache, is_cache_fresh, load_all_competitors, save_competitor


def _sample_competitor(cid: str = "c1", stars: int = 1500) -> Competitor:
    return Competitor(
        id=cid,
        name=f"repo-{cid}",
        full_name=f"org/repo-{cid}",
        stars=stars,
        forks=50,
        provider_count=5,
        api_count=8,
        source_url=f"https://github.com/org/repo-{cid}",
    )


def test_monitoring_service_generates_and_filters_followups():
    service = MonitoringService()
    comps = [_sample_competitor("1", stars=1500), _sample_competitor("2", stars=10)]
    comps[1].provider_count = 0

    all_followups = service.generate_followups(comps)
    assert len(all_followups) == 6

    p1_only = service.generate_followups(comps, priority_filter="P1")
    assert all(f.priority == "P1" for f in p1_only)
    assert len(p1_only) == 3

    grouped = service.summarize_by_competitor(all_followups)
    assert set(grouped.keys()) == {"1", "2"}


def test_sqlite_cache_ttl_and_roundtrip(tmp_path):
    db_file = str(tmp_path / "test_competitors.db")
    init_cache(db_file)
    assert not is_cache_fresh(db_file)

    save_competitor(
        {
            "id": "c1",
            "name": "repo-1",
            "full_name": "org/repo-1",
            "stars": 100,
            "source_url": "https://github.com/org/repo-1",
            "cached_at": time.time(),
        },
        db_path=db_file,
    )
    assert is_cache_fresh(db_file, ttl_seconds=3600)
    rows = load_all_competitors(db_file)
    assert len(rows) == 1
    assert rows[0]["full_name"] == "org/repo-1"

    save_competitor(
        {
            "id": "c1",
            "name": "repo-1",
            "full_name": "org/repo-1",
            "stars": 100,
            "source_url": "https://github.com/org/repo-1",
            "cached_at": time.time() - 7200,
        },
        db_path=db_file,
    )
    assert not is_cache_fresh(db_file, ttl_seconds=3600)

    clear_cache(db_file)
    assert load_all_competitors(db_file) == []
