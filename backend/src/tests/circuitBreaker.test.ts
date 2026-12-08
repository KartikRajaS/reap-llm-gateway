import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getDefaultGatewaySettings,
  getSeedModels,
  getSeedProviders,
} from '../config/freeTierCatalog';
import { AuditLoggerService } from '../core/auditLogger.service';
import { CircuitBreakerService } from '../core/circuitBreaker.service';
import { PromptAnalyzerService } from '../core/promptAnalyzer.service';
import { QuotaService } from '../core/quota.service';
import { RouterService } from '../core/router.service';
import { ValidatorService } from '../core/validator.service';
import { encryptSecret, maskApiKey } from '../storage/crypto';
import { MemoryCacheyStore } from './memoryStore';

describe('CircuitBreakerService (RouteHealthService) - Three-State Half-Open & Lease Fencing (US2)', () => {
  let store: MemoryCacheyStore;
  let circuitBreaker: CircuitBreakerService;
  let router: RouterService;

  beforeEach(async () => {
    store = new MemoryCacheyStore();
    await store.saveProviders(getSeedProviders({}));
    await store.saveModels(getSeedModels());
    const settings = getDefaultGatewaySettings({
      gatewayApiKeys: [],
      redactSecretsInLogs: true,
      logRetentionMax: 5000,
      maxFailoverHops: 6,
      hedgingEnabled: false,
      waitOnCooldown: false,
    });
    settings.analyzer.hybridClassifierEnabled = false;
    await store.saveGatewaySettings(settings);

    const auditLogger = new AuditLoggerService(store);
    const validator = new ValidatorService(store, auditLogger);
    const quotaService = new QuotaService(store);
    circuitBreaker = new CircuitBreakerService(store, validator, auditLogger);
    const analyzer = new PromptAnalyzerService(store, quotaService, circuitBreaker);
    router = new RouterService(store, analyzer, quotaService, circuitBreaker);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('allows strictly 1 HALF_OPEN probe among 10+ simultaneous calls and rejects stale leaseGeneration updates', async () => {
    const scopeKey = 'model:groq:openai/gpt-oss-120b';
    const expiredMs = Date.now() - 1000;
    await store.saveRouteHealth({
      key: scopeKey,
      state: 'OPEN',
      leaseGeneration: 1,
      failureClass: 'rate_limit',
      consecutiveFailures: 1,
      ewmaLatencyMs: 250,
      ewmaTtftMs: 120,
      successes: 4,
      failures: 1,
      expiresAtEpochMs: expiredMs,
      halfOpenLeaseExpiresAt: null,
    });

    const permits = await Promise.all(
      Array.from({ length: 12 }, () => circuitBreaker.acquirePermit('groq', 'openai/gpt-oss-120b', 'k1')),
    );
    const probes = permits.filter((p) => p.permit === 'PROBE');
    const blocked = permits.filter((p) => p.permit === 'BLOCKED');

    expect(probes).toHaveLength(1);
    expect(blocked).toHaveLength(11);
    expect(probes[0].leaseGeneration).toBe(2);

    // Stale async completion from leaseGeneration 1 MUST NOT alter active state
    await circuitBreaker.recordSuccess('groq', 'openai/gpt-oss-120b', 'k1', {
      latencyMs: 100,
      ttftMs: 50,
      leaseGeneration: 1,
    });
    const stillHalfOpen = await store.getRouteHealth(scopeKey);
    expect(stillHalfOpen?.state).toBe('HALF_OPEN');

    // Valid completion from active leaseGeneration 2 closes the breaker and updates EWMA
    await circuitBreaker.recordSuccess('groq', 'openai/gpt-oss-120b', 'k1', {
      latencyMs: 350,
      ttftMs: 200,
      leaseGeneration: 2,
    });
    const closed = await store.getRouteHealth(scopeKey);
    expect(closed?.state).toBe('CLOSED');
    expect(closed?.ewmaLatencyMs).toBeCloseTo(0.7 * 250 + 0.3 * 350, 1);
    expect(closed?.ewmaTtftMs).toBeCloseTo(0.7 * 120 + 0.3 * 200, 1);
  });

  it('classifies 402 QUOTA_EXHAUSTED and 410 RETIRED_MODEL and applies 30s -> 2m -> 5m -> 15m -> 30m backoff', async () => {
    const providers = (await store.getProviders())!;
    const groq = providers.find((p) => p.id === 'groq')!;

    await store.saveApiKeys([
      {
        id: 'groq-k1',
        providerId: 'groq',
        alias: 'groq-k1',
        encryptedKey: encryptSecret('gsk_123'),
        maskedPreview: maskApiKey('gsk_123'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
    ]);

    const a402 = await circuitBreaker.handleFailure({
      provider: groq,
      modelId: 'openai/gpt-oss-120b',
      keyId: 'groq-k1',
      statusCode: 402,
      error: 'Credits exhausted',
      rateLimits: {},
    });
    expect(a402).toBe('KEY_QUOTA_EXHAUSTED');
    const updatedKeys = await store.getApiKeys();
    expect(updatedKeys.find((k) => k.id === 'groq-k1')?.status).toBe('QUOTA_EXHAUSTED');

    const a410 = await circuitBreaker.handleFailure({
      provider: groq,
      modelId: 'qwen/qwen3.8-27b',
      keyId: 'groq-k1',
      statusCode: 410,
      error: 'Model retired',
      rateLimits: {},
    });
    expect(a410).toBe('RETIRED_MODEL');

    const backoffs: string[] = [];
    for (let i = 0; i < 5; i++) {
      backoffs.push(
        await circuitBreaker.handleFailure({
          provider: groq,
          modelId: 'openai/gpt-oss-20b',
          keyId: 'groq-k1',
          statusCode: 503,
          error: 'Service unavailable',
          rateLimits: {},
        }),
      );
    }
    expect(backoffs).toEqual([
      'BACKOFF_30S',
      'BACKOFF_2M',
      'BACKOFF_5M',
      'BACKOFF_15M',
      'BACKOFF_30M',
    ]);
  });

  it('never retries a 404 quarantined model on subsequent router calls', async () => {
    await store.saveApiKeys([
      {
        id: 'groq-1',
        providerId: 'groq',
        alias: 'groq-primary',
        encryptedKey: encryptSecret('gsk_123456'),
        maskedPreview: maskApiKey('gsk_123456'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
    ]);

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('model not found', { status: 404 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: 'ok 1' } }] }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ choices: [{ message: { content: 'ok 2' } }] }), {
          status: 200,
        }),
      );

    const prompt = {
      model: 'auto',
      messages: [
        {
          role: 'user' as const,
          content: 'Perform a critical security audit and distributed architecture design.',
        },
      ],
    };

    const res1 = await router.routeChatCompletion({ request: prompt });
    expect(res1.ok).toBe(true);
    const res2 = await router.routeChatCompletion({ request: prompt });
    expect(res2.ok).toBe(true);
    if (res2.ok) expect(res2.attempts).toHaveLength(1);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });
});
