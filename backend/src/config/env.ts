import dotenv from 'dotenv';

dotenv.config();

function parseCsv(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseBool(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value === '') return defaultValue;
  return value.trim().toLowerCase() === 'true';
}

export const DEFAULT_DEV_ENCRYPTION_KEY = 'reap-default-dev-encryption-key-change-me';

function parseNum(value: string | undefined, defaultValue: number): number {
  if (value === undefined || value === '') return defaultValue;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

function parsePort(value: string | undefined, defaultValue: number): number {
  const parsed = parseNum(value, defaultValue);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    return defaultValue;
  }
  return parsed;
}

export type AuditBodyMode = 'full' | 'redacted' | 'metadata_only';

function parseAuditBodyMode(value: string | undefined): AuditBodyMode {
  if (value === 'full' || value === 'redacted' || value === 'metadata_only') {
    return value;
  }
  return 'redacted';
}

export interface AppEnv {
  port: number;
  nodeEnv: string;
  redisUrl: string;
  encryptionKey: string;
  gatewayApiKeys: string[];
  corsOrigins: string[];
  logRetentionMax: number;
  logRedactSecrets: boolean;
  maxFailoverHops: number;
  hedgingEnabled: boolean;
  hedgeMaxBytes: number;
  firstTokenTimeoutMs: number;
  waitOnCooldown: boolean;
  maxCooldownWaitMs: number;
  maxRetiredSkips: number;
  maxGlobalConcurrency: number;
  maxConcurrentPerKey: number;
  admissionQueueWaitMs: number;
  keylessOptIn: boolean;
  freeOnlyGuard: boolean;
  auditBodyMode: AuditBodyMode;
  responseCacheTtlSec: number;
  mcpEnabled: boolean;
  seedKeys: Record<string, string[]>;
  cloudflareAccountId: string;
  ollamaEnabled: boolean;
  ollamaBaseUrl: string;
  lmStudioEnabled: boolean;
  lmStudioBaseUrl: string;
  llamaCppEnabled: boolean;
  llamaCppBaseUrl: string;
}

export const env: AppEnv = {
  port: parsePort(process.env.PORT, 4000),
  nodeEnv: process.env.NODE_ENV || 'development',
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  encryptionKey:
    process.env.ENCRYPTION_KEY || DEFAULT_DEV_ENCRYPTION_KEY,
  gatewayApiKeys: parseCsv(process.env.GATEWAY_API_KEYS),
  corsOrigins: parseCsv(
    process.env.CORS_ORIGINS ?? 'http://localhost:3000,http://localhost:5173',
  ),
  logRetentionMax: parseNum(process.env.LOG_RETENTION_MAX, 5000),
  logRedactSecrets: parseBool(process.env.LOG_REDACT_SECRETS, true),
  maxFailoverHops: parseNum(process.env.MAX_FAILOVER_HOPS, 12),
  hedgingEnabled: parseBool(process.env.HEDGING_ENABLED, true),
  hedgeMaxBytes: parseNum(process.env.HEDGE_MAX_BYTES, 65536),
  firstTokenTimeoutMs: parseNum(process.env.FIRST_TOKEN_TIMEOUT_MS, 15000),
  waitOnCooldown: parseBool(process.env.WAIT_ON_COOLDOWN, true),
  maxCooldownWaitMs: parseNum(process.env.MAX_COOLDOWN_WAIT_MS, 15000),
  maxRetiredSkips: parseNum(process.env.MAX_RETIRED_SKIPS, 10),
  maxGlobalConcurrency: parseNum(process.env.MAX_GLOBAL_CONCURRENCY, 16),
  maxConcurrentPerKey: parseNum(process.env.MAX_CONCURRENT_PER_KEY, 2),
  admissionQueueWaitMs: parseNum(process.env.ADMISSION_QUEUE_WAIT_MS, 15000),
  keylessOptIn: parseBool(process.env.KEYLESS_OPT_IN, false),
  freeOnlyGuard: parseBool(process.env.FREE_ONLY_GUARD, true),
  auditBodyMode: parseAuditBodyMode(process.env.AUDIT_BODY_MODE),
  responseCacheTtlSec: parseNum(process.env.RESPONSE_CACHE_TTL_SEC, 0),
  mcpEnabled: parseBool(process.env.MCP_ENABLED, true),
  seedKeys: {
    google_gemini: parseCsv(process.env.GEMINI_API_KEYS),
    groq: parseCsv(process.env.GROQ_API_KEYS),
    nvidia_nim: parseCsv(process.env.NVIDIA_NIM_API_KEYS),
    openrouter: parseCsv(process.env.OPENROUTER_API_KEYS),
    bazaarlink: parseCsv(process.env.BAZAARLINK_API_KEYS),
    cloudflare_ai: parseCsv(process.env.CLOUDFLARE_API_TOKENS),
    sambanova: parseCsv(process.env.SAMBANOVA_API_KEYS),
    zai_glm: parseCsv(process.env.ZAI_API_KEYS),
    cohere: parseCsv(process.env.COHERE_API_KEYS),
    huggingface_router: parseCsv(process.env.HF_API_TOKENS),
    cerebras: parseCsv(process.env.CEREBRAS_API_KEYS),
    mistral: parseCsv(process.env.MISTRAL_API_KEYS),
    mistral_codestral: parseCsv(process.env.CODESTRAL_API_KEYS),
    xai_grok: parseCsv(process.env.XAI_API_KEYS),
  },
  cloudflareAccountId: process.env.CLOUDFLARE_ACCOUNT_ID || '',
  ollamaEnabled: parseBool(process.env.OLLAMA_ENABLED, false),
  ollamaBaseUrl: process.env.OLLAMA_BASE_URL || 'http://host.docker.internal:11434/v1',
  lmStudioEnabled: parseBool(process.env.LM_STUDIO_ENABLED, false),
  lmStudioBaseUrl: process.env.LM_STUDIO_BASE_URL || 'http://host.docker.internal:1234/v1',
  llamaCppEnabled: parseBool(process.env.LLAMA_CPP_ENABLED, false),
  llamaCppBaseUrl: process.env.LLAMA_CPP_BASE_URL || 'http://host.docker.internal:8080/v1',
};
