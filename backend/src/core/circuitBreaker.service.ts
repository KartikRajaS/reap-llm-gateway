import { CircuitState, ProviderConfig, RouteHealthState } from '../config/freeTierCatalog';
import { parseDurationToSeconds } from '../providers/openaiCompatible.adapter';
import { RateLimitHeaders } from '../providers/provider.interface';
import { ICacheyStore } from '../storage/cachey.interface';
import { AuditLoggerService } from './auditLogger.service';
import { getNextDailyResetEpochMs } from './quota.service';
import { ValidatorService } from './validator.service';

const BACKOFF_LADDER_SEC = [30, 120, 300, 900, 1800] as const;
const BACKOFF_LABELS = ['BACKOFF_30S', 'BACKOFF_2M', 'BACKOFF_5M', 'BACKOFF_15M', 'BACKOFF_30M'] as const;

export interface CircuitPermitResult {
  blocked: boolean;
  permit: 'CLOSED' | 'PROBE' | 'BLOCKED';
  leaseGeneration: number;
  probeScope?: string;
  probeScopes?: string[];
  scopeLeases?: Record<string, number>;
  reason?: string;
  nextExpiresAtEpochMs?: number;
}

export class CircuitBreakerService {
  constructor(
    private store: ICacheyStore,
    private validatorService: ValidatorService,
    private auditLogger: AuditLoggerService,
  ) {}

  private scopeKeysFor(providerId: ProviderConfig['id'], modelId: string, keyId: string): string[] {
    return [
      `keymodel:${providerId}:${keyId}:${modelId}`,
      `key:${providerId}:${keyId}`,
      `model:${providerId}:${modelId}`,
    ];
  }

  async isBlocked(
    providerId: ProviderConfig['id'],
    modelId: string,
    keyId: string,
  ): Promise<CircuitState | null> {
    const scopes = this.scopeKeysFor(providerId, modelId, keyId);
    const now = Date.now();
    const [quarantines, healths] = await Promise.all([
      Promise.all(scopes.map((s) => this.store.getQuarantine(s))),
      Promise.all(scopes.map((s) => this.store.getRouteHealth(s))),
    ]);

    for (const q of quarantines) {
      if (q && q.expiresAtEpochMs > now) return q;
    }

    for (const h of healths) {
      if (!h) continue;
      if (h.state === 'OPEN' && h.expiresAtEpochMs > now) {
        return {
          key: h.key,
          providerId,
          modelId,
          keyId,
          status: 'COOLDOWN',
          reason: h.failureClass || 'circuit_open',
          failureCount: h.consecutiveFailures,
          createdAt: new Date(now).toISOString(),
          expiresAt: new Date(h.expiresAtEpochMs).toISOString(),
          expiresAtEpochMs: h.expiresAtEpochMs,
        };
      }
      if (h.state === 'HALF_OPEN' && (h.halfOpenLeaseExpiresAt ?? 0) > now) {
        return {
          key: h.key,
          providerId,
          modelId,
          keyId,
          status: 'HALF_OPEN',
          reason: 'half_open_probe_in_progress',
          failureCount: h.consecutiveFailures,
          createdAt: new Date(now).toISOString(),
          expiresAt: new Date(h.halfOpenLeaseExpiresAt || now + 30000).toISOString(),
          expiresAtEpochMs: h.halfOpenLeaseExpiresAt || now + 30000,
        };
      }
    }
    return null;
  }

