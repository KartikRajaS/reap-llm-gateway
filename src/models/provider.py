"""Provider model representing a distinct upstream provider for a competitor."""
from dataclasses import dataclass
from typing import Optional


@dataclass
class Provider:
    """Represents a distinct upstream provider counted for a competitor.

    Attributes:
        id: Unique identifier
        name: Provider name
        competitor_id: Reference to Competitor
        source_url: Provider source URL
    """
    id: str
    name: str
    competitor_id: str
    source_url: Optional[str] = None

    def __post_init__(self):
        """Validate required fields."""
        if not self.id:
            raise ValueError("Provider.id is required")
        if not self.name:
            raise ValueError("Provider.name is required")
        if not self.competitor_id:
            raise ValueError("Provider.competitor_id is required")
