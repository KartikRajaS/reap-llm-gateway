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

export interface QuotaCounters {
  rpmUsed: number;
  rpdUsed: number;
  tpmUsed: number;
  tpdUsed: number;
  rpmoUsed?: number;
  tpmoUsed?: number;
  rpmResetAtEpochMs: number;
  rpdResetAtEpochMs: number;
  tpmResetAtEpochMs: number;
  tpdResetAtEpochMs: number;
}

export interface LiveHeaderSnapshot {
  rpmLimit?: number | null;
  rpmRemaining?: number | null;
  rpmResetAtEpochMs?: number | null;
  tpmLimit?: number | null;
  tpmRemaining?: number | null;
  tpmResetAtEpochMs?: number | null;
  rpdLimit?: number | null;
  rpdRemaining?: number | null;
  rpdResetAtEpochMs?: number | null;
  syncedAt: string;
}

export interface AuditLogFilter {
  agentId?: string;
  providerId?: string;
  modelId?: string;
  severity?: string;
  statusCode?: number;
  search?: string;
  page?: number;
  pageSize?: number;
}

export interface AuditLogPage {
  items: AuditLogEntry[];
  total: number;
  page: number;
  pageSize: number;
}

export interface DailyStats {
  totalRequestsToday: number;
  totalTokensToday: number;
  failoverEventsToday: number;
  quarantineEventsToday: number;
  contextBytesSavedToday?: number;
  contextTokensSavedToday?: number;
  cacheHitsToday?: number;
  cacheReadsToday?: number;
}

export interface MasterCatalogSnapshot {
  models: CatalogModelConfig[];
  syncedAt: string;
}

export interface CachedGatewayResponse {
  body: unknown;
  providerId: ProviderId;
  modelId: string;
  keyAlias: string;
  cachedAt: string;
}

/**
 * Storage-agnostic persistence & caching contract (CacheyStore).
 * Backed by Redis in production (AOF persistence + Lua atomic rate-limiters + cursor SCAN),
 * and mirrored in MemoryCacheyStore for deterministic tests.
 */
export interface ICacheyStore {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  ping(): Promise<boolean>;
  isHealthy(): boolean;

  // Providers, API Keys, Models & Settings
  getProviders(): Promise<ProviderConfig[] | null>;
  saveProviders(providers: ProviderConfig[]): Promise<void>;

  getApiKeys(): Promise<StoredApiKey[]>;
  saveApiKeys(keys: StoredApiKey[]): Promise<void>;

  getModels(): Promise<CatalogModelConfig[] | null>;
  saveModels(models: CatalogModelConfig[]): Promise<void>;

  getGatewaySettings(): Promise<GatewaySettings | null>;
  saveGatewaySettings(settings: GatewaySettings): Promise<void>;

  // Daily Master Catalog
  getMasterCatalog(): Promise<MasterCatalogSnapshot | null>;
  saveMasterCatalog(snapshot: MasterCatalogSnapshot): Promise<void>;

  // Atomic Quotas & Rate Limiting
  reserveRequestQuota(params: {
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
  }): Promise<{
    allowed: boolean;
    reason?: string;
    counters: QuotaCounters;
  }>;

  refundRequestQuota(params: {
    scopeKey: string;
    estimatedTokens: number;
    rpdResetAtEpochMs: number;
    tpdResetAtEpochMs: number;
  }): Promise<void>;

  recordActualTokenUsage(params: {
    scopeKey: string;
    deltaTokens: number;
    rpdResetAtEpochMs: number;
    tpdResetAtEpochMs: number;
  }): Promise<void>;

  getQuotaCounters(
    scopeKey: string,
    rpdResetAtEpochMs: number,
    tpdResetAtEpochMs: number,
  ): Promise<QuotaCounters>;

  resetDailyQuotasForPrefix(scopeKeys: string[]): Promise<void>;

  saveLiveHeaders(scopeKey: string, snapshot: LiveHeaderSnapshot, ttlSeconds?: number): Promise<void>;
  getLiveHeaders(scopeKey: string): Promise<LiveHeaderSnapshot | null>;