  async acquirePermit(
    providerId: ProviderConfig['id'],
    modelId: string,
    keyId: string,
  ): Promise<CircuitPermitResult> {
    const now = Date.now();
    const scopes = this.scopeKeysFor(providerId, modelId, keyId);
    const quarantines = await Promise.all(scopes.map((s) => this.store.getQuarantine(s)));
    for (const q of quarantines) {
      if (q && q.expiresAtEpochMs > now) {
        return {
          blocked: true,
          permit: 'BLOCKED',
          leaseGeneration: 0,
          reason: q.reason,
          nextExpiresAtEpochMs: q.expiresAtEpochMs,
        };
      }
    }

    let highestPermit: 'CLOSED' | 'PROBE' = 'CLOSED';
    let chosenLease = 0;
    let probeScope: string | undefined;
    const probeScopes: string[] = [];
    const scopeLeases: Record<string, number> = {};
    const acquiredProbes: Array<{ scope: string; leaseGeneration: number }> = [];

    for (const scope of scopes) {
      const res = await this.store.acquireHalfOpenProbe(scope, now, 30);
      if (res.permit === 'BLOCKED') {
        for (const acquired of acquiredProbes) {
          await this.rollbackProbeScope(acquired.scope, acquired.leaseGeneration);
        }
        const st = await this.store.getRouteHealth(scope);
        return {
          blocked: true,
          permit: 'BLOCKED',
          leaseGeneration: res.leaseGeneration,
          reason: st?.failureClass || 'circuit_open',
          nextExpiresAtEpochMs: st?.expiresAtEpochMs,
        };
      }
      scopeLeases[scope] = res.leaseGeneration;
      if (res.permit === 'PROBE') {
        highestPermit = 'PROBE';
        chosenLease = res.leaseGeneration;
        probeScope = scope;
        probeScopes.push(scope);
        acquiredProbes.push({ scope, leaseGeneration: res.leaseGeneration });
      } else if (highestPermit === 'CLOSED' && chosenLease === 0 && res.leaseGeneration > 0) {
        chosenLease = res.leaseGeneration;
      }
    }

    return {
      blocked: false,
      permit: highestPermit,
      leaseGeneration: chosenLease,
      probeScope,
      probeScopes: probeScopes.length > 0 ? probeScopes : undefined,
      scopeLeases,
    };
  }

  private async rollbackProbeScope(scope: string, expectedLeaseGen?: number): Promise<void> {
    const existing = await this.store.getRouteHealth(scope);
    if (!existing || existing.state !== 'HALF_OPEN') return;
    if (expectedLeaseGen !== undefined && existing.leaseGeneration !== expectedLeaseGen) return;
    const nowMs = Date.now();
    existing.state = 'OPEN';
    existing.halfOpenLeaseExpiresAt = null;
    if (existing.expiresAtEpochMs > nowMs) {
      existing.expiresAtEpochMs = nowMs;
    }
    await this.store.saveRouteHealth(existing, 86400);
  }

  async releaseUnusedProbe(
    providerId: ProviderConfig['id'],
    modelId: string,
    keyId: string,
    permit: CircuitPermitResult,
  ): Promise<void> {
    if (permit.permit !== 'PROBE') return;
    const scopes =
      permit.probeScopes && permit.probeScopes.length > 0
        ? permit.probeScopes
        : permit.probeScope
          ? [permit.probeScope]
          : this.scopeKeysFor(providerId, modelId, keyId);
    for (const scope of scopes) {
      const expectedLease = permit.scopeLeases?.[scope] ?? permit.leaseGeneration;
      await this.rollbackProbeScope(scope, expectedLease);
    }
  }

  async getModelEwmaLatencyMs(providerId: ProviderConfig['id'], modelId: string): Promise<number | null> {
    const h = await this.store.getRouteHealth(`model:${providerId}:${modelId}`);
    return h?.ewmaLatencyMs ?? null;
  }

  async recordSlowHedge(
    providerId: ProviderConfig['id'],
    modelId: string,
    keyId: string,
    elapsedMs: number,
  ): Promise<void> {
    for (const scope of [
      `model:${providerId}:${modelId}`,
      `keymodel:${providerId}:${keyId}:${modelId}`,
    ]) {
      const existing = await this.store.getRouteHealth(scope);
      const next: RouteHealthState = existing || {
        key: scope,
        state: 'CLOSED',
        leaseGeneration: 0,
        consecutiveFailures: 0,
        ewmaLatencyMs: null,
        ewmaTtftMs: null,
        successes: 0,
        failures: 0,
        expiresAtEpochMs: 0,
        halfOpenLeaseExpiresAt: null,
      };
      next.ewmaLatencyMs =
        next.ewmaLatencyMs !== null ? Math.max(next.ewmaLatencyMs, elapsedMs) : elapsedMs;
      await this.store.saveRouteHealth(next, 86400);
    }
  }

