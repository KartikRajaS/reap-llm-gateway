# ADR-001: Add local inference to REAP with Magnitude

**Status:** Accepted (Option C implemented 2026-12-14)
**Date:** 2026-12-14
**Deciders:** REAP maintainer

## Context

REAP is a Node 22/TypeScript gateway (Express, Redis, React console). It pools free cloud LLM tiers behind one OpenAI- and Anthropic-compatible endpoint, with routing, failover, quotas and audit logs. It already supports local runtimes as providers: Ollama, LM Studio and llama.cpp (`backend/src/config/freeTierCatalog.ts`), plus user-defined `custom:*` OpenAI-compatible providers (`backend/src/routes/settings.routes.ts`).

The question is whether [magnitudedev/magnitude](https://github.com/magnitudedev/magnitude) (commit `6b15ae6`, 2026-12-13) can be merged or fused into REAP, so that one project serves both free cloud models and local models.

### What Magnitude is

- A local **inference engine**, not a gateway. It spreads sparse MoE models across GPU VRAM, RAM and NVMe SSD. It tunes kernels for each chip and model, and adds speculative decoding.
- Its stack has little in common with REAP's:
  - a Bun + Turborepo monorepo with about 30 workspaces (CLI, desktop app, web app, agent harness, SDK)
  - an engine in Rust (1,582 `.rs` files) plus its own kernel language (1,043 `.seismic` files) with CUDA, Metal and Vulkan kernels
  - a vendored `ggml`
  - built on Effect
- License: Apache-2.0.
- It is updated very often: releases run through changesets, with several version bumps a week.
- **Its API overlaps with REAP's.** It serves these endpoints at `:10100`:
  - `/inference/v1/models`
  - `/inference/v1/chat/completions` (JSON and streaming)
  - `/inference/v1/responses`
  - `/inference/anthropic/v1/messages`
  - `/inference/anthropic/v1/messages/count_tokens`

  It has no embeddings endpoint.
- **Access:**
  - **From the same machine:** no key needed.
  - **From other devices (the desktop or CLI install):** network access must be turned on. Callers then send `Authorization: Bearer <network key>`.
  - **In the Docker image:** network access is on by default and requires the key.
  - **Host names accepted:** `localhost`, its IP addresses, `host.docker.internal` and `*.ts.net`.
- **Docker on macOS:** the Magnitude container runs **CPU only** and sees only the Docker VM's memory. To use the GPU on a Mac, Magnitude must run as the native app.

## Decision

Do **not** merge or fuse the codebases. Integrate Magnitude as a **local provider behind REAP's routing**, over its OpenAI-compatible API, and run it as a separate process (native app on macOS, Docker image on Linux GPU hosts).

Do it in two steps:

1. Now, with no code change: register Magnitude as a custom provider.
2. Then: add a first-class `magnitude_local` provider seed. It works like `llama_cpp`, but supports a key.

## Options Considered

### Option A: Merge the repositories (monorepo fusion)

| Dimension | Assessment |
|---|---|
| Complexity | Very high: Rust toolchain, GPU kernel builds for CUDA, Metal and Vulkan, Bun and Effect next to npm and Express |
| Cost | Large one-off merge, then ongoing work to follow an upstream that changes several times a week |
| Scalability | No gain: the engine is bound to one machine's hardware either way |
| Team familiarity | Low: kernel compilation and the Rust engine are outside REAP's scope |

**Pros:** one repository and one install.
**Cons:**
- The REAP Docker image would become huge and hardware-specific. GPU passthrough would differ for each OS.
- A fork drifts from upstream quickly.
- Magnitude's own UI, agent harness and SDK would duplicate REAP's console and chat.
- There is no functional gain over talking to its API.

### Option B: Custom provider over the HTTP API (no code change)

| Dimension | Assessment |
|---|---|
| Complexity | Low: configuration only |
| Cost | None |
| Scalability | Same as Magnitude on the host |
| Team familiarity | High: same pattern as Ollama and LM Studio |

Set it up like this:

1. Start Magnitude on the host and download a model.
2. Turn on network access in Magnitude. REAP runs in Docker, so its requests to `host.docker.internal` reach Magnitude as requests from another device.
3. Copy the network key.
4. In REAP, open **Settings → Custom & Local Runtimes** and add a provider:
   - id `custom:magnitude`
   - base URL `http://host.docker.internal:10100/inference/v1`
   - `authMode: api_key`
   - `costTier: local`
   - `trainsOnPrompts: false`
5. Add the network key as that provider's key.
6. Sync the catalog to discover the models.

**Pros:**
- Works today.
- Both projects upgrade on their own schedules.
- Routing, failover, privacy mode and audit logs all apply.

**Cons:**
- Each install must be set up by hand.
- Automatic local-runtime discovery does not find it.
- The capabilities of discovered models (context window, tools, vision) may need manual overrides.

### Option C: First-class `magnitude_local` provider (small code change)

| Dimension | Assessment |
|---|---|
| Complexity | Low to medium |
| Cost | About 1–2 days |
| Scalability | Same as Option B |
| Team familiarity | High |

Changes:

- Add a provider seed next to `llama_cpp`: `authMode: 'local'`, an optional key, and `costTier: 'local'`.
- Add `MAGNITUDE_ENABLED`, `MAGNITUDE_BASE_URL` and `MAGNITUDE_API_KEY` to `backend/src/config/env.ts`, `.env.example` and `docker-compose.yml`.
- Add a candidate to `LOCAL_RUNTIME_CANDIDATES` in `diagnostics.service.ts` that probes `:10100/inference/v1/models`.
- Extend the local-provider branch in `provider.registry.ts` (`isStrictlyFreeModel`) to cover `magnitude_local`.
- Add tests for discovery, auth header injection and routing (strategy `long` and privacy-only).
- Document it in the README's provider status table.

**Pros:**
- Setup by environment variable.
- Shows in diagnostics and "discover local runtimes".
- Can be preferred for privacy-only requests and used as the last free fallback.

**Cons:** REAP now depends on an external API that can change. A smoke test is needed when Magnitude changes major versions.

## Trade-off Analysis

- **Value is in the engine, not in its code living inside REAP.** Magnitude's advantage is running large MoE models on consumer hardware. REAP gets all of that through one HTTP endpoint. Merging adds build and maintenance cost with no runtime benefit.
- **The APIs already line up.** REAP's OpenAI-compatible adapter (`openaiCompatible.adapter.ts`) can call `/inference/v1/chat/completions` and list `/inference/v1/models` unchanged. Magnitude's Anthropic and Responses endpoints are not needed, because REAP translates those formats itself.
- **Deployment constraint on this Mac.** REAP runs in Docker Desktop, which is already short of memory (swap full during testing). Running Magnitude in that VM would be CPU-only and would compete for the same memory. Run the native macOS app beside Docker instead.
- **Ownership is clearer.** Magnitude owns the hardware. REAP owns routing, quotas, keys and audit logs. Failures stay in their own layer: if Magnitude is down, REAP fails over to cloud providers.
- **Licensing is not a blocker.** Magnitude is Apache-2.0. Calling its API creates no licensing obligation. Copying its code would require keeping its license and NOTICE. REAP itself has no license file yet.

## Consequences

**Easier:**
- Unlimited, private local inference as a route in `auto`.
- A clean "privacy-only" mode that never leaves the machine.
- Free-tier quotas last longer, because REAP can send heavy or long requests to the local model.

**Harder:**
- Users must install and run a second application.
- Local model speed depends on the hardware. A slow local hop can delay failover, so set a per-provider timeout.

**To revisit:**
- Pin the Magnitude version supported in README.
- Recheck its API when it changes major versions.
- Decide whether local routes rank before or after cloud routes in each strategy.
- Embeddings still need Ollama or Cloudflare, because Magnitude has no embeddings endpoint.

## Feasibility

| Path | Feasible | Effort | Recommendation |
|---|---|---|---|
| Code merge or fusion | Technically possible, practically poor | Weeks, plus ongoing upstream tracking | Reject |
| Custom provider (Option B) | Yes, today | Minutes | Do now |
| First-class provider (Option C) | Yes | About 1–2 days | Do next |

Not yet verified live: Magnitude was not installed or run for this ADR. The API facts come from its documentation (`docs/api/endpoints.mdx`, `docs/api/network-access.mdx` and `docs/installation/docker.mdx`) at commit `6b15ae6`.

## Action Items

1. [ ] Install the Magnitude macOS app, download one recommended model, turn on network access, and note the key.
2. [ ] Add `custom:magnitude` in REAP (Option B). Run a chat request, a streaming request and a tool-call request through `auto` and through the explicit model id.
3. [ ] Measure latency and tokens per second. Set a provider timeout so a slow local hop does not block failover.
4. [x] Implement Option C: seed, env vars, discovery candidate, tests, README section. Verified against a stub that requires a key; not yet against a real Magnitude model.
5. [ ] Add Magnitude to the README "Provider Status & Access" table, with the tested version and date.
