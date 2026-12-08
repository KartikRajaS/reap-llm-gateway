import {
  CatalogModelConfig,
  ModelLimits,
  ProviderConfig,
  QuotaSnapshot,
  resolveProviderPoolId,
  StoredApiKey,
} from '../config/freeTierCatalog';
import { RateLimitHeaders } from '../providers/provider.interface';
import { ICacheyStore, LiveHeaderSnapshot } from '../storage/cachey.interface';

export function getNextDailyResetEpochMs(
  timezone: 'UTC' | 'America/Los_Angeles',
  nowMs = Date.now(),
): number {
  if (timezone === 'UTC') {
    const now = new Date(nowMs);
    return Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + 1,
      0,
      5,
      0,
      0,
    );
  }

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(new Date(nowMs));

  const getPart = (type: string) => Number(parts.find((p) => p.type === type)?.value || '0');
  const year = getPart('year');
  const month = getPart('month');
  const day = getPart('day');
  const hour = getPart('hour');
  const minute = getPart('minute');

  const localAsUtc = Date.UTC(year, month - 1, day, hour, minute, getPart('second'));
  const offsetMs = localAsUtc - nowMs;

  const addDay = hour === 0 && minute < 5 ? 0 : 1;
  const targetLocalAsUtc = Date.UTC(year, month - 1, day + addDay, 0, 5, 0, 0);
  return targetLocalAsUtc - offsetMs;
}

export class QuotaService {
  constructor(private store: ICacheyStore) {}

  static resolveKeyIdForProvider(provider: Pick<ProviderConfig, 'id' | 'authMode'>): string {
    return provider.authMode === 'keyless' ? `keyless:${provider.id}` : `local:${provider.id}`;
  }

  buildScopeKey(provider: ProviderConfig, modelId: string, keyId: string): string {
    const pool = resolveProviderPoolId(provider);
    if (provider.quotaScope === 'provider_shared') {
      return `${pool}:${keyId}:shared`;
    }
    return `${pool}:${keyId}:${modelId}`;
  }

  effectiveLimits(
    provider: ProviderConfig,
    model: CatalogModelConfig,
    key?: Pick<StoredApiKey, 'accountTier' | 'rpdLimitOverride'>,
  ): ModelLimits {
    const baseLimits: ModelLimits =
      provider.quotaScope === 'provider_shared' && provider.sharedLimits
        ? {
            rpm: provider.sharedLimits.rpm ?? model.limits.rpm,
            rpd: provider.sharedLimits.rpd ?? model.limits.rpd,
            tpm: provider.sharedLimits.tpm ?? model.limits.tpm,
            tpd: provider.sharedLimits.tpd ?? model.limits.tpd,
            rpmo: provider.sharedLimits.rpmo ?? model.limits.rpmo,
            tpmo: provider.sharedLimits.tpmo ?? model.limits.tpmo,
          }
        : model.limits;

    if (provider.id === 'bazaarlink') {
      const credited = key?.accountTier === 'free_with_credit';
      return {
        ...baseLimits,
        rpm: credited ? 20 : 10,
        rpd: credited ? 120 : 60,
      };
    }

    if (
      provider.id === 'openrouter' &&
      typeof key?.rpdLimitOverride === 'number' &&
      key.rpdLimitOverride > 0
    ) {
      return {
        ...baseLimits,
        rpd: key.rpdLimitOverride,
      };
    }

    return baseLimits;
  }

  private async resolveKeyForLimits(
    provider: ProviderConfig,
    keyId: string,
    key?: Pick<StoredApiKey, 'accountTier' | 'rpdLimitOverride'>,
  ): Promise<Pick<StoredApiKey, 'accountTier' | 'rpdLimitOverride'> | undefined> {
    if (key) return key;
    if (provider.id !== 'bazaarlink' && provider.id !== 'openrouter') return undefined;
    const keys = await this.store.getApiKeys();
    return keys.find((k) => k.id === keyId);
  }

