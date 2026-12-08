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
import { StreamOrchestrator } from '../core/stream.service';
import { ValidatorService } from '../core/validator.service';
import { encryptSecret, maskApiKey } from '../storage/crypto';
import { MemoryCacheyStore } from './memoryStore';

describe('StreamOrchestrator & Adaptive Hedging (US1)', () => {
  let store: MemoryCacheyStore;
  let router: RouterService;
  let quotaService: QuotaService;

  beforeEach(async () => {
    store = new MemoryCacheyStore();
    const providers = getSeedProviders({});
    for (const p of providers) {
      p.enabled = ['google_gemini', 'groq', 'nvidia_nim'].includes(p.id);
    }
    await store.saveProviders(providers);
    await store.saveModels(getSeedModels());
    const settings = getDefaultGatewaySettings({
      gatewayApiKeys: [],
      redactSecretsInLogs: true,
      logRetentionMax: 5000,
      maxFailoverHops: 8,
      firstTokenTimeoutMs: 120,
      hedgingEnabled: true,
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

    await store.saveApiKeys([
      {
        id: 'gem-1',
        providerId: 'google_gemini',
        alias: 'gem-1',
        encryptedKey: encryptSecret('AIza_stream_1'),
        maskedPreview: maskApiKey('AIza_stream_1'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'groq-1',
        providerId: 'groq',
        alias: 'groq-1',
        encryptedKey: encryptSecret('gsk_stream_1'),
        maskedPreview: maskApiKey('gsk_stream_1'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'nim-1',
        providerId: 'nvidia_nim',
        alias: 'nim-1',
        encryptedKey: encryptSecret('nvapi_stream_1'),
        maskedPreview: maskApiKey('nvapi_stream_1'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
    ]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('intercepts HTTP 200 inline SSE error chunks and empty streams before commit and fails over cleanly', async () => {
    const orchestrator = new StreamOrchestrator();
    const inlineErrorStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(
          new TextEncoder().encode(
            'data: {"error":{"message":"Rate limit hit mid-SSE","code":429}}\n\n',
          ),
        );
        c.close();
      },
    });
    const probe = await orchestrator.awaitFirstMeaningfulEvent(inlineErrorStream, {
      firstTokenTimeoutMs: 500,
    });
    expect(probe.ok).toBe(false);
    if (!probe.ok) {
      expect(probe.statusCode).toBe(429);
    }

    const emptyAfterPing = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(': keepalive\n\ndata: {"choices":[{"delta":{}}]}\n\ndata: [DONE]\n\n'));
        c.close();
      },
    });
    const healthyStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(
          new TextEncoder().encode(
            'data: {"choices":[{"delta":{"content":"First meaningful token"}}]}\n\ndata: [DONE]\n\n',
          ),
        );
        c.close();
      },
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('generativelanguage.googleapis.com')) {
        return new Response(emptyAfterPing, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      return new Response(healthyStream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });

    const res = await router.routeChatCompletion({
      request: {
        model: 'auto',
        stream: true,
        messages: [
          {
            role: 'user',
            content: 'Design a distributed security audit and architecture plan.',
          },
        ],
      },
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.provider.id).not.toBe('google_gemini');
    expect(res.attempts[0].success).toBe(false);
    expect(res.attempts.at(-1)?.success).toBe(true);
    expect(res.upstream.isStream).toBe(true);
    const reader = res.upstream.stream!.getReader();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toContain('First meaningful token');
  });

  it('interleaves candidates breadth-first across providers before retrying second models', async () => {
    const calledUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      calledUrls.push(url);
      if (calledUrls.length < 3) {
        return new Response('rate limit', { status: 429, headers: { 'retry-after': '10' } });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        { status: 200 },
      );
    });

    const res = await router.routeChatCompletion({
      request: {
        model: 'auto',
        messages: [
          {
            role: 'user',
            content: 'Design a critical security audit and architecture plan.',
          },
        ],
      },
    });

    expect(res.ok).toBe(true);
    expect(calledUrls).toHaveLength(3);
    const providersVisited = calledUrls.map((u) =>
      u.includes('generativelanguage') ? 'google_gemini' : u.includes('groq.com') ? 'groq' : 'nvidia_nim',
    );
    expect(new Set(providersVisited).size).toBe(3);
  });

  it('hedges stalled primary requests to a healthy secondary provider and refunds loser quota', async () => {
    const providers = (await store.getProviders())!;
    const gemProv = providers.find((p) => p.id === 'google_gemini')!;
    // Seed ultra-low EWMA latency so adaptive hedge fires in ~25ms during test (floor overridden or via settings)
    await store.saveRouteHealth({
      key: 'model:google_gemini:gemini-3.8-flash',
      state: 'CLOSED',
      leaseGeneration: 0,
      consecutiveFailures: 0,
      ewmaLatencyMs: 25,
      ewmaTtftMs: 25,
      successes: 3,
      failures: 0,
      expiresAtEpochMs: Date.now() + 86400000,
      halfOpenLeaseExpiresAt: null,
    });
    const settings = (await store.getGatewaySettings())!;
    settings.routing.firstTokenTimeoutMs = 2000;
    settings.routing.upstreamTimeoutMs = 2000;
    await store.saveGatewaySettings(settings);

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = String(input);
      if (url.includes('generativelanguage.googleapis.com')) {
        // Stall until aborted
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('Aborted due to hedge')), {
            once: true,
          });
        });
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'Hedge winner' } }],
            usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
          }),
          { status: 200 },
        ),
      );
    });

    const res = await router.routeChatCompletion({
      request: {
        model: 'auto',
        messages: [
          {
            role: 'user',
            content: 'Design a distributed architecture and security audit for database failover.',
          },
        ],
      },
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.hedged).toBe(true);
    expect(res.provider.id).not.toBe('google_gemini');

    // Verify stalled primary loser quota was refunded
    const resetMs = getNextDailyResetEpochMs(gemProv.resetTimezone);
    const gemCounters = await store.getQuotaCounters(
      quotaService.buildScopeKey(gemProv, 'gemini-3.8-flash', 'gem-1'),
      resetMs,
      resetMs,
    );
    expect(gemCounters.rpdUsed).toBe(0);
    expect(gemCounters.rpmUsed).toBe(0);
  });
});
