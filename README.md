# REAP LLM Gateway (Routing, Enforcement, Analytics & Proxy)

REAP LLM Gateway is a production-hardened, Dockerized multi-protocol LLM gateway written in Node.js (TypeScript + Express) backed by Redis (`CacheyStore` persistence/caching layer) with a 2-screen React + Vite + Tailwind monitoring console (**Dashboard** and **Settings**).

Coding agents connect using OpenAI Chat (`/v1/chat/completions`), OpenAI Responses (`/v1/responses`), OpenAI Embeddings (`/v1/embeddings`), Anthropic Messages (`/v1/messages`), or Model Context Protocol (`/mcp` HTTP & `npm run mcp` stdio) with `model: "auto"`, specialized routing profiles (`auto:coding`, `auto:smart`, `auto:fast`, `auto:long`, `auto:vision`, `auto:reasoning`, `auto:private`, `auto:spread`), custom fallback chains (`chain:<name>`), or explicit model IDs.

---

## Late-2026 Verified Provider Matrix

| Provider ID | Auth Mode | Cost Tier | Default Enabled | Prompt Privacy | Rotation / Quota Scope |
|---|---|---|---|---|---|
| `google_gemini` | API Key | `free_permanent` | Yes | Trains on free tier (`true`) | `least-loaded` / `per_model` (Midnight PT reset) |
| `groq` | API Key | `free_permanent` | Yes | Zero-train (`false`) | `least-loaded` / `per_model` (Header-synced) |
| `nvidia_nim` | API Key | `free_permanent` | Yes | Zero-train (`false`) | `least-loaded` / `per_model` (40 RPM free tier) |
| `openrouter` | API Key | `free_permanent` | Yes | Zero-train / ZDR (`false`) | `least-loaded` / `provider_shared` (`:free` / `$0` only) |
| `cloudflare_ai` | API Token + Acct ID | `free_permanent` | Auto when Account ID set | Zero-train (`false`) | `least-loaded` / `provider_shared` (10k Neurons/d) |
| `sambanova` | API Key | `free_permanent` | Yes | Zero-train / ZDR (`false`) | `least-loaded` / `per_model` |
| `zai_glm` | API Key | `free_permanent` | Yes | `unknown` | `least-loaded` / `per_model` (`glm-*-flash` only) |
| `huggingface_router` | API Key | `trial_credit` | No (add key) | `unknown` | `round-robin` / `provider_shared` |
| `cerebras` | API Key | `trial_credit` | No (opt-in) | Zero-train (`false`) | `highest-remaining-quota` / `per_model` |
| `cohere` | API Key | `trial_credit` | No (trial) | Trains (`true`) | `round-robin` / `provider_shared` |
| `xai_grok` | API Key | `trial_credit` | No (credit) | `unknown` | `round-robin` / `per_model` |
| `kilo_gateway`, `ovh_ai` | Keyless | `free_keyless` | No (`KEYLESS_OPT_IN`) | `unknown` | `provider_shared` |
| `ollama_local`, `lm_studio`, `llama_cpp` | Local Loopback | `local` | Env or Discover UI | Local ZDR (`false`) | `round-robin` / `per_model` |
| `mistral`, `mistral_codestral` | API Key | `trial_credit` | No (`deprecated`) | Trains (`true`) | Legacy compatibility |
| `custom:*` | Configurable | Configurable | Custom CRUD | Configurable | SSRF-validated custom OpenAI-compatible endpoints |

---

## Core Architecture & Reliability Features

- **Zero Quota Leakage & Atomic Redis (`RedisCacheyStore`)**:
  - Atomic Lua scripts handle quota reservation (`RESERVE_QUOTA_LUA`), post-failure refund (`REFUND_QUOTA_LUA`), single-probe `HALF_OPEN` lease fencing (`ACQUIRE_PROBE_LUA`), per-key concurrency semaphores (`CONCURRENCY_SEMAPHORE_LUA`), and daily `ScopedAgentKey` budgets (`AGENT_BUDGET_LUA`) with zero `redis.keys()` calls (cursor `SCAN` only).
  - Canonical `poolId` deduplicates shared-provider quotas (OpenRouter, Cloudflare AI, Cohere, HuggingFace, Kilo, OVH).