  // Round-robin key index
  nextRoundRobinIndex(providerId: ProviderId, totalKeys: number): Promise<number>;

  // Circuit Breaker, Quarantines & Three-State Route Health
  setQuarantine(state: CircuitState, ttlSeconds: number): Promise<void>;
  getQuarantine(key: string): Promise<CircuitState | null>;
  getAllQuarantines(): Promise<CircuitState[]>;
  clearQuarantine(key: string): Promise<void>;
  clearQuarantinesByReason(reasonPrefix: string): Promise<number>;
  incrementFailureCount(key: string, ttlSeconds: number): Promise<number>;
  resetFailureCount(key: string): Promise<void>;

  acquireHalfOpenProbe(
    scopeKey: string,
    nowMs?: number,
    probeTtlSec?: number,
  ): Promise<{ permit: 'CLOSED' | 'BLOCKED' | 'PROBE'; leaseGeneration: number }>;
  saveRouteHealth(state: RouteHealthState, minTtlSec?: number): Promise<void>;
  getRouteHealth(scopeKey: string): Promise<RouteHealthState | null>;
  getAllRouteHealth(): Promise<RouteHealthState[]>;

  // Per-key in-flight concurrency semaphore
  acquireConcurrencySlot(keyId: string, limit: number, ttlSec?: number): Promise<{ acquired: boolean; count: number }>;
  releaseConcurrencySlot(keyId: string): Promise<number>;
  getKeyInFlightCount(keyId: string): Promise<number>;

  // Sticky sessions
  setStickyRoute(sessionHash: string, target: string, ttlSeconds: number): Promise<void>;
  getStickyRoute(sessionHash: string): Promise<string | null>;

  // Named Combos / Fallback Chains
  getRoutingCombos(): Promise<RoutingCombo[]>;
  saveRoutingCombos(combos: RoutingCombo[]): Promise<void>;

  // Conformance Evidence
  saveConformance(evidence: ConformanceEvidence): Promise<void>;
  getConformance(targetKey: string): Promise<ConformanceEvidence | null>;
  getAllConformance(): Promise<ConformanceEvidence[]>;

  // Scoped Agent Keys & Daily Budgets
  getScopedAgentKeys(): Promise<ScopedAgentKey[]>;
  saveScopedAgentKeys(keys: ScopedAgentKey[]): Promise<void>;
  /**
   * Atomically store the first admin key, only when no scoped key exists (enabled or not)
   * and no legacy gateway key is configured. Returns 'exists' without writing otherwise.
   */
  createFirstAdminKeyIfNone(entry: ScopedAgentKey): Promise<'created' | 'exists'>;
  checkAndConsumeAgentBudget(params: {
    keyId: string;
    dailyRequestLimit: number | null;
    dailyTokenLimit: number | null;
    estimatedTokens?: number;
  }): Promise<{ allowed: boolean; reason?: string; requestsUsed: number; tokensUsed: number }>;

  // Optional Bounded Response Cache
  getCachedResponse(reqHash: string): Promise<CachedGatewayResponse | null>;
  setCachedResponse(reqHash: string, value: CachedGatewayResponse, ttlSec: number): Promise<void>;

  // Alerts
  upsertAlert(alert: GatewayAlert): Promise<void>;
  removeAlert(alertId: string): Promise<void>;
  removeAlertsForKey(keyId: string): Promise<void>;
  getAlerts(): Promise<GatewayAlert[]>;

  // Audit Logs & Telemetry
  appendAuditLog(entry: AuditLogEntry, maxRetention: number): Promise<void>;
  queryAuditLogs(filter: AuditLogFilter): Promise<AuditLogPage>;
  getAuditLogById(id: string): Promise<AuditLogEntry | null>;
  incrementDailyMetric(
    metric:
      | 'requests'
      | 'tokens'
      | 'failovers'
      | 'quarantines'
      | 'contextBytesSaved'
      | 'contextTokensSaved'
      | 'cacheHits'
      | 'cacheReads',
    by?: number,
  ): Promise<void>;
  getDailyStats(): Promise<DailyStats>;
}
