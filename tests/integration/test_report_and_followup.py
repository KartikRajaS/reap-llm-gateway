"""Integration tests for report generation and CLI execution."""
from src.cli.main import main
from src.models.competitor import Competitor
from src.services.report import generate_report


def test_generate_report_includes_table_alerts_followups_and_sources():
    competitors = [
        Competitor(
            id="1",
            name="free-llm-api-resources",
            full_name="cheahjs/free-llm-api-resources",
            stars=4200,
            forks=310,
            updated_at="2026-12-08T00:00:00Z",
            provider_count=10,
            api_count=20,
            key_differentiator="Curated free provider list",
            last_updated="2026-12-08",
            source_url="https://github.com/cheahjs/free-llm-api-resources",
        )
    ]

    report = generate_report(competitors)
    assert "# Competitive Intel Report" in report
    assert "| free-llm-api-resources | 10 | 20 | Curated free provider list | 2026-12-08 |" in report
    assert "## Alerts" in report
    assert "## Suggested Follow-Ups" in report
    assert "https://github.com/cheahjs/free-llm-api-resources" in report


def test_cli_dry_run_and_list_followups(tmp_path, capsys):
    out_file = tmp_path / "report.md"
    exit_code = main(
        ["--dry-run", "--list-followups", "--priority", "P1", "--output", str(out_file)]
    )
    assert exit_code == 0
    assert out_file.exists()
    content = out_file.read_text(encoding="utf-8")
    assert "free-llm-api-resources" in content
    captured = capsys.readouterr().out
    assert "[P1]" in captured
    assert "Competitive Intel report generated successfully" in captured
