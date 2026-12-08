"""Unit tests for Competitive Intel domain models."""
import pytest

from src.models.alert import Alert
from src.models.api import API
from src.models.competitor import Competitor
from src.models.followup import FollowUp
from src.models.provider import Provider


def test_competitor_valid_and_constraints():
    comp = Competitor(
        id="1",
        name="free-llm-api-resources",
        full_name="cheahjs/free-llm-api-resources",
        stars=4200,
        forks=310,
        provider_count=12,
        api_count=15,
        source_url="https://github.com/cheahjs/free-llm-api-resources",
    )
    assert comp.name == "free-llm-api-resources"

    with pytest.raises(ValueError, match="Competitor.id"):
        Competitor(id="", name="a", full_name="o/a", source_url="https://github.com/o/a")

    with pytest.raises(ValueError, match="Competitor.stars"):
        Competitor(id="1", name="a", full_name="o/a", source_url="https://github.com/o/a", stars=-1)


def test_provider_and_api_models():
    prov = Provider(id="p1", name="Groq", competitor_id="1", source_url="https://groq.com")
    api = API(id="a1", name="Chat Completions", competitor_id="1", source_url="https://api.groq.com")
    assert prov.name == "Groq"
    assert api.name == "Chat Completions"

    with pytest.raises(ValueError, match="Provider.competitor_id"):
        Provider(id="p1", name="Groq", competitor_id="")

    with pytest.raises(ValueError, match="API.name"):
        API(id="a1", name="", competitor_id="1")


def test_alert_and_followup_models():
    alert = Alert(id="al1", competitor_id="1", type="most_popular", message="Top repo", severity="info")
    fu = FollowUp(id="fu1", competitor_id="1", action="Monitor pricing", priority="P1")
    assert alert.severity == "info"
    assert fu.priority == "P1"

    with pytest.raises(ValueError, match="Alert.severity"):
        Alert(id="al1", competitor_id="1", type="x", message="y", severity="urgent")

    with pytest.raises(ValueError, match="FollowUp.priority"):
        FollowUp(id="fu1", competitor_id="1", action="Monitor", priority="P9")
