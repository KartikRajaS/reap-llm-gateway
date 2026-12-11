import { EventEmitter } from 'events';
import pino from 'pino';
import { AuditLogEntry } from '../config/freeTierCatalog';
import { validateSafeUpstreamUrl } from '../middleware/security.middleware';
import { ICacheyStore } from '../storage/cachey.interface';

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\b(sk-[A-Za-z0-9_-]{12,})\b/g, '[REDACTED_SK_KEY]'],
  [/\b(gsk_[A-Za-z0-9_-]{12,})\b/g, '[REDACTED_GROQ_KEY]'],
  [/\b(AIza[0-9A-Za-z_-]{20,})\b/g, '[REDACTED_GEMINI_KEY]'],
  [/\b(xai-[A-Za-z0-9_-]{12,})\b/g, '[REDACTED_XAI_KEY]'],
  [/\b(nvapi-[A-Za-z0-9_-]{12,})\b/g, '[REDACTED_NVIDIA_KEY]'],
  [/\b(hf_[A-Za-z0-9]{12,})\b/g, '[REDACTED_HF_TOKEN]'],
  [/\b(csk-[A-Za-z0-9_-]{12,})\b/g, '[REDACTED_CEREBRAS_KEY]'],
  [/\b(reap_[A-Za-z0-9_-]{12,})\b/g, '[REDACTED_REAP_TOKEN]'],
  [/\b(AKIA[0-9A-Z]{16})\b/g, '[REDACTED_AWS_KEY]'],
  [/(Bearer\s+)[A-Za-z0-9._-]{16,}/gi, '$1[REDACTED_TOKEN]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
];

/** Inline media (e.g. photos sent by the Chat console) must never reach logs: keep type and size only. */
const DATA_URI_PATTERN = /data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)/gi;

export function redactSecretsInText(input: string): string {
  if (typeof input !== 'string') return '';
  let out = input.replace(
    DATA_URI_PATTERN,
    (_m, type: string, payload: string) =>
      `[data:${type};base64, ~${Math.floor((payload.length * 3) / 4)} bytes omitted]`,
  );
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function redactSecretsInValue<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value === 'string') {
    return redactSecretsInText(value) as unknown as T;
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return value;
  }
  if (seen.has(value as object)) {
    return '[Circular]' as unknown as T;
  }
  seen.add(value as object);
  if (Array.isArray(value)) {
    return value.map((item) => redactSecretsInValue(item, seen)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = redactSecretsInValue(v, seen);
  }
  return out as T;
}

export class AuditLoggerService {
  public readonly logger = pino(
    {
      level: process.env.LOG_LEVEL || 'info',
      base: { service: 'reap-gateway' },
    },
    pino.destination(process.env.REAP_MCP_STDIO === '1' ? 2 : 1),
  );

  public readonly events = new EventEmitter();

  constructor(private store: ICacheyStore) {
    this.events.setMaxListeners(100);
  }

  logSystem(level: 'info' | 'warn' | 'error', msg: string, meta?: Record<string, unknown>): void {
    if (meta) {
      this.logger[level](redactSecretsInValue(meta), redactSecretsInText(msg));
    } else {
      this.logger[level](redactSecretsInText(msg));
    }
  }

  emitDashboardEvent(type: 'log' | 'quota' | 'alerts' | 'sync', payload: unknown): void {
    this.events.emit('dashboard_event', { type, payload, timestamp: new Date().toISOString() });
  }