  async recordSuccess(
    providerId: ProviderConfig['id'],
    modelId: string,
    keyId: string,
    options?: {
      latencyMs?: number;
      ttftMs?: number;
      leaseGeneration?: number;
      scopeLeases?: Record<string, number>;
    },
  ): Promise<void> {
    const targets = [
      `model:${providerId}:${modelId}`,
      `keymodel:${providerId}:${keyId}:${modelId}`,
      `key:${providerId}:${keyId}`,
    ];

    for (const scope of targets) {
      const existing = await this.store.getRouteHealth(scope);
      const expectedLease = options?.scopeLeases?.[scope] ?? options?.leaseGeneration;
      if (
        existing &&
        existing.state === 'HALF_OPEN' &&
        expectedLease !== undefined &&
        expectedLease !== existing.leaseGeneration
      ) {
        // Stale async completion from older lease generation MUST NOT close a newer probe
        continue;
      }

      const prevState = existing?.state;
      const next: RouteHealthState = existing || {
        key: scope,
        state: 'CLOSED',
        leaseGeneration: 0,
        consecutiveFailures: 0,
        ewmaLatencyMs: null,
        ewmaTtftMs: null,
        successes: 0,
        failures: 0,
        expiresAtEpochMs: 0,
        halfOpenLeaseExpiresAt: null,
      };

      if (prevState === 'HALF_OPEN' || prevState === 'OPEN') {
        next.leaseGeneration = (next.leaseGeneration || 0) + 1;
      }
      next.state = 'CLOSED';
      next.consecutiveFailures = 0;
      next.expiresAtEpochMs = 0;
      next.halfOpenLeaseExpiresAt = null;
      next.successes = (next.successes || 0) + 1;
      if (typeof options?.latencyMs === 'number' && options.latencyMs >= 0) {
        next.ewmaLatencyMs =
          next.ewmaLatencyMs !== null
            ? 0.7 * next.ewmaLatencyMs + 0.3 * options.latencyMs
            : options.latencyMs;
      }
      if (typeof options?.ttftMs === 'number' && options.ttftMs >= 0) {
        next.ewmaTtftMs =
          next.ewmaTtftMs !== null
            ? 0.7 * next.ewmaTtftMs + 0.3 * options.ttftMs
            : options.ttftMs;
      }

      await Promise.all([
        this.store.saveRouteHealth(next, 86400),
        this.store.resetFailureCount(scope),
      ]);
    }
  }

  async clearDaily404Quarantines(): Promise<number> {
    const [quarantines, healthStates] = await Promise.all([
      this.store.getAllQuarantines(),
      this.store.getAllRouteHealth(),
    ]);
    const retired410Keys = new Set(
      quarantines
        .filter((q) => q.reason.startsWith('RETIRED_MODEL_410'))
        .map((q) => q.key),
    );
    const clearedKeys = new Set(
      quarantines
        .filter((q) => q.reason.startsWith('MODEL_NOT_FOUND_404'))
        .map((q) => q.key),
    );

    await Promise.all(
      healthStates
        .filter(
          (h) =>
            h.state !== 'CLOSED' &&
            !retired410Keys.has(h.key) &&
            (clearedKeys.has(h.key) || h.failureClass === 'retirement'),
        )
        .map((h) =>
          this.store.saveRouteHealth(
            {
              ...h,
              state: 'CLOSED',
              consecutiveFailures: 0,
              expiresAtEpochMs: 0,
              halfOpenLeaseExpiresAt: null,
            },
            86400,
          ),
        ),
    );

    return this.store.clearQuarantinesByReason('MODEL_NOT_FOUND_404');
  }

  private async removeModelFromCatalog(
    providerId: ProviderConfig['id'],
    modelId: string,
  ): Promise<void> {
    const models = await this.store.getModels();
    if (!models) return;
    const filtered = models.filter(
      (m) => !(m.providerId === providerId && m.id === modelId),
    );
    if (filtered.length !== models.length) {
      await this.store.saveModels(filtered);
    }
  }

  private async markModelToolsUnsupported(
    providerId: ProviderConfig['id'],
    modelId: string,
  ): Promise<void> {
    const models = await this.store.getModels();
    if (!models) return;
    let changed = false;
    const updated = models.map((m) => {
      if (m.providerId === providerId && m.id === modelId && m.capabilities?.tools !== false) {
        changed = true;
        return { ...m, capabilities: { ...(m.capabilities || {}), tools: false } };
      }
      return m;
    });
    if (changed) {
      await this.store.saveModels(updated);
    }
  }

