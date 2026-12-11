import {
  AuditLogEntry,
  CatalogModelConfig,
  CircuitState,
  ConformanceEvidence,
  GatewayAlert,
  GatewaySettings,
  ProviderConfig,
  ProviderId,
  RouteHealthState,
  RoutingCombo,
  ScopedAgentKey,
  StoredApiKey,
} from '../config/freeTierCatalog';
import {
  AuditLogFilter,
  AuditLogPage,
  CachedGatewayResponse,
  DailyStats,
  ICacheyStore,
  LiveHeaderSnapshot,
  MasterCatalogSnapshot,
  QuotaCounters,
} from '../storage/cachey.interface';

export class MemoryCacheyStore implements ICacheyStore {
  private providers: ProviderConfig[] | null = null;
  private apiKeys: StoredApiKey[] = [];
  private models: CatalogModelConfig[] | null = null;
  private settings: GatewaySettings | null = null;
  private masterCatalog: MasterCatalogSnapshot | null = null;
  private quotas = new Map<
    string,
    { rpm: number; rpd: number; tpm: number; tpd: number; rpmo: number; tpmo: number }
  >();
  private liveHeaders = new Map<string, LiveHeaderSnapshot>();
  private rrCounters = new Map<string, number>();
  private quarantines = new Map<string, CircuitState>();
  private routeHealth = new Map<string, RouteHealthState>();
  private probeLocks = new Map<string, number>();
  private inflightCounts = new Map<string, number>();
  private stickyRoutes = new Map<string, { target: string; expiresAt: number }>();
  private combos: RoutingCombo[] = [];
  private conformance = new Map<string, ConformanceEvidence>();
  private scopedAgentKeys: ScopedAgentKey[] = [];
  private agentBudgets = new Map<string, { requests: number; tokens: number }>();
  private responseCache = new Map<string, { value: CachedGatewayResponse; expiresAt: number }>();
  private failCounts = new Map<string, number>();
  private alerts = new Map<string, GatewayAlert>();
  private logs: AuditLogEntry[] = [];
  private stats: DailyStats = {
    totalRequestsToday: 0,
    totalTokensToday: 0,
    failoverEventsToday: 0,
    quarantineEventsToday: 0,
    contextBytesSavedToday: 0,
    contextTokensSavedToday: 0,
    cacheHitsToday: 0,
    cacheReadsToday: 0,
  };

  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}
  async ping(): Promise<boolean> {
    return true;
  }
  isHealthy(): boolean {
    return true;
  }

  async getProviders(): Promise<ProviderConfig[] | null> {
    return this.providers ? structuredClone(this.providers) : null;
  }
  async saveProviders(providers: ProviderConfig[]): Promise<void> {
    this.providers = structuredClone(providers);
  }

  async getApiKeys(): Promise<StoredApiKey[]> {
    return structuredClone(this.apiKeys);
  }
  async saveApiKeys(keys: StoredApiKey[]): Promise<void> {
    this.apiKeys = structuredClone(keys);
  }

  async getModels(): Promise<CatalogModelConfig[] | null> {
    return this.models ? structuredClone(this.models) : null;
  }
  async saveModels(models: CatalogModelConfig[]): Promise<void> {
    this.models = structuredClone(models);
  }

  async getGatewaySettings(): Promise<GatewaySettings | null> {
    return this.settings ? structuredClone(this.settings) : null;
  }
  async saveGatewaySettings(settings: GatewaySettings): Promise<void> {
    this.settings = structuredClone(settings);
  }

  async getMasterCatalog(): Promise<MasterCatalogSnapshot | null> {
    return this.masterCatalog ? structuredClone(this.masterCatalog) : null;
  }
  async saveMasterCatalog(snapshot: MasterCatalogSnapshot): Promise<void> {
    this.masterCatalog = structuredClone(snapshot);
  }

  private getOrCreateQuota(scopeKey: string) {
    let q = this.quotas.get(scopeKey);
    if (!q) {
      q = { rpm: 0, rpd: 0, tpm: 0, tpd: 0, rpmo: 0, tpmo: 0 };
      this.quotas.set(scopeKey, q);
    }
    return q;
  }

  async reserveRequestQuota(params: {
    scopeKey: string;
    rpmLimit: number | null;
    rpdLimit: number | null;
    tpmLimit: number | null;
    tpdLimit: number | null;
    rpmoLimit?: number | null;
    tpmoLimit?: number | null;
    estimatedTokens: number;
    rpdResetAtEpochMs: number;
    tpdResetAtEpochMs: number;
  }): Promise<{ allowed: boolean; reason?: string; counters: QuotaCounters }> {
    const q = this.getOrCreateQuota(params.scopeKey);
    const nowMs = Date.now();
    const rpmResetAtEpochMs = (Math.floor(nowMs / 60000) + 1) * 60000;

    const makeCounters = (): QuotaCounters => ({
      rpmUsed: q.rpm,
      rpdUsed: q.rpd,
      tpmUsed: q.tpm,
      tpdUsed: q.tpd,
      rpmoUsed: q.rpmo,
      tpmoUsed: q.tpmo,
      rpmResetAtEpochMs,
      rpdResetAtEpochMs: params.rpdResetAtEpochMs,
      tpmResetAtEpochMs: rpmResetAtEpochMs,
      tpdResetAtEpochMs: params.tpdResetAtEpochMs,
    });

    if (params.rpmLimit !== null && q.rpm + 1 > params.rpmLimit) {
      return { allowed: false, reason: 'RPM_LIMIT_EXCEEDED', counters: makeCounters() };
    }
    if (params.rpdLimit !== null && q.rpd + 1 > params.rpdLimit) {
      return { allowed: false, reason: 'RPD_LIMIT_EXCEEDED', counters: makeCounters() };
    }
    if (params.rpmoLimit !== null && params.rpmoLimit !== undefined && q.rpmo + 1 > params.rpmoLimit) {
      return { allowed: false, reason: 'RPMO_LIMIT_EXCEEDED', counters: makeCounters() };
    }
    if (params.tpmLimit !== null && q.tpm + params.estimatedTokens > params.tpmLimit) {
      return { allowed: false, reason: 'TPM_LIMIT_EXCEEDED', counters: makeCounters() };
    }
    if (params.tpdLimit !== null && q.tpd + params.estimatedTokens > params.tpdLimit) {
      return { allowed: false, reason: 'TPD_LIMIT_EXCEEDED', counters: makeCounters() };
    }
    if (
      params.tpmoLimit !== null &&
      params.tpmoLimit !== undefined &&
      q.tpmo + params.estimatedTokens > params.tpmoLimit
    ) {
      return { allowed: false, reason: 'TPMO_LIMIT_EXCEEDED', counters: makeCounters() };
    }

    q.rpm += 1;
    q.rpd += 1;
    q.rpmo += 1;
    q.tpm += params.estimatedTokens;
    q.tpd += params.estimatedTokens;
    q.tpmo += params.estimatedTokens;

    return { allowed: true, counters: makeCounters() };
  }

  async refundRequestQuota(params: {
    scopeKey: string;
    estimatedTokens: number;
  }): Promise<void> {
    const q = this.quotas.get(params.scopeKey);
    if (!q) return;
    q.rpm = Math.max(0, q.rpm - 1);
    q.rpd = Math.max(0, q.rpd - 1);
    q.rpmo = Math.max(0, q.rpmo - 1);
    const est = Math.max(0, Math.round(params.estimatedTokens));
    if (est > 0) {
      q.tpm = Math.max(0, q.tpm - est);
      q.tpd = Math.max(0, q.tpd - est);
      q.tpmo = Math.max(0, q.tpmo - est);
    }
  }

  async recordActualTokenUsage(params: {
    scopeKey: string;
    deltaTokens: number;
  }): Promise<void> {
    const q = this.getOrCreateQuota(params.scopeKey);
    q.tpm = Math.max(0, q.tpm + params.deltaTokens);
    q.tpd = Math.max(0, q.tpd + params.deltaTokens);
    q.tpmo = Math.max(0, q.tpmo + params.deltaTokens);
  }

  async getQuotaCounters(
    scopeKey: string,
    rpdResetAtEpochMs: number,
    tpdResetAtEpochMs: number,
  ): Promise<QuotaCounters> {
    const q = this.quotas.get(scopeKey) || { rpm: 0, rpd: 0, tpm: 0, tpd: 0, rpmo: 0, tpmo: 0 };
    const rpmResetAtEpochMs = (Math.floor(Date.now() / 60000) + 1) * 60000;
    return {
      rpmUsed: q.rpm,
      rpdUsed: q.rpd,
      tpmUsed: q.tpm,
      tpdUsed: q.tpd,
      rpmoUsed: q.rpmo,
      tpmoUsed: q.tpmo,
      rpmResetAtEpochMs,
      rpdResetAtEpochMs,
      tpmResetAtEpochMs: rpmResetAtEpochMs,
      tpdResetAtEpochMs,
    };
  }

  async resetDailyQuotasForPrefix(scopeKeys: string[]): Promise<void> {
    for (const s of scopeKeys) {
      const q = this.quotas.get(s);
      if (q) {
        q.rpd = 0;
        q.tpd = 0;
      }
    }
  }

  async saveLiveHeaders(scopeKey: string, snapshot: LiveHeaderSnapshot): Promise<void> {
    this.liveHeaders.set(scopeKey, snapshot);
  }
  async getLiveHeaders(scopeKey: string): Promise<LiveHeaderSnapshot | null> {
    return this.liveHeaders.get(scopeKey) || null;
  }

  async nextRoundRobinIndex(providerId: ProviderId, totalKeys: number): Promise<number> {
    if (totalKeys <= 1) return 0;
    const prev = this.rrCounters.get(providerId) || 0;
    this.rrCounters.set(providerId, prev + 1);
    return prev % totalKeys;
  }

  async setQuarantine(state: CircuitState): Promise<void> {
    this.quarantines.set(state.key, structuredClone(state));
  }
  async getQuarantine(key: string): Promise<CircuitState | null> {
    const q = this.quarantines.get(key);
    if (!q) return null;
    if (q.expiresAtEpochMs <= Date.now()) {
      this.quarantines.delete(key);
      return null;
    }
    return structuredClone(q);
  }
  async getAllQuarantines(): Promise<CircuitState[]> {
    const now = Date.now();
    return Array.from(this.quarantines.values())
      .filter((q) => q.expiresAtEpochMs > now)
      .map((q) => structuredClone(q));
  }
  async clearQuarantine(key: string): Promise<void> {
    this.quarantines.delete(key);
  }
  async clearQuarantinesByReason(reasonPrefix: string): Promise<number> {
    let count = 0;
    for (const [k, v] of this.quarantines.entries()) {
      if (v.reason.startsWith(reasonPrefix)) {
        this.quarantines.delete(k);
        count += 1;
      }
    }
    return count;
  }
  async incrementFailureCount(key: string): Promise<number> {
    const next = (this.failCounts.get(key) || 0) + 1;
    this.failCounts.set(key, next);
    return next;
  }
  async resetFailureCount(key: string): Promise<void> {
    this.failCounts.delete(key);
  }

  async acquireHalfOpenProbe(
    scopeKey: string,
    nowMs = Date.now(),
    probeTtlSec = 30,
  ): Promise<{ permit: 'CLOSED' | 'BLOCKED' | 'PROBE'; leaseGeneration: number }> {
    const st = this.routeHealth.get(scopeKey);
    if (!st) return { permit: 'CLOSED', leaseGeneration: 0 };
    if (st.state === 'CLOSED') return { permit: 'CLOSED', leaseGeneration: st.leaseGeneration || 0 };

    const grantProbe = () => {
      const existingLockExp = this.probeLocks.get(scopeKey) || 0;
      if (existingLockExp > nowMs) {
        return { permit: 'BLOCKED' as const, leaseGeneration: st.leaseGeneration || 0 };
      }
      const leaseExpiresAt = nowMs + probeTtlSec * 1000;
      this.probeLocks.set(scopeKey, leaseExpiresAt);
      st.state = 'HALF_OPEN';
      st.leaseGeneration = (st.leaseGeneration || 0) + 1;
      st.halfOpenLeaseExpiresAt = leaseExpiresAt;
      this.routeHealth.set(scopeKey, st);
      return { permit: 'PROBE' as const, leaseGeneration: st.leaseGeneration };
    };

    if (st.state === 'OPEN') {
      if (st.expiresAtEpochMs > nowMs) {
        return { permit: 'BLOCKED', leaseGeneration: st.leaseGeneration || 0 };
      }
      return grantProbe();
    }

    if (st.state === 'HALF_OPEN') {
      if (st.halfOpenLeaseExpiresAt !== null && st.halfOpenLeaseExpiresAt <= nowMs) {
        this.probeLocks.delete(scopeKey);
        return grantProbe();
      }
    }
    return { permit: 'BLOCKED', leaseGeneration: st.leaseGeneration || 0 };
  }

  async saveRouteHealth(state: RouteHealthState): Promise<void> {
    this.routeHealth.set(state.key, structuredClone(state));
    if (state.state !== 'HALF_OPEN') {
      this.probeLocks.delete(state.key);
    }
  }

  async getRouteHealth(scopeKey: string): Promise<RouteHealthState | null> {
    const st = this.routeHealth.get(scopeKey);
    return st ? structuredClone(st) : null;
  }

  async getAllRouteHealth(): Promise<RouteHealthState[]> {
    return Array.from(this.routeHealth.values()).map((s) => structuredClone(s));
  }

  async acquireConcurrencySlot(
    keyId: string,
    limit: number,
  ): Promise<{ acquired: boolean; count: number }> {
    const cur = this.inflightCounts.get(keyId) || 0;
    if (limit > 0 && cur >= limit) {
      return { acquired: false, count: cur };
    }
    const next = cur + 1;
    this.inflightCounts.set(keyId, next);
    return { acquired: true, count: next };
  }

  async releaseConcurrencySlot(keyId: string): Promise<number> {
    const cur = this.inflightCounts.get(keyId) || 0;
    if (cur <= 1) {
      this.inflightCounts.delete(keyId);
      return 0;
    }
    const next = cur - 1;
    this.inflightCounts.set(keyId, next);
    return next;
  }

  async getKeyInFlightCount(keyId: string): Promise<number> {
    return this.inflightCounts.get(keyId) || 0;
  }

  async setStickyRoute(sessionHash: string, target: string, ttlSeconds: number): Promise<void> {
    if (ttlSeconds <= 0) return;
    this.stickyRoutes.set(sessionHash, {
      target,
      expiresAt: Date.now() + ttlSeconds * 1000,
    });
  }

  async getStickyRoute(sessionHash: string): Promise<string | null> {
    const entry = this.stickyRoutes.get(sessionHash);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.stickyRoutes.delete(sessionHash);
      return null;
    }
    return entry.target;
  }

  async getRoutingCombos(): Promise<RoutingCombo[]> {
    return structuredClone(this.combos);
  }
  async saveRoutingCombos(combos: RoutingCombo[]): Promise<void> {
    this.combos = structuredClone(combos);
  }

  async saveConformance(evidence: ConformanceEvidence): Promise<void> {
    this.conformance.set(evidence.targetKey, structuredClone(evidence));
  }
  async getConformance(targetKey: string): Promise<ConformanceEvidence | null> {
    const found = this.conformance.get(targetKey);
    return found ? structuredClone(found) : null;
  }
  async getAllConformance(): Promise<ConformanceEvidence[]> {
    return Array.from(this.conformance.values()).map((c) => structuredClone(c));
  }

  async getScopedAgentKeys(): Promise<ScopedAgentKey[]> {
    return structuredClone(this.scopedAgentKeys);
  }
  async saveScopedAgentKeys(keys: ScopedAgentKey[]): Promise<void> {
    this.scopedAgentKeys = structuredClone(keys);
  }
  async createFirstAdminKeyIfNone(entry: ScopedAgentKey): Promise<'created' | 'exists'> {
    if (this.scopedAgentKeys.length > 0) return 'exists';
    if ((this.settings?.security.gatewayApiKeys?.length ?? 0) > 0) return 'exists';
    this.scopedAgentKeys = [structuredClone(entry)];
    return 'created';
  }

  async checkAndConsumeAgentBudget(params: {
    keyId: string;
    dailyRequestLimit: number | null;
    dailyTokenLimit: number | null;
    estimatedTokens?: number;
  }): Promise<{ allowed: boolean; reason?: string; requestsUsed: number; tokensUsed: number }> {
    const day = new Date().toISOString().slice(0, 10);
    const k = `${params.keyId}:${day}`;
    const usage = this.agentBudgets.get(k) || { requests: 0, tokens: 0 };
    const est = Math.max(0, Math.round(params.estimatedTokens || 0));

    if (params.dailyRequestLimit !== null && usage.requests + 1 > params.dailyRequestLimit) {
      return {
        allowed: false,
        reason: 'AGENT_DAILY_REQUEST_LIMIT',
        requestsUsed: usage.requests,
        tokensUsed: usage.tokens,
      };
    }
    if (params.dailyTokenLimit !== null && usage.tokens + est > params.dailyTokenLimit) {
      return {
        allowed: false,
        reason: 'AGENT_DAILY_TOKEN_LIMIT',
        requestsUsed: usage.requests,
        tokensUsed: usage.tokens,
      };
    }

    usage.requests += 1;
    usage.tokens += est;
    this.agentBudgets.set(k, usage);
    return {
      allowed: true,
      requestsUsed: usage.requests,
      tokensUsed: usage.tokens,
    };
  }

  async getCachedResponse(reqHash: string): Promise<CachedGatewayResponse | null> {
    const item = this.responseCache.get(reqHash);
    if (!item) return null;
    if (item.expiresAt <= Date.now()) {
      this.responseCache.delete(reqHash);
      return null;
    }
    return structuredClone(item.value);
  }

  async setCachedResponse(
    reqHash: string,
    value: CachedGatewayResponse,
    ttlSec: number,
  ): Promise<void> {
    if (ttlSec <= 0) return;
    this.responseCache.set(reqHash, {
      value: structuredClone(value),
      expiresAt: Date.now() + Math.min(3600, Math.max(1, ttlSec)) * 1000,
    });
  }

  async upsertAlert(alert: GatewayAlert): Promise<void> {
    this.alerts.set(alert.id, alert);
  }
  async removeAlert(alertId: string): Promise<void> {
    this.alerts.delete(alertId);
  }
  async removeAlertsForKey(keyId: string): Promise<void> {
    for (const [id, alert] of this.alerts.entries()) {
      if (alert.keyId === keyId) this.alerts.delete(id);
    }
  }
  async getAlerts(): Promise<GatewayAlert[]> {
    return Array.from(this.alerts.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async appendAuditLog(entry: AuditLogEntry, maxRetention: number): Promise<void> {
    this.logs.unshift(structuredClone(entry));
    if (this.logs.length > maxRetention) {
      this.logs = this.logs.slice(0, maxRetention);
    }
  }

  async queryAuditLogs(filter: AuditLogFilter): Promise<AuditLogPage> {
    const page = Math.max(1, filter.page || 1);
    const pageSize = Math.min(100, Math.max(1, filter.pageSize || 25));
    const searchLower = filter.search?.trim().toLowerCase();

    const filtered = this.logs.filter((item) => {
      if (filter.agentId && item.agentId !== filter.agentId) return false;
      if (filter.providerId && item.providerId !== filter.providerId) return false;
      if (filter.modelId && item.modelId !== filter.modelId) return false;
      if (filter.severity && item.severity !== filter.severity) return false;
      if (filter.statusCode && item.statusCode !== filter.statusCode) return false;
      if (searchLower) {
        const hay = `${item.agentId} ${item.agentName} ${item.providerId} ${item.modelId} ${item.output ?? ''} ${JSON.stringify(item.prompt)}`.toLowerCase();
        if (!hay.includes(searchLower)) return false;
      }
      return true;
    });

    const start = (page - 1) * pageSize;
    return {
      items: filtered.slice(start, start + pageSize),
      total: filtered.length,
      page,
      pageSize,
    };
  }

  async getAuditLogById(id: string): Promise<AuditLogEntry | null> {
    return this.logs.find((l) => l.id === id) || null;
  }

  async incrementDailyMetric(
    metric:
      | 'requests'
      | 'tokens'
      | 'failovers'
      | 'quarantines'
      | 'contextBytesSaved'
      | 'contextTokensSaved'
      | 'cacheHits'
      | 'cacheReads',
    by = 1,
  ): Promise<void> {
    if (metric === 'requests') this.stats.totalRequestsToday += by;
    if (metric === 'tokens') this.stats.totalTokensToday += by;
    if (metric === 'failovers') this.stats.failoverEventsToday += by;
    if (metric === 'quarantines') this.stats.quarantineEventsToday += by;
    if (metric === 'contextBytesSaved') {
      this.stats.contextBytesSavedToday = (this.stats.contextBytesSavedToday || 0) + by;
    }
    if (metric === 'contextTokensSaved') {
      this.stats.contextTokensSavedToday = (this.stats.contextTokensSavedToday || 0) + by;
    }
    if (metric === 'cacheHits') {
      this.stats.cacheHitsToday = (this.stats.cacheHitsToday || 0) + by;
    }
    if (metric === 'cacheReads') {
      this.stats.cacheReadsToday = (this.stats.cacheReadsToday || 0) + by;
    }
  }

  async getDailyStats(): Promise<DailyStats> {
    return { ...this.stats };
  }
}
