"""FollowUp model representing a suggested monitoring action for a competitor."""
from dataclasses import dataclass


@dataclass
class FollowUp:
    """Represents a suggested monitoring action for a competitor.

    Attributes:
        id: Unique identifier
        competitor_id: Reference to Competitor
        action: Suggested follow-up action
        priority: Priority level (P1, P2, P3)
    """
    id: str
    competitor_id: str
    action: str
    priority: str

    def __post_init__(self):
        """Validate required fields and priority enum."""
        if not self.id:
            raise ValueError("FollowUp.id is required")
        if not self.competitor_id:
            raise ValueError("FollowUp.competitor_id is required")
        if not self.action:
            raise ValueError("FollowUp.action is required")
        if self.priority not in ('P1', 'P2', 'P3'):
            raise ValueError("FollowUp.priority must be one of: P1, P2, P3")
