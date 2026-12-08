export type BuiltInProviderId =
  | 'google_gemini'
  | 'groq'
  | 'nvidia_nim'
  | 'openrouter'
  | 'bazaarlink'
  | 'cloudflare_ai'
  | 'sambanova'
  | 'zai_glm'
  | 'cohere'
  | 'huggingface_router'
  | 'kilo_gateway'
  | 'ovh_ai'
  | 'ollama_local'
  | 'lm_studio'
  | 'llama_cpp'
  | 'mistral'
  | 'mistral_codestral'
  | 'cerebras'
  | 'xai_grok';

export type ProviderId = BuiltInProviderId | (string & {});

export type SeverityTier = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
export type RotationStrategy = 'round-robin' | 'highest-remaining-quota' | 'least-loaded';
export type KeyStatus = 'ACTIVE' | 'INVALID' | 'IGNORED' | 'UNVERIFIED' | 'QUOTA_EXHAUSTED';
export type AuthMode = 'api_key' | 'keyless' | 'local';
export type CostTier = 'free_permanent' | 'free_keyless' | 'trial_credit' | 'local' | 'paid';
export type AuditBodyMode = 'full' | 'redacted' | 'metadata_only';
export type CircuitStatusState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';
export type BazaarLinkAccountTier = 'free_no_credit' | 'free_with_credit';
export type AutoRoutingStrategy =
  | 'fast'
  | 'coding'
  | 'smart'
  | 'reasoning'
  | 'long'
  | 'vision'
  | 'general';

export interface ModelLimits {
  rpm: number | null;
  rpd: number | null;
  tpm: number | null;
  tpd: number | null;
  rpmo?: number | null;
  tpmo?: number | null;
}

export interface ModelCapabilities {
  tools?: boolean;
  vision?: boolean;
  reasoning?: boolean;
  jsonMode?: boolean;
  structuredOutput?: boolean;
  embeddings?: boolean;
}

export interface ProviderConfig {
  id: ProviderId;
  name: string;
  baseUrl: string;
  modelsDiscoveryUrl?: string;
  enabled: boolean;
  requiresApiKey: boolean;
  authMode?: AuthMode;
  costTier?: CostTier;
  trainsOnPrompts?: boolean | 'unknown';
  zeroDataRetention?: boolean;
  rotationStrategy: RotationStrategy;
  quotaScope: 'per_model' | 'provider_shared';
  poolId?: string;
  resetTimezone: 'UTC' | 'America/Los_Angeles';
  accountId?: string;
  supportsStreamUsageOption: boolean;
  strictSchema?: boolean;
  egressProxyUrl?: string;
  deprecated?: boolean;
  verifiedAt?: string;
  evidenceUrl?: string;
  sharedLimits?: ModelLimits;
  notes?: string;
  custom?: boolean;
}

export interface SafeApiKey {
  id: string;
  providerId: ProviderId;
  alias: string;
  maskedPreview: string;
  pinnedHost?: string;
  status: KeyStatus;
  ignored: boolean;
  ignoreUntil?: number | null;
  maxConcurrent?: number;
  accountTier?: BazaarLinkAccountTier;
  rpdLimitOverride?: number | null;
  lastError?: string | null;
  failedAt?: string | null;
  lastValidatedAt?: string | null;
  createdAt: string;
  ageDays?: number;
  rotationRecommended?: boolean;
}

export interface CatalogModelConfig {
  id: string;
  providerId: ProviderId;
  displayName: string;
  weight: number;
  tier: SeverityTier;
  benchmarkScore?: number | null;
  capabilities?: ModelCapabilities;
  isClassifier: boolean;
  enabled: boolean;
  limits: ModelLimits;
  contextWindow?: number;
  maxOutputTokens?: number | null;
  learnedPromptCap?: number | null;
  learnedMaxTokens?: number | null;
  costTier?: CostTier;
  isFreeVerified: boolean;
  discoveredFromApi?: boolean;
  codingOptimized?: boolean;
  deprecated?: boolean;
}

export interface RouteHealthState {
  key: string;
  state: CircuitStatusState;
  leaseGeneration: number;
  failureClass?: string;
  consecutiveFailures: number;
  ewmaLatencyMs: number | null;
  ewmaTtftMs: number | null;
  successes: number;
  failures: number;
  expiresAtEpochMs: number;
  halfOpenLeaseExpiresAt: number | null;
}