- **Resilient Streaming, Pre-Commit Failover & Adaptive Hedging**:
  - `StreamOrchestrator` buffers upstream SSE frames until the first meaningful token arrives before committing HTTP 200 headers—catching inline HTTP 200 JSON errors, empty streams, and stalls cleanly for pre-commit failover.
  - `HedgeExecutor` launches a staggered secondary attempt on idempotent stalled primaries (`firstTokenTimeoutMs` / `hedgeMaxBytes`), cancelling and refunding the losing branch cleanly.
  - Think-tag normalization (`<think>` / `<thinking>`) and `ToolCallRescuer` recover structured reasoning & tool calls transparently.
- **3-State Circuit Breaker & Admission Fairness**:
  - Transitions `CLOSED` -> `OPEN` (`30s -> 2m -> 5m -> 15m -> 30m` escalation) -> `HALF_OPEN` with generation-fenced probe leases, HTTP `402` -> `QUOTA_EXHAUSTED`, and `404`/`410` -> model retirement quarantine (`maxRetiredSkips`).
  - Two-phase non-blocking -> FIFO-queued `AdmissionQueueService` fairness prevents thundering herds while waiting up to `admissionQueueWaitMs` or `maxCooldownWaitMs`.
- **Context Saver, Privacy Guards & Bounded Cache**:
  - `freeOnlyGuard` blocks paid routes; `auto:private` and key `requirePrivacy` exclude providers with `trainsOnPrompts: true | 'unknown'`.
  - `ContextTrimmerService` compacts oversized tool outputs, strips ANSI codes, and collapses repeated stack traces before upstream dispatch.
  - Optional `ResponseCacheService` provides bounded TTL (`0..3600s`) response caching and single-flight coalescing (`X-REAP-Cache: HIT | COALESCED | MISS | BYPASS`).
- **Diagnostics, Conformance & Security**:
  - `GET /api/diagnostics/doctor` surfaces Redis health, `QUOTA_EXHAUSTED` / deprecated warnings, missing `CLOUDFLARE_ACCOUNT_ID`, and 90-day key rotation reminders.
  - `POST /api/diagnostics/conformance/run` runs <=16-token stateless probes (`chat`, `streaming`, `tools`, `json_schema`, `vision`) storing verdicts + 7d rolling ratios without saving prompts.
  - Strict `CORS_ORIGINS`, constant-time peppered SHA-256 `ScopedAgentKey` RBAC (`agent` blocked from `/api/settings/*`), prohibition of `?token=` query auth, SSRF & `pinnedHost` TLS verification, `auditBodyMode` (`full` / `redacted` / `metadata_only`), secret-free webhooks, `/healthz`, and `/readyz`.

---

## Multi-Protocol & Agent Integrations

### 1. Claude Code (`ANTHROPIC_BASE_URL`)
```bash
export ANTHROPIC_BASE_URL="http://localhost:4000"
export ANTHROPIC_AUTH_TOKEN="reap-local-key"
export ANTHROPIC_MODEL="auto:coding"
claude
```

### 2. Codex CLI (`/v1/responses`)
```toml
# ~/.codex/config.toml
model = "auto:coding"
model_provider = "reap"

[model_providers.reap]
name = "REAP Free Gateway"
base_url = "http://localhost:4000/v1"
wire_api = "responses"
env_key = "REAP_API_KEY"
```

### 3. MCP Tools (`/mcp` HTTP & `npm run mcp` Stdio)
Exposes `list_models`, `route_preview`, `ask_model`, and `compare_models` (`2..4` parallel models):
- **Streamable HTTP**: `POST http://localhost:4000/mcp` (header `Authorization: Bearer <token>`)
- **Stdio (`backend/src/mcp/stdio.ts`)**: `cd backend && npm run mcp` (logs redirected to `stderr`)

### 4. Cursor / Cline / Continue / OpenCode
Point any OpenAI-compatible agent to `http://localhost:4000/v1` with model `auto`, `auto:coding`, `auto:private`, or `chain:<name>` (copy-ready snippets available inside Settings -> **Coding Agent Setup Guide**).

---

## Quick Start & Verification Commands

1. Copy `.env.example` to `.env`, set a strong `ENCRYPTION_KEY`, and add provider keys (or manage them in **Settings** UI on `http://localhost:3000`).
2. Start Redis, Gateway (`4000`), and Console UI (`3000`):
   ```bash
   docker compose up --build -d
   ```

```bash
# Backend strict TypeScript build & full Vitest suite
cd backend && npm run build && npm test

# Frontend TypeScript check & production bundle
cd frontend && npm run build

# Validate Docker Compose orchestration config
docker compose config -q
```
