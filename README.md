# Free LLM API Competitive Intelligence

A CLI tool that analyzes free LLM API competitors from GitHub's `free-llm-api` topic and generates a competitive intelligence report.

## Overview

This tool discovers free LLM API repositories tagged with `free-llm-api` on GitHub, collects metadata (stars, forks, descriptions), and produces a comprehensive markdown report with:

- **Comparison table** of competitors (providers, APIs, key differentiators, last updated)
- **Alerts** for notable changes (most popular, recently updated)
- **Suggested follow-up actions** for ongoing monitoring
- **Source citations** for all data points

## Features

- ✅ GitHub API integration with rate limit handling and exponential backoff
- ✅ SQLite caching with 1-hour TTL for performance
- ✅ Competitor, Provider, API, Alert, and FollowUp data models with validation
- ✅ Structured markdown report generation
- ✅ CLI interface with configurable topic, output, and cache options
- ✅ Competitive intelligence analysis (most popular, recently updated detection)
- ✅ Suggested monitoring actions per competitor

## Installation

```bash
# Clone the repository
git clone https://github.com/your-username/REAP-Competitive-Intel.git
cd REAP-Competitive-Intel

# Install dependencies
pip3 install -r requirements.txt
```

## Setup

Set your GitHub API token (optional but recommended for higher rate limits):

```bash
export GITHUB_API_TOKEN=your_github_personal_token
```

## Usage

### Basic run (uses cache if available)

```bash
python3 -m src.cli.main
```

### Fetch fresh data (bypass cache)

```bash
python3 -m src.cli.main --no-cache
```

### Custom output and topic

```bash
python3 -m src.cli.main --output my_report.md --topic free-llm-api
```

### Expected output

The tool generates a markdown report containing:

- Comparison table of all competitors
- Alerts for notable changes
- Suggested follow-up monitoring actions
- Source citations for all data points

## Architecture

### Project Structure

```
src/
├── models/         # Data models (Competitor, Provider, API, Alert, FollowUp)
├── services/       # Business logic (GitHub client, Analyzer, Report)
├── cli/            # Command-line interface
└── utils/          # Utilities (SQLite cache)
```

### Data Flow

1. **Cache check**: Load competitors from SQLite cache (if not bypassed)
2. **GitHub API**: Fetch repos from `free-llm-api` topic with rate limit handling
3. **Model creation**: Populate Competitor/Provider/API entities
4. **Analysis**: Generate comparison table, alerts, and follow-ups
5. **Report**: Output markdown with source citations

### Rate Limit Handling

- Respects GitHub `X-RateLimit-Remaining` and `X-RateLimit-Reset` headers
- Exponential backoff on 403 responses (2s, 4s, 8s...)
- User-Agent set to `REAP-Competitive-Intel`

### Caching

- SQLite database at `data/cache/competitors.db`
- 1-hour TTL for cached data
- `save_competitor()`, `load_all_competitors()`, `clear_cache()` utilities

## Design Decisions

### Scope

Competitor discovery includes:
- GitHub `free-llm-api` topic
- Curated lists (awesome-free-llm-apis, etc.)
- Direct provider sites

### Error Handling

- Log errors and skip failed competitors
- Continue with partial results
- Never crash on individual repo fetch failures

### Constitution (REAP LLM Gateway compliance)

- Free-tier-only routing
- Atomic quota integrity
- Secret hygiene (no token logging)
- Multi-protocol support (GitHub public API)
- Contract-first verification

## Development

### Prerequisites

- Python 3.11+
- Git installed

### Running Tests

```bash
# Run all tests
pytest

# With coverage
pytest --cov=src
```

### Adding New Features

1. Add model to `src/models/` following existing patterns
2. Add service logic to `src/services/`
3. Update CLI in `src/cli/main.py`
4. Update cache in `src/utils/cache.py`
5. Run `python3 -m src.cli.main` to verify

## Output Example

The generated report includes:

- **Comparison Table**: Platform, Providers, APIs, Key Differentiator, Last Updated
- **Alerts**: Most popular competitor, recently updated competitors
- **Follow-Ups**: Monitor each competitor for new models/pricing, check for provider onboarding
- **Sources**: GitHub URLs for all discovered competitors

## License

MIT License - feel free to use and modify for your own competitive intelligence needs.

## Screenshots

### Dashboard
![Dashboard](dashboard.png)

### Settings
![Settings](settings.png)
