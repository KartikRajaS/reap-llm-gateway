"""Alert model representing a notable observation about a competitor."""
from dataclasses import dataclass


@dataclass
class Alert:
    """Represents a notable observation about a competitor.

    Attributes:
        id: Unique identifier
        competitor_id: Reference to Competitor
        type: Alert type (e.g., "most_popular", "recently_updated")
        message: Alert description
        severity: Severity level (info, warning, critical)
    """
    id: str
    competitor_id: str
    type: str
    message: str
    severity: str

    def __post_init__(self):
        """Validate required fields and severity enum."""
        if not self.id:
            raise ValueError("Alert.id is required")
        if not self.competitor_id:
            raise ValueError("Alert.competitor_id is required")
        if not self.type:
            raise ValueError("Alert.type is required")
        if not self.message:
            raise ValueError("Alert.message is required")
        if self.severity not in ('info', 'warning', 'critical'):
            raise ValueError("Alert.severity must be one of: info, warning, critical")
