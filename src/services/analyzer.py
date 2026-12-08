"""Data analysis service for competitive intelligence report generation."""
from typing import List, Dict, Any
from src.models.competitor import Competitor
from src.models.provider import Provider
from src.models.api import API
from src.models.alert import Alert
from src.models.followup import FollowUp


def analyze_competitors(competitors: List[Competitor]) -> Dict[str, Any]:
    """
    Analyze competitor data and generate comparison metrics.

    Args:
        competitors: List of Competitor objects

    Returns:
        Dictionary with analysis results including comparison table data,
        alerts, and follow-ups.
    """
    # Build comparison table
    comparison = []
    for comp in competitors:
        comparison.append({
            'platform': comp.name,
            'providers': comp.provider_count,
            'apis': comp.api_count,
            'key_differentiator': comp.key_differentiator or 'N/A',
            'last_updated': comp.last_updated or 'N/A',
        })

    # Generate alerts
    alerts = []
    if competitors:
        # Most popular by stars
        most_popular = max(competitors, key=lambda c: c.stars)
        alerts.append(Alert(
            id=f"alert-{most_popular.id}-popular",
            competitor_id=most_popular.id,
            type="most_popular",
            message=f"{most_popular.name} ({most_popular.stars} stars) is the most popular competitor",
            severity="info"
        ))

        # Recently updated
        for comp in competitors:
            if comp.updated_at:
                alerts.append(Alert(
                    id=f"alert-{comp.id}-updated",
                    competitor_id=comp.id,
                    type="recently_updated",
                    message=f"{comp.name} was updated on {comp.updated_at[:10]}",
                    severity="info"
                ))

    # Generate follow-ups
    followups = []
    for comp in competitors:
        followups.append(FollowUp(
            id=f"followup-{comp.id}-monitor",
            competitor_id=comp.id,
            action=f"Monitor {comp.name} for new model additions and pricing changes",
            priority="P1"
        ))
        followups.append(FollowUp(
            id=f"followup-{comp.id}-providers",
            competitor_id=comp.id,
            action=f"Check {comp.name} for new provider onboarding",
            priority="P2"
        ))

    return {
        'comparison': comparison,
        'alerts': alerts,
        'followups': followups,
    }