  private async markRouteOpen(params: {
    scope: string;
    failureClass: NonNullable<RouteHealthState['failureClass']>;
    ttlSeconds: number;
    leaseGeneration?: number;
  }): Promise<boolean> {
    const existing = await this.store.getRouteHealth(params.scope);
    if (
      existing &&
      existing.state === 'HALF_OPEN' &&
      params.leaseGeneration !== undefined &&
      params.leaseGeneration !== existing.leaseGeneration
    ) {
      return false;
    }

    const nowMs = Date.now();
    const next: RouteHealthState = existing || {
      key: params.scope,
      state: 'CLOSED',
      leaseGeneration: 0,
      consecutiveFailures: 0,
      ewmaLatencyMs: null,
      ewmaTtftMs: null,
      successes: 0,
      failures: 0,
      expiresAtEpochMs: 0,
      halfOpenLeaseExpiresAt: null,
    };
    next.state = 'OPEN';
    next.leaseGeneration = (next.leaseGeneration || 0) + 1;
    next.failureClass = params.failureClass;
    next.consecutiveFailures = (next.consecutiveFailures || 0) + 1;
    next.failures = (next.failures || 0) + 1;
    next.expiresAtEpochMs = nowMs + params.ttlSeconds * 1000;
    next.halfOpenLeaseExpiresAt = null;
    await this.store.saveRouteHealth(next, 86400);
    return true;
  }

