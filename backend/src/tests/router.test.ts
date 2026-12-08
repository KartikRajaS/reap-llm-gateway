import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getDefaultGatewaySettings,
  getSeedModels,
  getSeedProviders,
} from '../config/freeTierCatalog';
import { AuditLoggerService } from '../core/auditLogger.service';
import { CircuitBreakerService } from '../core/circuitBreaker.service';
import { PromptAnalyzerService } from '../core/promptAnalyzer.service';
import { getNextDailyResetEpochMs, QuotaService } from '../core/quota.service';
import { RouterService } from '../core/router.service';
import { ValidatorService } from '../core/validator.service';
import { encryptSecret, maskApiKey } from '../storage/crypto';
import { MemoryCacheyStore } from './memoryStore';

describe('RouterService - Breadth-First Failover, Cooldown Waiting & Refunds (US1)', () => {
  let store: MemoryCacheyStore;
  let router: RouterService;
  let quotaService: QuotaService;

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
    quotaService = new QuotaService(store);
    const circuitBreaker = new CircuitBreakerService(store, validator, auditLogger);
    const analyzer = new PromptAnalyzerService(store, quotaService, circuitBreaker);
    router = new RouterService(store, analyzer, quotaService, circuitBreaker);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('roams breadth-first across providers on 429, 404, 401, and 503 while refunding failed quotas', async () => {
    await store.saveApiKeys([
      {
        id: 'gem-1',
        providerId: 'google_gemini',
        alias: 'gem-key-1',
        encryptedKey: encryptSecret('AIza_test_key_1'),
        maskedPreview: maskApiKey('AIza_test_key_1'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'groq-1',
        providerId: 'groq',
        alias: 'groq-key-1',
        encryptedKey: encryptSecret('gsk_test_key_1'),
        maskedPreview: maskApiKey('gsk_test_key_1'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'nim-1',
        providerId: 'nvidia_nim',
        alias: 'nim-key-1',
        encryptedKey: encryptSecret('nvapi_test_key_1'),
        maskedPreview: maskApiKey('nvapi_test_key_1'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
    ]);

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      // Hop 1 (breadth-first): google_gemini -> 429 rate limited
      .mockResolvedValueOnce(
        new Response('rate limit exceeded', { status: 429, headers: { 'retry-after': '45' } }),
      )
      // Hop 2 (breadth-first): groq -> 401 unauthorized (marks groq-1 INVALID)
      .mockResolvedValueOnce(new Response('invalid api key', { status: 401 }))
      // Hop 3 (breadth-first): nvidia_nim -> 404 model not found (non-hop-burning)
      .mockResolvedValueOnce(new Response('model not found', { status: 404 }))
      // Hop 4: google_gemini second model -> 503 service unavailable
      .mockResolvedValueOnce(new Response('upstream overloaded', { status: 503 }))
      // Hop 5: nvidia_nim second model -> 200 OK!
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'chatcmpl-123',
            choices: [{ message: { role: 'assistant', content: 'Breadth-first plan ready.' } }],
            usage: { prompt_tokens: 40, completion_tokens: 15, total_tokens: 55 },
          }),
          { status: 200 },
        ),
      );

    const res = await router.routeChatCompletion({
      request: {
        model: 'auto',
        messages: [
          {
            role: 'user',
            content:
              'Design a distributed system architecture and security audit for zero downtime database migration.',
          },
        ],
      },
    });

    expect(fetchSpy).toHaveBeenCalledTimes(5);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.provider.id).toBe('nvidia_nim');
    expect(res.attempts).toHaveLength(5);
    expect(res.attempts[0].providerId).toBe('google_gemini');
    expect(res.attempts[1].providerId).toBe('groq');
    expect(res.attempts[2].providerId).toBe('nvidia_nim');
    expect(res.attempts[4].success).toBe(true);

    // groq-1 marked INVALID & failed google_gemini quota refunded cleanly to 0
    const storedKeys = await store.getApiKeys();
    expect(storedKeys.find((k) => k.id === 'groq-1')?.status).toBe('INVALID');

    const providers = (await store.getProviders())!;
    const gemProv = providers.find((p) => p.id === 'google_gemini')!;
    const resetMs = getNextDailyResetEpochMs(gemProv.resetTimezone);
    const counters = await store.getQuotaCounters(
      quotaService.buildScopeKey(gemProv, 'gemini-3.8-flash', 'gem-1'),
      resetMs,
      resetMs,
    );
    expect(counters.rpdUsed).toBe(0);
  });

  it('caps consecutive 404/410 non-hop-burning skips by maxRetiredSkips', async () => {
    const settings = (await store.getGatewaySettings())!;
    settings.routing.maxRetiredSkips = 2;
    settings.routing.maxFailoverHops = 10;
    await store.saveGatewaySettings(settings);

    await store.saveApiKeys([
      {
        id: 'gem-1',
        providerId: 'google_gemini',
        alias: 'gem-key-1',
        encryptedKey: encryptSecret('AIza_retire_test'),
        maskedPreview: maskApiKey('AIza_retire_test'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
    ]);

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('model retired', { status: 410 }));

    const res = await router.routeChatCompletion({
      request: {
        model: 'auto',
        messages: [
          {
            role: 'user',
            content: 'Design a distributed architecture and security audit for database sharding.',
          },
        ],
      },
    });

    expect(res.ok).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    if (!res.ok) {
      expect(res.providerErrors?.length).toBeGreaterThan(0);
    }
  });

  it('waits up to maxCooldownWaitMs when waitOnCooldown is enabled and recovers cleanly', async () => {
    const providers = (await store.getProviders())!;
    for (const p of providers) {
      p.enabled = p.id === 'groq';
    }
    await store.saveProviders(providers);

    const settings = (await store.getGatewaySettings())!;
    settings.routing.waitOnCooldown = true;
    settings.routing.maxCooldownWaitMs = 500;
    await store.saveGatewaySettings(settings);

    await store.saveApiKeys([
      {
        id: 'groq-1',
        providerId: 'groq',
        alias: 'groq-wait-1',
        encryptedKey: encryptSecret('gsk_wait_1'),
        maskedPreview: maskApiKey('gsk_wait_1'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
    ]);

    const expSoon = Date.now() + 50;
    for (const m of ['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b']) {
      await store.setQuarantine(
        {
          key: `keymodel:groq:groq-1:${m}`,
          providerId: 'groq',
          modelId: m,
          keyId: 'groq-1',
          status: 'COOLDOWN',
          reason: 'RATE_LIMIT_429: short wait',
          statusCode: 429,
          failureCount: 1,
          createdAt: new Date().toISOString(),
          expiresAt: new Date(expSoon).toISOString(),
          expiresAtEpochMs: expSoon,
        },
        1,
      );
    }

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'Recovered after short wait' } }],
        }),
        { status: 200 },
      ),
    );

    const res = await router.routeChatCompletion({
      request: {
        model: 'auto',
        messages: [
          { role: 'user', content: 'Design a distributed architecture and security audit.' },
        ],
      },
    });
    expect(res.ok).toBe(true);
  });

  it('transparently fails over streaming requests before committing SSE headers', async () => {
    await store.saveApiKeys([
      {
        id: 'groq-1',
        providerId: 'groq',
        alias: 'groq-key-1',
        encryptedKey: encryptSecret('gsk_stream_1'),
        maskedPreview: maskApiKey('gsk_stream_1'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'gemini-stream-1',
        providerId: 'google_gemini',
        alias: 'gemini-key-1',
        encryptedKey: encryptSecret('AIza_stream_1'),
        maskedPreview: maskApiKey('AIza_stream_1'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
    ]);

    const streamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        controller.enqueue(
          enc.encode('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\ndata: [DONE]\n\n'),
        );
        controller.close();
      },
    });

    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
      .mockResolvedValueOnce(
        new Response(streamBody, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
      );

    const res = await router.routeChatCompletion({
      request: {
        model: 'auto',
        stream: true,
        messages: [
          {
            role: 'user',
            content:
              'Design a distributed security audit and architecture plan for our API gateway.',
          },
        ],
      },
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.upstream.isStream).toBe(true);
    expect(res.upstream.stream).toBeDefined();
    expect(res.provider.id).toBe('groq');
    expect(res.attempts).toHaveLength(2);
    expect(res.attempts[0].providerId).toBe('google_gemini');
    expect(res.attempts[0].statusCode).toBe(429);
    expect(res.attempts[1].success).toBe(true);
  });
});
