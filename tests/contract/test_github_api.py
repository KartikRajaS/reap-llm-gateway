"""Contract tests for the GitHub API client."""
from unittest.mock import MagicMock, patch

import pytest
import requests

from src.services.github import GitHubAPIError, get_repositories


def test_get_repositories_sends_token_and_parses_items(monkeypatch):
    monkeypatch.setenv("GITHUB_API_TOKEN", "ghp_test_token")
    mock_resp = MagicMock()
    mock_resp.status_code = 200
    mock_resp.json.return_value = {
        "items": [
            {
                "id": 101,
                "full_name": "owner/free-llm",
                "description": "Free LLM list",
                "stargazers_count": 900,
                "forks_count": 45,
                "updated_at": "2026-12-08T10:00:00Z",
                "html_url": "https://github.com/owner/free-llm",
            }
        ]
    }
    mock_resp.raise_for_status.return_value = None

    with patch("src.services.github.requests.get", return_value=mock_resp) as mock_get:
        repos = get_repositories("free-llm-api")

    assert len(repos) == 1
    assert repos[0]["full_name"] == "owner/free-llm"
    assert repos[0]["stars"] == 900
    headers = mock_get.call_args.kwargs["headers"]
    assert headers["Authorization"] == "token ghp_test_token"
    assert headers["User-Agent"] == "REAP-Competitive-Intel"


def test_get_repositories_retries_on_429_then_succeeds():
    rate_limited = MagicMock(status_code=429, headers={"Retry-After": "0"})
    ok_resp = MagicMock(status_code=200)
    ok_resp.json.return_value = {"items": []}
    ok_resp.raise_for_status.return_value = None

    with patch("src.services.github.requests.get", side_effect=[rate_limited, ok_resp]), patch(
        "src.services.github.time.sleep"
    ):
        repos = get_repositories("free-llm-api", token="t")
    assert repos == []


def test_get_repositories_raises_after_max_retries():
    with patch(
        "src.services.github.requests.get",
        side_effect=requests.exceptions.ConnectionError("network down"),
    ), patch("src.services.github.time.sleep"):
        with pytest.raises(GitHubAPIError, match="Failed to fetch repositories"):
            get_repositories("free-llm-api")
