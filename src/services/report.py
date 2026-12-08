"""Report generation service for competitive intelligence reports."""
from typing import List, Dict, Any
from src.models.competitor import Competitor
from src.services.analyzer import analyze_competitors


def generate_report(competitors: List[Competitor]) -> str:
    """
    Generate a markdown competitive intelligence report.

    Args:
        competitors: List of Competitor objects

    Returns:
        Markdown-formatted report string.
    """
    analysis = analyze_competitors(competitors)

    lines = []
    lines.append("# Competitive Intel Report")
    lines.append("")
    lines.append("## Comparison Table")
    lines.append("")
    lines.append("| Platform | Providers | APIs | Key Differentiator | Last Updated |")
    lines.append("|----------|-----------|------|---------------------|--------------|")
    for row in analysis['comparison']:
        lines.append(f"| {row['platform']} | {row['providers']} | {row['apis']} | {row['key_differentiator']} | {row['last_updated']} |")

    lines.append("")
    lines.append("## Alerts")
    lines.append("")
    for alert in analysis['alerts']:
        lines.append(f"- **{alert.type}**: {alert.message} (severity: {alert.severity})")

    lines.append("")
    lines.append("## Suggested Follow-Ups")
    lines.append("")
    for fu in analysis['followups']:
        lines.append(f"- **{fu.action}** (priority: {fu.priority})")

    lines.append("")
    lines.append("## Sources")
    lines.append("")
    for comp in competitors:
        lines.append(f"- {comp.source_url}")

    return "\n".join(lines)
