# REAP LLM Gateway — Enhancement Brief (Hardening, Scale & Console Polish)

**Purpose.** Input for Spec Kit. This brief holds the evidence, requirements and acceptance criteria behind five follow-on features. Each feature has a ready-to-paste `/speckit.specify` prompt in section 9. Run the Spec Kit chain (`specify → clarify → plan → tasks → analyze → implement`) once per feature, in the order in section 8.

**Command names.** This repo exposes the Spec Kit steps as skills named `speckit-specify`, `speckit-clarify`, `speckit-plan`, `speckit-tasks`, `speckit-analyze`, `speckit-implement`, `speckit-converge` and `speckit-constitution`. Section 9 writes them as `/speckit.<step>`; use whichever form your Claude Code session accepts. Run `speckit-converge` after `speckit-implement` to catch unbuilt work.

**Sources.** Design critique of the console (Dec 2026), tech-debt scan, and architecture evaluation of `backend/` and `frontend/`. Everything marked **Verified** was read in code or observed in the running app. Everything marked **Unverified** needs confirming during `/speckit.clarify` or `/speckit.plan`.

**Constitution.** `.specify/memory/constitution.md` v1.0.0 governs. Every feature below must pass its Pre-Design and Post-Design gates. Conflicts are called out in section 7.

---

## 1. Current state

### 1.1 Topology (Verified)
- `docker-compose.yml`: `redis` (7-alpine, AOF, :6378), `reap-gateway` (Express/TypeScript, :4000), `reap-ui` (nginx serving the SPA, proxying `/api`, `/v1`, `/mcp`, health routes; :3000).
- Backend wiring is manual DI in `backend/src/app.ts` (`createGatewayApp`). All state goes through `ICacheyStore` (`backend/src/storage/cachey.interface.ts`) with a Redis impl (`cachey.redis.ts`, 1,020 lines) and an in-memory test fake (`backend/src/tests/memoryStore.ts`, 561 lines).
- Quota reserve/refund, token settlement, probe leases and the concurrency semaphore are Redis Lua scripts (`RESERVE_QUOTA_LUA`, `REFUND_QUOTA_LUA`, `RECORD_ACTUAL_TOKENS_LUA`, `ACQUIRE_PROBE_LUA`, `CONCURRENCY_SEMAPHORE_LUA`).
- Dashboard live updates: `GET /api/dashboard/stream` (SSE) listens to an in-process `auditLogger.events` emitter; heartbeat every 20 s.

### 1.2 Baseline numbers (Verified unless noted)
| Metric | Value |
|---|---|
| Backend tests | 16 files, 78 tests, all passing (`cd backend && npx vitest run`) |
| Frontend tests | 0; no test script in `frontend/package.json` |
| CI | None (`.github/` has only `copilot-instructions` and `skills`) |
| Lint / format | None configured |
| `router.service.ts` | 2,311 lines, one `RouterService` class; `routeChatCompletion` ≈ 600 lines, `buildCandidateList` ≈ 470 lines |
| `GET /api/dashboard/logs?page=1&pageSize=20` | ~13 MB response (nginx access log) |
| Dashboard refresh | Full `loadAll()` (summary + quotas + alerts + logs) on every SSE event and every 5 s |
| `npm audit --omit=dev` (backend) | 3 findings: `zod` high, `uuid` moderate (transitive), one more moderate. Frontend: 0 |
| Python leftovers | 17 tracked `.py` files, `requirements.txt`, `pytest.ini`, `tests/`, `src/` (competitive-intel CLI, unrelated to the gateway) |
| Gitignored design docs | `specs/`, `convergence_findings.md`, `skills-lock.json`, `opencode.json` |