  async sendWebhookAlert(event: {
    type: 'INVALID_KEY' | 'CIRCUIT_OPEN_PROLONGED';
    providerId: string;
    keyAlias?: string;
    message: string;
  }): Promise<void> {
    try {
      const settings = await this.store.getGatewaySettings();
      const rawUrl = settings?.security.webhookUrl?.trim();
      if (!rawUrl) return;
      validateSafeUpstreamUrl(rawUrl, { allowLoopbackHttp: false, label: 'Webhook URL' });

      await fetch(rawUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          service: 'reap-llm-gateway',
          timestamp: new Date().toISOString(),
          event: {
            type: event.type,
            providerId: event.providerId,
            keyAlias: event.keyAlias,
            message: redactSecretsInText(event.message),
          },
        }),
        signal: AbortSignal.timeout(5000),
      });
    } catch (err) {
      this.logSystem('warn', 'Webhook delivery skipped or failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async recordRequestAudit(entry: AuditLogEntry): Promise<void> {
    const settings = await this.store.getGatewaySettings();
    const redact = settings?.security.redactSecretsInLogs ?? true;
    const maxRetention = settings?.security.logRetentionMax ?? 5000;
    const bodyMode = entry.auditBodyMode ?? settings?.security.auditBodyMode ?? 'redacted';

    let sanitizedEntry: AuditLogEntry = {
      ...entry,
      auditBodyMode: bodyMode,
    };

    const redactAttempts = (attempts: AuditLogEntry['attempts']) =>
      Array.isArray(attempts)
        ? attempts.map((a) => ({
            ...a,
            error: typeof a.error === 'string' ? redactSecretsInText(a.error) : a.error,
          }))
        : attempts;

    if (bodyMode === 'metadata_only') {
      sanitizedEntry = {
        ...sanitizedEntry,
        prompt: null,
        output: null,
        routingReason:
          redact && typeof entry.routingReason === 'string'
            ? redactSecretsInText(entry.routingReason)
            : entry.routingReason,
        attempts: redact ? redactAttempts(entry.attempts) : entry.attempts,
      };
    } else if (bodyMode === 'redacted' || redact) {
      sanitizedEntry = {
        ...sanitizedEntry,
        prompt: redactSecretsInValue(entry.prompt),
        output: typeof entry.output === 'string' ? redactSecretsInText(entry.output) : null,
        routingReason:
          typeof entry.routingReason === 'string'
            ? redactSecretsInText(entry.routingReason)
            : entry.routingReason,
        attempts: redactAttempts(entry.attempts),
      };
    }

    await this.store.appendAuditLog(sanitizedEntry, maxRetention);
    await this.store.incrementDailyMetric('requests', 1);
    if (sanitizedEntry.totalTokens > 0) {
      await this.store.incrementDailyMetric('tokens', sanitizedEntry.totalTokens);
    }
    if (sanitizedEntry.contextSavings && sanitizedEntry.contextSavings.bytesSaved > 0) {
      await Promise.all([
        this.store.incrementDailyMetric(
          'contextBytesSaved',
          sanitizedEntry.contextSavings.bytesSaved,
        ),
        this.store.incrementDailyMetric(
          'contextTokensSaved',
          sanitizedEntry.contextSavings.estimatedTokensSaved,
        ),
      ]);
    }
    if (sanitizedEntry.cacheStatus && sanitizedEntry.cacheStatus !== 'BYPASS') {
      await this.store.incrementDailyMetric('cacheReads', 1);
      if (sanitizedEntry.cacheStatus === 'HIT' || sanitizedEntry.cacheStatus === 'COALESCED') {
        await this.store.incrementDailyMetric('cacheHits', 1);
      }
    }
    const failovers = sanitizedEntry.attempts.filter((a) => !a.success).length;
    if (failovers > 0) {
      await this.store.incrementDailyMetric('failovers', failovers);
    }

    this.logger.info(
      {
        auditId: sanitizedEntry.id,
        agentId: sanitizedEntry.agentId,
        protocol: sanitizedEntry.protocol || 'openai_chat',
        routingProfile: sanitizedEntry.routingProfile || sanitizedEntry.requestedModel,
        providerId: sanitizedEntry.providerId,
        modelId: sanitizedEntry.modelId,
        severity: sanitizedEntry.severity,
        statusCode: sanitizedEntry.statusCode,
        latencyMs: sanitizedEntry.latencyMs,
        ttftMs: sanitizedEntry.ttftMs ?? null,
        hedged: Boolean(sanitizedEntry.hedged),
        cacheStatus: sanitizedEntry.cacheStatus || 'MISS',
        totalTokens: sanitizedEntry.totalTokens,
        attempts: sanitizedEntry.attempts.length,
      },
      'LLM Gateway request completed',
    );

    this.emitDashboardEvent('log', sanitizedEntry);
    this.emitDashboardEvent('quota', { updatedAt: sanitizedEntry.timestamp });
  }
}
