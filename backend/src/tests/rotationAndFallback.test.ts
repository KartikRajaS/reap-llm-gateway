import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CatalogModelConfig,
  getDefaultGatewaySettings,
  getSeedModels,
  getSeedProviders,
} from '../config/freeTierCatalog';
import { AuditLoggerService } from '../core/auditLogger.service';
import { CatalogSyncService } from '../core/catalogSync.service';
import { CircuitBreakerService } from '../core/circuitBreaker.service';
import { PromptAnalyzerService } from '../core/promptAnalyzer.service';
import { QuotaService } from '../core/quota.service';
import { RouterService } from '../core/router.service';
import { StreamOrchestrator } from '../core/stream.service';
import { ValidatorService } from '../core/validator.service';
import { hydrateOrSeedStore } from '../index';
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

  it('rotates primary providers and models across auto requests while preserving openrouter/free for fallback', async () => {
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
          model: 'auto',
          messages: [{ role: 'user', content: `Implement coding request ${i}` }],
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
        model: 'auto',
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

  it('prevents 13-digit ms X-RateLimit-Reset lockouts and includes 1400-RPD openrouter/free in primary pool', async () => {
    const futureResetMs = Date.now() + 30_000;
    // Simulate live gateway setting where openrouter shared rpd=1000 while Skran is uncredited
    const updatedProviders = (await store.getProviders()).map((p) =>
      p.id === 'openrouter'
        ? { ...p, sharedLimits: { rpm: 20, rpd: 1000, tpm: null, tpd: null } }
        : p,
    );
    await store.saveProviders(updatedProviders);

    const kartikKey = {
      ...makeKey('k-kartik', 'openrouter', 'openrouter.ai'),
      alias: 'kartik',
      rpdLimitOverride: 1400,
    };
    const skranKey = {
      ...makeKey('k-skran', 'openrouter', 'openrouter.ai'),
      alias: 'Skran',
      rpdLimitOverride: 50,
    };

    await store.saveApiKeys([
      makeKey('k-groq', 'groq', 'api.groq.com'),
      kartikKey,
      skranKey,
    ]);
    await store.saveModels([
      makeModel('groq', 'groq-m1', 9),
      {
        ...makeModel('openrouter', 'openrouter/free', 5, 'MEDIUM'),
        codingOptimized: false,
        limits: { rpm: 20, rpd: null, tpm: null, tpd: null },
      },
    ]);

    let forceOr429 = false;
    const servedKeysAndModels: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization || '');
      if (url.includes('openrouter.ai') && forceOr429) {
        return new Response(
          JSON.stringify({
            error: {
              message: 'Rate limit exceeded: free-models-per-min.',
              metadata: {
                headers: {
                  'X-RateLimit-Reset': String(futureResetMs),
                  'X-RateLimit-Remaining': '0',
                },
              },
            },
          }),
          {
            status: 429,
            headers: {
              'content-type': 'application/json',
              'x-ratelimit-reset': String(futureResetMs),
            },
          },
        );
      }

      servedKeysAndModels.push(`${url.includes('openrouter.ai') ? 'openrouter' : 'groq'}::${auth}`);
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-ok',
          choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    // Across 4 requests, kartik (1400 RPD) on openrouter/free participates in active pool
    // while Skran (50 RPD) stays strictly in fallback tail
    for (let i = 0; i < 4; i++) {
      const res = await router.routeChatCompletion({
        request: {
          model: 'auto',
          messages: [{ role: 'user', content: `Implement coding task ${i}` }],
        },
      });
      expect(res.ok).toBe(true);
    }

    expect(servedKeysAndModels.some((s) => s.includes('sk-openrouter-k-kartik'))).toBe(true);
    expect(servedKeysAndModels.some((s) => s.includes('sk-openrouter-k-skran'))).toBe(false);

    // Next, force OpenRouter 429 with 13-digit ms X-RateLimit-Reset header and verify sane <=120s cooldown
    forceOr429 = true;
    for (let i = 0; i < 2; i++) {
      const res = await router.routeChatCompletion({
        request: {
          model: 'auto',
          messages: [{ role: 'user', content: `Implement fallback task ${i}` }],
        },
      });
      expect(res.ok).toBe(true);
    }
    const blocked = await circuitBreaker.isBlocked('openrouter', 'openrouter/free', kartikKey.id);
    expect(blocked).not.toBeNull();
    expect(blocked!.expiresAtEpochMs).toBeLessThanOrEqual(Date.now() + 125_000);
  });

  it('continues across remaining healthy models in the same provider after per-model 429/502/tool errors', async () => {
    const onlyNimProviders = (await store.getProviders()).map((p) => ({
      ...p,
      enabled: p.id === 'nvidia_nim',
    }));
    await store.saveProviders(onlyNimProviders);
    await store.saveApiKeys([makeKey('k-nim', 'nvidia_nim', 'integrate.api.nvidia.com')]);
    await store.saveModels([
      makeModel('nvidia_nim', 'nim-m1', 10),
      makeModel('nvidia_nim', 'nim-m2', 9),
      makeModel('nvidia_nim', 'nim-m3', 8),
      makeModel('nvidia_nim', 'nim-m4', 7),
      makeModel('nvidia_nim', 'nim-m5', 6),
    ]);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (body.model === 'nim-m1' || body.model === 'nim-m4') {
        return new Response(JSON.stringify({ error: { message: 'model rate limit reached' } }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '20' },
        });
      }
      if (body.model === 'nim-m2') {
        return new Response('Bad Gateway', { status: 502 });
      }
      if (body.model === 'nim-m3') {
        return new Response(
          JSON.stringify({ error: { message: 'Function calling is not enabled for this model' } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-nim5',
          choices: [{ message: { role: 'assistant', content: 'nim-m5 ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const res = await router.routeChatCompletion({
      request: {
        model: 'auto',
        tools: [{ type: 'function', function: { name: 'read_file', parameters: {} } }],
        messages: [{ role: 'user', content: 'Implement fix using tools' }],
      },
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.model.id).toBe('nim-m5');
      expect(res.attempts).toHaveLength(5);
    }
  });

  it('does not pin one model via prompt_cache_key and rotates across provider severity pools', async () => {
    const activeProviders = (await store.getProviders()).map((p) => ({
      ...p,
      enabled: ['groq', 'nvidia_nim', 'google_gemini'].includes(p.id),
    }));
    await store.saveProviders(activeProviders);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-rotate',
          choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const modelsHit: string[] = [];
    const providersHit: string[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await router.routeChatCompletion({
        request: {
          model: 'auto',
          prompt_cache_key: 'opencode-fixed-session',
          messages: [{ role: 'user', content: `Refactor module ${i}` }],
        },
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        providersHit.push(res.provider.id);
        modelsHit.push(res.model.id);
      }
    }

    expect(new Set(providersHit).size).toBe(3);
    expect(new Set(modelsHit).size).toBeGreaterThanOrEqual(4);
  });

  it('purges corrupt >2d future expiries on boot and excludes quarantined models across sync', async () => {
    const poisonedKey = 'keymodel:openrouter:k-kartik:openrouter/free';
    await store.setQuarantine(
      {
        key: poisonedKey,
        providerId: 'openrouter',
        modelId: 'openrouter/free',
        keyId: 'k-kartik',
        status: 'COOLDOWN',
        reason: 'RATE_LIMIT_429',
        failureCount: 1,
        createdAt: new Date().toISOString(),
        expiresAt: '+058906-02-17T00:00:00.000Z',
        expiresAtEpochMs: 1796730720000499,
      },
      60,
    );

    const retiredModelId = 'deepseek-ai/deepseek-r1';
    await store.setQuarantine(
      {
        key: `model:nvidia_nim:${retiredModelId}`,
        providerId: 'nvidia_nim',
        modelId: retiredModelId,
        status: 'QUARANTINED',
        reason: 'MODEL_NOT_FOUND_404',
        failureCount: 1,
        createdAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        expiresAtEpochMs: Date.now() + 86_400_000,
      },
      86400,
    );

    const nimSeedModels = getSeedModels().filter((m) => m.providerId === 'nvidia_nim');
    await store.saveModels(nimSeedModels.filter((m) => m.id !== retiredModelId));

    await hydrateOrSeedStore(store);

    // Poisoned >2d expiry must be cleared; legitimate 404 quarantine must keep retired seed model out
    expect(await store.getQuarantine(poisonedKey)).toBeNull();
    expect(await store.getQuarantine(`model:nvidia_nim:${retiredModelId}`)).not.toBeNull();
    expect((await store.getModels()).some((m) => m.id === retiredModelId)).toBe(false);

    // Catalog sync must keep retired quarantined models out while welcoming new active models
    const catalogSync = new CatalogSyncService(
      store,
      quotaService,
      circuitBreaker,
      new AuditLoggerService(store),
    );
    await store.saveProviders(
      (await store.getProviders()).map((p) => ({
        ...p,
        enabled: p.id === 'nvidia_nim',
        discoveryUrl: 'https://integrate.api.nvidia.com/v1/models',
      })),
    );
    await store.saveApiKeys([makeKey('k-nim', 'nvidia_nim', 'integrate.api.nvidia.com')]);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          data: [
            { id: retiredModelId },
            { id: 'nvidia/new-clean-coding-model' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    await catalogSync.syncDailyMasterCatalog();
    const afterSync = await store.getModels();
    expect(afterSync.some((m) => m.id === retiredModelId)).toBe(false);
    expect(afterSync.some((m) => m.id === 'nvidia/new-clean-coding-model')).toBe(true);
  });

  it('deprioritizes >35s sluggish models, learns Gemini 16k input-TPM cap on 429, and ignores whitespace SSE chunks', async () => {
    const orchestrator = new StreamOrchestrator();
    const wsOnlyStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            'data: {"choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"\\n"}}]}\n\ndata: [DONE]\n\n',
          ),
        );
        controller.close();
      },
    });
    const probe = await orchestrator.awaitFirstMeaningfulEvent(wsOnlyStream, {
      firstTokenTimeoutMs: 500,
    });
    expect(probe.ok).toBe(false);

    // Deprioritize sluggish model (>35s EWMA) behind faster models
    const nimProv = (await store.getProviders()).find((p) => p.id === 'nvidia_nim')!;
    const gemProv = (await store.getProviders()).find((p) => p.id === 'google_gemini')!;
    await store.saveProviders(
      (await store.getProviders()).map((p) => ({
        ...p,
        enabled: p.id === 'nvidia_nim' || p.id === 'google_gemini',
      })),
    );
    await store.saveApiKeys([
      makeKey('k-nim', 'nvidia_nim', 'integrate.api.nvidia.com'),
      makeKey('k-gem', 'google_gemini', 'generativelanguage.googleapis.com'),
    ]);
    await store.saveModels([
      makeModel('nvidia_nim', 'nim-slow', 10, 'CRITICAL'),
      makeModel('nvidia_nim', 'nim-fast', 7, 'CRITICAL'),
      makeModel('google_gemini', 'gemma-4-26b-a4b-it', 8, 'HIGH'),
    ]);

    await router.recordStreamLatency(nimProv, 'nim-slow', 'k-nim', 65_000);

    let gemCalls = 0;
    const hitModels: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.includes('generativelanguage')) {
        gemCalls += 1;
        return new Response(
          JSON.stringify({
            error: {
              code: 429,
              message:
                'Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_input_token_count, limit: 16000, model: gemma-4-26b',
            },
          }),
          { status: 429, headers: { 'content-type': 'application/json' } },
        );
      }
      hitModels.push(body.model);
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-fast',
          choices: [{ message: { role: 'assistant', content: 'fast ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const largeUserMsg = 'Analyze architecture and audit '.repeat(2200);
    for (let i = 0; i < 3; i++) {
      const res = await router.routeChatCompletion({
        request: {
          model: 'auto',
          messages: [{ role: 'user', content: `${largeUserMsg} ${i}` }],
        },
      });
      expect(res.ok).toBe(true);
    }

    // Fast model is selected cleanly ahead of the 65s sluggish model
    expect(hitModels).toContain('nim-fast');
    expect(hitModels).not.toContain('nim-slow');
    const updatedModels = await store.getModels();
    const gemma = updatedModels.find(
      (m) => m.providerId === gemProv.id && m.id === 'gemma-4-26b-a4b-it',
    );
    expect(gemma?.limits.tpm).toBe(16000);
    expect(gemCalls).toBeLessThanOrEqual(1);
  });
});
