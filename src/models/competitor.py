"""Competitor model representing a free LLM API platform or project.

Identified from the GitHub `free-llm-api` topic.
"""
from dataclasses import dataclass
from datetime import datetime
from typing import Optional


@dataclass
class Competitor:
    """Represents a free LLM API competitor.

    Attributes:
        id: Unique identifier (GitHub full_name)
        name: Repository name
        full_name: GitHub full_name (owner/repo)
        description: Repository description
        stars: Stargazer count (>= 0)
        forks: Fork count (>= 0)
        homepage: Project homepage URL
        updated_at: Last update timestamp
        provider_count: Number of providers (>= 0)
        api_count: Number of APIs (>= 0)
        key_differentiator: Key differentiator description
        last_updated: Last data update date
        source_url: GitHub repository URL
    """
    id: str
    name: str
    full_name: str
    description: Optional[str] = None
    stars: int = 0
    forks: int = 0
    homepage: Optional[str] = None
    updated_at: str = ""
    provider_count: int = 0
    api_count: int = 0
    key_differentiator: Optional[str] = None
    last_updated: str = ""
    source_url: str = ""

    def __post_init__(self):
        """Validate required fields and constraints."""
        if not self.id:
            raise ValueError("Competitor.id is required")
        if not self.name:
            raise ValueError("Competitor.name is required")
        if not self.full_name:
            raise ValueError("Competitor.full_name is required")
        if not self.source_url:
            raise ValueError("Competitor.source_url is required")
        if self.stars < 0:
            raise ValueError("Competitor.stars must be >= 0")
        if self.forks < 0:
            raise ValueError("Competitor.forks must be >= 0")
        if self.provider_count < 0:
            raise ValueError("Competitor.provider_count must be >= 0")
        if self.api_count < 0:
            raise ValueError("Competitor.api_count must be >= 0")