### 1.3 Uncommitted work (Verified via `git status`)
- Backend (5 files, not part of this brief): `router.service.ts`, `stream.service.ts`, `anthropic.routes.ts`, `openai.routes.ts`, `tests/rotationAndFallback.test.ts`.
- Frontend console polish (17 files + new `frontend/src/ui/`): type floor 12 px, contrast fixes, skeleton loading, health strip, 3 KPI groups, quota table grouped by provider with "Needs attention" default, Quota/Audit tabs, provider list + detail in Settings, delete-key confirm dialog, status/tier label maps, Tailwind semantic tokens. Built and checked in the browser at 1440 and 375 px. **Not committed, no automated tests.** Feature F3 treats this as its baseline.

---

## 2. Goals and non-goals

**Goals**
1. The gateway is safe to run on a shared network without extra setup.
2. The console loads fast and stays fast as log volume grows.
3. Every change is checked by CI before merge.
4. Redis load and memory are bounded and observable.
5. Routing code can be changed in small, tested pieces.

**Non-goals**
- New providers, new protocols or new routing policy.
- Replacing Redis as the primary store.
- Multi-tenant accounts or per-user RBAC beyond the existing `admin` / `agent` roles.
- A light theme or a console redesign beyond what is already built.
- Any external telemetry (constitution: no unaudited external telemetry).

---

## 3. Features at a glance

| ID | Feature | Why | Size | Depends on |
|---|---|---|---|---|
| F1 | Secure-by-default deployment | Open admin access when no keys are set | S | none |
| F2 | Lean dashboard data path | 13 MB log list; full refetch every 5 s | M | none |
| F3 | Engineering baseline (CI, lint, frontend tests, cleanup) | No automated gate; UI work untested | M | none (commit current UI first) |
| F4 | Operational resilience (Redis bounds, sync lock, request ids, metrics) | Redis is the only store; no leader lock; no tracing | M | F2 |
| F5 | Router decomposition and dependency upgrades | God class; dependencies behind; `zod` advisory | L | F3 |

---

## 4. Requirements

IDs are stable. Use them in `spec.md`, `tasks.md` and commit messages.

### F1 — Secure-by-default deployment

**Evidence (Verified).**
- `backend/src/middleware/auth.middleware.ts`: when `gatewayApiKeys` and active scoped keys are both empty, every request gets `subject: 'local-open-access'`, `roles: ['admin','agent']`.
- `docker-compose.yml` defaults `GATEWAY_API_KEYS` to empty, publishes `:3000` and `:4000` on all interfaces, and defaults `ENCRYPTION_KEY` to the public string `reap-default-dev-encryption-key-change-me`.
- `backend/src/index.ts` ~line 294 only logs a warning when production runs with the default key.

**Functional requirements**
- **F1-FR1.** In production (`NODE_ENV=production`), startup MUST fail with a clear error if `ENCRYPTION_KEY` equals `DEFAULT_DEV_ENCRYPTION_KEY` or is shorter than 32 characters.
- **F1-FR2.** "Open access" mode (no gateway keys, no scoped keys) MUST only be honored when the request's socket address is loopback AND `ALLOW_OPEN_ACCESS=true` is set. Otherwise requests without a valid token get `401`.
- **F1-FR3.** `docker-compose.yml` MUST bind published ports to `127.0.0.1` by default, with a documented override (`BIND_ADDR`).
- **F1-FR4.** When open access is active, the console MUST show a persistent banner: "Gateway is unauthenticated — local use only."
- **F1-FR5.** First-run flow: if no keys exist, the Settings screen MUST offer to generate an admin gateway token, show it once, and store only its hash.
- **F1-FR6.** `.env.example` and README MUST document the new variables and the upgrade path for existing installs.

**Acceptance criteria**
- AC1. With `NODE_ENV=production` and the default key, the gateway process exits non-zero within 5 s and logs the reason.
- AC2. With no keys configured and no `ALLOW_OPEN_ACCESS`, `curl localhost:4000/api/settings` returns `401`.
- AC3. With `ALLOW_OPEN_ACCESS=true`, loopback requests succeed and non-loopback requests (tested via `X-Forwarded-For` with `trust proxy` semantics reviewed) return `401`.
- AC4. `docker compose config` shows ports as `127.0.0.1:3000:80` and `127.0.0.1:4000:4000` by default.
- AC5. Existing tests that rely on open access are updated to set the flag explicitly; no test silently disables auth.

