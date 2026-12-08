"""API model representing a distinct API offering for a competitor."""
from dataclasses import dataclass
from typing import Optional


@dataclass
class API:
    """Represents a distinct API offering counted for a competitor.

    Attributes:
        id: Unique identifier
        name: API name
        competitor_id: Reference to Competitor
        source_url: API source URL
    """
    id: str
    name: str
    competitor_id: str
    source_url: Optional[str] = None

    def __post_init__(self):
        """Validate required fields."""
        if not self.id:
            raise ValueError("API.id is required")
        if not self.name:
            raise ValueError("API.name is required")
        if not self.competitor_id:
            raise ValueError("API.competitor_id is required")
