import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CatalogModelConfig,
  getDefaultGatewaySettings,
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

function makeKey(id: string, providerId: string, host: string) {
  return {
    id,
    providerId,
    alias: `${providerId}-${id}`,
    encryptedKey: encryptSecret(`sk-${providerId}-${id}`),
    maskedPreview: maskApiKey(`sk-${providerId}-${id}`),
    pinnedHost: host,
    status: 'ACTIVE' as const,
    ignored: false,
    maxConcurrent: 2,
    createdAt: new Date().toISOString(),
  };
}

function makeModel(
  providerId: string,
  id: string,
  weight = 8,
  tier: CatalogModelConfig['tier'] = 'HIGH',
): CatalogModelConfig {
  return {
    id,
    providerId,
    displayName: `${providerId}/${id}`,
    weight,
    tier,
    isClassifier: false,
    enabled: true,
    codingOptimized: true,
    contextWindow: 131072,
    capabilities: { tools: true, jsonMode: true },
    limits: { rpm: 30, rpd: 500, tpm: null, tpd: null },
    isFreeVerified: true,
  };
}

describe('Provider/Model Rotation, 429 Failover & openrouter/free Fallback', () => {
  let store: MemoryCacheyStore;
  let quotaService: QuotaService;
  let circuitBreaker: CircuitBreakerService;
  let router: RouterService;

  beforeEach(async () => {
    store = new MemoryCacheyStore();
    const providers = getSeedProviders({}).map((p) => ({
      ...p,
      enabled: ['groq', 'nvidia_nim', 'google_gemini', 'openrouter', 'zai_glm'].includes(p.id),
    }));
    await store.saveProviders(providers);
    await store.saveModels([
      makeModel('groq', 'groq-m1', 9),
      makeModel('groq', 'groq-m2', 8),
      makeModel('nvidia_nim', 'nim-m1', 9),
      makeModel('nvidia_nim', 'nim-m2', 8),
      makeModel('google_gemini', 'gemini-m1', 9),
      makeModel('google_gemini', 'gemini-m2', 8),
      makeModel('zai_glm', 'glm-4.5-flash', 8),
      {
        ...makeModel('openrouter', 'openrouter/free', 5, 'MEDIUM'),
        codingOptimized: false,
        limits: { rpm: 20, rpd: null, tpm: null, tpd: null },
      },
    ]);
    await store.saveApiKeys([
      makeKey('k-groq', 'groq', 'api.groq.com'),
      makeKey('k-nim', 'nvidia_nim', 'integrate.api.nvidia.com'),
      makeKey('k-gem', 'google_gemini', 'generativelanguage.googleapis.com'),
      makeKey('k-zai', 'zai_glm', 'api.z.ai'),
      makeKey('k-or', 'openrouter', 'openrouter.ai'),
    ]);

    const settings = getDefaultGatewaySettings({
      gatewayApiKeys: [],
      redactSecretsInLogs: true,
      logRetentionMax: 5000,
      maxFailoverHops: 12,
      hedgingEnabled: false,
      waitOnCooldown: false,
    });
    settings.analyzer.hybridClassifierEnabled = false;
    await store.saveGatewaySettings(settings);

    const auditLogger = new AuditLoggerService(store);
    const validator = new ValidatorService(store, auditLogger);
    quotaService = new QuotaService(store);
    circuitBreaker = new CircuitBreakerService(store, validator, auditLogger);
    const analyzer = new PromptAnalyzerService(store, quotaService, circuitBreaker);
    router = new RouterService(store, analyzer, quotaService, circuitBreaker);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rotates primary providers and models across auto:coding requests while preserving openrouter/free for fallback', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-rot',
          choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const chosenProviders: string[] = [];
    const chosenModels: string[] = [];

    for (let i = 0; i < 6; i++) {
      const res = await router.routeChatCompletion({
        request: {
          model: 'auto:coding',
          messages: [{ role: 'user', content: `Request ${i}` }],
        },
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        chosenProviders.push(res.provider.id);
        chosenModels.push(res.model.id);
      }
    }

    // Should rotate across multiple primary providers and never burn openrouter/free while primaries are healthy
    expect(new Set(chosenProviders).size).toBeGreaterThanOrEqual(3);
    expect(chosenModels).not.toContain('openrouter/free');
    expect(new Set(chosenModels).size).toBeGreaterThanOrEqual(3);
  });

  it('rotates immediately across providers on 429 and falls back to openrouter/free when all primaries fail', async () => {
    const calledTargets: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      calledTargets.push(`${url}::${body.model}`);

      if (url.includes('openrouter.ai')) {
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-or-fallback',
            choices: [{ message: { role: 'assistant', content: 'fallback ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ error: { message: 'rate limit' } }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '30' },
      });
    });

    const res = await router.routeChatCompletion({
      request: {
        model: 'auto:coding',
        messages: [{ role: 'user', content: 'Keep routing on 429' }],
      },
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.provider.id).toBe('openrouter');
      expect(res.model.id).toBe('openrouter/free');
    }

    // Verify round 1 hit all 4 distinct primary providers BEFORE retrying a 2nd model on any 429'd provider or falling back to openrouter/free
    const firstFourProviders = calledTargets
      .slice(0, 4)
      .map((t) => new URL(t.split('::')[0]).hostname);
    expect(new Set(firstFourProviders).size).toBe(4);
    expect(firstFourProviders.every((h) => !h.includes('openrouter.ai'))).toBe(true);
  });

  it('removes 410/404/paid models immediately from memory and excludes quarantined models from active listings', async () => {
    const nimProv = (await store.getProviders()).find((p) => p.id === 'nvidia_nim')!;

    await circuitBreaker.handleFailure({
      provider: nimProv,
      modelId: 'nim-m1',
      keyId: 'k-nim',
      statusCode: 410,
      error: 'model reached end of life',
      rateLimits: {},
    });

    const modelsAfter410 = await store.getModels();
    expect(modelsAfter410.find((m) => m.id === 'nim-m1')).toBeUndefined();

    const gemProv = (await store.getProviders()).find((p) => p.id === 'google_gemini')!;
    await circuitBreaker.handleFailure({
      provider: gemProv,
      modelId: 'gemini-m1',
      keyId: 'k-gem',
      statusCode: 404,
      error: 'model not found',
      rateLimits: {},
    });
    expect((await store.getModels()).find((m) => m.id === 'gemini-m1')).toBeUndefined();
    expect(await circuitBreaker.isBlocked('google_gemini', 'gemini-m1', 'k-gem')).not.toBeNull();

    await circuitBreaker.clearDaily404Quarantines();
    expect(await circuitBreaker.isBlocked('google_gemini', 'gemini-m1', 'k-gem')).toBeNull();
    expect(await circuitBreaker.isBlocked('nvidia_nim', 'nim-m1', 'k-nim')).not.toBeNull();

    const matrix = await quotaService.getQuotaMatrix();
    expect(matrix.some((q) => q.status === 'QUARANTINED')).toBe(false);
    expect(matrix.some((q) => q.modelId === 'nim-m1' || q.modelId === 'gemini-m1')).toBe(false);
  });

  it('isolates OpenRouter per-model 429s and honors 1400 RPD per-key overrides', async () => {
    const orProv = (await store.getProviders()).find((p) => p.id === 'openrouter')!;
    const kartikKey = {
      ...makeKey('k-kartik', 'openrouter', 'openrouter.ai'),
      alias: 'kartik',
      rpdLimitOverride: 1400,
    };
    await store.saveApiKeys([kartikKey]);

    const orModel = makeModel('openrouter', 'google/gemma-4-26b-a4b-it:free', 8);
    const orModel2 = makeModel('openrouter', 'nvidia/nemotron-3.5-super-vl:free', 8);
    expect(quotaService.effectiveLimits(orProv, orModel, kartikKey).rpd).toBe(1400);

    // Per-model upstream 429 on one OpenRouter model must NOT block other OpenRouter models on kartik
    await circuitBreaker.handleFailure({
      provider: orProv,
      modelId: orModel.id,
      keyId: kartikKey.id,
      statusCode: 429,
      error: 'google/gemma-4-26b-a4b-it:free is temporarily rate-limited upstream',
      rateLimits: {},
    });

    expect(
      await circuitBreaker.isBlocked('openrouter', orModel.id, kartikKey.id),
    ).not.toBeNull();
    expect(
      await circuitBreaker.isBlocked('openrouter', orModel2.id, kartikKey.id),
    ).toBeNull();
  });
});
