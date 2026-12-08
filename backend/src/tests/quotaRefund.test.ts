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

function buildSettings() {
  const settings = getDefaultGatewaySettings({
    gatewayApiKeys: [],
    redactSecretsInLogs: true,
    logRetentionMax: 5000,
    maxFailoverHops: 12,
    hedgingEnabled: false,
    waitOnCooldown: false,
  });
  settings.analyzer.hybridClassifierEnabled = false;
  return settings;
}

describe('QuotaService & RouterService - Zero Quota Leakage & Shared Pool Accounting (US1)', () => {
  let store: MemoryCacheyStore;
  let quotaService: QuotaService;
  let router: RouterService;

  beforeEach(async () => {
    store = new MemoryCacheyStore();
    await store.saveProviders(getSeedProviders({}));
    await store.saveModels(getSeedModels());
    await store.saveGatewaySettings(buildSettings());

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

  it('refunds quota to net 0 across 401, 402, 403, 404, 410, 400, 503, and empty 200 stream failures', async () => {
    const providers = (await store.getProviders())!;
    for (const p of providers) {
      if (['google_gemini', 'groq', 'nvidia_nim'].includes(p.id)) {
        p.enabled = true;
      } else {
        p.enabled = false;
      }
    }
    await store.saveProviders(providers);

    await store.saveApiKeys([
      {
        id: 'gem-1',
        providerId: 'google_gemini',
        alias: 'gem-1',
        encryptedKey: encryptSecret('AIza_gem_1'),
        maskedPreview: maskApiKey('AIza_gem_1'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'nim-1',
        providerId: 'nvidia_nim',
        alias: 'nim-1',
        encryptedKey: encryptSecret('nvapi_nim_1'),
        maskedPreview: maskApiKey('nvapi_nim_1'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'groq-1',
        providerId: 'groq',
        alias: 'groq-1',
        encryptedKey: encryptSecret('gsk_groq_1'),
        maskedPreview: maskApiKey('gsk_groq_1'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
    ]);

    const statusCodes = [401, 402, 403, 404, 410, 400, 503];
    for (const code of statusCodes) {
      const localStore = new MemoryCacheyStore();
      await localStore.saveProviders(providers);
      await localStore.saveModels(getSeedModels());
      await localStore.saveGatewaySettings(buildSettings());
      await localStore.saveApiKeys([
        {
          id: 'gem-1',
          providerId: 'google_gemini',
          alias: 'gem-1',
          encryptedKey: encryptSecret('AIza_gem_1'),
          maskedPreview: maskApiKey('AIza_gem_1'),
          status: 'ACTIVE',
          ignored: false,
          createdAt: new Date().toISOString(),
        },
        {
          id: 'groq-1',
          providerId: 'groq',
          alias: 'groq-1',
          encryptedKey: encryptSecret('gsk_groq_1'),
          maskedPreview: maskApiKey('gsk_groq_1'),
          status: 'ACTIVE',
          ignored: false,
          createdAt: new Date().toISOString(),
        },
      ]);

      const localAudit = new AuditLoggerService(localStore);
      const localVal = new ValidatorService(localStore, localAudit);
      const localQuota = new QuotaService(localStore);
      const localCb = new CircuitBreakerService(localStore, localVal, localAudit);
      const localAnalyzer = new PromptAnalyzerService(localStore, localQuota, localCb);
      const localRouter = new RouterService(localStore, localAnalyzer, localQuota, localCb);

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes('generativelanguage.googleapis.com')) {
          return new Response(JSON.stringify({ error: { message: `err ${code}`, code } }), {
            status: code,
          });
        }
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'recovered ok' } }],
            usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
          }),
          { status: 200 },
        );
      });

      const res = await localRouter.routeChatCompletion({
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

      expect(res.ok).toBe(true);
      const gemProv = providers.find((p) => p.id === 'google_gemini')!;
      const resetMs = getNextDailyResetEpochMs(gemProv.resetTimezone);
      const scopeKey = localQuota.buildScopeKey(gemProv, 'gemini-3.8-flash', 'gem-1');
      const counters = await localStore.getQuotaCounters(scopeKey, resetMs, resetMs);

      expect(counters.rpmUsed, `code ${code} leaked rpm`).toBe(0);
      expect(counters.rpdUsed, `code ${code} leaked rpd`).toBe(0);
      expect(counters.tpmUsed, `code ${code} leaked tpm`).toBe(0);
      expect(counters.tpdUsed, `code ${code} leaked tpd`).toBe(0);
      vi.restoreAllMocks();
    }

    // Empty 200 stream refund check
    const emptyStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
        c.close();
      },
    });
    const okStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n'));
        c.close();
      },
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('generativelanguage.googleapis.com')) {
        return new Response(emptyStream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (url.includes('integrate.api.nvidia.com')) {
        return new Response(okStream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response('ok', { status: 200 });
    });

    const streamRes = await router.routeChatCompletion({
      request: {
        model: 'auto',
        stream: true,
        messages: [
          {
            role: 'user',
            content: 'Design a critical security audit and zero downtime migration architecture.',
          },
        ],
      },
    });
    expect(streamRes.ok).toBe(true);
    const gemProv = providers.find((p) => p.id === 'google_gemini')!;
    const resetMs = getNextDailyResetEpochMs(gemProv.resetTimezone);
    const gemCounters = await store.getQuotaCounters(
      quotaService.buildScopeKey(gemProv, 'gemini-3.8-flash', 'gem-1'),
      resetMs,
      resetMs,
    );
    expect(gemCounters.rpdUsed).toBe(0);
    expect(gemCounters.rpmUsed).toBe(0);
  });

  it('deduplicates shared provider pool quotas via canonical poolId across multiple models', async () => {
    const providers = (await store.getProviders())!;
    const openrouter = providers.find((p) => p.id === 'openrouter')!;
    openrouter.poolId = 'openrouter:shared';

    const scopeA = quotaService.buildScopeKey(openrouter, 'model-a:free', 'or-1');
    const scopeB = quotaService.buildScopeKey(openrouter, 'model-b:free', 'or-1');
    expect(scopeA).toBe('openrouter:shared:or-1:shared');
    expect(scopeB).toBe(scopeA);

    const modelA = {
      id: 'model-a:free',
      providerId: 'openrouter' as const,
      displayName: 'Model A',
      weight: 5,
      tier: 'MEDIUM' as const,
      isClassifier: false,
      enabled: true,
      limits: { rpm: 20, rpd: 50, tpm: null, tpd: null },
      isFreeVerified: true,
    };
    const modelB = { ...modelA, id: 'model-b:free', displayName: 'Model B' };

    await quotaService.reserveRequest(openrouter, modelA, 'or-1', 100);
    const resetMs = getNextDailyResetEpochMs(openrouter.resetTimezone);
    const countersAfterA = await store.getQuotaCounters(scopeB, resetMs, resetMs);
    expect(countersAfterA.rpdUsed).toBe(1);

    await quotaService.refundRequest(openrouter, modelB, 'or-1', 100);
    const countersAfterRefund = await store.getQuotaCounters(scopeA, resetMs, resetMs);
    expect(countersAfterRefund.rpdUsed).toBe(0);
  });
});