  async hasHeadroom(
    provider: ProviderConfig,
    model: CatalogModelConfig,
    keyId: string,
    estimatedInputTokens: number,
    key?: Pick<StoredApiKey, 'accountTier' | 'rpdLimitOverride'>,
  ): Promise<{ ok: boolean; reason?: string; remainingScore: number }> {
    const scopeKey = this.buildScopeKey(provider, model.id, keyId);
    const resolvedKey = await this.resolveKeyForLimits(provider, keyId, key);
    const limits = this.effectiveLimits(provider, model, resolvedKey);
    const resetMs = getNextDailyResetEpochMs(provider.resetTimezone);

    const [counters, liveHeaders] = await Promise.all([
      this.store.getQuotaCounters(scopeKey, resetMs, resetMs),
      this.store.getLiveHeaders(scopeKey),
    ]);

    const nowMs = Date.now();
    if (liveHeaders) {
      if (
        liveHeaders.rpmRemaining !== null &&
        liveHeaders.rpmRemaining !== undefined &&
        liveHeaders.rpmRemaining <= 0 &&
        (!liveHeaders.rpmResetAtEpochMs || liveHeaders.rpmResetAtEpochMs > nowMs)
      ) {
        return { ok: false, reason: 'LIVE_HEADER_RPM_EXHAUSTED', remainingScore: 0 };
      }
      if (
        liveHeaders.tpmRemaining !== null &&
        liveHeaders.tpmRemaining !== undefined &&
        liveHeaders.tpmRemaining < estimatedInputTokens &&
        (!liveHeaders.tpmResetAtEpochMs || liveHeaders.tpmResetAtEpochMs > nowMs)
      ) {
        return { ok: false, reason: 'LIVE_HEADER_TPM_EXHAUSTED', remainingScore: 0 };
      }
      if (
        liveHeaders.rpdRemaining !== null &&
        liveHeaders.rpdRemaining !== undefined &&
        liveHeaders.rpdRemaining <= 0 &&
        (!liveHeaders.rpdResetAtEpochMs || liveHeaders.rpdResetAtEpochMs > nowMs)
      ) {
        return { ok: false, reason: 'LIVE_HEADER_RPD_EXHAUSTED', remainingScore: 0 };
      }
    }

    if (limits.rpm !== null && counters.rpmUsed >= limits.rpm) {
      return { ok: false, reason: 'RPM_LIMIT_REACHED', remainingScore: 0 };
    }
    if (limits.rpd !== null && counters.rpdUsed >= limits.rpd) {
      return { ok: false, reason: 'RPD_LIMIT_REACHED', remainingScore: 0 };
    }
    if (limits.rpmo != null && (counters.rpmoUsed || 0) >= limits.rpmo) {
      return { ok: false, reason: 'RPMO_LIMIT_REACHED', remainingScore: 0 };
    }
    if (limits.tpm !== null && counters.tpmUsed + estimatedInputTokens > limits.tpm) {
      return { ok: false, reason: 'TPM_LIMIT_REACHED', remainingScore: 0 };
    }
    if (limits.tpd !== null && counters.tpdUsed + estimatedInputTokens > limits.tpd) {
      return { ok: false, reason: 'TPD_LIMIT_REACHED', remainingScore: 0 };
    }
    if (limits.tpmo != null && (counters.tpmoUsed || 0) + estimatedInputTokens > limits.tpmo) {
      return { ok: false, reason: 'TPMO_LIMIT_REACHED', remainingScore: 0 };
    }

    const ratios: number[] = [];
    if (limits.rpm) ratios.push((limits.rpm - counters.rpmUsed) / limits.rpm);
    if (limits.rpd) ratios.push((limits.rpd - counters.rpdUsed) / limits.rpd);
    if (limits.tpm) ratios.push((limits.tpm - counters.tpmUsed) / limits.tpm);
    if (limits.tpd) ratios.push((limits.tpd - counters.tpdUsed) / limits.tpd);
    if (limits.rpmo) ratios.push((limits.rpmo - (counters.rpmoUsed || 0)) / limits.rpmo);
    if (limits.tpmo) ratios.push((limits.tpmo - (counters.tpmoUsed || 0)) / limits.tpmo);
    const remainingScore = ratios.length > 0 ? Math.min(...ratios) : 1;

    return { ok: true, remainingScore: Math.max(0, remainingScore) };
  }