  async handleFailure(params: {
    provider: ProviderConfig;
    modelId: string;
    keyId: string;
    statusCode: number;
    error: string;
    rateLimits: RateLimitHeaders;
    leaseGeneration?: number;
    scopeLeases?: Record<string, number>;
    failureClass?: RouteHealthState['failureClass'];
  }): Promise<string> {
    const { provider, modelId, keyId, statusCode, error, rateLimits, leaseGeneration, scopeLeases } = params;
    const nowMs = Date.now();
    const leaseFor = (scope: string) => scopeLeases?.[scope] ?? leaseGeneration;

    // Check stale lease first for HALF_OPEN
    for (const s of this.scopeKeysFor(provider.id, modelId, keyId)) {
      const existing = await this.store.getRouteHealth(s);
      const expectedLease = leaseFor(s);
      if (
        existing?.state === 'HALF_OPEN' &&
        expectedLease !== undefined &&
        expectedLease !== existing.leaseGeneration
      ) {
        return 'STALE_LEASE_IGNORED';
      }
    }

    const isSyntheticKey =
      keyId === 'local' || keyId.startsWith('local:') || keyId.startsWith('keyless:');

    // 401 / 403 -> Invalid API Key immediately; never retry until updated
    if (statusCode === 401 || statusCode === 403) {
      if (provider.requiresApiKey && !isSyntheticKey) {
        await this.validatorService.markKeyInvalid(
          keyId,
          `Upstream ${statusCode}: ${error.slice(0, 220)}`,
          'INVALID',
        );
      }
      await this.markRouteOpen({
        scope: `key:${provider.id}:${keyId}`,
        failureClass: 'auth',
        ttlSeconds: 3600,
        leaseGeneration: leaseFor(`key:${provider.id}:${keyId}`),
      });
      await this.store.incrementDailyMetric('quarantines', 1);
      return 'KEY_MARKED_INVALID';
    }

    // Paid/insufficient balance on a specific model (e.g. Z.AI code 1113 on glm-5.3-flash) -> remove model immediately
    if (
      (statusCode === 400 || statusCode === 402 || statusCode === 403 || statusCode === 429) &&
      /"code"\s*:\s*"?1113"?|insufficient balance|no resource package/i.test(error) &&
      provider.id === 'zai_glm'
    ) {
      await this.removeModelFromCatalog(provider.id, modelId);
      return 'RETIRED_MODEL';
    }

    // 402 -> Trial/credit exhausted
    if (statusCode === 402) {
      if (provider.requiresApiKey && !isSyntheticKey) {
        await this.validatorService.markKeyInvalid(
          keyId,
          `Upstream 402 Quota Exhausted: ${error.slice(0, 200)}`,
          'QUOTA_EXHAUSTED',
        );
      }
      await this.markRouteOpen({
        scope: `key:${provider.id}:${keyId}`,
        failureClass: 'quota',
        ttlSeconds: 86400,
        leaseGeneration: leaseFor(`key:${provider.id}:${keyId}`),
      });
      await this.store.incrementDailyMetric('quarantines', 1);
      return 'KEY_QUOTA_EXHAUSTED';
    }

    // 410 -> Model retired permanently (24h quarantine until catalog refresh)
    if (statusCode === 410) {
      const ttlSeconds = 86400;
      const expiresAtEpochMs = nowMs + ttlSeconds * 1000;
      await Promise.all([
        this.store.setQuarantine(
          {
            key: `model:${provider.id}:${modelId}`,
            providerId: provider.id,
            modelId,
            status: 'QUARANTINED',
            reason: `RETIRED_MODEL_410: ${error.slice(0, 140)}`,
            statusCode: 410,
            failureCount: 1,
            createdAt: new Date(nowMs).toISOString(),
            expiresAt: new Date(expiresAtEpochMs).toISOString(),
            expiresAtEpochMs,
          },
          ttlSeconds,
        ),
        this.markRouteOpen({
          scope: `model:${provider.id}:${modelId}`,
          failureClass: 'retirement',
          ttlSeconds,
          leaseGeneration: leaseFor(`model:${provider.id}:${modelId}`),
        }),
        this.store.incrementDailyMetric('quarantines', 1),
      ]);
      await this.removeModelFromCatalog(provider.id, modelId);
      return 'RETIRED_MODEL';
    }

    // 400 / 404 capability mismatch (e.g. "No endpoints found that support tool use" or "Function calling is not enabled") -> 15m capability quarantine
    const isToolCapabilityMismatch =
      (statusCode === 400 || statusCode === 404) &&
      /support tool use|does not support tools|tool[_\s]?use is not supported|tools? (?:are |is )?not supported|function calling is not enabled|function calling is not supported|requires a non-empty 'tools' array/i.test(
        error,
      );
    if (isToolCapabilityMismatch) {
      await this.markModelToolsUnsupported(provider.id, modelId);
      const ttlSeconds = 15 * 60;
      const expiresAtEpochMs = nowMs + ttlSeconds * 1000;
      const state: CircuitState = {
        key: `model:${provider.id}:${modelId}`,
        providerId: provider.id,
        modelId,
        status: 'QUARANTINED',
        reason: `CAPABILITY_MISMATCH_${statusCode}: ${error.slice(0, 140)}`,
        statusCode,
        failureCount: 1,
        createdAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(expiresAtEpochMs).toISOString(),
        expiresAtEpochMs,
      };
      await Promise.all([
        this.store.setQuarantine(state, ttlSeconds),
        this.markRouteOpen({
          scope: `model:${provider.id}:${modelId}`,
          failureClass: 'capability',
          ttlSeconds,
          leaseGeneration: leaseFor(`model:${provider.id}:${modelId}`),
        }),
        this.store.incrementDailyMetric('quarantines', 1),
      ]);
      return 'QUARANTINED_15M';
    }

    // 404 or 400 unknown/retired model -> quarantine (provider, model) until next daily sync
    const is400UnknownModel =
      statusCode === 400 &&
      /\bunknown model\b|model_not_found|model not found|does not exist|not found for api version|"code"\s*:\s*"?1211"?/i.test(
        error,
      );
    if (statusCode === 404 || is400UnknownModel) {
      const nextSyncMs = getNextDailyResetEpochMs('UTC', nowMs);
      const ttlSeconds = Math.max(300, Math.ceil((nextSyncMs - nowMs) / 1000));
      const state: CircuitState = {
        key: `model:${provider.id}:${modelId}`,
        providerId: provider.id,
        modelId,
        status: 'QUARANTINED',
        reason: `MODEL_NOT_FOUND_404: ${error.slice(0, 140)}`,
        statusCode,
        failureCount: 1,
        createdAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nextSyncMs).toISOString(),
        expiresAtEpochMs: nextSyncMs,
      };
      await Promise.all([
        this.store.setQuarantine(state, ttlSeconds),
        this.markRouteOpen({
          scope: `model:${provider.id}:${modelId}`,
          failureClass: 'retirement',
          ttlSeconds,
          leaseGeneration: leaseFor(`model:${provider.id}:${modelId}`),
        }),
        this.store.incrementDailyMetric('quarantines', 1),
      ]);
      const isZdrPolicy404 =
        provider.id === 'openrouter' && /zero data retention|data policy/i.test(error);
      if (!isZdrPolicy404) {
        await this.removeModelFromCatalog(provider.id, modelId);
      }
      this.auditLogger.logSystem('warn', 'Model quarantined until daily sync (404)', {
        providerId: provider.id,
        modelId,
        statusCode,
      });
      return 'QUARANTINED_UNTIL_DAILY_SYNC';
    }