**Open questions for `/speckit.clarify`**
- Does the UI reach the gateway through nginx on the same host? If yes, loopback detection must consider the nginx proxy address and `X-Forwarded-For`. Decide the trusted-proxy rule.
- Is breaking existing no-auth installs acceptable, or does it need a one-release deprecation warning?

### F2 — Lean dashboard data path

**Evidence (Verified).**
- `AuditLogEntry` (frontend `types/index.ts`) includes `prompt: unknown`, `output: string | null`, `analysis`, `attempts[]`, `place`. The list endpoint returns these for every row.
- `DashboardPage.loadAll()` runs on each SSE event and on a 5 s interval; it fetches logs on every call. (Logs are now awaited separately from summary/quotas so they no longer block the first paint.)
- SSE events come from an in-process `EventEmitter`, so two gateway instances would not share events.
- `LOG_RETENTION_MAX=5000`; audit entries stored via `appendAuditLog` (`zadd` + entry data) in the same Redis as quota and config.

**Functional requirements**
- **F2-FR1.** `GET /api/dashboard/logs` MUST return summary rows only: `id, timestamp, epochMs, agentId, agentName, place.host, protocol, requestedModel, providerId, modelId, apiKeyAlias, severity, routingReason (truncated to 160 chars), inputTokens, outputTokens, totalTokens, latencyMs, ttftMs, hedged, cacheStatus, statusCode, isStreaming, attemptCount`.
- **F2-FR2.** Add `GET /api/dashboard/logs/:id` returning the full entry (prompt, output, analysis, attempts). Same auth as the list. `404` if the entry was trimmed by retention.
- **F2-FR3.** The Audit Log row-detail view MUST fetch the full entry on expand, with a loading state and an error state.
- **F2-FR4.** Dashboard SSE events MUST carry a typed payload (`summary_dirty`, `quota_dirty`, `log_appended{id}`). The UI MUST refetch only the affected section. The 5 s full poll MUST become a 60 s safety poll that is paused while the tab is hidden (`document.visibilityState`).
- **F2-FR5.** The logs request MUST be skipped while the Audit tab is not active, except for the tab's count (served by summary).
- **F2-FR6.** Server-side filters (`agentId`, `providerId`, `severity`, `statusCode`, `search`) MUST keep working with the slim shape. `search` MUST NOT require loading full bodies into the response.
- **F2-FR7.** Audit entry bodies MUST be capped at a configurable size (`AUDIT_BODY_MAX_KB`, default 64) with a visible `truncated: true` flag.

**Acceptance criteria**
- AC1. List response for `pageSize=20` is under 100 KB with the current dataset (measure with `curl -s ... | wc -c`).
- AC2. Dashboard first meaningful paint (KPIs and quota rows visible) under 1.5 s on localhost with 5,000 stored entries.
- AC3. With the tab idle and visible, network shows no full-dashboard refetch more often than every 60 s outside SSE-triggered section refreshes.
- AC4. Hidden tab makes zero polling requests.
- AC5. Expanding a row shows the full prompt and output; a trimmed entry shows a clear "no longer retained" message.
- AC6. Backend tests cover list shape, detail endpoint, truncation flag and both store implementations (Constitution V).

**Compatibility.** The old list shape disappears. Backend and UI deploy together; document this in the release note. Check other consumers of the endpoint (`grep -r "dashboard/logs"` including MCP and README examples).

### F3 — Engineering baseline

**Evidence (Verified).** No CI, no lint, no frontend tests, 17 tracked Python files unrelated to the product, `specs/` gitignored, UI polish uncommitted.