  async reserveRequest(
    provider: ProviderConfig,
    model: CatalogModelConfig,
    keyId: string,
    estimatedInputTokens: number,
    key?: Pick<StoredApiKey, 'accountTier' | 'rpdLimitOverride'>,
  ): Promise<{ allowed: boolean; reason?: string }> {
    const scopeKey = this.buildScopeKey(provider, model.id, keyId);
    const resolvedKey = await this.resolveKeyForLimits(provider, keyId, key);
    const limits = this.effectiveLimits(provider, model, resolvedKey);
    const resetMs = getNextDailyResetEpochMs(provider.resetTimezone);

    const res = await this.store.reserveRequestQuota({
      scopeKey,
      rpmLimit: limits.rpm,
      rpdLimit: limits.rpd,
      tpmLimit: limits.tpm,
      tpdLimit: limits.tpd,
      rpmoLimit: limits.rpmo ?? null,
      tpmoLimit: limits.tpmo ?? null,
      estimatedTokens: estimatedInputTokens,
      rpdResetAtEpochMs: resetMs,
      tpdResetAtEpochMs: resetMs,
    });

    return { allowed: res.allowed, reason: res.reason };
  }

  async refundRequest(
    provider: ProviderConfig,
    model: CatalogModelConfig,
    keyId: string,
    estimatedReservedTokens: number,
  ): Promise<void> {
    const scopeKey = this.buildScopeKey(provider, model.id, keyId);
    const resetMs = getNextDailyResetEpochMs(provider.resetTimezone);
    await this.store.refundRequestQuota({
      scopeKey,
      estimatedTokens: Math.max(0, Math.round(estimatedReservedTokens)),
      rpdResetAtEpochMs: resetMs,
      tpdResetAtEpochMs: resetMs,
    });
  }

  async recordActualUsage(
    provider: ProviderConfig,
    modelId: string,
    keyId: string,
    actualTotalTokens: number,
    estimatedReservedTokens: number,
  ): Promise<void> {
    const scopeKey = this.buildScopeKey(provider, modelId, keyId);
    const resetMs = getNextDailyResetEpochMs(provider.resetTimezone);
    const delta = actualTotalTokens - estimatedReservedTokens;
    if (delta !== 0) {
      await this.store.recordActualTokenUsage({
        scopeKey,
        deltaTokens: delta,
        rpdResetAtEpochMs: resetMs,
        tpdResetAtEpochMs: resetMs,
      });
    }
  }

  async syncLiveHeaders(
    provider: ProviderConfig,
    modelId: string,
    keyId: string,
    headers: RateLimitHeaders,
  ): Promise<void> {
    const hasAny =
      headers.rpmLimit != null ||
      headers.rpmRemaining != null ||
      headers.tpmLimit != null ||
      headers.tpmRemaining != null ||
      headers.rpdLimit != null ||
      headers.rpdRemaining != null;

    if (!hasAny) return;

    const nowMs = Date.now();
    const scopeKey = this.buildScopeKey(provider, modelId, keyId);
    const snapshot: LiveHeaderSnapshot = {
      rpmLimit: headers.rpmLimit,
      rpmRemaining: headers.rpmRemaining,
      rpmResetAtEpochMs: headers.rpmResetSeconds ? nowMs + headers.rpmResetSeconds * 1000 : null,
      tpmLimit: headers.tpmLimit,
      tpmRemaining: headers.tpmRemaining,
      tpmResetAtEpochMs: headers.tpmResetSeconds ? nowMs + headers.tpmResetSeconds * 1000 : null,
      rpdLimit: headers.rpdLimit,
      rpdRemaining: headers.rpdRemaining,
      rpdResetAtEpochMs: headers.rpdResetSeconds ? nowMs + headers.rpdResetSeconds * 1000 : null,
      syncedAt: new Date(nowMs).toISOString(),
    };

    await this.store.saveLiveHeaders(scopeKey, snapshot, 3600);
  }

  async resetDailyQuotasByTimezone(timezone: 'UTC' | 'America/Los_Angeles'): Promise<void> {
    const [providers, keys, models] = await Promise.all([
      this.store.getProviders(),
      this.store.getApiKeys(),
      this.store.getModels(),
    ]);
    if (!providers || !models) return;

    const scopeKeys: string[] = [];
    for (const provider of providers) {
      if (provider.resetTimezone !== timezone) continue;
      const providerKeys = keys.filter((k) => k.providerId === provider.id);
      const effectiveKeys =
        providerKeys.length > 0
          ? providerKeys.map((k) => k.id)
          : provider.requiresApiKey
            ? []
            : [QuotaService.resolveKeyIdForProvider(provider)];
      const providerModels = models.filter((m) => m.providerId === provider.id);

      for (const keyId of effectiveKeys) {
        const pool = resolveProviderPoolId(provider);
        if (provider.quotaScope === 'provider_shared') {
          scopeKeys.push(`${pool}:${keyId}:shared`);
        } else {
          for (const model of providerModels) {
            scopeKeys.push(`${pool}:${keyId}:${model.id}`);
          }
        }
      }
    }

    await this.store.resetDailyQuotasForPrefix(scopeKeys);
  }