export interface CircuitState {
  key: string;
  providerId: ProviderId;
  modelId: string;
  keyId?: string;
  status: 'COOLDOWN' | 'QUARANTINED' | 'HALF_OPEN';
  reason: string;
  statusCode?: number;
  failureCount: number;
  createdAt: string;
  expiresAt: string;
  expiresAtEpochMs: number;
}

export type ConformanceFeature =
  | 'chat'
  | 'streaming'
  | 'tools'
  | 'json_schema'
  | 'vision'
  | 'nonce_identity';

export type ConformanceStatus = 'PASS' | 'FAIL' | 'UNSUPPORTED' | 'UNAVAILABLE';

export interface ConformanceFeatureResult {
  status: ConformanceStatus;
  classification: string;
  latencyMs: number;
  checkedAt: string;
}

export interface ConformanceEvidence {
  targetKey: string;
  providerId: ProviderId;
  modelId: string;
  fingerprint: string;
  features: Partial<Record<ConformanceFeature, ConformanceFeatureResult>>;
  rolling7d: { passes: number; attempts: number };
}

export interface RoutingComboLeg {
  providerId: ProviderId;
  modelId: string;
}

export interface RoutingCombo {
  name: string;
  description?: string;
  legs: RoutingComboLeg[];
  fallbackToAuto: boolean;
  requirePrivacy: boolean;
}

export interface ScopedAgentKey {
  id: string;
  label: string;
  maskedPreview: string;
  role: 'agent' | 'admin';
  dailyRequestLimit: number | null;
  dailyTokenLimit: number | null;
  requirePrivacy: boolean;
  enabled: boolean;
  createdAt: string;
}

export interface ContextSavings {
  trimmedMessages: number;
  bytesSaved: number;
  estimatedTokensSaved: number;
}

export interface GatewaySettings {
  analyzer: {
    hybridClassifierEnabled: boolean;
    classifierTimeoutMs: number;
    maxPreviewChars: number;
    preferredClassifierModels: string[];
  };
  routing: {
    maxFailoverHops: number;
    upstreamTimeoutMs: number;
    allowTierSpill: boolean;
    maxAttemptsPerProvider: number;
    maxRetiredSkips: number;
    waitOnCooldown: boolean;
    maxCooldownWaitMs: number;
    firstTokenTimeoutMs: number;
    hedgingEnabled: boolean;
    hedgeMaxBytes: number;
    maxGlobalConcurrency: number;
    maxConcurrentPerKey: number;
    admissionQueueWaitMs: number;
    stickySessionTtlSec: number;
    freeOnlyGuard: boolean;
    keylessOptIn: boolean;
  };
  contextSaver: {
    enabled: boolean;
    maxToolMessageBytes: number;
    stripAnsi: boolean;
    collapseRepeats: boolean;
  };
  responseCache: {
    enabled: boolean;
    ttlSec: number;
    coalesceInFlight: boolean;
  };
  security: {
    gatewayApiKeys: string[];
    redactSecretsInLogs: boolean;
    logRetentionMax: number;
    auditBodyMode: AuditBodyMode;
    webhookUrl?: string | null;
  };
}

export interface GatewayAlert {
  id: string;
  type: 'INVALID_KEY' | 'SYNC_WARNING' | 'PROVIDER_ERROR';
  providerId: ProviderId;
  keyId?: string;
  keyAlias?: string;
  maskedPreview?: string;
  message: string;
  createdAt: string;
}

export interface QuotaMetric {
  used: number;
  limit: number | null;
  remaining: number | null;
  resetAtEpochMs: number;
}

export interface QuotaSnapshot {
  providerId: ProviderId;
  providerName: string;
  modelId: string;
  tier: SeverityTier;
  weight: number;
  keyId: string;
  keyAlias: string;
  status: 'ACTIVE' | 'COOLDOWN' | 'QUARANTINED' | 'HALF_OPEN' | 'INVALID' | 'IGNORED';
  statusReason?: string;
  poolId?: string;
  circuitState?: CircuitStatusState;
  ewmaTtftMs?: number | null;
  ewmaLatencyMs?: number | null;
  successRate?: number | null;
  consecutiveFailures?: number;
  inFlightCount?: number;
  conformance?: ConformanceEvidence | null;
  rpm: QuotaMetric;
  rpd: QuotaMetric;
  tpm: QuotaMetric;
  tpd: QuotaMetric;
  liveSyncedAt?: string;
}

