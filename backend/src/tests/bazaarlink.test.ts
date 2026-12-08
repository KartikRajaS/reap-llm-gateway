import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getDefaultGatewaySettings,
  getSeedModels,
  getSeedProviders,
  StoredApiKey,
} from '../config/freeTierCatalog';
import { AuditLoggerService } from '../core/auditLogger.service';
import { CircuitBreakerService } from '../core/circuitBreaker.service';
import { PromptAnalyzerService } from '../core/promptAnalyzer.service';
import { getNextDailyResetEpochMs, QuotaService } from '../core/quota.service';
import { RouterService } from '../core/router.service';
import { ValidatorService } from '../core/validator.service';
import { isStrictlyFreeModel } from '../providers/provider.registry';
import { encryptSecret, maskApiKey } from '../storage/crypto';
import { MemoryCacheyStore } from './memoryStore';

function buildSettings() {
  const settings = getDefaultGatewaySettings({
    gatewayApiKeys: [],
    redactSecretsInLogs: true,
    logRetentionMax: 5000,
    maxFailoverHops: 6,
    hedgingEnabled: false,
    waitOnCooldown: false,
  });
  settings.analyzer.hybridClassifierEnabled = false;
  return settings;
}

describe('BazaarLink Free Provider Integration', () => {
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

  it('seeds bazaarlink provider with free_permanent posture, unknown privacy, and 6 baseline free models', async () => {
    const providers = await store.getProviders();
    const bazaarlink = providers.find((p) => p.id === 'bazaarlink');
    expect(bazaarlink).toBeDefined();
    expect(bazaarlink?.baseUrl).toBe('https://api.bazaarlink.ai/v1');
    expect(bazaarlink?.costTier).toBe('free_permanent');
    expect(bazaarlink?.trainsOnPrompts).toBe('unknown');
    expect(bazaarlink?.quotaScope).toBe('provider_shared');
    expect(bazaarlink?.poolId).toBe('bazaarlink:shared');
    expect(bazaarlink?.resetTimezone).toBe('UTC');
    expect(bazaarlink?.sharedLimits).toEqual({ rpm: 10, rpd: 60, tpm: null, tpd: null });

    const models = (await store.getModels()).filter((m) => m.providerId === 'bazaarlink');
    expect(models.map((m) => m.id)).toEqual(
      expect.arrayContaining([
        'deepseek/deepseek-flash-free',
        'qwen/qwen3.7-flash',
        'nvidia/nemotron-3.5-lightning-free',
        'reflection/beam-contributor',
        'stealth/glyph-cluster',
        'deepseek/deepseek-v4-flash-0731free',
      ]),
    );
    expect(models).toHaveLength(6);
    expect(models.every((m) => m.isFreeVerified)).toBe(true);
  });

  it('excludes paid and non-chat models during BazaarLink catalog sync', async () => {
    const bazaarlink = (await store.getProviders()).find((p) => p.id === 'bazaarlink')!;

    expect(isStrictlyFreeModel(bazaarlink, { id: 'deepseek/deepseek-flash-free' })).toBe(true);
    expect(isStrictlyFreeModel(bazaarlink, { id: 'qwen/qwen3.7-flash' })).toBe(true);
    expect(
      isStrictlyFreeModel(bazaarlink, {
        id: 'vendor/custom-free-tier',
        pricing: { prompt: '0', completion: '0' },
      }),
    ).toBe(true);

    expect(
      isStrictlyFreeModel(bazaarlink, {
        id: 'deepseek/deepseek-v4-pro',
        pricing: { prompt: '0.001', completion: '0.002' },
      }),
    ).toBe(false);
    expect(isStrictlyFreeModel(bazaarlink, { id: 'openai/gpt-5' })).toBe(false);
    expect(isStrictlyFreeModel(bazaarlink, { id: 'openai/whisper-1' })).toBe(false);
  });

  it('enforces shared quota pools and per-key accountTier limits (10/60 vs 20/120)', async () => {
    const bazaarlink = (await store.getProviders()).find((p) => p.id === 'bazaarlink')!;
    const models = (await store.getModels()).filter((m) => m.providerId === 'bazaarlink');
    const modelA = models.find((m) => m.id === 'deepseek/deepseek-flash-free')!;
    const modelB = models.find((m) => m.id === 'qwen/qwen3.7-flash')!;

    const noCreditKey: StoredApiKey = {
      id: 'bl-no-credit',
      providerId: 'bazaarlink',
      alias: 'bl-free-1',
      encryptedKey: encryptSecret('sk-bl-1'),
      maskedPreview: maskApiKey('sk-bl-1'),
      pinnedHost: 'api.bazaarlink.ai',
      status: 'ACTIVE',
      ignored: false,
      maxConcurrent: 2,
      accountTier: 'free_no_credit',
      createdAt: new Date().toISOString(),
    };
    const creditedKey: StoredApiKey = {
      ...noCreditKey,
      id: 'bl-credited',
      alias: 'bl-credit-1',
      accountTier: 'free_with_credit',
    };
    await store.saveApiKeys([noCreditKey, creditedKey]);

    expect(quotaService.effectiveLimits(bazaarlink, modelA, noCreditKey)).toMatchObject({
      rpm: 10,
      rpd: 60,
    });
    expect(quotaService.effectiveLimits(bazaarlink, modelA, creditedKey)).toMatchObject({
      rpm: 20,
      rpd: 120,
    });

    // Both models share the same key-level scope key
    const scopeA = quotaService.buildScopeKey(bazaarlink, modelA.id, noCreditKey.id);
    const scopeB = quotaService.buildScopeKey(bazaarlink, modelB.id, noCreditKey.id);
    expect(scopeA).toBe('bazaarlink:shared:bl-no-credit:shared');
    expect(scopeB).toBe(scopeA);

    await quotaService.reserveRequest(bazaarlink, modelA, noCreditKey.id, 100);
    const resetMs = getNextDailyResetEpochMs('UTC');
    const counters = await store.getQuotaCounters(scopeB, resetMs, resetMs);
    expect(counters.rpmUsed).toBe(1);
    expect(counters.rpdUsed).toBe(1);
  });

  it('fails over transparently between BazaarLink keys on upstream 429', async () => {
    const providers = (await store.getProviders()).map((p) => ({
      ...p,
      enabled: p.id === 'bazaarlink',
    }));
    await store.saveProviders(providers);

    await store.saveApiKeys([
      {
        id: 'bl-k1',
        providerId: 'bazaarlink',
        alias: 'bl-primary',
        encryptedKey: encryptSecret('sk-bl-primary'),
        maskedPreview: maskApiKey('sk-bl-primary'),
        pinnedHost: 'api.bazaarlink.ai',
        status: 'ACTIVE',
        ignored: false,
        maxConcurrent: 2,
        accountTier: 'free_no_credit',
        createdAt: new Date().toISOString(),
      },
      {
        id: 'bl-k2',
        providerId: 'bazaarlink',
        alias: 'bl-backup',
        encryptedKey: encryptSecret('sk-bl-backup'),
        maskedPreview: maskApiKey('sk-bl-backup'),
        pinnedHost: 'api.bazaarlink.ai',
        status: 'ACTIVE',
        ignored: false,
        maxConcurrent: 2,
        accountTier: 'free_with_credit',
        createdAt: new Date().toISOString(),
      },
    ]);

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'Rate limit exceeded' } }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '10' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'chatcmpl-bl-ok',
            model: 'deepseek/deepseek-flash-free',
            choices: [{ index: 0, message: { role: 'assistant', content: 'Hello from BazaarLink' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );

    const result = await router.routeChatCompletion({
      request: {
        model: 'bazaarlink/deepseek/deepseek-flash-free',
        messages: [{ role: 'user', content: 'Hello!' }],
        stream: false,
      },
    });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.provider.id).toBe('bazaarlink');
      expect(result.attempts).toHaveLength(2);
      expect(result.keyAlias).toBe('bl-backup');
    }
  });
});