  async getQuotaMatrix(): Promise<QuotaSnapshot[]> {
    const [providers, keys, models, quarantines, allHealth, allConformance] = await Promise.all([
      this.store.getProviders(),
      this.store.getApiKeys(),
      this.store.getModels(),
      this.store.getAllQuarantines(),
      this.store.getAllRouteHealth(),
      this.store.getAllConformance(),
    ]);

    if (!providers || !models) return [];

    const quarantineMap = new Map(quarantines.map((q) => [q.key, q]));
    const healthMap = new Map(allHealth.map((h) => [h.key, h]));
    const conformanceMap = new Map(allConformance.map((c) => [c.targetKey, c]));
    const snapshots: QuotaSnapshot[] = [];

    for (const provider of providers) {
      if (!provider.enabled || provider.deprecated) continue;
      const providerModels = models.filter(
        (m) => m.providerId === provider.id && m.enabled && !m.deprecated,
      );
      const providerKeys = keys.filter((k) => k.providerId === provider.id);

      const effectiveKeys: Array<
        Pick<
          StoredApiKey,
          'id' | 'alias' | 'status' | 'ignored' | 'lastError' | 'accountTier' | 'rpdLimitOverride'
        >
      > =
        providerKeys.length > 0
          ? providerKeys
          : provider.requiresApiKey
            ? []
            : [
                {
                  id: QuotaService.resolveKeyIdForProvider(provider),
                  alias: provider.authMode === 'keyless' ? 'keyless-guest' : 'local-endpoint',
                  status: 'ACTIVE',
                  ignored: false,
                },
              ];

      for (const model of providerModels) {
        const resetMs = getNextDailyResetEpochMs(provider.resetTimezone);

        for (const key of effectiveKeys) {
          const limits = this.effectiveLimits(provider, model, key);
          const scopeKey = this.buildScopeKey(provider, model.id, key.id);
          const [counters, live, inFlightCount] = await Promise.all([
            this.store.getQuotaCounters(scopeKey, resetMs, resetMs),
            this.store.getLiveHeaders(scopeKey),
            this.store.getKeyInFlightCount(key.id),
          ]);

          const nowMs = Date.now();
          const modelQ = quarantineMap.get(`model:${provider.id}:${model.id}`);
          const keyModelQ = quarantineMap.get(`keymodel:${provider.id}:${key.id}:${model.id}`);
          const keyQ = quarantineMap.get(`key:${provider.id}:${key.id}`);
          const activeQ = keyModelQ || keyQ || modelQ;

          const health =
            healthMap.get(`keymodel:${provider.id}:${key.id}:${model.id}`) ||
            healthMap.get(`key:${provider.id}:${key.id}`) ||
            healthMap.get(`model:${provider.id}:${model.id}`);

          let status: QuotaSnapshot['status'] = 'ACTIVE';
          let statusReason: string | undefined;

          if (key.ignored || key.status === 'IGNORED') {
            status = 'IGNORED';
            statusReason = 'Ignored by user';
          } else if (key.status === 'INVALID' || key.status === 'QUOTA_EXHAUSTED') {
            status = 'INVALID';
            statusReason = key.lastError || `Key status: ${key.status}`;
          } else if (health && health.state === 'HALF_OPEN') {
            status = 'HALF_OPEN';
            statusReason = 'Single-winner HALF_OPEN recovery probe active';
          } else if (health && health.state === 'OPEN' && health.expiresAtEpochMs > nowMs) {
            status = 'COOLDOWN';
            statusReason = `${health.failureClass || 'cooldown'} (resets ${new Date(health.expiresAtEpochMs).toISOString()})`;
          } else if (activeQ) {
            status = activeQ.status;
            statusReason = `${activeQ.reason} (resets ${activeQ.expiresAt})`;
          }

          if (status === 'QUARANTINED') {
            continue;
          }

          const totalSamples = (health?.successes || 0) + (health?.failures || 0);
          const successRate =
            totalSamples > 0 ? Math.round(((health?.successes || 0) / totalSamples) * 100) / 100 : null;

          const rpmLimit =
            live?.rpmLimit != null && (!live.rpmResetAtEpochMs || live.rpmResetAtEpochMs > nowMs)
              ? live.rpmLimit
              : limits.rpm;
          const rpmRemaining =
            live?.rpmRemaining != null && (!live.rpmResetAtEpochMs || live.rpmResetAtEpochMs > nowMs)
              ? live.rpmRemaining
              : rpmLimit !== null
                ? Math.max(0, rpmLimit - counters.rpmUsed)
                : null;
          const rpmUsed =
            rpmLimit !== null && rpmRemaining !== null
              ? Math.max(counters.rpmUsed, rpmLimit - rpmRemaining)
              : counters.rpmUsed;

          const tpmLimit =
            live?.tpmLimit != null && (!live.tpmResetAtEpochMs || live.tpmResetAtEpochMs > nowMs)
              ? live.tpmLimit
              : limits.tpm;
          const tpmRemaining =
            live?.tpmRemaining != null && (!live.tpmResetAtEpochMs || live.tpmResetAtEpochMs > nowMs)
              ? live.tpmRemaining
              : tpmLimit !== null
                ? Math.max(0, tpmLimit - counters.tpmUsed)
                : null;
          const tpmUsed =
            tpmLimit !== null && tpmRemaining !== null
              ? Math.max(counters.tpmUsed, tpmLimit - tpmRemaining)
              : counters.tpmUsed;

          const rpdLimit =
            live?.rpdLimit != null && (!live.rpdResetAtEpochMs || live.rpdResetAtEpochMs > nowMs)
              ? live.rpdLimit
              : limits.rpd;
          const rpdRemaining =
            live?.rpdRemaining != null && (!live.rpdResetAtEpochMs || live.rpdResetAtEpochMs > nowMs)
              ? live.rpdRemaining
              : rpdLimit !== null
                ? Math.max(0, rpdLimit - counters.rpdUsed)
                : null;
          const rpdUsed =
            rpdLimit !== null && rpdRemaining !== null
              ? Math.max(counters.rpdUsed, rpdLimit - rpdRemaining)
              : counters.rpdUsed;

          const tpdLimit = limits.tpd;
          const tpdRemaining = tpdLimit !== null ? Math.max(0, tpdLimit - counters.tpdUsed) : null;

          snapshots.push({
            providerId: provider.id,
            providerName: provider.name,
            modelId: model.id,
            tier: model.tier,
            weight: model.weight,
            keyId: key.id,
            keyAlias: key.alias,
            status,
            statusReason,
            poolId: resolveProviderPoolId(provider),
            circuitState: health?.state ?? 'CLOSED',
            ewmaTtftMs: health?.ewmaTtftMs ?? null,
            ewmaLatencyMs: health?.ewmaLatencyMs ?? null,
            successRate,
            consecutiveFailures: health?.consecutiveFailures ?? 0,
            inFlightCount,
            conformance: conformanceMap.get(`${provider.id}:${model.id}`) ?? null,
            rpm: {
              used: rpmUsed,
              limit: rpmLimit,
              remaining: rpmRemaining,
              resetAtEpochMs: live?.rpmResetAtEpochMs || counters.rpmResetAtEpochMs,
            },
            rpd: {
              used: rpdUsed,
              limit: rpdLimit,
              remaining: rpdRemaining,
              resetAtEpochMs: live?.rpdResetAtEpochMs || counters.rpdResetAtEpochMs,
            },
            tpm: {
              used: tpmUsed,
              limit: tpmLimit,
              remaining: tpmRemaining,
              resetAtEpochMs: live?.tpmResetAtEpochMs || counters.tpmResetAtEpochMs,
            },
            tpd: {
              used: counters.tpdUsed,
              limit: tpdLimit,
              remaining: tpdRemaining,
              resetAtEpochMs: counters.tpdResetAtEpochMs,
            },
            liveSyncedAt: live?.syncedAt,
          });
        }
      }
    }

    return snapshots;
  }
}