    // 405 - 409 -> Client conflict / unsupported method: quarantine (provider, model) for 15 minutes
    if (statusCode >= 405 && statusCode <= 409) {
      const ttlSeconds = 15 * 60;
      const expiresAtEpochMs = nowMs + ttlSeconds * 1000;
      const state: CircuitState = {
        key: `model:${provider.id}:${modelId}`,
        providerId: provider.id,
        modelId,
        status: 'QUARANTINED',
        reason: `CLIENT_ERROR_${statusCode}: ${error.slice(0, 140)}`,
        statusCode,
        failureCount: 1,
        createdAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(expiresAtEpochMs).toISOString(),
        expiresAtEpochMs,
      };
      await Promise.all([
        this.store.setQuarantine(state, ttlSeconds),
        this.markRouteOpen({
          scope: `model:${provider.id}:${modelId}`,
          failureClass: 'client',
          ttlSeconds,
          leaseGeneration: leaseFor(`model:${provider.id}:${modelId}`),
        }),
        this.store.incrementDailyMetric('quarantines', 1),
      ]);
      return 'QUARANTINED_15M';
    }

    // 413 TPM/rate-limit -> route through rate_limit cooldown; other 400 / 413 -> CLIENT_BAD_REQUEST
    const is413TpmRateLimit =
      statusCode === 413 &&
      /tpm|tokens per minute|rate_limit_exceeded/i.test(error) &&
      !/context_length_exceeded|maximum context length/i.test(error);

    if ((statusCode === 400 || statusCode === 413) && !is413TpmRateLimit) {
      return 'CLIENT_BAD_REQUEST';
    }

