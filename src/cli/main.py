"""CLI entry point for the Free LLM API Competitive Intelligence tool."""
import argparse
from dataclasses import asdict
from pathlib import Path
from typing import Any, Dict, List

from src.models.competitor import Competitor
from src.services.github import get_repositories
from src.services.monitoring import MonitoringService
from src.services.report import generate_report
from src.utils.cache import (
    init_cache,
    is_cache_fresh,
    load_all_competitors,
    save_competitor,
)
from src.utils.logging_config import configure_logging

SAMPLE_DRY_RUN_REPOS: List[Dict[str, Any]] = [
    {
        "id": "dryrun-1",
        "full_name": "cheahjs/free-llm-api-resources",
        "description": "List of free LLM inference providers and APIs",
        "stars": 4200,
        "forks": 310,
        "updated_at": "2026-12-08T00:00:00Z",
        "html_url": "https://github.com/cheahjs/free-llm-api-resources",
        "homepage": "https://github.com/cheahjs/free-llm-api-resources",
    },
    {
        "id": "dryrun-2",
        "full_name": "zukixa/cool-ai-stuff",
        "description": "Curated free AI & OpenAI-compatible endpoints",
        "stars": 1800,
        "forks": 140,
        "updated_at": "2026-12-07T00:00:00Z",
        "html_url": "https://github.com/zukixa/cool-ai-stuff",
        "homepage": "https://github.com/zukixa/cool-ai-stuff",
    },
]


def _dict_to_competitor(row: Dict[str, Any]) -> Competitor:
    full_name = row.get("full_name") or row.get("name") or "unknown/repo"
    source_url = row.get("source_url") or row.get("html_url") or row.get("homepage") or f"https://github.com/{full_name}"
    updated_at = row.get("updated_at") or ""
    return Competitor(
        id=str(row.get("id") or full_name),
        name=row.get("name") or full_name.split("/")[-1],
        full_name=full_name,
        description=row.get("description") or "",
        stars=int(row.get("stars") or 0),
        forks=int(row.get("forks") or 0),
        homepage=row.get("homepage") or source_url,
        updated_at=updated_at,
        provider_count=int(row.get("provider_count") or 0),
        api_count=int(row.get("api_count") or 0),
        key_differentiator=row.get("key_differentiator") or (row.get("description") or "")[:80],
        last_updated=row.get("last_updated") or (updated_at[:10] if updated_at else "N/A"),
        source_url=source_url,
    )


def main(argv: List[str] = None) -> int:
    configure_logging()
    parser = argparse.ArgumentParser(
        description="Free LLM API Competitive Intelligence CLI"
    )
    parser.add_argument(
        "--topic",
        default="free-llm-api",
        help="GitHub topic to search (default: free-llm-api)",
    )
    parser.add_argument(
        "--output",
        default="specs/free-llm-api-competitive-intel/competitive_intel_report.md",
        help="Output markdown file",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=6,
        help="Maximum number of competitors to include (default: 6)",
    )
    parser.add_argument(
        "--no-cache",
        action="store_true",
        help="Skip cache and fetch fresh data",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Generate report from deterministic sample fixtures without network calls",
    )
    parser.add_argument(
        "--list-followups",
        action="store_true",
        help="Print generated follow-up monitoring actions",
    )
    parser.add_argument(
        "--priority",
        choices=["P1", "P2", "P3"],
        default=None,
        help="Filter follow-up actions by priority",
    )
    args = parser.parse_args(argv)

    db_path = init_cache()

    if args.dry_run:
        competitors = [_dict_to_competitor(r) for r in SAMPLE_DRY_RUN_REPOS[: args.limit]]
    elif args.no_cache or not is_cache_fresh(db_path):
        repos = get_repositories(args.topic, per_page=max(args.limit, 6))
        competitors = []
        for repo in repos[: args.limit]:
            comp = _dict_to_competitor(repo)
            competitors.append(comp)
            save_competitor(asdict(comp), db_path=db_path)
    else:
        rows = load_all_competitors(db_path=db_path)
        competitors = [_dict_to_competitor(r) for r in rows[: args.limit]]

    if args.list_followups:
        monitor = MonitoringService()
        followups = monitor.generate_followups(competitors, priority_filter=args.priority)
        for fu in followups:
            print(f"[{fu.priority}] ({fu.competitor_id}) {fu.action}")

    report = generate_report(competitors)
    output_path = Path(args.output)
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(report, encoding="utf-8")
    print("Competitive Intel report generated successfully")
    print(f"Report saved to {output_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