**Functional requirements**
- **F3-FR1.** Commit the current frontend polish as its own change before any F3 work, with the 17 modified files and `frontend/src/ui/`.
- **F3-FR2.** Add GitHub Actions workflow `ci.yml` running on pull requests and pushes to `main`: backend `npm ci`, `tsc --noEmit`, `vitest run`; frontend `npm ci`, `tsc -b`, `vite build`, frontend tests; `docker compose config` validation; `npm audit --omit=dev --audit-level=high` (non-blocking for the first release, blocking after F5).
- **F3-FR3.** Add ESLint (typescript-eslint, react-hooks) and Prettier to both packages, with `lint` and `format:check` scripts wired into CI. Initial config MUST NOT require mass reformatting in the same PR as logic changes: land formatting as a separate commit.
- **F3-FR4.** Add Vitest and React Testing Library to the frontend. Required initial tests: `HealthStrip` counts and filter callbacks; `QuotaMatrixTable` grouping, "Needs attention" default, status filter, empty and loading states; `ConfirmDialog` focus, Escape, confirm/cancel; `status.ts` maps cover every `Status` and `SeverityTier` value.
- **F3-FR5.** Remove the Python competitive-intel project from this repo (move to its own repo or delete) after confirming with the owner. Remove `requirements.txt`, `pytest.ini`, `tests/`, `src/`, `.pytest_cache` references from `.gitignore` as needed.
- **F3-FR6.** Stop ignoring `specs/`, `.specify/` memory and `convergence_findings.md` so design history is versioned. Keep `skills-lock.json`, `opencode.json` and `data/` ignored.
- **F3-FR7.** Add `docs/runbook.md`: Redis loss and restore, rotating `ENCRYPTION_KEY` (and what breaks), key reset timezones, quarantine recovery, upgrading the stack.
- **F3-FR8.** Add `redisStore.test.ts` parity coverage so the same store contract tests run against the Redis store and `memoryStore.ts` (Constitution V already requires both). Document how to run the Redis-backed tests locally and in CI (service container).

**Acceptance criteria**
- AC1. A PR that breaks `tsc`, a backend test, a frontend test or lint fails CI.
- AC2. `npm run lint` and `npm run format:check` pass in both packages on `main`.
- AC3. Frontend test suite has at least the tests in FR4 and runs in under 30 s.
- AC4. Repo contains no tracked `.py` files unless the owner decides to keep them (record the decision in the spec).
- AC5. A contract test fails if `memoryStore` and `RedisCacheyStore` disagree on a covered method.

### F4 — Operational resilience

**Evidence.** Verified: Redis is the only store and `/readyz` returns 503 without it; no `maxmemory` in `docker-compose.yml`; auth reads settings and scoped keys from Redis on every request; catalog sync uses `node-cron` in every process (`catalogSync.service.ts` lines ~128, ~146) with no lock; no request id or metrics. Unverified: where request coalescing and hedge bookkeeping live, and whether they are per process.

**Functional requirements**
- **F4-FR1.** Configure Redis with `maxmemory` (default 512 MB, env-overridable) and `maxmemory-policy noeviction`, and document the sizing formula using `LOG_RETENTION_MAX` and `AUDIT_BODY_MAX_KB`.
- **F4-FR2.** Expose `GET /api/dashboard/storage` (admin) with Redis used memory, key counts by prefix and audit log size, and show a warning in the console above 80 % of `maxmemory`.
- **F4-FR3.** Cache gateway settings and the scoped-key digest list in process for a short TTL (default 5 s) with explicit invalidation on settings and key mutations, so auth does not hit Redis twice per request. Revocation MUST take effect within the TTL; state that TTL in the docs.
- **F4-FR4.** Wrap catalog sync (both cron tasks and the manual trigger) in a Redis lock (`SET key value NX PX`, with owner token and renewal) so only one instance runs a sync at a time. A skipped run MUST log which instance holds the lock.
- **F4-FR5.** Replace the in-process dashboard event emitter fan-out with Redis pub/sub (or document and test the single-instance limit if the owner rejects multi-instance).
- **F4-FR6.** Generate a request id (`X-Request-Id`, accept inbound, validate format) for every request. Put it in logs and audit entries. Return it in responses. Do NOT forward it upstream unless a provider adapter documents support.
- **F4-FR7.** Add `GET /metrics` in Prometheus text format, admin-protected and off by default (`METRICS_ENABLED`), with: request count by protocol and status, routing latency histogram, TTFT histogram, failover/hedge counters, quota-reservation failures, circuit state gauge by provider, admission queue depth. Metrics stay local; nothing is pushed anywhere (constitution).
- **F4-FR8.** `/readyz` MUST distinguish "Redis down" from "no active routes" in its JSON body.

