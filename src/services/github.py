"""GitHub API service for fetching competitor data from the free-llm-api topic."""
import logging
import os
import time
from typing import Any, Dict, List, Optional

import requests

logger = logging.getLogger("reap.competitive_intel.github")


class GitHubAPIError(Exception):
    """Raised when GitHub API returns an error."""


def get_github_token(explicit_token: Optional[str] = None) -> Optional[str]:
    """Resolve GitHub API token from explicit argument or GITHUB_API_TOKEN env var."""
    token = explicit_token if explicit_token is not None else os.getenv("GITHUB_API_TOKEN")
    return token.strip() if token and token.strip() else None


def get_repositories(
    topic: str = "free-llm-api",
    token: Optional[str] = None,
    per_page: int = 30,
) -> List[Dict[str, Any]]:
    """Search for repositories with the given GitHub topic."""
    resolved_token = get_github_token(token)
    headers = {
        "User-Agent": "REAP-Competitive-Intel",
        "Accept": "application/vnd.github.v3+json",
    }
    if resolved_token:
        headers["Authorization"] = f"token {resolved_token}"

    url = "https://api.github.com/search/repositories"
    params = {"q": f"topic:{topic}", "per_page": per_page, "sort": "stars", "order": "desc"}

    max_retries = 3
    for attempt in range(max_retries):
        try:
            response = requests.get(url, headers=headers, params=params, timeout=15)
            if response.status_code in (403, 429):
                retry_after = response.headers.get("Retry-After")
                reset_time = response.headers.get("X-RateLimit-Reset")
                wait_time = 2 ** attempt
                if retry_after and retry_after.isdigit():
                    wait_time = int(retry_after)
                elif reset_time and reset_time.isdigit():
                    wait_time = max(1, int(reset_time) - int(time.time()) + 1)
                logger.warning("GitHub API rate limited (%s), waiting %ss", response.status_code, min(wait_time, 60))
                if attempt < max_retries - 1:
                    time.sleep(min(wait_time, 60))
                    continue

            if response.status_code == 404:
                logger.warning("GitHub topic %s returned 404; returning empty list", topic)
                return []

            response.raise_for_status()
            data = response.json()
            repos: List[Dict[str, Any]] = []
            for item in data.get("items", []):
                html_url = item.get("html_url", "")
                repos.append({
                    "id": str(item.get("id", "")),
                    "full_name": item.get("full_name", ""),
                    "description": item.get("description") or "",
                    "stars": item.get("stargazers_count", 0),
                    "forks": item.get("forks_count", 0),
                    "updated_at": item.get("updated_at", ""),
                    "homepage": item.get("homepage") or html_url,
                    "html_url": html_url,
                })
            return repos
        except requests.exceptions.RequestException as e:
            if attempt == max_retries - 1:
                raise GitHubAPIError(
                    f"Failed to fetch repositories after {max_retries} attempts: {e}"
                ) from e
            time.sleep(2 ** attempt)

    return []