export interface DashboardSummary {
  activeProviders: number;
  totalConfiguredProviders: number;
  workingFreeModelsToday: number;
  totalRequestsToday: number;
  totalTokensToday: number;
  contextBytesSavedToday?: number;
  contextTokensSavedToday?: number;
  cacheHitsToday?: number;
  cacheHitRate?: number;
  failoverEventsToday: number;
  quarantineEventsToday: number;
  activeQuarantinesCount: number;
  lastDailySyncAt: string | null;
  alertsCount: number;
  redisHealthy: boolean;
  freeOnlyGuard?: boolean;
  privacyRoutesActive?: number;
}

export interface RoutingAttempt {
  hop: number;
  providerId: ProviderId;
  modelId: string;
  keyId: string;
  keyAlias: string;
  statusCode: number;
  success: boolean;
  latencyMs: number;
  error?: string;
  actionTaken?: string;
}

export interface PromptAnalysisResult {
  severity: SeverityTier;
  priority: number;
  taskType: string;
  weight: number;
  selectedStrategy?: AutoRoutingStrategy;
  reason: string;
  stage: 'heuristic' | 'mini_llm' | 'heuristic_fallback';
  classifierModel?: string;
  heuristicScore: number;
}

export interface AuditLogEntry {
  id: string;
  timestamp: string;
  epochMs: number;
  agentId: string;
  agentName: string;
  place: {
    ip: string;
    host: string;
    origin?: string;
    workspacePath?: string;
  };
  protocol?: 'openai_chat' | 'openai_responses' | 'anthropic_messages' | 'openai_embeddings' | 'mcp';
  routingProfile?: string;
  requestedModel: string;
  providerId: ProviderId | 'none';
  modelId: string;
  keyId: string;
  apiKeyAlias: string;
  severity: SeverityTier;
  priority: number;
  taskType: string;
  weight: number;
  routingReason: string;
  analysis: PromptAnalysisResult;
  prompt: unknown;
  output: string | null;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  latencyMs: number;
  ttftMs?: number | null;
  hedged?: boolean;
  cacheStatus?: 'HIT' | 'COALESCED' | 'MISS' | 'BYPASS';
  contextSavings?: ContextSavings | null;
  auditBodyMode?: AuditBodyMode;
  statusCode: number;
  isStreaming: boolean;
  attempts: RoutingAttempt[];
}

export interface AuditLogPage {
  items: AuditLogEntry[];
  total: number;
  page: number;
  pageSize: number;
}

export interface DoctorCheckItem {
  providerId: ProviderId;
  providerName: string;
  status: 'READY' | 'DEGRADED' | 'DISABLED' | 'ACTION_REQUIRED';
  summary: string;
  remediation?: string;
  evidenceUrl?: string;
  keyWarnings: Array<{
    keyId: string;
    alias: string;
    status: KeyStatus;
    ageDays: number;
    rotationRecommended: boolean;
    lastError?: string | null;
  }>;
}

export interface DoctorReport {
  generatedAt: string;
  redisHealthy: boolean;
  readyRoutes: number;
  freeOnlyGuard: boolean;
  keylessOptIn: boolean;
  checks: DoctorCheckItem[];
}

export interface LocalRuntimeDiscovery {
  providerId: 'ollama_local' | 'lm_studio' | 'llama_cpp';
  name: string;
  baseUrl: string;
  reachable: boolean;
  models: string[];
  error?: string;
}

export interface ReplayResponse {
  originalLogId: string;
  originalProviderId: ProviderId | 'none';
  originalModelId: string;
  originalLatencyMs: number;
  replayedProviderId: ProviderId | 'none';
  replayedModelId: string;
  replayedLatencyMs: number;
  statusCode: number;
  output: string;
  error?: string;
}

export interface SettingsPayload {
  providers: ProviderConfig[];
  keys: SafeApiKey[];
  models: CatalogModelConfig[];
  settings: GatewaySettings;
  lastSyncedAt: string | null;
  combos?: RoutingCombo[];
  scopedAgentKeys?: ScopedAgentKey[];
}
