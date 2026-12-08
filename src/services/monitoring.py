"""Monitoring service for generating and filtering competitor follow-up actions."""
from typing import Dict, List, Optional

from src.models.competitor import Competitor
from src.models.followup import FollowUp
from src.services.analyzer import analyze_competitors


class MonitoringService:
    """Produces and filters follow-up monitoring actions for competitors."""

    def generate_followups(
        self,
        competitors: List[Competitor],
        priority_filter: Optional[str] = None,
    ) -> List[FollowUp]:
        """Generate follow-ups for competitors, optionally filtered by priority (P1/P2/P3)."""
        analysis = analyze_competitors(competitors)
        followups: List[FollowUp] = list(analysis["followups"])

        for comp in competitors:
            if comp.stars >= 1000:
                followups.append(
                    FollowUp(
                        id=f"followup-{comp.id}-release",
                        competitor_id=comp.id,
                        action=f"Track {comp.name} release notes and breaking API changes",
                        priority="P1",
                    )
                )
            elif comp.provider_count == 0:
                followups.append(
                    FollowUp(
                        id=f"followup-{comp.id}-audit",
                        competitor_id=comp.id,
                        action=f"Audit {comp.name} README for supported provider list",
                        priority="P3",
                    )
                )

        if priority_filter:
            normalized = priority_filter.upper()
            followups = [fu for fu in followups if fu.priority == normalized]

        return followups

    def summarize_by_competitor(
        self, followups: List[FollowUp]
    ) -> Dict[str, List[FollowUp]]:
        """Group follow-up actions by competitor_id."""
        grouped: Dict[str, List[FollowUp]] = {}
        for fu in followups:
            grouped.setdefault(fu.competitor_id, []).append(fu)
        return grouped