**Acceptance criteria**
- AC1. `docker compose up` shows Redis started with the configured `maxmemory` and policy (`redis-cli config get maxmemory*`).
- AC2. Load test (≥ 200 requests, 20 concurrent, mock upstream): Redis ops per request on the auth path drop by at least 2 compared with before (measure with `redis-cli monitor` or counters).
- AC3. Two gateway instances against one Redis run exactly one catalog sync per scheduled tick (integration test with two app instances).
- AC4. Revoking a scoped key blocks it within the documented TTL (test with fake timers).
- AC5. Every audit entry and log line for a request carries the same request id; the response header matches.
- AC6. `/metrics` returns 404 when disabled and valid Prometheus text when enabled; a test parses it.

**Open questions**
- Is running more than one gateway instance a real goal now? If not, FR4/FR5 shrink to "document and test the single-instance assumption".
- `noeviction` can make writes fail when Redis is full. Decide the failure behavior for audit appends (drop oldest, drop entry, or fail the request). Recommended: drop the audit entry and log a warning; never fail an inference request because of audit storage.

### F5 — Router decomposition and dependency upgrades

**Evidence (Verified).** `router.service.ts` is 2,311 lines. Public surface: `recordStreamLatency`, `recordPostCommitStreamFailure`, `routeChatCompletion`, `previewRoutes`, `routeEmbeddings`. Private: `prepareOutgoingRequest`, `findHedgeSecondary`, `computeAdaptiveHedgeDelayMs`, `executeWithAdaptiveHedge`, `executeSingleCandidate`, `buildCandidateList`, `orderKeysForProvider`. Dependencies behind: backend express 4→5, vitest 2→5, ioredis 5→6, pino 9→10, node-cron 3→4, zod 3→4, TypeScript 5.9→7; frontend react 18→19, tailwind 3→4, `@vitejs/plugin-react` 4→6. `npm audit` flags `zod`.

**Functional requirements**
- **F5-FR1.** Behavior-preserving split of `RouterService` into modules with narrow interfaces, for example: `candidateSelection` (`buildCandidateList`, `orderKeysForProvider`), `attemptExecution` (`executeSingleCandidate`, `prepareOutgoingRequest`), `hedging` (`findHedgeSecondary`, `computeAdaptiveHedgeDelayMs`, `executeWithAdaptiveHedge`), and a thin `RouterService` facade that keeps today's public methods and constructor signature.
- **F5-FR2.** No change to routing outcomes. Before the split, add characterization tests (golden tests) for candidate ordering, failover sequence, hedge triggering and refund behavior using the existing mock upstreams. The split MUST keep all 78 existing tests green without edits to their assertions.
- **F5-FR3.** Split `openai.routes.ts` (1,062), `settings.routes.ts` (1,031) and, if time allows, `cachey.redis.ts` (1,020) by resource. Each new file under 500 lines.
- **F5-FR4.** Upgrade order, one PR each, CI green between steps: (1) `zod` 4 and `uuid` (clears the audit findings); (2) vitest; (3) pino and ioredis; (4) express 5; (5) node-cron; (6) TypeScript; (7) frontend React 19 and `@types`.
- **F5-FR5.** Tailwind 4 is deferred. The constitution names Tailwind v3; upgrading needs a constitution amendment first.
- **F5-FR6.** Extract the repeated busy/try/catch/message pattern in `ProviderKeyManager.tsx` (~12 handlers) into one hook (`useAsyncAction`) and reuse it in `CustomAndLocalProviderPanel.tsx`. Keep UI behavior identical.

