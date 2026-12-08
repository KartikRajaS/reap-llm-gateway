# REAP LLM Gateway

**REAP LLM Gateway** (`Routing, Enforcement, Analytics & Proxy`) is a Dockerized, multi-protocol LLM router in Node.js (TypeScript + Express) backed by Redis (`CacheyStore`) with a React + Vite + Tailwind monitoring console (**Dashboard** & **Settings**). It lets coding agents share free-tier and local LLM quotas dynamically across providers with automatic failover, circuit breaking, streaming hedging, context trimming, and privacy guards.

The repository also includes the **Free LLM API Competitive Intelligence CLI** (`src/`) for tracking public `free-llm-api` repositories on GitHub.

---

## Table of Contents

- [Quick Start](#quick-start)
- [Gateway Configuration Variables (`.env`)](#gateway-configuration-variables-env)
- [API Endpoints, Routing Profiles & Headers](#api-endpoints-routing-profiles--headers)
- [Coding Agent Configuration & Variable Setup](#coding-agent-configuration--variable-setup)
  - [Shared Environment Variables](#shared-environment-variables)
  - [1. GitHub Copilot (Copilot CLI & VS Code Custom Endpoint)](#1-github-copilot-copilot-cli--vs-code-custom-endpoint)
  - [2. OpenCode](#2-opencode)
  - [3. Claude Code](#3-claude-code)
  - [4. OpenAI Codex CLI](#4-openai-codex-cli)
  - [5. Cursor IDE](#5-cursor-ide)
  - [6. Cline / Roo Code](#6-cline--roo-code)
  - [7. Continue.dev](#7-continuedev)
  - [8. Aider](#8-aider)
  - [9. Windsurf & Generic OpenAI / Anthropic SDKs](#9-windsurf--generic-openai--anthropic-sdks)
  - [10. MCP Clients (HTTP & Stdio)](#10-mcp-clients-http--stdio)
- [Screenshots](#screenshots)
- [Verification & Tests](#verification--tests)
- [Free LLM API Competitive Intelligence CLI (`src/`)](#free-llm-api-competitive-intelligence-cli-src)

---

## Quick Start

1. Copy `.env.example` to `.env`, set a strong `ENCRYPTION_KEY`, and optionally seed provider keys (or manage them encrypted in Redis via **Settings**):
   ```bash
   cp .env.example .env
   ```
2. Start Redis (`6378:6379`), REAP Gateway (`4000`), and Console UI (`3000`):
   ```bash
   docker compose up --build -d
   ```
3. Open the monitoring console:
   - **Dashboard & Settings UI**: `http://localhost:3000` (nginx also proxies `/v1/`, `/api/`, `/mcp`, `/health`, `/healthz`, `/readyz` to the gateway)
   - **Gateway API Base URL**: `http://localhost:4000` (OpenAI base URL: `http://localhost:4000/v1`, Anthropic base URL: `http://localhost:4000`, MCP HTTP: `http://localhost:4000/mcp`)

> **Authentication note:** When `GATEWAY_API_KEYS` is empty and no `ScopedAgentKey` is active in **Settings**, the gateway runs in **open local access** mode—any non-empty placeholder token (e.g., `reap-local-key` or `sk-dummy`) is accepted by coding agents. Once you configure `GATEWAY_API_KEYS` or create a **Scoped Agent Key**, pass that exact token via `Authorization: Bearer <token>` or `x-api-key: <token>`. URL query tokens (`?token=...`) are rejected (`401 query_token_forbidden`).

---

## Gateway Configuration Variables (`.env`)

All server variables are defined in `.env.example` and `docker-compose.yml`:

### Core, Security & Persistence

| Variable | Default | Description |
|---|---|---|
| `PORT` | `4000` | HTTP port for the Express gateway |
| `NODE_ENV` | `production` | Runtime environment (`development` / `production`) |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection string (`redis://redis:6379` inside Docker Compose) |
| `ENCRYPTION_KEY` | dev default | 32+ character secret for AES-256-GCM encryption of stored provider keys |
| `GATEWAY_API_KEYS` | *(empty)* | Comma-separated Bearer tokens required on `/v1/*`, `/api/*`, `/mcp`; empty allows open local access |
| `CORS_ORIGINS` | `http://localhost:3000,http://localhost:5173` | Allowed browser origins for the Dashboard/Settings UI |
| `LOG_RETENTION_MAX` | `5000` | Maximum retained audit log entries |
| `LOG_REDACT_SECRETS` | `true` | Redacts tokens/secrets from gateway logs |
| `AUDIT_BODY_MODE` | `redacted` | Prompt/output storage mode: `full`, `redacted`, or `metadata_only` |

### Routing, Failover, Hedging & Guards

| Variable | Default | Description |
|---|---|---|
| `MAX_FAILOVER_HOPS` | `12` | Maximum upstream routing attempts per request |
| `FIRST_TOKEN_TIMEOUT_MS` | `15000` | Time to wait for first token before hedging/failing over |
| `HEDGING_ENABLED` | `true` | Enables staggered speculative backup attempts on slow streams |
| `HEDGE_MAX_BYTES` | `65536` | Max buffered prompt bytes eligible for hedging |
| `WAIT_ON_COOLDOWN` | `true` | Briefly wait for imminent cooldown expiry when routes are saturated |
| `MAX_COOLDOWN_WAIT_MS` | `15000` | Maximum cooldown wait cap (ms) |
| `MAX_RETIRED_SKIPS` | `10` | Skip budget for quarantined/retired `404`/`410` models |
| `MAX_GLOBAL_CONCURRENCY` | `16` | Global active upstream request cap |
| `MAX_CONCURRENT_PER_KEY` | `2` | Max simultaneous requests per upstream provider API key |
| `ADMISSION_QUEUE_WAIT_MS` | `15000` | FIFO admission queue wait timeout (ms) |
| `FREE_ONLY_GUARD` | `true` | Blocks non-free / paid upstream routes |
| `KEYLESS_OPT_IN` | `false` | Enables keyless free providers (`kilo_gateway`, `ovh_ai`) |
| `RESPONSE_CACHE_TTL_SEC` | `0` | Response cache TTL in seconds (`0` disables caching; bounded up to `3600`) |
| `MCP_ENABLED` | `true` | Exposes Streamable HTTP MCP endpoints on `/mcp` |

### Seed Provider API Keys & Local Runtimes

Comma-separate multiple keys in any `*_API_KEYS` / `*_API_TOKENS` variable for automatic key rotation:

| Variable | Provider ID | Notes |
|---|---|---|
| `GEMINI_API_KEYS` | `google_gemini` | Google AI Studio (Gemini free tier; resets Midnight PT) |
| `GROQ_API_KEYS` | `groq` | GroqCloud LPU (`x-ratelimit-*` header synced) |
| `NVIDIA_NIM_API_KEYS` | `nvidia_nim` | NVIDIA NIM free prototyping tier |
| `OPENROUTER_API_KEYS` | `openrouter` | Strictly `:free` / `$0` models (shared provider pool) |
| `BAZAARLINK_API_KEYS` | `bazaarlink` | BazaarLink Free shared pool |
| `SAMBANOVA_API_KEYS` | `sambanova` | SambaNova Cloud Developer free tier |
| `ZAI_API_KEYS` | `zai_glm` | Z.AI free flash models |
| `HF_API_TOKENS` | `huggingface_router` | HuggingFace Inference Router (`router.huggingface.co/v1`) |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKENS` | `cloudflare_ai` | Cloudflare Workers AI (both variables required to auto-enable) |
| `COHERE_API_KEYS` | `cohere` | Cohere trial compatibility API |
| `CEREBRAS_API_KEYS` | `cerebras` | Cerebras Inference |
| `MISTRAL_API_KEYS` | `mistral` | Legacy Mistral free tier |
| `CODESTRAL_API_KEYS` | `mistral_codestral` | Legacy Codestral endpoint |
| `XAI_API_KEYS` | `xai_grok` | xAI Grok |
| `OLLAMA_ENABLED`, `OLLAMA_BASE_URL` | `ollama_local` | Default `false`, `http://host.docker.internal:11434/v1` |
| `LM_STUDIO_ENABLED`, `LM_STUDIO_BASE_URL` | `lm_studio` | Default `false`, `http://host.docker.internal:1234/v1` |
| `LLAMA_CPP_ENABLED`, `LLAMA_CPP_BASE_URL` | `llama_cpp` | Default `false`, `http://host.docker.internal:8080/v1` |

---

## API Endpoints, Routing Profiles & Headers

### Protocol Endpoints

| Protocol / Purpose | Method & Path |
|---|---|
| OpenAI Chat Completions | `POST http://localhost:4000/v1/chat/completions` |
| OpenAI Responses API | `POST http://localhost:4000/v1/responses` |
| OpenAI Embeddings | `POST http://localhost:4000/v1/embeddings` |
| OpenAI Model Discovery | `GET http://localhost:4000/v1/models` (append `?ready=true` for active, non-quarantined ready routes only) |
| Anthropic Messages API | `POST http://localhost:4000/v1/messages` & `POST http://localhost:4000/v1/messages/count_tokens` |
| MCP Streamable HTTP | `GET` / `POST http://localhost:4000/mcp` |
| Health & Diagnostics | `GET /health`, `GET /healthz`, `GET /readyz`, `GET /api/auth/status`, `GET /api/diagnostics/doctor` |

### Single Virtual Selector: `auto`

REAP intentionally exposes **one virtual router selector — `auto`** — instead of forcing coding agents to pick between separate `auto:*` sub-models:

- **`auto`** evaluates every request dynamically and automatically chooses the right internal strategy (`fast`, `coding`, `smart`, `reasoning`, `long`, `vision`, or `general`):
  1. **Stage 1 Deterministic Algorithm**: scores prompt severity (`LOW`, `MEDIUM`, `HIGH`, `CRITICAL`), token length, code blocks, git diffs, stack traces, tool definitions, image attachments, reasoning parameters, and domain keywords.
  2. **Stage 2 Cheaper / High-Availability Decision-Maker Model** (`hybridClassifierEnabled`): selects the cheapest healthy, highest-availability classifier model (local runtimes first, then active `LOW`/`MEDIUM`-tier classifiers ranked by preference, remaining quota headroom, and latency) to classify prompt severity and strategy cleanly, falling back silently to Stage 1 heuristics on timeout or failure.
- **`chain:<name>`**: optional user-defined fallback chains created in **Settings -> Routing -> Named Combos**.
- **Explicit catalog model ID**: any active free-tier model ID returned by `GET /v1/models`.
- **Legacy model name mapping**: third-party aliases such as `claude-opus*`, `claude-sonnet*`, `claude-haiku*`, `gpt-4o`, `gpt-4o-mini`, `o1`, and `o3` automatically normalize to `auto` so REAP selects the optimal active route dynamically.

### Optional Request & Response Headers

- **Request headers** (useful in Cursor, Continue, Cline, OpenCode, or SDK calls):
  - `Authorization: Bearer <token>` or `x-api-key: <token>` — Gateway auth key
  - `X-Agent-Id` / `X-Agent-Name` — Attribution shown in Dashboard request logs (otherwise inferred from `User-Agent`)
  - `X-Workspace-Path` — Workspace path recorded in request audit logs
  - `X-Session-Id` — Sticky session identifier (keeps multi-turn tool calls on a healthy route up to `stickySessionTtlSec`)
  - `X-REAP-Privacy: true` — Restricts `auto` routing for this request to zero-train / ZDR / local providers (`trainsOnPrompts === false`, also enforceable globally per token via **Scoped Agent Keys**)
  - `X-REAP-Spread: true` — Skips sticky session pinning to spread requests across distinct providers/models
  - `X-REAP-Cache: bypass` — Forces a fresh upstream call when response caching is enabled
- **Response headers**: `X-REAP-Provider`, `X-REAP-Model`, `X-REAP-Key-Alias`, `X-REAP-Severity`, `X-REAP-Profile` (`auto -> <selectedStrategy>`), `X-REAP-Hops`, `X-REAP-Hedged`, `X-REAP-Cache`, `X-REAP-Context-Saved-Bytes`.

---

## Coding Agent Configuration & Variable Setup

> Copy-ready agent snippets are also built directly into the web console under **Settings -> Coding Agent Setup Guide**.

### Shared Environment Variables

Add a single canonical token in `~/.zshrc` or `~/.bashrc` (use a placeholder such as `reap-local-key` when `GATEWAY_API_KEYS` is unset, or your minted `GATEWAY_API_KEYS` / `ScopedAgentKey` secret):

```bash
export REAP_BASE_URL="http://localhost:4000/v1"
export REAP_API_KEY="reap-local-key"

# Generic OpenAI / Anthropic / LiteLLM-compatible defaults
export OPENAI_BASE_URL="$REAP_BASE_URL"
export OPENAI_API_BASE="$REAP_BASE_URL"
export OPENAI_API_KEY="$REAP_API_KEY"
export ANTHROPIC_BASE_URL="http://localhost:4000"
export ANTHROPIC_AUTH_TOKEN="$REAP_API_KEY"
```

---

### 1. GitHub Copilot (Copilot CLI & VS Code Custom Endpoint)

#### Option A: GitHub Copilot CLI (Environment Variables — BYOK/BYOM)

Configure these environment variables before launching `copilot` so requests route through REAP instead of GitHub-hosted models:

```bash
export COPILOT_OFFLINE="true"
export COPILOT_PROVIDER_BASE_URL="http://localhost:4000/v1"
export COPILOT_PROVIDER_TYPE="openai"                 # "openai" (OpenAI-compatible) or "anthropic"
export COPILOT_PROVIDER_WIRE_API="completions"        # "completions" (/chat/completions) or "responses" (/responses)
export COPILOT_PROVIDER_API_KEY="${REAP_API_KEY:-reap-local-key}"
export COPILOT_MODEL="auto"

copilot
```

To use REAP's Anthropic Messages endpoint with Copilot CLI instead:

```bash
export COPILOT_OFFLINE="true"
export COPILOT_PROVIDER_BASE_URL="http://localhost:4000"
export COPILOT_PROVIDER_TYPE="anthropic"
export COPILOT_PROVIDER_API_KEY="${REAP_API_KEY:-reap-local-key}"
export COPILOT_MODEL="auto"
```

#### Option B: VS Code GitHub Copilot Chat (`chatLanguageModels.json`)

Modern VS Code Copilot uses the built-in **Custom Endpoint** provider (`Chat: Manage Language Models` -> **Add** -> **Custom Endpoint**, selecting **chat-completions** or **responses**; VS Code stores the API key in OS secret storage and references `${input:chat.lm.secret...}`):

```json
[
  {
    "name": "REAP LLM Gateway",
    "vendor": "customendpoint",
    "apiKey": "${input:chat.lm.secret.reap}",
    "apiType": "chat-completions",
    "models": [
      {
        "id": "auto",
        "name": "REAP Auto Router",
        "url": "http://localhost:4000/v1/chat/completions",
        "toolCalling": true,
        "vision": true,
        "maxInputTokens": 128000,
        "maxOutputTokens": 8192
      }
    ]
  }
]
```

> Tip: `url` in `chatLanguageModels.json` must be the full endpoint URL (`/v1/chat/completions` for `chat-completions`, or `/v1/responses` for `responses`), and `"toolCalling": true` enables Copilot Agent mode.

---

### 2. OpenCode

#### Environment Variables

You can pass a custom config path via `OPENCODE_CONFIG`, inject JSON inline with `OPENCODE_CONFIG_CONTENT`, and keep your gateway token in `REAP_API_KEY`:

```bash
export REAP_API_KEY="reap-local-key"
export OPENCODE_CONFIG="$HOME/.config/opencode/opencode.json"
opencode
```

Or inline without a config file:

```bash
export REAP_API_KEY="reap-local-key"
export OPENCODE_CONFIG_CONTENT='{"$schema":"https://opencode.ai/config.json","provider":{"local-router":{"npm":"@ai-sdk/openai-compatible","name":"REAP LLM Gateway","options":{"baseURL":"http://localhost:4000/v1","apiKey":"{env:REAP_API_KEY}"},"models":{"auto":{"name":"Auto Router"}}}},"model":"local-router/auto","small_model":"local-router/auto"}'
```

#### Config File (`~/.config/opencode/opencode.json` or `./.config/opencode/opencode.json`)

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "local-router": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "REAP LLM Gateway (Local Inference Router)",
      "options": {
        "baseURL": "http://localhost:4000/v1",
        "apiKey": "{env:REAP_API_KEY}",
        "headers": {
          "X-Agent-Id": "opencode",
          "X-Agent-Name": "OpenCode CLI"
        }
      },
      "models": {
        "auto": {
          "name": "Auto Router"
        }
      }
    }
  },
  "model": "local-router/auto",
  "small_model": "local-router/auto"
}
```

---

### 3. Claude Code

#### Shell Environment Variables

```bash
export ANTHROPIC_BASE_URL="http://localhost:4000"
export ANTHROPIC_AUTH_TOKEN="${REAP_API_KEY:-reap-local-key}"
export ANTHROPIC_MODEL="auto"
export ANTHROPIC_DEFAULT_OPUS_MODEL="auto"
export ANTHROPIC_DEFAULT_SONNET_MODEL="auto"
export ANTHROPIC_DEFAULT_HAIKU_MODEL="auto"
export CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1

claude
```

#### Persistent Config (`~/.claude/settings.json`)

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://localhost:4000",
    "ANTHROPIC_AUTH_TOKEN": "reap-local-key",
    "ANTHROPIC_MODEL": "auto",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "auto",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "auto",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "auto",
    "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY": "1"
  }
}
```

---

### 4. OpenAI Codex CLI

#### Environment Variables + `~/.codex/config.toml`

Modern Codex CLI reads the secret from the env var named by `env_key` (and optionally `CODEX_HOME` if storing config in a custom directory):

```bash
export REAP_API_KEY="reap-local-key"
# Optional: export CODEX_HOME="$HOME/.codex"
codex
```

`~/.codex/config.toml`:

```toml
model = "auto"
model_provider = "reap"

[model_providers.reap]
name = "REAP Free Gateway"
base_url = "http://localhost:4000/v1"
wire_api = "responses"
env_key = "REAP_API_KEY"
```

---

### 5. Cursor IDE

1. Open **Cursor Settings -> Models**.
2. Enable **Override OpenAI Base URL** and set:
   - **Base URL**: `http://localhost:4000/v1`
   - **OpenAI API Key**: `reap-local-key` (or your `GATEWAY_API_KEYS` / `ScopedAgentKey` token)
3. Add the custom model ID: `auto` (REAP automatically selects the best tier/model per prompt).

---

### 6. Cline / Roo Code

Select **API Provider: `OpenAI Compatible`** in extension settings (or profile JSON):

```json
{
  "apiProvider": "openai",
  "openAiBaseUrl": "http://localhost:4000/v1",
  "openAiApiKey": "reap-local-key",
  "openAiModelId": "auto",
  "openAiHeaders": {
    "X-Agent-Id": "cline",
    "X-Session-Id": "workspace-main"
  }
}
```

---

### 7. Continue.dev

Configure `~/.continue/config.yaml`:

```yaml
models:
  - name: REAP Auto Router
    provider: openai
    model: auto
    apiBase: http://localhost:4000/v1
    apiKey: reap-local-key
    requestOptions:
      headers:
        X-Agent-Id: continue-dev
        X-Session-Id: continue-main
  - name: REAP Private (Zero-Train Header)
    provider: openai
    model: auto
    apiBase: http://localhost:4000/v1
    apiKey: reap-local-key
    requestOptions:
      headers:
        X-Agent-Id: continue-dev
        X-REAP-Privacy: "true"
```

---

### 8. Aider

Export `OPENAI_API_BASE` + `OPENAI_API_KEY` (or put them in a `.env` file) and prefix `auto` with `openai/`:

```bash
export OPENAI_API_BASE="http://localhost:4000/v1"
export OPENAI_API_KEY="${REAP_API_KEY:-reap-local-key}"

aider --model openai/auto
```

---

### 9. Windsurf & Generic OpenAI / Anthropic SDKs

- **Windsurf / Any OpenAI-Compatible Agent UI**:
  - **Base URL**: `http://localhost:4000/v1`
  - **API Key**: `reap-local-key` (or your configured gateway token)
  - **Model**: `auto` (or optional `chain:<name>` custom fallback chain)
- **Python / Node.js OpenAI SDK**:
  ```bash
  export OPENAI_BASE_URL="http://localhost:4000/v1"
  export OPENAI_API_KEY="reap-local-key"
  ```
  ```python
  from openai import OpenAI

  client = OpenAI()  # Reads OPENAI_BASE_URL and OPENAI_API_KEY
  resp = client.chat.completions.create(
      model="auto",
      messages=[{"role": "user", "content": "Write a TypeScript debounce helper"}],
      extra_headers={"X-Agent-Id": "custom-python-agent", "X-Session-Id": "run-1"},
  )
  ```

---

### 10. MCP Clients (HTTP & Stdio)

REAP exposes 4 MCP tools: `list_models`, `route_preview`, `ask_model`, and `compare_models` (`2..4` models in parallel).

- **Streamable HTTP (`http://localhost:4000/mcp`)** — for Cursor, Claude Desktop/Code, Windsurf, OpenCode:
  ```json
  {
    "mcpServers": {
      "reap-gateway": {
        "type": "http",
        "url": "http://localhost:4000/mcp",
        "headers": {
          "Authorization": "Bearer reap-local-key"
        }
      }
    }
  }
  ```
- **Stdio (`backend/src/mcp/stdio.ts`)** — logs go to `stderr` (`REAP_MCP_STDIO=1`) so `stdout` carries clean JSON-RPC:
  ```json
  {
    "mcpServers": {
      "reap-gateway-stdio": {
        "command": "npm",
        "args": ["--prefix", "/path/to/reap-llm-gateway/backend", "run", "mcp"],
        "env": {
          "REDIS_URL": "redis://localhost:6379",
          "ENCRYPTION_KEY": "your-gateway-encryption-key"
        }
      }
    }
  }
  ```

---

## Screenshots

### Dashboard
![Dashboard](dashboard.png)

### Settings
![Settings](settings.png)

---

## Verification & Tests

```bash
# Backend strict TypeScript build & full Vitest suite
cd backend && npm run build && npm test

# Frontend TypeScript check & production bundle
cd frontend && npm run build

# Validate Docker Compose configuration
docker compose config -q

# Python Competitive Intelligence CLI tests
pytest
```

---

## Free LLM API Competitive Intelligence CLI (`src/`)

This repository also contains a Python CLI (`src/cli/main.py`) that discovers repositories tagged with `free-llm-api` on GitHub, caches results in SQLite (`data/cache/competitors.db`, 1-hour TTL), and outputs a markdown competitive intelligence report.

### CLI Configuration Variable

```bash
# Optional GitHub Personal Access Token for higher GitHub API rate limits
export GITHUB_API_TOKEN="your_github_personal_token"
```

### CLI Commands

```bash
pip3 install -r requirements.txt

# Basic run (uses SQLite cache when available)
python3 -m src.cli.main

# Bypass cache and fetch fresh GitHub data
python3 -m src.cli.main --no-cache

# Custom output path and topic
python3 -m src.cli.main --output my_report.md --topic free-llm-api
```
