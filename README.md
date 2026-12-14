# REAP LLM Gateway

**REAP LLM Gateway** (`Routing, Enforcement, Analytics & Proxy`) is a Dockerized, multi-protocol LLM router in Node.js (TypeScript + Express) backed by Redis (`CacheyStore`) with a React + Vite + Tailwind monitoring console (**Dashboard** & **Settings**). It lets coding agents share free-tier and local LLM quotas dynamically across providers with automatic failover, circuit breaking, streaming hedging, context trimming, and privacy guards.

The repository also includes the **Free LLM API Competitive Intelligence CLI** (`src/`) for tracking public `free-llm-api` repositories on GitHub.

---

## Table of Contents

- [Quick Start](#quick-start)
- [Gateway Configuration Variables (`.env`)](#gateway-configuration-variables-env)
- [Provider Status & Access](#provider-status--access)
- [API Endpoints, Routing Profiles & Headers](#api-endpoints-routing-profiles--headers)
- [Chat](#chat)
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

> **Authentication note (secure by default):** A fresh install has no keys and **refuses keyless access**: every request without a token gets `401 open_access_disabled`. You have two ways in:
> 1. **Create an admin token in the console.** Set `ALLOW_OPEN_ACCESS=true` in `.env`, restart, open `http://localhost:3000` from this machine, go to **Settings → Create admin token**, store the token (it is shown once), then remove `ALLOW_OPEN_ACCESS` or leave it `false`.
> 2. **Set `GATEWAY_API_KEYS`** in `.env` to one or more tokens you generate yourself.
>
> While `ALLOW_OPEN_ACCESS=true` and no keys exist, the console shows the banner *"Gateway is unauthenticated — local use only."* Callers from other machines still get `401`. Once a key exists, the opt-in has no effect. Pass a token via `Authorization: Bearer <token>` or `x-api-key: <token>`. URL query tokens (`?token=...`) are rejected (`401 query_token_forbidden`).
>
> **Ports:** `docker compose` publishes the console and gateway on `127.0.0.1` only. To expose them on your network, set `BIND_ADDR=0.0.0.0` and configure a key first. Redis is always on `127.0.0.1:6378`.

### Upgrading to secure-by-default

Installs from before this change have no keys and used open access. After upgrading, requests without a token get `401` until you do one of the following:

- **Keyless install, local use only:** add `ALLOW_OPEN_ACCESS=true` to `.env`, run `docker compose up -d`, open `http://localhost:3000` from the same machine, create an admin token in **Settings**, then set `ALLOW_OPEN_ACCESS=false` (or remove it) and restart. Update your coding agents to use the new token.
- **Production install still on the default `ENCRYPTION_KEY`:** the gateway now refuses to start. Set a unique `ENCRYPTION_KEY` of at least 32 characters in `.env`. Existing encrypted provider keys were encrypted with the default key, so re-enter them in **Settings** after the change if decryption fails.
- **Install that must stay reachable from the network:** set `GATEWAY_API_KEYS` or create an admin token first, then set `BIND_ADDR=0.0.0.0` and restart.

Audit entries now record the real client address. Forwarding headers from untrusted peers are ignored, so `place.ip` may differ from earlier logs for proxied requests.

**Key rotation:** Admin tokens created in the console are stored as hashes keyed with `ENCRYPTION_KEY`. Changing `ENCRYPTION_KEY` invalidates them. Recover by setting `ALLOW_OPEN_ACCESS=true` locally, then creating a new admin token.

---

## Gateway Configuration Variables (`.env`)

All server variables are defined in `.env.example` and `docker-compose.yml`:

### Core, Security & Persistence

| Variable | Default | Description |
|---|---|---|
| `PORT` | `4000` | HTTP port for the Express gateway |
| `NODE_ENV` | `production` | Runtime environment (`development` / `production`) |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection string (`redis://redis:6379` inside Docker Compose) |
| `ENCRYPTION_KEY` | dev default (refused in production) | 32+ character secret for AES-256-GCM encryption of stored provider keys. Production refuses the public default and keys under 32 characters |
| `GATEWAY_API_KEYS` | *(empty)* | Comma-separated Bearer tokens required on `/v1/*`, `/api/*`, `/mcp` |
| `ALLOW_OPEN_ACCESS` | `false` | When no keys exist, let **local** callers in without a token. Remote callers always get `401`. Has no effect once any key exists |
| `TRUSTED_PROXIES` | *(empty; compose: `reap-ui`)* | Peers whose `X-Forwarded-For` is believed. Only list the console proxy |
| `LOCAL_PEER_HOSTS` | *(empty; compose: `172.31.250.1`)* | Peers that count as local for same-host browser access through Docker: the compose bridge gateway (`172.31.250.1`, pinned by the bundled network). Applies only while `PUBLISHED_BIND_ADDR` is loopback |
| `PUBLISHED_BIND_ADDR` | *(empty; compose: `${BIND_ADDR}`)* | Address the ports are published on, so the gateway knows whether `LOCAL_PEER_HOSTS` is safe to trust |
| `BIND_ADDR` | `127.0.0.1` | Compose only: host address for console (3000) and gateway (4000). Redis is always `127.0.0.1` |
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
| `ZAI_API_KEYS` | `zai_glm` | Z.AI free flash model (`glm-4.5-flash`) |
| `HF_API_TOKENS` | `huggingface_router` | HuggingFace Inference Router (`router.huggingface.co/v1`) |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKENS` | `cloudflare_ai` | Cloudflare Workers AI (both variables required to auto-enable) |
| `COHERE_API_KEYS` | `cohere` | Cohere trial compatibility API |
| `CEREBRAS_API_KEYS` | `cerebras` | Cerebras Inference |
| `XAI_API_KEYS` | `xai_grok` | xAI Grok |
| `OLLAMA_ENABLED`, `OLLAMA_BASE_URL` | `ollama_local` | Default `false`, `http://host.docker.internal:11434/v1` |
| `LM_STUDIO_ENABLED`, `LM_STUDIO_BASE_URL` | `lm_studio` | Default `false`, `http://host.docker.internal:1234/v1` |
| `LLAMA_CPP_ENABLED`, `LLAMA_CPP_BASE_URL` | `llama_cpp` | Default `false`, `http://host.docker.internal:8080/v1` |
| `MAGNITUDE_ENABLED`, `MAGNITUDE_BASE_URL`, `MAGNITUDE_API_KEY` | `magnitude_local` | Default `false`, `http://host.docker.internal:10100/inference/v1`. The key is Magnitude's network key, required when REAP runs in Docker. See [Magnitude](#magnitude-local-inference) |

---

## Provider Status & Access

Every reachable model was called with a real free-tier key on **2026-12-11**. Free tiers change often, so treat this as a snapshot.

### Working

To use one: create a key, then paste it in **Settings -> Providers & Keys** (validated and encrypted on save), or set the variable in `.env` before first start.

| Provider | Get a key | Variable | Models answering |
|---|---|---|---|
| Google AI Studio | [aistudio.google.com/apikey](https://aistudio.google.com/apikey) | `GEMINI_API_KEYS` | 13 of 13 |
| NVIDIA NIM | [build.nvidia.com](https://build.nvidia.com/) | `NVIDIA_NIM_API_KEYS` | 12 of 12 |
| OpenRouter | [openrouter.ai/keys](https://openrouter.ai/keys) | `OPENROUTER_API_KEYS` | 9 of 10 (`liquid/lfm-3-1.7b:free` was rate-limited upstream) |
| BazaarLink | [bazaarlink.ai/free](https://bazaarlink.ai/free) | `BAZAARLINK_API_KEYS` | 6 of 6 |
| Groq | [console.groq.com/keys](https://console.groq.com/keys) | `GROQ_API_KEYS` | 4 of 4 |
| Z.AI | [z.ai](https://z.ai) | `ZAI_API_KEYS` | 1 of 1 (often overloaded; expect occasional `429`) |

Without a key: set `KEYLESS_OPT_IN=true` on first start, or turn on keyless routing in **Settings**, to use Kilo (`kilo-auto/free`) and OVHcloud (`gpt-oss-120b`). Both answered, but OVHcloud allows only a few anonymous requests before returning `429`.

### Not tested

In the catalog and off by default, because no key or runtime was available to test them: Cloudflare Workers AI, HuggingFace, Cohere, Cerebras, xAI, Ollama, LM Studio, llama.cpp and Magnitude. `/v1/embeddings` returns `503` unless Cloudflare or Ollama is enabled, because no other provider offers an embedding model.

### Magnitude (local inference)

[Magnitude](https://github.com/magnitudedev/magnitude) runs large open models on your own GPU, RAM and SSD. REAP treats it as the local provider `magnitude_local`: it is private (`trainsOnPrompts: false`), has no quota, and can serve privacy-only requests.

1. Install Magnitude and download a model. On macOS, use the native app: a Magnitude container on a Mac runs on CPU only.
2. If REAP runs in Docker, turn on network access in Magnitude and copy its network key. Magnitude sees requests from a container as coming from another device. If REAP runs directly on the same machine, no key is needed.
3. In `.env`, set:

   ```bash
   MAGNITUDE_ENABLED=true
   MAGNITUDE_API_KEY=<Magnitude network key>
   # Default; change only if Magnitude listens elsewhere
   MAGNITUDE_BASE_URL=http://host.docker.internal:10100/inference/v1
   ```

4. Restart REAP, then open **Settings -> Custom & Local Runtimes -> Local Runtime Auto-Discovery** and import the models Magnitude lists. The catalog sync also discovers them.

The key is read from the environment only. It is never stored in Redis or shown in the console. Magnitude has no embeddings endpoint.

`MAGNITUDE_ENABLED` sets the provider's initial state on first start. After that, turn it on or off in **Settings**.

### Removed

| Provider or model | Why |
|---|---|
| SambaNova | `402 PAYMENT_METHOD_REQUIRED` on every model |
| Mistral, Codestral | `402`: API now needs a subscription |
| Gemini Pro (`gemini-pro-latest`, `gemini-3.1-pro-preview*`), `gemini-omni-*`, `gemini-4-carbon`, `gemini-4-neon` | Free quota is 0 |
| `gemini-2.5-flash` | `404`, closed to new users |
| NVIDIA `deepseek-r1`, `qwen2.5-coder-32b-instruct` | `404` / `410`, retired |
| NVIDIA `z-ai/glm-5.3-flash` | Times out |
| OpenRouter `google/gemma-4-*:free` | Always rate-limited upstream |

On upgrade, the gateway drops removed providers from Redis. Keys you saved for them stay stored but unused. To use one on a paid plan, add it under **Settings -> Custom & Local Runtimes**.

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
| Health & Diagnostics | `GET /health`, `GET /healthz`, `GET /readyz`, `GET /api/auth/status` (returns `openAccess` and `firstRunAvailable`), `GET /api/diagnostics/doctor` |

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
  - `X-Session-Id` + `X-REAP-Sticky: true` — Sticky session (keeps `auto` requests on one healthy route up to `stickySessionTtlSec`). `X-Session-Id` alone does not pin a route
  - `X-REAP-Privacy: true` — Restricts `auto` routing for this request to zero-train / ZDR / local providers (`trainsOnPrompts === false`, also enforceable globally per token via **Scoped Agent Keys**)
  - `X-REAP-Spread: true` — Skips sticky session pinning to spread requests across distinct providers/models
  - `X-REAP-Cache: bypass` — Forces a fresh upstream call when response caching is enabled
- **Response headers**: `X-REAP-Provider`, `X-REAP-Model`, `X-REAP-Key-Alias`, `X-REAP-Severity`, `X-REAP-Profile` (`auto -> <selectedStrategy>`), `X-REAP-Hops`, `X-REAP-Hedged`, `X-REAP-Cache`, `X-REAP-Context-Saved-Bytes`.

---

## Chat

The web console's **Chat** screen talks to the gateway like any other client, with a model picker, streaming answers, and optional attachments. Conversations are stored only in your browser (IndexedDB) — the gateway never persists chat content.

**Attachments**

- Up to **4 attachments per message**, **10 MB per file**, and **13 MB per message** in total after resizing/encoding. The `/v1` request body limit is **14 MB** to fit one encoded photo.
- **Images** (JPEG, PNG, WebP, GIF) are downscaled in the browser to a 2048 px long edge and sent as JPEG. GIFs use their first frame.
- **Files** (`.txt`, `.md`, `.csv`, `.json`, `.pdf`) are read as text in the browser — PDFs use their embedded text layer only (no OCR). File text larger than the selected model's context window is truncated, with a visible marker showing how many characters were dropped. Files with no readable text (for example a scanned PDF) are rejected.
- A message with both a photo and a file follows the photo rules below.

**Which models can answer photo questions?**

Only free models with vision capability — they are marked `vision` in the model picker. With **Automatic** routing, a message containing a photo is sent only to a vision model; if none is currently available, sending is blocked with an explanation instead of silently dropping the photo. Picking a text-only model while a photo is attached shows the same warning and names the vision models you can switch to.

**Privacy warning**

Some free models may train on your prompts. The picker flags them with a **May train on prompts** badge — this includes the free `google_gemini` models. Check the badge before attaching sensitive files or photos.

**Retention**

Photos and files in a chat are temporary: they live only in your browser and are removed when you close the tab (new browser session) or after 10 days, whichever comes first. Conversation text is kept until you delete the conversation.

**`/v1/models` fields**

Each model entry now also carries `capabilities` (including `vision`), `trains_on_prompts`, `free_verified`, `context_window`, and `cost_tier` — the same signals the Chat picker uses for its badges and truncation estimates.

---

## Coding Agent Configuration & Variable Setup

> Copy-ready agent snippets are also built directly into the web console under **Settings -> Coding Agent Setup Guide**.

### Shared Environment Variables

Add a single canonical token in `~/.zshrc` or `~/.bashrc`. Use your admin token (created in **Settings**) or a `GATEWAY_API_KEYS` / `ScopedAgentKey` secret. Replace `your-gateway-token` in the examples below with that token. Keyless local use (`ALLOW_OPEN_ACCESS=true`, no keys) accepts any value, but only until the first key exists:

```bash
export REAP_BASE_URL="http://localhost:4000/v1"
export REAP_API_KEY="your-gateway-token"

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
export COPILOT_PROVIDER_API_KEY="${REAP_API_KEY:-your-gateway-token}"
export COPILOT_MODEL="auto"

copilot
```

To use REAP's Anthropic Messages endpoint with Copilot CLI instead:

```bash
export COPILOT_OFFLINE="true"
export COPILOT_PROVIDER_BASE_URL="http://localhost:4000"
export COPILOT_PROVIDER_TYPE="anthropic"
export COPILOT_PROVIDER_API_KEY="${REAP_API_KEY:-your-gateway-token}"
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
export REAP_API_KEY="your-gateway-token"
export OPENCODE_CONFIG="$HOME/.config/opencode/opencode.json"
opencode
```

Or inline without a config file:

```bash
export REAP_API_KEY="your-gateway-token"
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
export ANTHROPIC_AUTH_TOKEN="${REAP_API_KEY:-your-gateway-token}"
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
    "ANTHROPIC_AUTH_TOKEN": "your-gateway-token",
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
export REAP_API_KEY="your-gateway-token"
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
   - **OpenAI API Key**: your admin or `GATEWAY_API_KEYS` / `ScopedAgentKey` token
3. Add the custom model ID: `auto` (REAP automatically selects the best tier/model per prompt).

---

### 6. Cline / Roo Code

Select **API Provider: `OpenAI Compatible`** in extension settings (or profile JSON):

```json
{
  "apiProvider": "openai",
  "openAiBaseUrl": "http://localhost:4000/v1",
  "openAiApiKey": "your-gateway-token",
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
    apiKey: your-gateway-token
    requestOptions:
      headers:
        X-Agent-Id: continue-dev
        X-Session-Id: continue-main
  - name: REAP Private (Zero-Train Header)
    provider: openai
    model: auto
    apiBase: http://localhost:4000/v1
    apiKey: your-gateway-token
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
export OPENAI_API_KEY="${REAP_API_KEY:-your-gateway-token}"

aider --model openai/auto
```

---

### 9. Windsurf & Generic OpenAI / Anthropic SDKs

- **Windsurf / Any OpenAI-Compatible Agent UI**:
  - **Base URL**: `http://localhost:4000/v1`
  - **API Key**: `your-gateway-token` (or your configured gateway token)
  - **Model**: `auto` (or optional `chain:<name>` custom fallback chain)
- **Python / Node.js OpenAI SDK**:
  ```bash
  export OPENAI_BASE_URL="http://localhost:4000/v1"
  export OPENAI_API_KEY="your-gateway-token"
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
          "Authorization": "Bearer your-gateway-token"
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

### First run: unauthenticated banner
Shown while `ALLOW_OPEN_ACCESS=true` and no keys exist. It disappears once an admin token is stored.

![Unauthenticated banner on Settings](docs/screenshots/secure-by-default-banner.png)

### First run: create the admin token
Settings offers to create the first admin token. The token is shown once; only its hash is stored.

![Create admin token card](docs/screenshots/first-run-token-card.png)

![One-time admin token dialog](docs/screenshots/first-run-token-dialog.png)

The dialog above shows an example placeholder, not a real token.

### Authenticated console
![Settings after sign-in](docs/screenshots/settings-authenticated.png)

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