**Acceptance criteria**
- AC1. No file in `backend/src/core/` over 800 lines; no route file over 500 lines.
- AC2. Public `RouterService` method signatures unchanged; `app.ts` wiring changes only if a new module needs construction.
- AC3. All backend tests pass after every step; characterization tests added before the split fail if candidate ordering changes.
- AC4. `npm audit --omit=dev --audit-level=high` passes for the backend.
- AC5. Quota invariants (atomic reserve, refund on 400/404/410, settle actual tokens) still covered across both stores (Constitution II and V).

---

## 5. Cross-cutting requirements

- **Security.** No new endpoint exposes decrypted keys. New admin endpoints sit behind `requireAdminRole`. New config values go through `env.ts` parsing with validation. (Constitution III.)
- **Privacy.** Audit changes MUST respect `AUDIT_BODY_MODE` (`full`, `redacted`, `metadata_only`). `metadata_only` entries have no body to fetch in the detail view; the UI must say so.
- **Compatibility.** Public gateway protocols (`/v1/chat/completions`, `/v1/responses`, `/v1/messages`, `/v1/embeddings`, `/v1/models`, MCP) and the `X-REAP-*` headers MUST NOT change. (Constitution IV.)
- **Console.** Keep the two-screen Dashboard and Settings structure. Tabs inside a screen are allowed. (Constitution V.)
- **Accessibility.** Text at least 12 px, secondary text contrast at least 4.5:1, controls at least 36 px tall, dialogs trap focus and close on Escape. New UI follows the tokens in `frontend/tailwind.config.js` and the maps in `frontend/src/ui/status.ts`.
- **Docs.** Each feature updates README sections it touches and `.env.example`.

## 6. Risks

| Risk | Mitigation |
|---|---|
| F1 locks out existing no-auth installs | One-release warning mode, clear upgrade note, first-run token generator |
| F2 breaks other consumers of the log list | Grep for consumers; ship backend and UI together; keep `GET /logs/:id` stable |
| F4 `noeviction` makes writes fail under memory pressure | Bounded audit bodies; audit append failure never fails inference |
| F5 split changes routing behavior silently | Characterization tests first; no assertion edits in existing tests |
| Dependency majors break at runtime | One upgrade per PR; CI plus quickstart end-to-end against mock upstreams |

## 7. Constitution check

| Principle | Impact | Note |
|---|---|---|
| I. Free-tier and privacy | None | No routing policy change |
| II. Zero-loss failover, atomic quota | Protected | F5 characterization tests guard it; F4 must not add paths that skip refund |
| III. Defense in depth | Strengthened | F1, F4-FR3 (cache TTL must not weaken revocation beyond stated bound) |
| IV. Multi-protocol | None | Response shapes unchanged |
| V. Contract-first, two-screen console | Strengthened | F3 adds frontend tests and store parity; tabs stay inside the two screens |
| Runtime stack (Tailwind v3, Node 22+) | **Conflict if Tailwind 4 or Node bump is attempted** | Out of scope; amend constitution first |

Add a constitution amendment (v1.1.0) if F4-FR7 `/metrics` is accepted: the constitution forbids external telemetry, so state that metrics are pull-only, local and off by default.

## 8. Delivery order and branches

1. Commit current UI polish (F3-FR1).
2. **F1** (security) — smallest, highest risk reduction.
3. **F2** (lean data path) — largest user-visible win.
4. **F3** (baseline) — CI before the risky refactor. F3 can start in parallel with F2.
5. **F4** (resilience).
6. **F5** (refactor and upgrades) — last, protected by F3 tests and CI.

Suggested Spec Kit branch names: `003-secure-by-default`, `004-lean-dashboard-data`, `005-engineering-baseline`, `006-operational-resilience`, `007-router-decomposition-and-upgrades`.

