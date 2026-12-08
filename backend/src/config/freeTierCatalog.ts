import { AuditBodyMode } from './env';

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
export type QuotaScope = 'per_model' | 'provider_shared';
export type AuthMode = 'api_key' | 'keyless' | 'local';
export type CostTier = 'free_permanent' | 'free_keyless' | 'trial_credit' | 'local' | 'paid';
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
  /** Optional monthly limits (e.g. Cohere 1000 req/mo or experiment token caps) */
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

export interface CatalogModelConfig {
  id: string;
  providerId: ProviderId;
  displayName: string;
  weight: number; // 1-10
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
  quotaScope: QuotaScope;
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

export interface StoredApiKey {
  id: string;
  providerId: ProviderId;
  alias: string;
  encryptedKey: string;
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
}

export interface RouteHealthState {
  key: string;
  state: CircuitStatusState;
  leaseGeneration: number;
  failureClass?:
    | 'auth'
    | 'quota'
    | 'rate_limit'
    | 'retirement'
    | 'client'
    | 'empty'
    | 'timeout'
    | 'transport'
    | 'availability'
    | 'capability';
  consecutiveFailures: number;
  ewmaLatencyMs: number | null;
  ewmaTtftMs: number | null;
  successes: number;
  failures: number;
  expiresAtEpochMs: number;
  halfOpenLeaseExpiresAt: number | null;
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
  tokenHash: string;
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

export interface CircuitState {
  key: string; // e.g. "provider:model" or "provider:keyId:model"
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
  rpm: { used: number; limit: number | null; remaining: number | null; resetAtEpochMs: number };
  rpd: { used: number; limit: number | null; remaining: number | null; resetAtEpochMs: number };
  tpm: { used: number; limit: number | null; remaining: number | null; resetAtEpochMs: number };
  tpd: { used: number; limit: number | null; remaining: number | null; resetAtEpochMs: number };
  liveSyncedAt?: string;
}

const VALID_PROVIDER_SLUG_RE = /^[a-z0-9_:-]{2,64}$/;
const VALID_CUSTOM_PROVIDER_RE = /^custom:[a-z0-9_-]{2,40}$/;
const VALID_COMBO_NAME_RE = /^[a-z0-9_-]{2,40}$/;

export function isValidProviderSlug(id: string): boolean {
  return VALID_PROVIDER_SLUG_RE.test(id);
}

export function isValidCustomProviderId(id: string): boolean {
  return VALID_CUSTOM_PROVIDER_RE.test(id);
}

export function isValidComboName(name: string): boolean {
  return VALID_COMBO_NAME_RE.test(name);
}

export function resolveProviderPoolId(provider: Pick<ProviderConfig, 'id' | 'quotaScope' | 'poolId'>): string {
  if (provider.quotaScope === 'provider_shared') {
    return provider.poolId || `${provider.id}:shared`;
  }
  return provider.poolId || provider.id;
}

export function normalizeProviderDefaults(p: ProviderConfig): ProviderConfig {
  const authMode: AuthMode =
    p.authMode ?? (p.requiresApiKey ? 'api_key' : p.id.includes('local') ? 'local' : 'keyless');
  const costTier: CostTier =
    p.costTier ??
    (authMode === 'local'
      ? 'local'
      : authMode === 'keyless'
        ? 'free_keyless'
        : p.id === 'cerebras' || p.id === 'cohere' || p.id === 'huggingface_router'
          ? 'trial_credit'
          : 'free_permanent');
  const poolId = resolveProviderPoolId({ id: p.id, quotaScope: p.quotaScope, poolId: p.poolId });

  return {
    ...p,
    authMode,
    costTier,
    trainsOnPrompts:
      p.trainsOnPrompts !== undefined
        ? p.trainsOnPrompts
        : authMode === 'local'
          ? false
          : p.id === 'google_gemini' || p.id === 'mistral'
            ? true
            : p.id === 'groq' || p.id === 'cloudflare_ai' || p.id === 'sambanova'
              ? false
              : 'unknown',
    zeroDataRetention: p.zeroDataRetention ?? false,
    poolId,
    strictSchema: p.strictSchema ?? (p.id === 'google_gemini'),
    deprecated: p.deprecated ?? false,
    verifiedAt: p.verifiedAt ?? '2026-12-04',
  };
}

export function normalizeCatalogModelDefaults(
  m: CatalogModelConfig,
  providerCostTier: CostTier = 'free_permanent',
): CatalogModelConfig {
  const isVision =
    m.capabilities?.vision ?? /gemini-3|gemini-2\.5|gemma-3-27b|vision/i.test(m.id);
  const isReasoning =
    m.capabilities?.reasoning ?? /r1|reason|think|gemini-3\.|gpt-oss-120b/i.test(m.id);
  const isEmbeddings = m.capabilities?.embeddings ?? /embed/i.test(m.id);

  return {
    ...m,
    capabilities: {
      tools: m.capabilities?.tools ?? !isEmbeddings,
      vision: isVision,
      reasoning: isReasoning,
      jsonMode: m.capabilities?.jsonMode ?? !isEmbeddings,
      structuredOutput: m.capabilities?.structuredOutput ?? !isEmbeddings,
      embeddings: isEmbeddings,
    },
    contextWindow: m.contextWindow ?? 32768,
    maxOutputTokens: m.maxOutputTokens ?? null,
    learnedPromptCap: m.learnedPromptCap ?? null,
    learnedMaxTokens: m.learnedMaxTokens ?? null,
    costTier: m.costTier ?? (m.isFreeVerified ? providerCostTier : 'paid'),
  };
}

export function getSeedProviders(envOpts: {
  cloudflareAccountId?: string;
  ollamaEnabled?: boolean;
  ollamaBaseUrl?: string;
  lmStudioEnabled?: boolean;
  lmStudioBaseUrl?: string;
  llamaCppEnabled?: boolean;
  llamaCppBaseUrl?: string;
  keylessOptIn?: boolean;
}): ProviderConfig[] {
  const seeds: ProviderConfig[] = [
    {
      id: 'google_gemini',
      name: 'Google AI Studio (Gemini)',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      modelsDiscoveryUrl: 'https://generativelanguage.googleapis.com/v1beta/models',
      enabled: true,
      requiresApiKey: true,
      authMode: 'api_key',
      costTier: 'free_permanent',
      trainsOnPrompts: true,
      zeroDataRetention: false,
      rotationStrategy: 'least-loaded',
      quotaScope: 'per_model',
      resetTimezone: 'America/Los_Angeles',
      supportsStreamUsageOption: true,
      strictSchema: true,
      verifiedAt: '2026-12-04',
      evidenceUrl: 'https://ai.google.dev/gemini-api/docs/rate-limits',
      notes: 'Permanent free tier resets daily at midnight America/Los_Angeles (prompts may train on free tier).',
    },
    {
      id: 'groq',
      name: 'GroqCloud LPU',
      baseUrl: 'https://api.groq.com/openai/v1',
      enabled: true,
      requiresApiKey: true,
      authMode: 'api_key',
      costTier: 'free_permanent',
      trainsOnPrompts: false,
      rotationStrategy: 'least-loaded',
      quotaScope: 'per_model',
      resetTimezone: 'UTC',
      supportsStreamUsageOption: true,
      verifiedAt: '2026-12-04',
      evidenceUrl: 'https://console.groq.com/docs/rate-limits',
      notes: 'Ultra-fast LPU inference with live x-ratelimit-* header tracking.',
    },
    {
      id: 'nvidia_nim',
      name: 'NVIDIA NIM',
      baseUrl: 'https://integrate.api.nvidia.com/v1',
      enabled: true,
      requiresApiKey: true,
      authMode: 'api_key',
      costTier: 'free_permanent',
      trainsOnPrompts: false,
      rotationStrategy: 'least-loaded',
      quotaScope: 'per_model',
      resetTimezone: 'UTC',
      supportsStreamUsageOption: true,
      verifiedAt: '2026-12-04',
      evidenceUrl: 'https://build.nvidia.com/',
      notes: '40 RPM free prototyping tier across coding & reasoning models via /models sync.',
    },
    {
      id: 'openrouter',
      name: 'OpenRouter Free',
      baseUrl: 'https://openrouter.ai/api/v1',
      enabled: true,
      requiresApiKey: true,
      authMode: 'api_key',
      costTier: 'free_permanent',
      trainsOnPrompts: false,
      zeroDataRetention: true,
      rotationStrategy: 'least-loaded',
      quotaScope: 'provider_shared',
      poolId: 'openrouter:shared',
      resetTimezone: 'UTC',
      supportsStreamUsageOption: true,
      sharedLimits: { rpm: 20, rpd: 50, tpm: null, tpd: null },
      verifiedAt: '2026-12-04',
      evidenceUrl: 'https://openrouter.ai/docs/api-reference/limits',
      notes: 'Strictly filters pricing=0 / :free models. Shared 20 RPM, 50 RPD (1000 RPD if $10+ credit).',
    },
    {
      id: 'bazaarlink',
      name: 'BazaarLink Free',
      baseUrl: 'https://api.bazaarlink.ai/v1',
      enabled: true,
      requiresApiKey: true,
      authMode: 'api_key',
      costTier: 'free_permanent',
      trainsOnPrompts: 'unknown',
      zeroDataRetention: false,
      rotationStrategy: 'least-loaded',
      quotaScope: 'provider_shared',
      poolId: 'bazaarlink:shared',
      resetTimezone: 'UTC',
      supportsStreamUsageOption: true,
      sharedLimits: { rpm: 10, rpd: 60, tpm: null, tpd: null },
      verifiedAt: '2026-12-08',
      evidenceUrl: 'https://bazaarlink.ai/free',
      notes: 'Shared free pool: 10 RPM / 60 daily units (20 RPM / 120 daily units with credit), 2 concurrent requests/key, resets 00:00 UTC.',
    },
    {
      id: 'cloudflare_ai',
      name: 'Cloudflare Workers AI',
      baseUrl: `https://api.cloudflare.com/client/v4/accounts/${envOpts.cloudflareAccountId || '{accountId}'}/ai/v1`,
      enabled: Boolean(envOpts.cloudflareAccountId),
      requiresApiKey: true,
      authMode: 'api_key',
      costTier: 'free_permanent',
      trainsOnPrompts: false,
      rotationStrategy: 'least-loaded',
      quotaScope: 'provider_shared',
      poolId: 'cloudflare_ai:shared',
      resetTimezone: 'UTC',
      accountId: envOpts.cloudflareAccountId || '',
      supportsStreamUsageOption: false,
      sharedLimits: { rpm: 60, rpd: 500, tpm: null, tpd: 100000 },
      verifiedAt: '2026-12-04',
      evidenceUrl: 'https://developers.cloudflare.com/workers-ai/platform/pricing/',
      notes: '10,000 Neurons/day free budget; requires Account ID + API Token.',
    },
    {
      id: 'sambanova',
      name: 'SambaNova Cloud',
      baseUrl: 'https://api.sambanova.ai/v1',
      enabled: true,
      requiresApiKey: true,
      authMode: 'api_key',
      costTier: 'free_permanent',
      trainsOnPrompts: false,
      zeroDataRetention: true,
      rotationStrategy: 'least-loaded',
      quotaScope: 'per_model',
      resetTimezone: 'UTC',
      supportsStreamUsageOption: true,
      verifiedAt: '2026-12-04',
      evidenceUrl: 'https://docs.sambanova.ai/docs/en/get-started/rate-limits',
      notes: 'Permanent free Developer tier with fast RDU inference for Llama, DeepSeek & Qwen.',
    },
    {
      id: 'zai_glm',
      name: 'Z.AI (GLM Flash Free)',
      baseUrl: 'https://api.z.ai/api/paas/v4',
      enabled: true,
      requiresApiKey: true,
      authMode: 'api_key',
      costTier: 'free_permanent',
      trainsOnPrompts: 'unknown',
      rotationStrategy: 'least-loaded',
      quotaScope: 'per_model',
      resetTimezone: 'UTC',
      supportsStreamUsageOption: false,
      verifiedAt: '2026-12-04',
      evidenceUrl: 'https://docs.z.ai/guides/overview/pricing',
      notes: 'GLM-4.5-Flash free-forever tier; glm-4-flash is deprecated upstream and non-flash GLM models are paid.',
    },
    {
      id: 'huggingface_router',
      name: 'HuggingFace Inference Router',
      baseUrl: 'https://router.huggingface.co/v1',
      enabled: false,
      requiresApiKey: true,
      authMode: 'api_key',
      costTier: 'trial_credit',
      trainsOnPrompts: 'unknown',
      rotationStrategy: 'round-robin',
      quotaScope: 'provider_shared',
      poolId: 'huggingface_router:shared',
      resetTimezone: 'UTC',
      supportsStreamUsageOption: true,
      sharedLimits: { rpm: 30, rpd: 300, tpm: null, tpd: null },
      verifiedAt: '2026-12-04',
      evidenceUrl: 'https://huggingface.co/docs/inference-providers/pricing',
      notes: 'Monthly included HF Serverless free credits; enable and supply HF token to activate.',
    },
    {
      id: 'kilo_gateway',
      name: 'Kilo Gateway (Keyless Free)',
      baseUrl: 'https://api.kilo.ai/api/gateway',
      enabled: Boolean(envOpts.keylessOptIn),
      requiresApiKey: false,
      authMode: 'keyless',
      costTier: 'free_keyless',
      trainsOnPrompts: 'unknown',
      rotationStrategy: 'least-loaded',
      quotaScope: 'provider_shared',
      poolId: 'kilo_gateway:shared',
      resetTimezone: 'UTC',
      supportsStreamUsageOption: true,
      sharedLimits: { rpm: 15, rpd: 200, tpm: null, tpd: null },
      verifiedAt: '2026-12-04',
      evidenceUrl: 'https://kilo.ai/docs/gateway',
      notes: 'Opt-in keyless free `:free` gateway; rate limits & retention policies apply upstream.',
    },
    {
      id: 'ovh_ai',
      name: 'OVHcloud AI Endpoints (Keyless Trial)',
      baseUrl: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1',
      enabled: Boolean(envOpts.keylessOptIn),
      requiresApiKey: false,
      authMode: 'keyless',
      costTier: 'free_keyless',
      trainsOnPrompts: 'unknown',
      rotationStrategy: 'round-robin',
      quotaScope: 'provider_shared',
      poolId: 'ovh_ai:shared',
      resetTimezone: 'UTC',
      supportsStreamUsageOption: true,
      sharedLimits: { rpm: 12, rpd: 120, tpm: null, tpd: null },
      verifiedAt: '2026-12-04',
      evidenceUrl: 'https://endpoints.ai.cloud.ovh.net/',
      notes: 'Opt-in keyless sandbox with strict anonymous RPM limits (12 RPM).',
    },
    {
      id: 'mistral',
      name: 'Mistral La Plateforme (Deprecated Experiment)',
      baseUrl: 'https://api.mistral.ai/v1',
      enabled: false,
      deprecated: true,
      requiresApiKey: true,
      authMode: 'api_key',
      costTier: 'trial_credit',
      trainsOnPrompts: true,
      rotationStrategy: 'round-robin',
      quotaScope: 'per_model',
      resetTimezone: 'UTC',
      supportsStreamUsageOption: false,
      verifiedAt: '2026-12-04',
      evidenceUrl: 'https://docs.mistral.ai/getting-started/models/',
      notes: 'Deprecated free Experiment defaults; re-enable explicitly if your account retains free quota.',
    },
    {
      id: 'mistral_codestral',
      name: 'Mistral Codestral (Deprecated Free)',
      baseUrl: 'https://codestral.mistral.ai/v1',
      enabled: false,
      deprecated: true,
      requiresApiKey: true,
      authMode: 'api_key',
      costTier: 'trial_credit',
      trainsOnPrompts: true,
      rotationStrategy: 'round-robin',
      quotaScope: 'per_model',
      resetTimezone: 'UTC',
      supportsStreamUsageOption: false,
      verifiedAt: '2026-12-04',
      evidenceUrl: 'https://docs.mistral.ai/capabilities/code_generation/',
      notes: 'Deprecated standalone free Codestral endpoint; disabled by default.',
    },
    {
      id: 'xai_grok',
      name: 'xAI Grok',
      baseUrl: 'https://api.x.ai/v1',
      enabled: false,
      requiresApiKey: true,
      authMode: 'api_key',
      costTier: 'trial_credit',
      trainsOnPrompts: 'unknown',
      rotationStrategy: 'round-robin',
      quotaScope: 'per_model',
      resetTimezone: 'UTC',
      supportsStreamUsageOption: true,
      verifiedAt: '2026-12-04',
      evidenceUrl: 'https://docs.x.ai/docs',
      notes: 'Optional free credit/data-sharing tier; disabled until key added.',
    },
    {
      id: 'cerebras',
      name: 'Cerebras Inference',
      baseUrl: 'https://api.cerebras.ai/v1',
      enabled: false,
      requiresApiKey: true,
      authMode: 'api_key',
      costTier: 'trial_credit',
      trainsOnPrompts: false,
      rotationStrategy: 'highest-remaining-quota',
      quotaScope: 'per_model',
      resetTimezone: 'UTC',
      supportsStreamUsageOption: true,
      verifiedAt: '2026-12-04',
      evidenceUrl: 'https://inference-docs.cerebras.ai/',
      notes: 'Trial credit / waitlisted free tier; disabled by default.',
    },
    {
      id: 'cohere',
      name: 'Cohere Trial',
      baseUrl: 'https://api.cohere.com/compatibility/v1',
      enabled: false,
      requiresApiKey: true,
      authMode: 'api_key',
      costTier: 'trial_credit',
      trainsOnPrompts: true,
      rotationStrategy: 'round-robin',
      quotaScope: 'provider_shared',
      poolId: 'cohere:shared',
      resetTimezone: 'UTC',
      supportsStreamUsageOption: false,
      sharedLimits: { rpm: 20, rpd: 100, tpm: null, tpd: null, rpmo: 1000 },
      verifiedAt: '2026-12-04',
      evidenceUrl: 'https://docs.cohere.com/docs/rate-limits',
      notes: 'Non-commercial trial: 20 RPM, 1000 calls/month.',
    },
    {
      id: 'ollama_local',
      name: 'Ollama (Local)',
      baseUrl: envOpts.ollamaBaseUrl || 'http://host.docker.internal:11434/v1',
      enabled: Boolean(envOpts.ollamaEnabled),
      requiresApiKey: false,
      authMode: 'local',
      costTier: 'local',
      trainsOnPrompts: false,
      zeroDataRetention: true,
      rotationStrategy: 'round-robin',
      quotaScope: 'per_model',
      resetTimezone: 'UTC',
      supportsStreamUsageOption: true,
      verifiedAt: '2026-12-04',
      evidenceUrl: 'https://ollama.com/',
      notes: 'Unlimited local fallback & classifier via host.docker.internal:11434.',
    },
    {
      id: 'lm_studio',
      name: 'LM Studio (Local)',
      baseUrl: envOpts.lmStudioBaseUrl || 'http://host.docker.internal:1234/v1',
      enabled: Boolean(envOpts.lmStudioEnabled),
      requiresApiKey: false,
      authMode: 'local',
      costTier: 'local',
      trainsOnPrompts: false,
      zeroDataRetention: true,
      rotationStrategy: 'round-robin',
      quotaScope: 'per_model',
      resetTimezone: 'UTC',
      supportsStreamUsageOption: true,
      verifiedAt: '2026-12-04',
      evidenceUrl: 'https://lmstudio.ai/docs/app/api/endpoints/openai',
      notes: 'Local OpenAI-compatible runtime on port 1234.',
    },
    {
      id: 'llama_cpp',
      name: 'llama.cpp Server (Local)',
      baseUrl: envOpts.llamaCppBaseUrl || 'http://host.docker.internal:8080/v1',
      enabled: Boolean(envOpts.llamaCppEnabled),
      requiresApiKey: false,
      authMode: 'local',
      costTier: 'local',
      trainsOnPrompts: false,
      zeroDataRetention: true,
      rotationStrategy: 'round-robin',
      quotaScope: 'per_model',
      resetTimezone: 'UTC',
      supportsStreamUsageOption: true,
      verifiedAt: '2026-12-04',
      evidenceUrl: 'https://github.com/ggml-org/llama.cpp/tree/master/tools/server',
      notes: 'Local llama-server OpenAI-compatible runtime on port 8080.',
    },
  ];
  return seeds.map(normalizeProviderDefaults);
}

export function getSeedModels(): CatalogModelConfig[] {
  const models: CatalogModelConfig[] = [
    // 1. Google AI Studio
    {
      id: 'gemini-3.8-flash',
      providerId: 'google_gemini',
      displayName: 'Gemini 3.8 Flash',
      weight: 10,
      benchmarkScore: 88,
      tier: 'CRITICAL',
      isClassifier: false,
      enabled: true,
      contextWindow: 1048576,
      maxOutputTokens: 65536,
      capabilities: { tools: true, vision: true, reasoning: true, jsonMode: true, structuredOutput: true },
      limits: { rpm: 5, rpd: 20, tpm: 250000, tpd: null },
      isFreeVerified: true,
    },
    {
      id: 'gemini-3.6-flash',
      providerId: 'google_gemini',
      displayName: 'Gemini 3.6 Flash',
      weight: 9,
      tier: 'CRITICAL',
      isClassifier: false,
      enabled: true,
      contextWindow: 1048576,
      maxOutputTokens: 65536,
      capabilities: { tools: true, vision: true, reasoning: true, jsonMode: true, structuredOutput: true },
      limits: { rpm: 5, rpd: 20, tpm: 250000, tpd: null },
      isFreeVerified: true,
    },
    {
      id: 'gemini-2.5-flash',
      providerId: 'google_gemini',
      displayName: 'Gemini 2.5 Flash',
      weight: 8,
      tier: 'HIGH',
      isClassifier: false,
      enabled: true,
      contextWindow: 1048576,
      maxOutputTokens: 65536,
      capabilities: { tools: true, vision: true, reasoning: true, jsonMode: true, structuredOutput: true },
      limits: { rpm: 5, rpd: 20, tpm: 250000, tpd: null },
      isFreeVerified: true,
    },
    {
      id: 'gemini-3.5-flash-lite',
      providerId: 'google_gemini',
      displayName: 'Gemini 3.5 Flash Lite',
      weight: 6,
      tier: 'MEDIUM',
      isClassifier: false,
      enabled: true,
      contextWindow: 1048576,
      capabilities: { tools: true, vision: true, reasoning: false, jsonMode: true, structuredOutput: true },
      limits: { rpm: 15, rpd: 500, tpm: 250000, tpd: null },
      isFreeVerified: true,
    },
    {
      id: 'gemini-3.1-flash-lite',
      providerId: 'google_gemini',
      displayName: 'Gemini 3.1 Flash Lite',
      weight: 6,
      tier: 'MEDIUM',
      isClassifier: true,
      enabled: true,
      contextWindow: 1048576,
      capabilities: { tools: true, vision: true, reasoning: false, jsonMode: true, structuredOutput: true },
      limits: { rpm: 15, rpd: 500, tpm: 250000, tpd: null },
      isFreeVerified: true,
    },
    {
      id: 'gemma-3-27b-it',
      providerId: 'google_gemini',
      displayName: 'Gemma 3 27B IT',
      weight: 4,
      tier: 'LOW',
      isClassifier: true,
      enabled: false,
      deprecated: true,
      contextWindow: 131072,
      capabilities: { tools: true, vision: true, reasoning: false, jsonMode: true, structuredOutput: false },
      limits: { rpm: 30, rpd: 14400, tpm: 15000, tpd: null },
      isFreeVerified: true,
    },
    {
      id: 'gemma-3-12b-it',
      providerId: 'google_gemini',
      displayName: 'Gemma 3 12B IT',
      weight: 3,
      tier: 'LOW',
      isClassifier: true,
      enabled: false,
      deprecated: true,
      contextWindow: 131072,
      limits: { rpm: 30, rpd: 14400, tpm: 15000, tpd: null },
      isFreeVerified: true,
    },

    // 2. Mistral La Plateforme
    {
      id: 'mistral-large-latest',
      providerId: 'mistral',
      displayName: 'Mistral Large',
      weight: 9,
      tier: 'CRITICAL',
      isClassifier: false,
      enabled: true,
      contextWindow: 128000,
      limits: { rpm: 60, rpd: null, tpm: 500000, tpd: null, tpmo: 1000000000 },
      isFreeVerified: true,
    },
    {
      id: 'mistral-medium-latest',
      providerId: 'mistral',
      displayName: 'Mistral Medium',
      weight: 8,
      tier: 'HIGH',
      isClassifier: false,
      enabled: true,
      contextWindow: 128000,
      limits: { rpm: 60, rpd: null, tpm: 500000, tpd: null, tpmo: 1000000000 },
      isFreeVerified: true,
    },
    {
      id: 'devstral-2',
      providerId: 'mistral',
      displayName: 'Devstral 2',
      weight: 8,
      tier: 'HIGH',
      isClassifier: false,
      enabled: true,
      codingOptimized: true,
      contextWindow: 128000,
      limits: { rpm: 60, rpd: null, tpm: 500000, tpd: null, tpmo: 1000000000 },
      isFreeVerified: true,
    },
    {
      id: 'mistral-small-latest',
      providerId: 'mistral',
      displayName: 'Mistral Small',
      weight: 6,
      tier: 'MEDIUM',
      isClassifier: false,
      enabled: true,
      contextWindow: 128000,
      limits: { rpm: 60, rpd: null, tpm: 500000, tpd: null, tpmo: 1000000000 },
      isFreeVerified: true,
    },
    {
      id: 'mistral-nemo',
      providerId: 'mistral',
      displayName: 'Mistral Nemo',
      weight: 3,
      tier: 'LOW',
      isClassifier: true,
      enabled: true,
      contextWindow: 128000,
      limits: { rpm: 60, rpd: null, tpm: 500000, tpd: null, tpmo: 1000000000 },
      isFreeVerified: true,
    },
    {
      id: 'ministral-3b-latest',
      providerId: 'mistral',
      displayName: 'Ministral 3B',
      weight: 2,
      tier: 'LOW',
      isClassifier: true,
      enabled: true,
      contextWindow: 128000,
      limits: { rpm: 60, rpd: null, tpm: 500000, tpd: null, tpmo: 1000000000 },
      isFreeVerified: true,
    },

    // 3. Mistral Codestral
    {
      id: 'codestral-latest',
      providerId: 'mistral_codestral',
      displayName: 'Codestral Latest',
      weight: 9,
      tier: 'CRITICAL',
      isClassifier: false,
      enabled: true,
      codingOptimized: true,
      contextWindow: 256000,
      limits: { rpm: 30, rpd: 2000, tpm: null, tpd: null },
      isFreeVerified: true,
    },

    // 4. GroqCloud
    {
      id: 'openai/gpt-oss-120b',
      providerId: 'groq',
      displayName: 'GPT OSS 120B (Groq)',
      weight: 9,
      tier: 'CRITICAL',
      isClassifier: false,
      enabled: true,
      contextWindow: 131072,
      capabilities: { tools: true, reasoning: true, jsonMode: true },
      limits: { rpm: 30, rpd: 1000, tpm: 8000, tpd: 200000 },
      isFreeVerified: true,
    },
    {
      id: 'qwen/qwen3.8-27b',
      providerId: 'groq',
      displayName: 'Qwen 3.8 27B (Groq)',
      weight: 7,
      tier: 'HIGH',
      isClassifier: false,
      enabled: true,
      codingOptimized: true,
      contextWindow: 131072,
      limits: { rpm: 30, rpd: 1000, tpm: 8000, tpd: 200000 },
      isFreeVerified: true,
    },
    {
      id: 'openai/gpt-oss-20b',
      providerId: 'groq',
      displayName: 'GPT OSS 20B (Groq)',
      weight: 4,
      tier: 'LOW',
      isClassifier: true,
      enabled: true,
      contextWindow: 131072,
      limits: { rpm: 30, rpd: 1000, tpm: 8000, tpd: 200000 },
      isFreeVerified: true,
    },

    // 5. NVIDIA NIM
    {
      id: 'deepseek-ai/deepseek-r1',
      providerId: 'nvidia_nim',
      displayName: 'DeepSeek R1 (NIM)',
      weight: 9,
      tier: 'CRITICAL',
      isClassifier: false,
      enabled: true,
      contextWindow: 131072,
      capabilities: { tools: true, reasoning: true },
      limits: { rpm: 40, rpd: null, tpm: null, tpd: null },
      isFreeVerified: true,
    },
    {
      id: 'nvidia/llama-3.1-nemotron-70b-instruct',
      providerId: 'nvidia_nim',
      displayName: 'Llama 3.1 Nemotron 70B (NIM)',
      weight: 8,
      tier: 'HIGH',
      isClassifier: false,
      enabled: false,
      deprecated: true,
      contextWindow: 131072,
      limits: { rpm: 40, rpd: null, tpm: null, tpd: null },
      isFreeVerified: true,
    },
    {
      id: 'qwen/qwen2.5-coder-32b-instruct',
      providerId: 'nvidia_nim',
      displayName: 'Qwen 2.5 Coder 32B (NIM)',
      weight: 8,
      tier: 'HIGH',
      isClassifier: false,
      enabled: true,
      codingOptimized: true,
      contextWindow: 32768,
      limits: { rpm: 40, rpd: null, tpm: null, tpd: null },
      isFreeVerified: true,
    },

    // 6. OpenRouter Free
    {
      id: 'openrouter/free',
      providerId: 'openrouter',
      displayName: 'OpenRouter Free Auto',
      weight: 5,
      tier: 'MEDIUM',
      isClassifier: false,
      enabled: true,
      contextWindow: 131072,
      limits: { rpm: 20, rpd: null, tpm: null, tpd: null },
      isFreeVerified: true,
    },

    // 6b. BazaarLink Free (Shared pool: 10 RPM / 60 RPD no-credit, 20 RPM / 120 RPD credited)
    {
      id: 'deepseek/deepseek-flash-free',
      providerId: 'bazaarlink',
      displayName: 'BazaarLink DeepSeek Flash Free',
      weight: 7,
      tier: 'HIGH',
      capabilities: { tools: true, jsonMode: true },
      isClassifier: false,
      enabled: true,
      contextWindow: 1048576,
      limits: { rpm: 10, rpd: 60, tpm: null, tpd: null },
      costTier: 'free_permanent',
      isFreeVerified: true,
    },
    {
      id: 'qwen/qwen3.7-flash',
      providerId: 'bazaarlink',
      displayName: 'BazaarLink Qwen3.7 Flash',
      weight: 7,
      tier: 'HIGH',
      capabilities: { tools: true, vision: true, jsonMode: true },
      isClassifier: false,
      enabled: true,
      contextWindow: 1000000,
      limits: { rpm: 10, rpd: 60, tpm: null, tpd: null },
      costTier: 'free_permanent',
      isFreeVerified: true,
    },
    {
      id: 'nvidia/nemotron-3.5-lightning-free',
      providerId: 'bazaarlink',
      displayName: 'BazaarLink Nemotron 3.5 Lightning Free',
      weight: 6,
      tier: 'MEDIUM',
      capabilities: { tools: true, jsonMode: true },
      isClassifier: false,
      enabled: true,
      contextWindow: 1000000,
      limits: { rpm: 10, rpd: 60, tpm: null, tpd: null },
      costTier: 'free_permanent',
      isFreeVerified: true,
    },
    {
      id: 'reflection/beam-contributor',
      providerId: 'bazaarlink',
      displayName: 'BazaarLink Beam Contributor',
      weight: 5,
      tier: 'MEDIUM',
      capabilities: { jsonMode: true },
      isClassifier: false,
      enabled: true,
      contextWindow: 1048576,
      limits: { rpm: 10, rpd: 60, tpm: null, tpd: null },
      costTier: 'free_permanent',
      isFreeVerified: true,
    },
    {
      id: 'stealth/glyph-cluster',
      providerId: 'bazaarlink',
      displayName: 'BazaarLink Glyph Cluster',
      weight: 5,
      tier: 'MEDIUM',
      capabilities: { jsonMode: true },
      isClassifier: false,
      enabled: true,
      contextWindow: 256000,
      limits: { rpm: 10, rpd: 60, tpm: null, tpd: null },
      costTier: 'free_permanent',
      isFreeVerified: true,
    },
    {
      id: 'deepseek/deepseek-v4-flash-0731free',
      providerId: 'bazaarlink',
      displayName: 'BazaarLink DeepSeek V4 Flash 0731 (Free)',
      weight: 8,
      tier: 'HIGH',
      capabilities: { tools: true, jsonMode: true },
      isClassifier: false,
      enabled: true,
      contextWindow: 1048576,
      limits: { rpm: 10, rpd: 60, tpm: null, tpd: null },
      costTier: 'free_permanent',
      isFreeVerified: true,
    },

    // 7. Cloudflare Workers AI
    {
      id: '@cf/qwen/qwen2.5-coder-32b-instruct',
      providerId: 'cloudflare_ai',
      displayName: 'CF Qwen 2.5 Coder 32B',
      weight: 7,
      tier: 'HIGH',
      isClassifier: false,
      enabled: true,
      codingOptimized: true,
      contextWindow: 32768,
      limits: { rpm: 60, rpd: 500, tpm: null, tpd: 100000 },
      isFreeVerified: true,
    },
    {
      id: '@cf/meta/llama-3.1-8b-instruct',
      providerId: 'cloudflare_ai',
      displayName: 'CF Llama 3.1 8B',
      weight: 3,
      benchmarkScore: 54,
      tier: 'LOW',
      isClassifier: true,
      enabled: true,
      contextWindow: 128000,
      limits: { rpm: 60, rpd: 500, tpm: null, tpd: 100000 },
      isFreeVerified: true,
    },
    {
      id: '@cf/baai/bge-large-en-v1.5',
      providerId: 'cloudflare_ai',
      displayName: 'CF BGE Large Embeddings v1.5',
      weight: 6,
      benchmarkScore: 76,
      tier: 'MEDIUM',
      isClassifier: false,
      enabled: true,
      contextWindow: 512,
      capabilities: {
        tools: false,
        vision: false,
        reasoning: false,
        jsonMode: false,
        structuredOutput: false,
        embeddings: true,
      },
      limits: { rpm: 60, rpd: 500, tpm: null, tpd: 100000 },
      isFreeVerified: true,
    },

    // 8. SambaNova Cloud
    {
      id: 'Meta-Llama-3.3-70B-Instruct',
      providerId: 'sambanova',
      displayName: 'Llama 3.3 70B (SambaNova)',
      weight: 8,
      benchmarkScore: 80,
      tier: 'HIGH',
      isClassifier: false,
      enabled: true,
      contextWindow: 131072,
      limits: { rpm: 30, rpd: 500, tpm: null, tpd: null },
      isFreeVerified: true,
    },
    {
      id: 'DeepSeek-R1-Distill-Llama-70B',
      providerId: 'sambanova',
      displayName: 'DeepSeek R1 Distill 70B (SambaNova)',
      weight: 9,
      benchmarkScore: 85,
      tier: 'CRITICAL',
      isClassifier: false,
      enabled: true,
      contextWindow: 65536,
      capabilities: { tools: true, reasoning: true, jsonMode: true },
      limits: { rpm: 20, rpd: 300, tpm: null, tpd: null },
      isFreeVerified: true,
    },
    {
      id: 'Qwen2.5-Coder-32B-Instruct',
      providerId: 'sambanova',
      displayName: 'Qwen 2.5 Coder 32B (SambaNova)',
      weight: 8,
      benchmarkScore: 82,
      tier: 'HIGH',
      isClassifier: false,
      enabled: true,
      codingOptimized: true,
      contextWindow: 32768,
      limits: { rpm: 30, rpd: 500, tpm: null, tpd: null },
      isFreeVerified: true,
    },

    // 9. Z.AI GLM Free Flash
    {
      id: 'glm-4.5-flash',
      providerId: 'zai_glm',
      displayName: 'GLM 4.5 Flash (Z.AI)',
      weight: 7,
      benchmarkScore: 77,
      tier: 'HIGH',
      isClassifier: true,
      enabled: true,
      contextWindow: 128000,
      capabilities: { tools: true, jsonMode: true, reasoning: true },
      limits: { rpm: 30, rpd: 500, tpm: null, tpd: null },
      isFreeVerified: true,
    },
    {
      id: 'glm-4-flash',
      providerId: 'zai_glm',
      displayName: 'GLM 4 Flash (Z.AI)',
      weight: 5,
      benchmarkScore: 68,
      tier: 'MEDIUM',
      isClassifier: true,
      enabled: false,
      deprecated: true,
      contextWindow: 128000,
      limits: { rpm: 30, rpd: 500, tpm: null, tpd: null },
      isFreeVerified: true,
    },

    // 10. HuggingFace Router (Trial Credits)
    {
      id: 'Qwen/Qwen2.5-Coder-32B-Instruct',
      providerId: 'huggingface_router',
      displayName: 'HF Qwen 2.5 Coder 32B',
      weight: 8,
      benchmarkScore: 82,
      tier: 'HIGH',
      isClassifier: false,
      enabled: true,
      codingOptimized: true,
      contextWindow: 32768,
      limits: { rpm: 30, rpd: 300, tpm: null, tpd: null },
      isFreeVerified: true,
    },

    // 11. Opt-in Keyless Free Gateways
    {
      id: 'kilo/auto:free',
      providerId: 'kilo_gateway',
      displayName: 'Kilo Free Auto',
      weight: 5,
      benchmarkScore: 70,
      tier: 'MEDIUM',
      isClassifier: false,
      enabled: true,
      contextWindow: 131072,
      limits: { rpm: 15, rpd: 200, tpm: null, tpd: null },
      isFreeVerified: true,
    },
    {
      id: 'Qwen2.5-Coder-32B-Instruct',
      providerId: 'ovh_ai',
      displayName: 'OVH Qwen 2.5 Coder 32B (Keyless)',
      weight: 6,
      benchmarkScore: 78,
      tier: 'MEDIUM',
      isClassifier: false,
      enabled: true,
      codingOptimized: true,
      contextWindow: 32768,
      limits: { rpm: 12, rpd: 120, tpm: null, tpd: null },
      isFreeVerified: true,
    },

    // 8. xAI Grok
    {
      id: 'grok-4.7',
      providerId: 'xai_grok',
      displayName: 'Grok 4.7',
      weight: 9,
      tier: 'CRITICAL',
      isClassifier: false,
      enabled: true,
      contextWindow: 131072,
      limits: { rpm: 20, rpd: 500, tpm: null, tpd: null },
      isFreeVerified: true,
    },

    // 9. Cerebras
    {
      id: 'llama-3.3-70b',
      providerId: 'cerebras',
      displayName: 'Llama 3.3 70B (Cerebras)',
      weight: 8,
      tier: 'HIGH',
      isClassifier: false,
      enabled: true,
      contextWindow: 131072,
      limits: { rpm: 30, rpd: 14400, tpm: 60000, tpd: 1000000 },
      isFreeVerified: true,
    },
    {
      id: 'llama3.1-8b',
      providerId: 'cerebras',
      displayName: 'Llama 3.1 8B (Cerebras)',
      weight: 4,
      tier: 'LOW',
      isClassifier: true,
      enabled: true,
      contextWindow: 131072,
      limits: { rpm: 30, rpd: 14400, tpm: 60000, tpd: 1000000 },
      isFreeVerified: true,
    },

    // 10. Cohere
    {
      id: 'command-a-03-2025',
      providerId: 'cohere',
      displayName: 'Cohere Command A',
      weight: 7,
      tier: 'HIGH',
      isClassifier: false,
      enabled: true,
      contextWindow: 256000,
      limits: { rpm: 20, rpd: 100, tpm: null, tpd: null, rpmo: 1000 },
      isFreeVerified: true,
    },

    // 11. Ollama Local
    {
      id: 'qwen2.5-coder:7b',
      providerId: 'ollama_local',
      displayName: 'Ollama Qwen 2.5 Coder 7B',
      weight: 5,
      tier: 'MEDIUM',
      isClassifier: true,
      enabled: true,
      codingOptimized: true,
      contextWindow: 32768,
      limits: { rpm: null, rpd: null, tpm: null, tpd: null },
      isFreeVerified: true,
    },
    {
      id: 'llama3.2:3b',
      providerId: 'ollama_local',
      displayName: 'Ollama Llama 3.2 3B',
      weight: 3,
      benchmarkScore: 52,
      tier: 'LOW',
      isClassifier: true,
      enabled: true,
      contextWindow: 131072,
      limits: { rpm: null, rpd: null, tpm: null, tpd: null },
      isFreeVerified: true,
    },
    {
      id: 'nomic-embed-text',
      providerId: 'ollama_local',
      displayName: 'Ollama Nomic Embed Text',
      weight: 5,
      benchmarkScore: 72,
      tier: 'MEDIUM',
      isClassifier: false,
      enabled: true,
      contextWindow: 8192,
      capabilities: {
        tools: false,
        vision: false,
        reasoning: false,
        jsonMode: false,
        structuredOutput: false,
        embeddings: true,
      },
      limits: { rpm: null, rpd: null, tpm: null, tpd: null },
      isFreeVerified: true,
    },
    {
      id: 'local-model',
      providerId: 'lm_studio',
      displayName: 'LM Studio Loaded Model',
      weight: 5,
      benchmarkScore: 68,
      tier: 'MEDIUM',
      isClassifier: true,
      enabled: true,
      contextWindow: 32768,
      limits: { rpm: null, rpd: null, tpm: null, tpd: null },
      isFreeVerified: true,
    },
    {
      id: 'default',
      providerId: 'llama_cpp',
      displayName: 'llama.cpp Server Model',
      weight: 5,
      benchmarkScore: 65,
      tier: 'MEDIUM',
      isClassifier: true,
      enabled: true,
      contextWindow: 32768,
      limits: { rpm: null, rpd: null, tpm: null, tpd: null },
      isFreeVerified: true,
    },
  ];

  return models.map((m) => normalizeCatalogModelDefaults(m));
}

export function getDefaultGatewaySettings(envOpts: {
  gatewayApiKeys: string[];
  redactSecretsInLogs: boolean;
  logRetentionMax: number;
  maxFailoverHops: number;
  firstTokenTimeoutMs?: number;
  hedgingEnabled?: boolean;
  hedgeMaxBytes?: number;
  waitOnCooldown?: boolean;
  maxCooldownWaitMs?: number;
  maxRetiredSkips?: number;
  maxGlobalConcurrency?: number;
  maxConcurrentPerKey?: number;
  admissionQueueWaitMs?: number;
  freeOnlyGuard?: boolean;
  keylessOptIn?: boolean;
  auditBodyMode?: AuditBodyMode;
  responseCacheTtlSec?: number;
}): GatewaySettings {
  return {
    analyzer: {
      hybridClassifierEnabled: true,
      classifierTimeoutMs: 1800,
      maxPreviewChars: 1500,
      preferredClassifierModels: [
        'openai/gpt-oss-20b',
        '@cf/meta/llama-3.1-8b-instruct',
        'llama3.1-8b',
        'gemini-3.5-flash-lite',
        'gemini-3.1-flash-lite',
        'ministral-3b-latest',
        'mistral-nemo',
        'llama3.2:3b',
      ],
    },
    routing: {
      maxFailoverHops: envOpts.maxFailoverHops,
      upstreamTimeoutMs: 60000,
      allowTierSpill: true,
      maxAttemptsPerProvider: 3,
      maxRetiredSkips: envOpts.maxRetiredSkips ?? 10,
      waitOnCooldown: envOpts.waitOnCooldown ?? true,
      maxCooldownWaitMs: envOpts.maxCooldownWaitMs ?? 15000,
      firstTokenTimeoutMs: envOpts.firstTokenTimeoutMs ?? 15000,
      hedgingEnabled: envOpts.hedgingEnabled ?? true,
      hedgeMaxBytes: envOpts.hedgeMaxBytes ?? 65536,
      maxGlobalConcurrency: envOpts.maxGlobalConcurrency ?? 16,
      maxConcurrentPerKey: envOpts.maxConcurrentPerKey ?? 2,
      admissionQueueWaitMs: envOpts.admissionQueueWaitMs ?? 15000,
      stickySessionTtlSec: 1800,
      freeOnlyGuard: envOpts.freeOnlyGuard ?? true,
      keylessOptIn: envOpts.keylessOptIn ?? false,
    },
    contextSaver: {
      enabled: true,
      maxToolMessageBytes: 16384,
      stripAnsi: true,
      collapseRepeats: true,
    },
    responseCache: {
      enabled: (envOpts.responseCacheTtlSec ?? 0) > 0,
      ttlSec: envOpts.responseCacheTtlSec ?? 0,
      coalesceInFlight: true,
    },
    security: {
      gatewayApiKeys: envOpts.gatewayApiKeys,
      redactSecretsInLogs: envOpts.redactSecretsInLogs,
      logRetentionMax: envOpts.logRetentionMax,
      auditBodyMode: envOpts.auditBodyMode ?? 'redacted',
      webhookUrl: null,
    },
  };
}