    // 429 or 413 TPM rate-limit -> Cooldown using headers or daily limit detection
    if (statusCode === 429 || is413TpmRateLimit) {
      const lowerErr = error.toLowerCase();
      const isPerMinute =
        /free-models-per-min|per_minute|per-min|tpm|tokens per minute|rpm|requests per minute/i.test(
          lowerErr,
        );
      const isDailyLimit =
        !isPerMinute &&
        (lowerErr.includes('free-models-per-day') ||
          lowerErr.includes('daily') ||
          lowerErr.includes('per day') ||
          lowerErr.includes('per-day') ||
          lowerErr.includes('rpd') ||
          lowerErr.includes('tpd'));

      const bodyResetMatch = error.match(/"X-RateLimit-Reset"\s*:\s*"?(\d+)"?/i);
      const bodyRetryMatch = error.match(/retry[- ]after\s*[:=]?\s*(\d+)\s*s?/i);
      const bodyResetSeconds = bodyResetMatch
        ? parseDurationToSeconds(bodyResetMatch[1])
        : bodyRetryMatch
          ? Number(bodyRetryMatch[1])
          : null;

      let ttlSeconds =
        rateLimits.retryAfterSeconds ??
        rateLimits.rpmResetSeconds ??
        rateLimits.tpmResetSeconds ??
        rateLimits.rpdResetSeconds ??
        bodyResetSeconds ??
        60;

      if (isDailyLimit) {
        const nextDailyMs = getNextDailyResetEpochMs(provider.resetTimezone, nowMs);
        const dailySec = Math.max(60, Math.ceil((nextDailyMs - nowMs) / 1000));
        if (!rateLimits.retryAfterSeconds && !rateLimits.rpdResetSeconds) {
          ttlSeconds = dailySec;
        }
      }
      if (isPerMinute) {
        ttlSeconds = Math.max(5, Math.min(120, ttlSeconds));
      } else {
        ttlSeconds = Math.max(2, Math.min(86400, ttlSeconds));
      }

      if (provider.id === 'openrouter' && /add 10 credits to unlock 1000/i.test(lowerErr)) {
        const keys = await this.store.getApiKeys();
        const keyIdx = keys.findIndex((k) => k.id === keyId);
        if (keyIdx !== -1 && (keys[keyIdx].rpdLimitOverride === undefined || keys[keyIdx].rpdLimitOverride === null)) {
          keys[keyIdx] = { ...keys[keyIdx], rpdLimitOverride: 50 };
          await this.store.saveApiKeys(keys);
        }
      }

      const isOpenRouterAccount429 =
        provider.id === 'openrouter' &&
        /free-models-per-day|free-models-per-min|daily limit|per day|per-day|insufficient credit|credit balance/i.test(
          error,
        );
      const qKey =
        provider.quotaScope === 'provider_shared' &&
        (provider.id !== 'openrouter' || isOpenRouterAccount429)
          ? `key:${provider.id}:${keyId}`
          : `keymodel:${provider.id}:${keyId}:${modelId}`;
      const expiresAtEpochMs = nowMs + ttlSeconds * 1000;

      const state: CircuitState = {
        key: qKey,
        providerId: provider.id,
        modelId,
        keyId,
        status: 'COOLDOWN',
        reason: `RATE_LIMIT_${statusCode}: ${error.slice(0, 140)}`,
        statusCode,
        failureCount: 1,
        createdAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(expiresAtEpochMs).toISOString(),
        expiresAtEpochMs,
      };
      const tasks: Array<Promise<unknown>> = [
        this.store.setQuarantine(state, ttlSeconds),
        this.markRouteOpen({
          scope: qKey,
          failureClass: 'rate_limit',
          ttlSeconds,
          leaseGeneration: leaseFor(qKey),
        }),
      ];
      if (isDailyLimit) {
        tasks.push(this.store.incrementDailyMetric('quarantines', 1));
      }
      await Promise.all(tasks);
      return `COOLDOWN_${ttlSeconds}S`;
    }

    // 5xx, empty stream, timeouts, transport errors -> Exponential backoff ladder (30s -> 2m -> 5m -> 15m -> 30m)
    const backoffKey = `model:${provider.id}:${modelId}`;
    const failures = await this.store.incrementFailureCount(backoffKey, 3600);
    const ladderIdx = Math.min(failures - 1, BACKOFF_LADDER_SEC.length - 1);
    const ttlSeconds = BACKOFF_LADDER_SEC[ladderIdx];
    const label = BACKOFF_LABELS[ladderIdx];
    const expiresAtEpochMs = nowMs + ttlSeconds * 1000;

    const state: CircuitState = {
      key: backoffKey,
      providerId: provider.id,
      modelId,
      status: 'QUARANTINED',
      reason: `UPSTREAM_${statusCode || 'NET'}_${label}: ${error.slice(0, 120)}`,
      statusCode,
      failureCount: failures,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(expiresAtEpochMs).toISOString(),
      expiresAtEpochMs,
    };
    const failureClass: NonNullable<RouteHealthState['failureClass']> =
      params.failureClass ??
      (statusCode === 504 ? 'timeout' : statusCode === 503 ? 'availability' : 'transport');

    const backoffTasks: Array<Promise<unknown>> = [
      this.store.setQuarantine(state, ttlSeconds),
      this.markRouteOpen({
        scope: backoffKey,
        failureClass,
        ttlSeconds,
        leaseGeneration: leaseFor(backoffKey),
      }),
    ];
    if (ttlSeconds >= 300) {
      backoffTasks.push(this.store.incrementDailyMetric('quarantines', 1));
    }
    await Promise.all(backoffTasks);

    if (ttlSeconds >= 900) {
      void this.auditLogger.sendWebhookAlert({
        type: 'CIRCUIT_OPEN_PROLONGED',
        providerId: provider.id,
        message: `${provider.id}/${modelId} opened circuit (${label}): ${error.slice(0, 120)}`,
      });
    }

    return label;
  }
}

export { CircuitBreakerService as RouteHealthService };