## 9. Spec Kit prompts

Run in Claude Code from the repo root. Each command in order; answer `/speckit.clarify` questions using the open questions above.

### 9.0 Before starting
```
/speckit.constitution Review .specify/memory/constitution.md against docs/enhancement-brief.md section 7. Propose a v1.1.0 amendment only for: pull-only local /metrics endpoint (off by default) and the production ENCRYPTION_KEY startup guard. Do not change any other principle.
```

### 9.1 F1
```
/speckit.specify Secure-by-default deployment for the REAP gateway. Source: docs/enhancement-brief.md, feature F1 (requirements F1-FR1 to F1-FR6, acceptance criteria AC1-AC5, open questions). Users: operators running the gateway on a laptop or shared host. Outcome: the gateway refuses to run in production with the default encryption key, never grants admin access to non-loopback callers without a token, publishes ports on loopback by default, tells the operator when it is unauthenticated, and helps them create the first admin token.
```

### 9.2 F2
```
/speckit.specify Lean dashboard data path. Source: docs/enhancement-brief.md, feature F2 (F2-FR1 to F2-FR7, AC1-AC6). Outcome: the audit log list returns slim rows, full prompt and output load on demand, the dashboard refreshes only the sections that changed, polling pauses when the tab is hidden, and audit bodies are size-capped. Public gateway protocols are untouched.
```

### 9.3 F3
```
/speckit.specify Engineering baseline. Source: docs/enhancement-brief.md, feature F3 (F3-FR1 to F3-FR8, AC1-AC5). Outcome: every pull request is checked by CI (typecheck, tests, build, lint, compose validation), the frontend has component tests for the new console pieces, store implementations are checked by one shared contract suite, unrelated Python code is removed after owner confirmation, design docs are versioned, and a runbook exists.
```

### 9.4 F4
```
/speckit.specify Operational resilience. Source: docs/enhancement-brief.md, feature F4 (F4-FR1 to F4-FR8, AC1-AC6, open questions). Outcome: Redis memory is bounded and visible, auth stops reading Redis twice per request, catalog sync runs once across instances, dashboard events work across instances, every request has an id in logs, audit entries and responses, and an optional local Prometheus /metrics endpoint exists.
```

### 9.5 F5
```
/speckit.specify Router decomposition and dependency upgrades. Source: docs/enhancement-brief.md, feature F5 (F5-FR1 to F5-FR6, AC1-AC5). Outcome: RouterService is split into candidate selection, attempt execution and hedging modules behind the same public API, large route files are split by resource, repeated UI action handling is one hook, and dependencies are upgraded one at a time in the order given. Routing behavior must not change.
```

### 9.6 Per feature, after specify
```
/speckit.clarify
/speckit.plan Use the existing stack (TypeScript, Express, ioredis, React 18, Vite, Tailwind v3). Follow constitution v1.x. Reuse ICacheyStore and the existing test helpers; add tests for both store implementations.
/speckit.tasks
/speckit.analyze
/speckit.implement
```

## 10. Definition of done (every feature)
- All acceptance criteria in section 4 for that feature are met and each has a test or a recorded manual check.
- Backend `tsc`, backend `vitest`, frontend `tsc -b`, frontend build and (after F3) lint and frontend tests pass.
- `docker compose config` is valid and a quickstart run against mock upstreams succeeds.
- README, `.env.example` and `docs/runbook.md` updated where touched.
- No decrypted key or full prompt appears in any new log line, metric label or response.
- Constitution Post-Design gate recorded in the feature's `plan.md`.

## 11. Open questions to resolve first
1. Is multi-instance deployment a goal? (shapes F4-FR4, F4-FR5)
2. Break existing no-auth installs, or warn for one release? (F1)
3. Keep or delete the Python competitive-intel code? (F3-FR5)
4. Audit append failure under memory pressure: drop entry or fail? Recommended: drop and warn. (F4)
5. Approve Tailwind 4 and React 19 later, with a constitution amendment? (F5)
