import { openAccessApp } from './helpers/openAccessApp';
import http from 'http';
import type { AddressInfo } from 'net';
import express from 'express';
import type Redis from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGatewayApp } from '../app';
import { hydrateOrSeedStore } from '../index';
import {
  getDefaultGatewaySettings,
  getSeedModels,
  getSeedProviders,
  ProviderConfig,
  StoredApiKey,
} from '../config/freeTierCatalog';
import { AuditLoggerService } from '../core/auditLogger.service';
import { CatalogSyncService } from '../core/catalogSync.service';
import { CircuitBreakerService } from '../core/circuitBreaker.service';
import { ConformanceService } from '../core/conformance.service';
import {
  estimateMessageTokens,
  estimateRequestTokens,
  PromptAnalyzerService,
} from '../core/promptAnalyzer.service';
import { QuotaService, getNextDailyResetEpochMs } from '../core/quota.service';
import { ResponseCacheService } from '../core/responseCache.service';
import { RouterService } from '../core/router.service';
import {
  readStreamChunkWithIdleTimeout,
  StreamOrchestrator,
} from '../core/stream.service';
import { ValidatorService } from '../core/validator.service';
import {
  errorHandlerMiddleware,
  validateSafeUpstreamUrl,
} from '../middleware/security.middleware';
import { anthropicToCanonical } from '../protocols/anthropic.translator';
import {
  canonicalToResponsesSse,
  responsesToCanonical,
} from '../protocols/responses.translator';
import { GeminiAdapter } from '../providers/gemini.adapter';
import {
  OpenAICompatibleAdapter,
  prepareChatPayload,
} from '../providers/openaiCompatible.adapter';
import {
  isStrictlyFreeModel,
  mergeDiscoveredModels,
} from '../providers/provider.registry';
import { asyncHandler } from '../routes/asyncHandler';
import {
  RECORD_ACTUAL_TOKENS_LUA,
  RedisCacheyStore,
} from '../storage/cachey.redis';
import { encryptSecret, maskApiKey } from '../storage/crypto';
import { MemoryCacheyStore } from './memoryStore';

async function startTestServer(app: ReturnType<typeof express>) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function makeActiveKey(
  id: string,
  providerId: ProviderConfig['id'],
  rawSecret: string,
  pinnedHost?: string,
): StoredApiKey {
  return {
    id,
    providerId,
    alias: `${providerId}-${id}`,
    encryptedKey: encryptSecret(rawSecret),
    maskedPreview: maskApiKey(rawSecret),
    pinnedHost,
    status: 'ACTIVE',
    ignored: false,
    ignoreUntil: null,
    maxConcurrent: 2,
    createdAt: new Date().toISOString(),
  };
}

class MiniRecordTokensRedis {
  private kv = new Map<string, { val: string; expAt: number | null }>();

  async ping() {
    return 'PONG';
  }
  async get(k: string) {
    return this.kv.get(k)?.val ?? null;
  }
  async mget(...keys: string[]) {
    return Promise.all(keys.map((k) => this.get(k)));
  }
  async set(k: string, v: string, ...args: unknown[]) {
    let expAt: number | null = null;
    const opts = args.map((a) => String(a).toUpperCase());
    if (opts.includes('KEEPTTL') && this.kv.has(k)) {
      expAt = this.kv.get(k)!.expAt;
    } else {
      const exIdx = opts.indexOf('EX');
      if (exIdx !== -1) {
        expAt = Date.now() + Number(args[exIdx + 1]) * 1000;
      }
    }
    this.kv.set(k, { val: v, expAt });
    return 'OK';
  }
  async ttl(k: string) {
    const entry = this.kv.get(k);
    if (!entry) return -2;
    if (entry.expAt === null) return -1;
    return Math.max(0, Math.ceil((entry.expAt - Date.now()) / 1000));
  }
  async eval(script: string, numKeys: number, ...rest: string[]) {
    expect(script).toBe(RECORD_ACTUAL_TOKENS_LUA);
    const keys = rest.slice(0, numKeys);
    const delta = Number(rest[numKeys]) || 0;
    const tpmTtl = Number(rest[numKeys + 1]) || 65;
    const rpdTtl = Number(rest[numKeys + 2]) || 86400;
    const monthTtl = Number(rest[numKeys + 3]) || 2764800;
    const ttls = [tpmTtl, rpdTtl, monthTtl];

    const out: number[] = [];
    for (let i = 0; i < 3; i++) {
      const k = keys[i];
      if (!k) {
        out.push(0);
        continue;
      }
      const cur = Number((await this.get(k)) || '0');
      if (cur <= 0 && delta <= 0) {
        out.push(0);
        continue;
      }
      const nextVal = Math.max(0, cur + delta);
      const t = await this.ttl(k);
      if (t > 0) {
        await this.set(k, String(nextVal), 'KEEPTTL');
      } else {
        await this.set(k, String(nextVal), 'EX', String(ttls[i]));
      }
      out.push(nextVal);
    }
    return out;
  }
}

describe('Stability, Routing & Multi-Protocol Regression Suite (D001-D018)', () => {
  let store: MemoryCacheyStore;
  const origFetch = globalThis.fetch;

  beforeEach(async () => {
    store = new MemoryCacheyStore();
    const providers = getSeedProviders({});
    for (const p of providers) {
      p.enabled = ['google_gemini', 'groq', 'zai_glm', 'openrouter', 'cloudflare_ai'].includes(p.id);
    }
    await store.saveProviders(providers);
    await store.saveModels(getSeedModels());

    const settings = getDefaultGatewaySettings({
      gatewayApiKeys: [],
      redactSecretsInLogs: true,
      logRetentionMax: 500,
      maxFailoverHops: 6,
      hedgingEnabled: false,
      waitOnCooldown: false,
    });
    settings.analyzer.hybridClassifierEnabled = false;
    await store.saveGatewaySettings(settings);
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('D001: strips unsupported OpenAI params and stream_options for Gemini adapter', async () => {
    const providers = (await store.getProviders())!;
    const gemini = {
      ...providers.find((p) => p.id === 'google_gemini')!,
      supportsStreamUsageOption: false,
    };

    const payload = prepareChatPayload(gemini, 'gemini-2.5-flash', {
      model: 'gemini-2.5-flash',
      stream: true,
      stream_options: { include_usage: true },
      frequency_penalty: 0.5,
      presence_penalty: 0.4,
      logit_bias: { '123': 1 },
      logprobs: true,
      top_logprobs: 3,
      user: 'u1',
      store: true,
      metadata: { env: 'prod' },
      service_tier: 'auto',
      parallel_tool_calls: true,
      reasoning: { effort: 'high' },
      prompt_cache_key: 'cache-1',
      messages: [{ role: 'user', content: 'Hello Gemini' }],
    });

    expect(payload.frequency_penalty).toBeUndefined();
    expect(payload.presence_penalty).toBeUndefined();
    expect(payload.logit_bias).toBeUndefined();
    expect(payload.logprobs).toBeUndefined();
    expect(payload.top_logprobs).toBeUndefined();
    expect(payload.user).toBeUndefined();
    expect(payload.store).toBeUndefined();
    expect(payload.metadata).toBeUndefined();
    expect(payload.service_tier).toBeUndefined();
    expect(payload.parallel_tool_calls).toBeUndefined();
    expect(payload.reasoning).toBeUndefined();
    expect(payload.prompt_cache_key).toBeUndefined();
    expect(payload.stream_options).toBeUndefined();

    let sentBody: Record<string, unknown> | null = null;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      sentBody = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: 'gem-1',
          choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const adapter = new GeminiAdapter();
    const res = await adapter.chatCompletion({
      provider: gemini,
      apiKey: 'AIzaTestKey123',
      modelId: 'gemini-2.5-flash',
      timeoutMs: 5000,
      request: {
        model: 'gemini-2.5-flash',
        frequency_penalty: 0.7,
        presence_penalty: 0.2,
        messages: [{ role: 'user', content: 'hi' }],
      },
    });
    expect(res.ok).toBe(true);
    expect(sentBody).not.toBeNull();
    expect(sentBody!.frequency_penalty).toBeUndefined();
    expect(sentBody!.presence_penalty).toBeUndefined();
  });

  it('D002: sanitizes outgoing messages (strips reasoning_content/refusal/annotations, normalizes developer->system) and accepts role=developer in /v1/chat/completions', async () => {
    const providers = (await store.getProviders())!;
    const groq = providers.find((p) => p.id === 'groq')!;

    const prepared = prepareChatPayload(groq, 'openai/gpt-oss-120b', {
      model: 'openai/gpt-oss-120b',
      messages: [
        { role: 'developer', content: 'Follow rules.', annotations: ['x'] },
        { role: 'user', content: 'Run tool' },
        {
          role: 'assistant',
          content: undefined as unknown as string,
          reasoning_content: 'hidden cot',
          refusal: null,
          annotations: [{ type: 'url' }],
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ls', arguments: '{}' } }],
        },
      ],
    });

    expect(prepared.messages[0]).toEqual({ role: 'system', content: 'Follow rules.' });
    expect(prepared.messages[2]).toEqual({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ls', arguments: '{}' } }],
    });
    expect((prepared.messages[2] as Record<string, unknown>).reasoning_content).toBeUndefined();
    expect((prepared.messages[2] as Record<string, unknown>).refusal).toBeUndefined();
    expect((prepared.messages[2] as Record<string, unknown>).annotations).toBeUndefined();

    // End-to-end HTTP check verifying ChatCompletionBodySchema accepts role: 'developer'
    await store.saveApiKeys([makeActiveKey('groq-d2', 'groq', 'gsk_test_d2', 'api.groq.com')]);
    const gw = openAccessApp(store);
    const srv = await startTestServer(gw.app);
    try {
      let capturedMessages: Array<Record<string, unknown>> = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        if (String(input).startsWith(srv.baseUrl)) return origFetch(input, init);
        const body = JSON.parse(String(init?.body || '{}')) as { messages?: Array<Record<string, unknown>> };
        capturedMessages = body.messages || [];
        return new Response(
          JSON.stringify({
            id: 'c-1',
            choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });

      const res = await origFetch(`${srv.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'groq/openai/gpt-oss-120b',
          messages: [
            { role: 'developer', content: 'Be terse' },
            { role: 'assistant', content: 'ok', reasoning_content: 'secret' },
            { role: 'user', content: 'hi' },
          ],
        }),
      });
      expect(res.status).toBe(200);
      expect(capturedMessages[0].role).toBe('system');
      expect(capturedMessages[1].reasoning_content).toBeUndefined();
    } finally {
      await srv.close();
    }
  });

  it('D003: estimateRequestTokens includes tools/tool_calls to avoid 8k TPM Groq models, and 413 rate_limit_exceeded triggers keymodel cooldown', async () => {
    const hugeSchema = { type: 'object', description: 'A'.repeat(40_000) };
    const req = {
      model: 'auto',
      messages: [
        {
          role: 'assistant' as const,
          content: 'calling tool',
          tool_calls: [{ id: '1', type: 'function', function: { name: 'big_tool', arguments: 'B'.repeat(4000) } }],
        },
      ],
      tools: [{ type: 'function', function: { name: 'big_tool', parameters: hugeSchema } }],
    };

    const msgOnly = estimateMessageTokens(req.messages);
    const fullTokens = estimateRequestTokens(req);
    expect(msgOnly).toBeLessThan(100);
    expect(fullTokens).toBeGreaterThan(8000);

    // Pre-flight routing skips 8k TPM Groq model and selects higher-TPM OpenRouter model
    const providers = (await store.getProviders())!.map((p) => ({
      ...p,
      enabled: p.id === 'groq' || p.id === 'openrouter',
    }));
    await store.saveProviders(providers);
    await store.saveModels([
      {
        id: 'openai/gpt-oss-120b',
        providerId: 'groq',
        displayName: 'Groq 120B',
        weight: 10,
        tier: 'CRITICAL',
        isClassifier: false,
        enabled: true,
        limits: { rpm: 30, rpd: 1000, tpm: 8000, tpd: 200000 },
        isFreeVerified: true,
      },
      {
        id: 'meta-llama/llama-3.3-70b-instruct:free',
        providerId: 'openrouter',
        displayName: 'OR 70B',
        weight: 8,
        tier: 'CRITICAL',
        isClassifier: false,
        enabled: true,
        limits: { rpm: 20, rpd: 500, tpm: 200000, tpd: null },
        isFreeVerified: true,
      },
    ]);
    await store.saveApiKeys([
      makeActiveKey('gk-1', 'groq', 'gsk_d3', 'api.groq.com'),
      makeActiveKey('ork-1', 'openrouter', 'sk-or-d3', 'openrouter.ai'),
    ]);

    const gw = openAccessApp(store);
    const calledUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      calledUrls.push(String(input));
      return new Response(
        JSON.stringify({
          id: 'or-1',
          choices: [{ message: { role: 'assistant', content: 'routed safely' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const routed = await gw.routerService.routeChatCompletion({ request: req });
    expect(routed.ok).toBe(true);
    if (routed.ok) {
      expect(routed.provider.id).toBe('openrouter');
    }
    expect(calledUrls.some((u) => u.includes('groq.com'))).toBe(false);

    // CircuitBreaker 413 TPM rate_limit_exceeded -> COOLDOWN on keymodel; 413 context_length_exceeded -> CLIENT_BAD_REQUEST
    const groqProv = providers.find((p) => p.id === 'groq')!;
    const tpmAction = await gw.circuitBreaker.handleFailure({
      provider: groqProv,
      modelId: 'openai/gpt-oss-120b',
      keyId: 'gk-1',
      statusCode: 413,
      error: 'Request too large on tokens per minute (TPM): Limit 8000, rate_limit_exceeded',
      rateLimits: {},
    });
    expect(tpmAction).toMatch(/^COOLDOWN_/);
    const blocked = await gw.circuitBreaker.isBlocked('groq', 'openai/gpt-oss-120b', 'gk-1');
    expect(blocked?.status).toBe('COOLDOWN');
    expect(blocked?.key).toBe('keymodel:groq:gk-1:openai/gpt-oss-120b');

    const ctxAction = await gw.circuitBreaker.handleFailure({
      provider: groqProv,
      modelId: 'openai/gpt-oss-120b',
      keyId: 'gk-2',
      statusCode: 413,
      error: 'context_length_exceeded: maximum context length reached',
      rateLimits: {},
    });
    expect(ctxAction).toBe('CLIENT_BAD_REQUEST');
  });

  it('D004: marks glm-4-flash & gemma-3-27b-it deprecated, propagates seed deprecations in hydrateOrSeedStore, filters them, and quarantines 400/1211 Unknown Model', async () => {
    const seeds = getSeedModels();
    const glm4 = seeds.find((m) => m.providerId === 'zai_glm' && m.id === 'glm-4-flash');
    const gemma = seeds.find((m) => m.providerId === 'google_gemini' && m.id === 'gemma-3-27b-it');
    expect(glm4).toMatchObject({ deprecated: true, enabled: false });
    expect(gemma).toMatchObject({ deprecated: true, enabled: false });

    // Simulate stale persisted Redis models where glm-4-flash & gemma-3-27b-it were still enabled
    const staleStore = new MemoryCacheyStore();
    await staleStore.saveProviders(getSeedProviders({}));
    await staleStore.saveModels([
      { ...glm4!, enabled: true, deprecated: false },
      { ...gemma!, enabled: true, deprecated: false },
      {
        id: 'custom-alive',
        providerId: 'custom:local' as ProviderConfig['id'],
        displayName: 'Custom',
        weight: 5,
        tier: 'MEDIUM',
        isClassifier: false,
        enabled: true,
        limits: { rpm: null, rpd: null, tpm: null, tpd: null },
        isFreeVerified: true,
      },
    ]);

    await hydrateOrSeedStore(staleStore);
    const hydrated = (await staleStore.getModels())!;
    expect(hydrated.find((m) => m.providerId === 'zai_glm' && m.id === 'glm-4-flash')).toMatchObject({
      deprecated: true,
      enabled: false,
    });
    expect(hydrated.find((m) => m.providerId === 'google_gemini' && m.id === 'gemma-3-27b-it')).toMatchObject({
      deprecated: true,
      enabled: false,
    });

    // Ensure /v1/models excludes deprecated models
    const gw = openAccessApp(staleStore);
    const srv = await startTestServer(gw.app);
    try {
      const modelsRes = await origFetch(`${srv.baseUrl}/v1/models`);
      const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string }> };
      expect(modelsJson.data.some((m) => m.id === 'glm-4-flash')).toBe(false);
      expect(modelsJson.data.some((m) => m.id === 'gemma-3-27b-it')).toBe(false);
    } finally {
      await srv.close();
    }

    // 400 code 1211 / Unknown Model quarantines model until daily sync
    const zaiProv = (await store.getProviders())!.find((p) => p.id === 'zai_glm')!;
    const action = await gw.circuitBreaker.handleFailure({
      provider: zaiProv,
      modelId: 'glm-4-flash',
      keyId: 'zk-1',
      statusCode: 400,
      error: '{"error":{"code":"1211","message":"Unknown Model, please check the model code."}}',
      rateLimits: {},
    });
    expect(action).toBe('QUARANTINED_UNTIL_DAILY_SYNC');
    const q = await staleStore.getQuarantine('model:zai_glm:glm-4-flash');
    expect(q?.status).toBe('QUARANTINED');
  });

  it('D005: excludes OpenRouter media/audio models, refreshes capabilities on existing+new models, filters non-tool models when tools supplied, and classifies 404 tool-use error as 15m capability quarantine', async () => {
    const orProv = (await store.getProviders())!.find((p) => p.id === 'openrouter')!;

    expect(
      isStrictlyFreeModel(orProv, {
        id: 'google/lyria-3-pro-preview',
        pricing: { prompt: '0', completion: '0' },
      }),
    ).toBe(false);
    expect(
      isStrictlyFreeModel(orProv, {
        id: 'openai/whisper-large-v3:free',
        pricing: { prompt: '0', completion: '0' },
      }),
    ).toBe(false);
    expect(
      isStrictlyFreeModel(orProv, {
        id: 'black-forest-labs/flux-1:free',
        pricing: { prompt: '0', completion: '0' },
      }),
    ).toBe(false);
    expect(
      isStrictlyFreeModel(orProv, {
        id: 'custom/audio-only:free',
        pricing: { prompt: '0', completion: '0' },
        raw: { architecture: { output_modalities: ['audio'] } },
      }),
    ).toBe(false);
    expect(
      isStrictlyFreeModel(orProv, {
        id: 'meta-llama/llama-3.3-70b-instruct:free',
        pricing: { prompt: '0', completion: '0' },
        raw: { architecture: { output_modalities: ['text'] } },
      }),
    ).toBe(true);

    // mergeDiscoveredModels updates capabilities on BOTH existing and new models from supported_parameters
    const merged = mergeDiscoveredModels({
      provider: orProv,
      existingModels: [
        {
          id: 'existing/no-tools:free',
          providerId: 'openrouter',
          displayName: 'Existing',
          weight: 6,
          tier: 'MEDIUM',
          isClassifier: false,
          enabled: true,
          capabilities: { tools: true, reasoning: false },
          limits: { rpm: 20, rpd: 500, tpm: null, tpd: null },
          isFreeVerified: true,
        },
      ],
      discovered: [
        {
          id: 'existing/no-tools:free',
          pricing: { prompt: '0', completion: '0' },
          raw: { supported_parameters: ['temperature', 'max_tokens', 'reasoning'] },
        },
        {
          id: 'new/with-tools:free',
          pricing: { prompt: '0', completion: '0' },
          raw: {
            supported_parameters: ['tools', 'tool_choice', 'structured_outputs'],
            architecture: { input_modalities: ['text', 'image'] },
          },
        },
      ],
    });

    const updatedExisting = merged.find((m) => m.id === 'existing/no-tools:free')!;
    expect(updatedExisting.capabilities?.tools).toBe(false);
    expect(updatedExisting.capabilities?.reasoning).toBe(true);

    const addedNew = merged.find((m) => m.id === 'new/with-tools:free')!;
    expect(addedNew.capabilities?.tools).toBe(true);
    expect(addedNew.capabilities?.structuredOutput).toBe(true);
    expect(addedNew.capabilities?.vision).toBe(true);

    // RouterService excludes capabilities.tools === false when request.tools is non-empty
    await store.saveProviders([{ ...orProv, enabled: true }]);
    await store.saveModels([updatedExisting, addedNew]);
    await store.saveApiKeys([makeActiveKey('or-k1', 'openrouter', 'sk-or-test', 'openrouter.ai')]);

    const gw = openAccessApp(store);
    let requestedModelSent = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body || '{}')) as { model?: string };
      requestedModelSent = body.model || '';
      return new Response(
        JSON.stringify({
          id: 'or-ok',
          choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const routed = await gw.routerService.routeChatCompletion({
      request: {
        model: 'auto',
        messages: [{ role: 'user', content: 'call tool' }],
        tools: [{ type: 'function', function: { name: 'bash', parameters: { type: 'object' } } }],
      },
    });
    expect(routed.ok).toBe(true);
    expect(requestedModelSent).toBe('new/with-tools:free');

    // 404 "No endpoints found that support tool use" -> QUARANTINED_15M (not permanent daily 404)
    const capAction = await gw.circuitBreaker.handleFailure({
      provider: orProv,
      modelId: 'existing/no-tools:free',
      keyId: 'or-k1',
      statusCode: 404,
      error: '{"error":{"message":"No endpoints found that support tool use.","code":404}}',
      rateLimits: {},
    });
    expect(capAction).toBe('QUARANTINED_15M');
  });

  it('D006: Cloudflare validateKey & listModels use /ai/models/search, and PUT /api/settings/providers/cloudflare_ai updates baseUrl when accountId changes', async () => {
    const adapter = new OpenAICompatibleAdapter();
    const providers = (await store.getProviders())!;
    const cf = {
      ...providers.find((p) => p.id === 'cloudflare_ai')!,
      accountId: 'cf-acc-123',
      baseUrl: 'https://api.cloudflare.com/client/v4/accounts/cf-acc-123/ai/v1',
    };

    const fetchedUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      fetchedUrls.push(url);
      return new Response(
        JSON.stringify({
          success: true,
          result: [{ id: '1', name: '@cf/meta/llama-3.1-8b-instruct' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const valid = await adapter.validateKey(cf, 'cf-token');
    expect(valid.valid).toBe(true);
    const models = await adapter.listModels(cf, 'cf-token');
    expect(models[0].id).toBe('@cf/meta/llama-3.1-8b-instruct');
    expect(fetchedUrls[0]).toBe('https://api.cloudflare.com/client/v4/accounts/cf-acc-123/ai/models/search?per_page=1');
    expect(fetchedUrls[1]).toBe('https://api.cloudflare.com/client/v4/accounts/cf-acc-123/ai/models/search?per_page=100');

    // PUT /api/settings/providers/cloudflare_ai updates baseUrl when accountId changes
    const gw = openAccessApp(store);
    const srv = await startTestServer(gw.app);
    try {
      const putRes = await origFetch(`${srv.baseUrl}/api/settings/providers/cloudflare_ai`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accountId: 'new-acc-999' }),
      });
      expect(putRes.status).toBe(200);
      const putJson = (await putRes.json()) as { provider: ProviderConfig };
      expect(putJson.provider.accountId).toBe('new-acc-999');
      expect(putJson.provider.baseUrl).toBe(
        'https://api.cloudflare.com/client/v4/accounts/new-acc-999/ai/v1',
      );
    } finally {
      await srv.close();
    }
  });

  it('D007: clears handshake timeout once streaming headers arrive and enforces inter-chunk idle timeout separately', async () => {
    const adapter = new OpenAICompatibleAdapter();
    const groq = (await store.getProviders())!.find((p) => p.id === 'groq')!;

    // Headers arrive in 10ms (< timeoutMs 60ms), then body continues for 120ms (> 60ms) without aborting
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const sig = init?.signal as AbortSignal;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          const enc = new TextEncoder();
          c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"part1"}}]}\n\n'));
          setTimeout(() => {
            if (sig.aborted) {
              c.error(new Error('Aborted unexpectedly after headers'));
              return;
            }
            c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"part2"}}]}\n\ndata: [DONE]\n\n'));
            c.close();
          }, 110);
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });

    const res = await adapter.chatCompletion({
      provider: groq,
      apiKey: 'gsk_stream',
      modelId: 'openai/gpt-oss-120b',
      timeoutMs: 60,
      request: {
        model: 'openai/gpt-oss-120b',
        stream: true,
        messages: [{ role: 'user', content: 'stream long' }],
      },
    });
    expect(res.ok).toBe(true);
    if (res.ok && res.stream) {
      const reader = res.stream.getReader();
      let text = '';
      while (true) {
        const chunk = await readStreamChunkWithIdleTimeout(reader, { idleTimeoutMs: 300 });
        if (chunk.done) break;
        text += new TextDecoder().decode(chunk.value);
      }
      expect(text).toContain('part1');
      expect(text).toContain('part2');
    }

    // Inter-chunk idle timeout triggers if upstream stalls mid-stream
    const stalledStream = new ReadableStream<Uint8Array>({
      start() {
        // Never emits a chunk
      },
    });
    const stalledReader = stalledStream.getReader();
    await expect(
      readStreamChunkWithIdleTimeout(stalledReader, { idleTimeoutMs: 40 }),
    ).rejects.toThrow(/idle timeout/i);
    await stalledReader.cancel().catch(() => {});
  });

  it('D008: returns HTTP 503 when fleet exhaustion mixes 429/503 with trailing 400, and returns 400 only when all attempts are CLIENT_BAD_REQUEST', async () => {
    const providers = (await store.getProviders())!.map((p) => ({
      ...p,
      enabled: p.id === 'groq' || p.id === 'google_gemini',
    }));
    await store.saveProviders(providers);
    await store.saveModels([
      {
        id: 'm-groq',
        providerId: 'groq',
        displayName: 'Groq',
        weight: 8,
        tier: 'MEDIUM',
        isClassifier: false,
        enabled: true,
        limits: { rpm: 30, rpd: 500, tpm: null, tpd: null },
        isFreeVerified: true,
      },
      {
        id: 'm-gem',
        providerId: 'google_gemini',
        displayName: 'Gem',
        weight: 7,
        tier: 'MEDIUM',
        isClassifier: false,
        enabled: true,
        limits: { rpm: 30, rpd: 500, tpm: null, tpd: null },
        isFreeVerified: true,
      },
    ]);
    await store.saveApiKeys([
      makeActiveKey('k-g', 'groq', 'gsk_d8', 'api.groq.com'),
      makeActiveKey('k-gem', 'google_gemini', 'AIzaD8', 'generativelanguage.googleapis.com'),
    ]);

    const gw = openAccessApp(store);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('groq')) {
        return new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429 });
      }
      return new Response(JSON.stringify({ error: { message: 'bad param' } }), { status: 400 });
    });

    const mixedFail = await gw.routerService.routeChatCompletion({
      request: { model: 'auto', messages: [{ role: 'user', content: 'hello' }] },
    });
    expect(mixedFail.ok).toBe(false);
    if (!mixedFail.ok) {
      expect(mixedFail.statusCode).toBe(503);
    }

    // Pure CLIENT_BAD_REQUEST across all attempts returns 400
    const store2 = new MemoryCacheyStore();
    await store2.saveProviders(providers);
    await store2.saveModels([
      {
        id: 'm-groq',
        providerId: 'groq',
        displayName: 'Groq',
        weight: 8,
        tier: 'MEDIUM',
        isClassifier: false,
        enabled: true,
        limits: { rpm: 30, rpd: 500, tpm: null, tpd: null },
        isFreeVerified: true,
      },
    ]);
    await store2.saveApiKeys([makeActiveKey('k-g', 'groq', 'gsk_d8b', 'api.groq.com')]);
    await store2.saveGatewaySettings((await store.getGatewaySettings())!);
    const gw2 = openAccessApp(store2);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'invalid schema' } }), { status: 400 }),
    );
    const pure400 = await gw2.routerService.routeChatCompletion({
      request: { model: 'auto', messages: [{ role: 'user', content: 'hello' }] },
    });
    expect(pure400.ok).toBe(false);
    if (!pure400.ok) {
      expect(pure400.statusCode).toBe(400);
    }
  });

  it('D010 / D018: asyncHandler forwards async rejections to errorHandlerMiddleware, unmatched /api|/v1|/mcp return JSON 404, Stage-2 refunds on failure, and catalogSync/conformance enforce pinnedHost + decryptSecret safety', async () => {
    const miniApp = express();
    miniApp.get(
      '/boom',
      asyncHandler(async () => {
        throw Object.assign(new Error('Async Redis exploded'), { status: 503 });
      }),
    );
    miniApp.use(errorHandlerMiddleware);
    const miniSrv = await startTestServer(miniApp);
    try {
      const boomRes = await origFetch(`${miniSrv.baseUrl}/boom`);
      expect(boomRes.status).toBe(503);
      const boomJson = (await boomRes.json()) as { error: { message: string } };
      expect(boomJson.error.message).toBe('Async Redis exploded');
    } finally {
      await miniSrv.close();
    }

    // Unmatched /api/*, /v1/*, /mcp* return JSON 404 on full gateway app
    const gw = openAccessApp(store);
    const gwSrv = await startTestServer(gw.app);
    try {
      for (const path of ['/api/nonexistent', '/v1/unknown-ep', '/mcp/nonexistent']) {
        const res = await origFetch(`${gwSrv.baseUrl}${path}`);
        expect(res.status).toBe(404);
        expect(res.headers.get('content-type')).toContain('application/json');
        const body = (await res.json()) as { error: { type: string; code: number } };
        expect(body.error.type).toBe('not_found_error');
        expect(body.error.code).toBe(404);
      }
    } finally {
      await gwSrv.close();
    }

    // D018: Stage-2 classifier refunds 450 quota on failure and skips pinnedHost mismatches
    const settings = (await store.getGatewaySettings())!;
    settings.analyzer.hybridClassifierEnabled = true;
    await store.saveGatewaySettings(settings);
    await store.saveApiKeys([
      makeActiveKey('k-bad-pin', 'groq', 'gsk_pin', 'evil-mismatch.example.com'),
      makeActiveKey('k-good-pin', 'groq', 'gsk_good', 'api.groq.com'),
    ]);
    const groqProv = (await store.getProviders())!.find((p) => p.id === 'groq')!;
    const clsModel = (await store.getModels())!.find((m) => m.providerId === 'groq' && m.isClassifier)!;

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('upstream error', { status: 500 }),
    );
    const analyzerRes = await gw.promptAnalyzer.analyze([{ role: 'user', content: 'hello' }]);
    expect(analyzerRes.stage).toBe('heuristic_fallback');
    const resetMs = getNextDailyResetEpochMs(groqProv.resetTimezone);
    const afterQuota = await store.getQuotaCounters(
      gw.quotaService.buildScopeKey(groqProv, clsModel.id, 'k-good-pin'),
      resetMs,
      resetMs,
    );
    expect(afterQuota.rpmUsed).toBe(0);
    expect(afterQuota.tpmUsed).toBe(0);

    // D018: CatalogSync & Conformance safely handle corrupt encryptedKey & pinnedHost mismatch without throwing
    await store.saveProviders([{ ...groqProv, enabled: true }]);
    await store.saveApiKeys([
      {
        ...makeActiveKey('k-corrupt', 'groq', 'gsk_ok', 'api.groq.com'),
        encryptedKey: 'corrupted-not-valid-cipher',
      },
      makeActiveKey('k-mismatch', 'groq', 'gsk_ok2', 'wrong.host.example.com'),
    ]);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const auditLogger = new AuditLoggerService(store);
    const validator = new ValidatorService(store, auditLogger);
    const cb = new CircuitBreakerService(store, validator, auditLogger);
    const syncSvc = new CatalogSyncService(store, gw.quotaService, cb, auditLogger);
    const syncRes = await syncSvc.syncDailyMasterCatalog();
    expect(syncRes.syncedProviders).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();

    const confSvc = new ConformanceService(store, auditLogger);
    const confRes = await confSvc.runProbes({ providerId: 'groq', modelId: clsModel.id, probes: ['chat'] });
    expect(confRes).toHaveLength(1);
    expect(confRes[0].features.chat?.status).toBe('UNAVAILABLE');
    expect(confRes[0].features.chat?.classification).toBe('no_active_credential');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('D011 / D016: translates Anthropic tool_choice & array tool_result, Responses function_call SSE lifecycle & input_image, /v1/embeddings telemetry, and records 502 + [STREAM_INTERRUPTED] on post-commit stream error', async () => {
    // 1. Anthropic tool_choice & array tool_result unwrapping
    const anyReq = anthropicToCanonical({
      model: 'auto',
      tool_choice: { type: 'any' },
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu_arr',
              content: [
                { type: 'text', text: 'line1' },
                { type: 'text', text: 'line2' },
              ],
            },
          ],
        },
      ],
    });
    expect(anyReq.tool_choice).toBe('required');
    expect(anyReq.messages[0]).toEqual({
      role: 'tool',
      tool_call_id: 'tu_arr',
      content: 'line1\nline2',
    });
    expect(anthropicToCanonical({ model: 'auto', tool_choice: { type: 'auto' }, messages: [] }).tool_choice).toBe('auto');
    expect(anthropicToCanonical({ model: 'auto', tool_choice: { type: 'none' }, messages: [] }).tool_choice).toBe('none');
    expect(
      anthropicToCanonical({ model: 'auto', tool_choice: { type: 'tool', name: 'my_fn' }, messages: [] }).tool_choice,
    ).toEqual({ type: 'function', function: { name: 'my_fn' } });

    // 2. Responses input_image & function_call SSE lifecycle
    const respCanon = responsesToCanonical({
      model: 'auto',
      input: [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'Inspect' },
            { type: 'input_image', image_url: { url: 'https://example.com/a.png' } },
          ],
        },
      ],
    });
    expect(respCanon.messages[0].content).toEqual([
      { type: 'text', text: 'Inspect' },
      { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
    ]);

    const fcUpstream = new ReadableStream<Uint8Array>({
      start(c) {
        const enc = new TextEncoder();
        c.enqueue(
          enc.encode(
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_99","function":{"name":"read_file","arguments":"{\\"path\\":"}}]}}]}\n\n',
          ),
        );
        c.enqueue(
          enc.encode(
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a.ts\\"}"}}]}}]}\n\ndata: [DONE]\n\n',
          ),
        );
        c.close();
      },
    });
    let allSse = '';
    for await (const frame of canonicalToResponsesSse(fcUpstream, {
      model: 'openai/gpt-oss-120b',
      estimatedInputTokens: 10,
    })) {
      allSse += frame.sse;
    }
    expect(allSse).toContain('event: response.output_item.added');
    expect(allSse).toContain('"type":"function_call"');
    expect(allSse).toContain('event: response.function_call_arguments.delta');
    expect(allSse).toContain('event: response.function_call_arguments.done');
    expect(allSse).toContain('event: response.output_item.done');
    expect(allSse).toContain('event: response.completed');
    const completedLine = allSse
      .split('\n')
      .find((l) => l.startsWith('data: ') && l.includes('"response.completed"'))!;
    const completedPayload = JSON.parse(completedLine.slice(6)) as {
      response: { output: Array<{ type: string; name?: string; arguments?: string }> };
    };
    expect(completedPayload.response.output).toHaveLength(1);
    expect(completedPayload.response.output[0]).toMatchObject({
      type: 'function_call',
      name: 'read_file',
      arguments: '{"path":"a.ts"}',
    });

    // 3. /v1/embeddings quota + circuit + audit + X-REAP-* headers + post-commit 502 stream interruption
    const providers = (await store.getProviders())!.map((p) => ({
      ...p,
      enabled: p.id === 'groq',
    }));
    await store.saveProviders(providers);
    const models = getSeedModels();
    models.push({
      id: 'embed-test-1',
      providerId: 'groq',
      displayName: 'Embed Test',
      weight: 5,
      tier: 'LOW',
      isClassifier: false,
      enabled: true,
      capabilities: { embeddings: true, tools: false },
      limits: { rpm: 30, rpd: 500, tpm: null, tpd: null },
      isFreeVerified: true,
    });
    await store.saveModels(models);
    await store.saveApiKeys([makeActiveKey('gk-emb', 'groq', 'gsk_emb', 'api.groq.com')]);

    const gw = openAccessApp(store);
    const srv = await startTestServer(gw.app);
    try {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.startsWith(srv.baseUrl)) return origFetch(input, init);
        if (url.includes('/embeddings')) {
          return new Response(
            JSON.stringify({
              object: 'list',
              data: [{ object: 'embedding', index: 0, embedding: [0.5, 0.6] }],
              usage: { prompt_tokens: 4, total_tokens: 4 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        // Stream emits 1 valid token then errors post-commit via inline error frame
        const interruptedStream = new ReadableStream<Uint8Array>({
          start(c) {
            const enc = new TextEncoder();
            c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"hello "}}]}\n\n'));
            setTimeout(() => {
              c.enqueue(enc.encode('data: {"error":{"message":"mid-stream crash","code":502}}\n\n'));
              c.close();
            }, 20);
          },
        });
        return new Response(interruptedStream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      });

      const embRes = await origFetch(`${srv.baseUrl}/v1/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'embed-test-1', input: 'hello world' }),
      });
      expect(embRes.status).toBe(200);
      expect(embRes.headers.get('X-REAP-Provider')).toBe('groq');
      expect(embRes.headers.get('X-REAP-Model')).toBe('embed-test-1');

      const respStream = await origFetch(`${srv.baseUrl}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'auto', input: 'hi', stream: true }),
      });
      expect(respStream.status).toBe(200);
      const respSseText = await respStream.text();
      expect(respSseText).toContain('response.failed');

      const msgStream = await origFetch(`${srv.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'auto', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(msgStream.status).toBe(200);
      const msgSseText = await msgStream.text();
      expect(msgSseText).toContain('event: error');

      const logsPage = await store.queryAuditLogs({ page: 1, pageSize: 10 });
      const embLog = logsPage.items.find((l) => l.protocol === 'openai_embeddings');
      expect(embLog?.statusCode).toBe(200);

      const respLog = logsPage.items.find((l) => l.protocol === 'openai_responses');
      expect(respLog?.statusCode).toBe(502);
      expect(respLog?.routingReason).toContain('[STREAM_INTERRUPTED]');

      const anthLog = logsPage.items.find((l) => l.protocol === 'anthropic_messages');
      expect(anthLog?.statusCode).toBe(502);
      expect(anthLog?.routingReason).toContain('[STREAM_INTERRUPTED]');
    } finally {
      await srv.close();
    }
  });

  it('D012: QuotaService.resolveKeyIdForProvider aligns local/keyless quota matrix & daily reset, and RECORD_ACTUAL_TOKENS_LUA + MemoryCacheyStore floor at zero', async () => {
    const providers = (await store.getProviders())!.map((p) => {
      if (p.id === 'ollama_local') return { ...p, enabled: true };
      if (p.id === 'kilo_gateway') return { ...p, enabled: true };
      return { ...p, enabled: false };
    });
    await store.saveProviders(providers);
    await store.saveModels([
      {
        id: 'qwen2.5-coder:7b',
        providerId: 'ollama_local',
        displayName: 'Ollama Qwen',
        weight: 5,
        tier: 'MEDIUM',
        isClassifier: false,
        enabled: true,
        limits: { rpm: 10, rpd: 100, tpm: 10000, tpd: 100000 },
        isFreeVerified: true,
      },
      {
        id: 'kilo/free-model',
        providerId: 'kilo_gateway',
        displayName: 'Kilo Free',
        weight: 5,
        tier: 'MEDIUM',
        isClassifier: false,
        enabled: true,
        limits: { rpm: 10, rpd: 100, tpm: 10000, tpd: 100000 },
        isFreeVerified: true,
      },
    ]);

    const ollamaProv = providers.find((p) => p.id === 'ollama_local')!;
    const kiloProv = providers.find((p) => p.id === 'kilo_gateway')!;
    expect(QuotaService.resolveKeyIdForProvider(ollamaProv)).toBe('local:ollama_local');
    expect(QuotaService.resolveKeyIdForProvider(kiloProv)).toBe('keyless:kilo_gateway');

    const quotaSvc = new QuotaService(store);
    const models = (await store.getModels())!;
    await quotaSvc.reserveRequest(ollamaProv, models[0], QuotaService.resolveKeyIdForProvider(ollamaProv), 500);
    await quotaSvc.reserveRequest(kiloProv, models[1], QuotaService.resolveKeyIdForProvider(kiloProv), 300);

    const matrix = await quotaSvc.getQuotaMatrix();
    const ollamaSnap = matrix.find((q) => q.providerId === 'ollama_local');
    const kiloSnap = matrix.find((q) => q.providerId === 'kilo_gateway');
    expect(ollamaSnap?.rpd.used).toBe(1);
    expect(ollamaSnap?.tpd.used).toBe(500);
    expect(kiloSnap?.rpd.used).toBe(1);
    expect(kiloSnap?.tpd.used).toBe(300);

    await quotaSvc.resetDailyQuotasByTimezone('UTC');
    const afterReset = await quotaSvc.getQuotaMatrix();
    expect(afterReset.find((q) => q.providerId === 'ollama_local')?.rpd.used).toBe(0);
    expect(afterReset.find((q) => q.providerId === 'kilo_gateway')?.rpd.used).toBe(0);

    // Floor-at-zero parity between MemoryCacheyStore and RedisCacheyStore RECORD_ACTUAL_TOKENS_LUA
    const scopeKey = 'groq:k-floor:model';
    const resetMs = getNextDailyResetEpochMs('UTC');
    await store.recordActualTokenUsage({
      scopeKey,
      deltaTokens: 100,
      rpdResetAtEpochMs: resetMs,
      tpdResetAtEpochMs: resetMs,
    });
    await store.recordActualTokenUsage({
      scopeKey,
      deltaTokens: -500,
      rpdResetAtEpochMs: resetMs,
      tpdResetAtEpochMs: resetMs,
    });
    const memCounters = await store.getQuotaCounters(scopeKey, resetMs, resetMs);
    expect(memCounters.tpmUsed).toBe(0);
    expect(memCounters.tpdUsed).toBe(0);

    const miniRedis = new MiniRecordTokensRedis();
    const redisStore = new RedisCacheyStore(miniRedis as unknown as Redis);
    await redisStore.recordActualTokenUsage({
      scopeKey,
      deltaTokens: 100,
      rpdResetAtEpochMs: resetMs,
      tpdResetAtEpochMs: resetMs,
    });
    await redisStore.recordActualTokenUsage({
      scopeKey,
      deltaTokens: -500,
      rpdResetAtEpochMs: resetMs,
      tpdResetAtEpochMs: resetMs,
    });
    const redisCounters = await redisStore.getQuotaCounters(scopeKey, resetMs, resetMs);
    expect(redisCounters.tpmUsed).toBe(0);
    expect(redisCounters.tpdUsed).toBe(0);
  });

  it('D013 / D014: rolls back multi-scope HALF_OPEN probes atomically, cancels & refunds hedge loser, and isolates single-flight caller aborts', async () => {
    const auditLogger = new AuditLoggerService(store);
    const validator = new ValidatorService(store, auditLogger);
    const cb = new CircuitBreakerService(store, validator, auditLogger);

    // D013: First scope expired OPEN (can probe), second scope still active OPEN (BLOCKED) -> rolls back first scope!
    const now = Date.now();
    await store.saveRouteHealth({
      key: 'keymodel:groq:k1:m1',
      state: 'OPEN',
      leaseGeneration: 1,
      consecutiveFailures: 1,
      ewmaLatencyMs: null,
      ewmaTtftMs: null,
      successes: 0,
      failures: 1,
      expiresAtEpochMs: now - 5000,
      halfOpenLeaseExpiresAt: null,
    });
    await store.saveRouteHealth({
      key: 'key:groq:k1',
      state: 'OPEN',
      leaseGeneration: 1,
      consecutiveFailures: 1,
      ewmaLatencyMs: null,
      ewmaTtftMs: null,
      successes: 0,
      failures: 1,
      expiresAtEpochMs: now + 60000,
      halfOpenLeaseExpiresAt: null,
    });

    const blockedPermit = await cb.acquirePermit('groq', 'm1', 'k1');
    expect(blockedPermit.blocked).toBe(true);
    const rolledBack = await store.getRouteHealth('keymodel:groq:k1:m1');
    expect(rolledBack?.state).toBe('OPEN');
    expect(rolledBack?.halfOpenLeaseExpiresAt).toBeNull();

    // releaseUnusedProbe releases an acquired PROBE back to OPEN
    await store.saveRouteHealth({
      key: 'key:groq:k2',
      state: 'CLOSED',
      leaseGeneration: 0,
      consecutiveFailures: 0,
      ewmaLatencyMs: null,
      ewmaTtftMs: null,
      successes: 1,
      failures: 0,
      expiresAtEpochMs: 0,
      halfOpenLeaseExpiresAt: null,
    });
    await store.saveRouteHealth({
      key: 'keymodel:groq:k2:m1',
      state: 'OPEN',
      leaseGeneration: 1,
      consecutiveFailures: 1,
      ewmaLatencyMs: null,
      ewmaTtftMs: null,
      successes: 0,
      failures: 1,
      expiresAtEpochMs: now - 5000,
      halfOpenLeaseExpiresAt: null,
    });
    const acquiredPermit = await cb.acquirePermit('groq', 'm1', 'k2');
    expect(acquiredPermit.permit).toBe('PROBE');
    await cb.releaseUnusedProbe('groq', 'm1', 'k2', acquiredPermit);
    const afterRelease = await store.getRouteHealth('keymodel:groq:k2:m1');
    expect(afterRelease?.state).toBe('OPEN');

    // D014: Hedging loser refund when both primary & secondary return ok concurrently
    const providers = (await store.getProviders())!.map((p) => ({
      ...p,
      enabled: p.id === 'groq' || p.id === 'openrouter',
    }));
    await store.saveProviders(providers);
    await store.saveModels([
      {
        id: 'primary-m',
        providerId: 'groq',
        displayName: 'Primary',
        weight: 10,
        tier: 'MEDIUM',
        isClassifier: false,
        enabled: true,
        limits: { rpm: 10, rpd: 100, tpm: null, tpd: null },
        isFreeVerified: true,
      },
      {
        id: 'secondary-m',
        providerId: 'openrouter',
        displayName: 'Secondary',
        weight: 8,
        tier: 'MEDIUM',
        isClassifier: false,
        enabled: true,
        limits: { rpm: 10, rpd: 100, tpm: null, tpd: null },
        isFreeVerified: true,
      },
    ]);
    await store.saveApiKeys([
      makeActiveKey('hk-1', 'groq', 'gsk_h1', 'api.groq.com'),
      makeActiveKey('hk-2', 'openrouter', 'sk-or-h2', 'openrouter.ai'),
    ]);
    const hSettings = (await store.getGatewaySettings())!;
    hSettings.routing.hedgingEnabled = true;
    hSettings.routing.upstreamTimeoutMs = 400; // triggers short adaptive hedge delay (~160ms)
    await store.saveGatewaySettings(hSettings);

    const gw = openAccessApp(store);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('groq')) {
        // Completes slightly after secondary wins, returning ok: true (ignoring abort to simulate race!)
        await new Promise((r) => setTimeout(r, 220));
        return new Response(
          JSON.stringify({
            id: 'g-slow',
            choices: [{ message: { role: 'assistant', content: 'slow primary' }, finish_reason: 'stop' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      await new Promise((r) => setTimeout(r, 10));
      return new Response(
        JSON.stringify({
          id: 'or-fast',
          choices: [{ message: { role: 'assistant', content: 'fast secondary' }, finish_reason: 'stop' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const hedgeRes = await gw.routerService.routeChatCompletion({
      request: { model: 'auto', messages: [{ role: 'user', content: 'hedge me' }] },
    });
    expect(hedgeRes.ok).toBe(true);
    if (hedgeRes.ok) {
      expect(hedgeRes.hedged).toBe(true);
      expect(hedgeRes.provider.id).toBe('openrouter');
      expect(
        hedgeRes.attempts.some(
          (a) =>
            a.actionTaken === 'HEDGE_LOSER_REFUNDED' ||
            a.actionTaken === 'HEDGE_CANCELLED_REFUNDED',
        ),
      ).toBe(true);
    }
    const groqProv = providers.find((p) => p.id === 'groq')!;
    const resetMs = getNextDailyResetEpochMs(groqProv.resetTimezone);
    const groqCounters = await store.getQuotaCounters(
      gw.quotaService.buildScopeKey(groqProv, 'primary-m', 'hk-1'),
      resetMs,
      resetMs,
    );
    expect(groqCounters.rpmUsed).toBe(0);

    // D014: ResponseCacheService detached single-flight abort isolation
    const cacheSvc = new ResponseCacheService(store);
    const cacheSettings = {
      ...hSettings,
      responseCache: { enabled: true, ttlSec: 60, coalesceInFlight: true },
    };
    const c1 = new AbortController();
    const c2 = new AbortController();
    let flightAborted = false;
    let execCount = 0;

    const runShared = (sig?: AbortSignal) =>
      cacheSvc.resolveWithCache({
        request: { model: 'auto', messages: [{ role: 'user', content: 'coalesce-test' }] },
        settings: cacheSettings,
        signal: sig,
        fallbackAnalysis: {
          severity: 'LOW',
          priority: 1,
          taskType: 'general',
          weight: 1,
          reason: 'test',
          stage: 'heuristic',
          heuristicScore: 1,
        },
        estimatedInputTokens: 5,
        providers: new Map(providers.map((p) => [p.id, p])),
        models: [],
        execute: async (flightSig) => {
          execCount += 1;
          flightSig?.addEventListener('abort', () => {
            flightAborted = true;
          });
          await new Promise((r) => setTimeout(r, 80));
          return {
            ok: true,
            provider: groqProv,
            model: (await store.getModels())![0],
            keyId: 'hk-1',
            keyAlias: 'hk-1',
            analysis: {
              severity: 'LOW',
              priority: 1,
              taskType: 'general',
              weight: 1,
              reason: 'test',
              stage: 'heuristic',
              heuristicScore: 1,
            },
            routingReason: 'test',
            attempts: [],
            estimatedInputTokens: 5,
            upstream: {
              ok: true,
              statusCode: 200,
              rateLimits: {},
              isStream: false,
              latencyMs: 80,
              data: { id: 'cached-1', choices: [{ message: { role: 'assistant', content: 'ok' } }] },
            },
          };
        },
      });

    const p1 = runShared(c1.signal);
    const p2 = runShared(c2.signal);
    setTimeout(() => c1.abort(), 15);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(execCount).toBe(1);
    expect(flightAborted).toBe(false);
    expect(r1.ok).toBe(false);
    expect(r1.ok === false && r1.statusCode).toBe(499);
    expect(r2.ok).toBe(true);
    expect(r2.ok && r2.cacheStatus).toBe('COALESCED');
  });

  it('D015: StreamOrchestrator EOF lineBuffer flush catches trailing inline JSON errors without newline', async () => {
    const orchestrator = new StreamOrchestrator();
    const noNewlineErrorStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(
          new TextEncoder().encode(
            'data: {"error":{"message":"Trailing inline error without newline","code":503}}',
          ),
        );
        c.close();
      },
    });

    const res = await orchestrator.awaitFirstMeaningfulEvent(noNewlineErrorStream, {
      firstTokenTimeoutMs: 1000,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.statusCode).toBe(503);
      expect(res.error).toContain('Trailing inline error without newline');
    }
  });

  it('D017: ScopedAgentKey budget excludes GET /v1/models, GET /mcp, count_tokens, and non-inference MCP tools while enforcing single & batch MCP ask_model/compare_models; dashboard sync/replay require admin; IPv6 SSRF & *.localhost blocked', async () => {
    // SSRF checks
    expect(() =>
      validateSafeUpstreamUrl('https://[0:0:0:0:0:ffff:a9fe:a9fe]/latest/meta-data'),
    ).toThrow(/IPv6/);
    expect(() =>
      validateSafeUpstreamUrl('https://[::ffff:169.254.169.254]/latest'),
    ).toThrow(/IPv6/);
    expect(() =>
      validateSafeUpstreamUrl('https://[64:ff9b::10.0.0.1]/v1'),
    ).toThrow(/IPv6/);
    expect(() =>
      validateSafeUpstreamUrl('http://evil.localhost/v1', { allowLoopbackHttp: false }),
    ).toThrow(/loopback/);

    const providers = (await store.getProviders())!.map((p) => ({
      ...p,
      enabled: p.id === 'groq',
    }));
    await store.saveProviders(providers);
    await store.saveApiKeys([makeActiveKey('gk-sec', 'groq', 'gsk_sec', 'api.groq.com')]);

    const settings = (await store.getGatewaySettings())!;
    settings.security.gatewayApiKeys = ['admin-secret-d17'];
    await store.saveGatewaySettings(settings);

    const gw = openAccessApp(store);
    const srv = await startTestServer(gw.app);
    try {
      // Mint an agent key with dailyRequestLimit: 1
      const mintRes = await origFetch(`${srv.baseUrl}/api/settings/agent-keys`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: 'Bearer admin-secret-d17',
        },
        body: JSON.stringify({
          label: 'budget-agent',
          role: 'agent',
          dailyRequestLimit: 1,
          dailyTokenLimit: 10000,
          requirePrivacy: false,
        }),
      });
      expect(mintRes.status).toBe(201);
      const { rawToken } = (await mintRes.json()) as { rawToken: string };

      // Dashboard sync & replay reject agent role with 403
      const syncAgent = await origFetch(`${srv.baseUrl}/api/dashboard/sync`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rawToken}` },
      });
      expect(syncAgent.status).toBe(403);

      const replayAgent = await origFetch(`${srv.baseUrl}/api/dashboard/logs/fake-id/replay`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rawToken}` },
      });
      expect(replayAgent.status).toBe(403);

      // Non-inference endpoints must NOT consume agent's 1-request budget
      expect(
        (await origFetch(`${srv.baseUrl}/v1/models`, { headers: { Authorization: `Bearer ${rawToken}` } })).status,
      ).toBe(200);
      expect(
        (await origFetch(`${srv.baseUrl}/mcp`, { headers: { Authorization: `Bearer ${rawToken}` } })).status,
      ).toBe(200);
      expect(
        (
          await origFetch(`${srv.baseUrl}/v1/messages/count_tokens`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', Authorization: `Bearer ${rawToken}` },
            body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }),
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await origFetch(`${srv.baseUrl}/mcp`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', Authorization: `Bearer ${rawToken}` },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name: 'list_models', arguments: {} },
            }),
          })
        ).status,
      ).toBe(200);

      // Mock upstream for 1 MCP ask_model call (consumes the 1 allowed request)
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        if (String(input).startsWith(srv.baseUrl)) return origFetch(input, init);
        return new Response(
          JSON.stringify({
            id: 'mcp-1',
            choices: [{ message: { role: 'assistant', content: 'mcp ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });

      const firstAsk = await origFetch(`${srv.baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${rawToken}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'ask_model', arguments: { prompt: 'hello' } },
        }),
      });
      expect(firstAsk.status).toBe(200);

      // Batch JSON-RPC containing compare_models is now blocked with 429 agent_budget_exceeded!
      const secondBatch = await origFetch(`${srv.baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${rawToken}` },
        body: JSON.stringify([
          { jsonrpc: '2.0', id: 3, method: 'tools/list' },
          {
            jsonrpc: '2.0',
            id: 4,
            method: 'tools/call',
            params: {
              name: 'compare_models',
              arguments: { prompt: 'hi', models: ['auto', 'groq/openai/gpt-oss-120b'] },
            },
          },
        ]),
      });
      expect(secondBatch.status).toBe(429);
      const batchErr = (await secondBatch.json()) as { error?: { code?: string } };
      expect(batchErr.error?.code).toBe('agent_budget_exceeded');
    } finally {
      await srv.close();
    }
  });

  it('Gate2-Regression: POST /v1/messages with ScopedAgentKey dailyRequestLimit=1 must not double-charge budget via duplicate /v1 authMiddleware', async () => {
    const providers = (await store.getProviders())!.map((p) => ({
      ...p,
      enabled: p.id === 'openrouter',
    }));
    await store.saveProviders(providers);
    await store.saveApiKeys([makeActiveKey('or-anth-budget', 'openrouter', 'sk-or-anth', 'openrouter.ai')]);

    const settings = (await store.getGatewaySettings())!;
    settings.security.gatewayApiKeys = ['admin-secret-anth'];
    await store.saveGatewaySettings(settings);

    const gw = openAccessApp(store);
    const srv = await startTestServer(gw.app);
    try {
      const mintRes = await origFetch(`${srv.baseUrl}/api/settings/agent-keys`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: 'Bearer admin-secret-anth',
        },
        body: JSON.stringify({
          label: 'anth-limit-1',
          role: 'agent',
          dailyRequestLimit: 1,
          dailyTokenLimit: 10000,
          requirePrivacy: false,
        }),
      });
      expect(mintRes.status).toBe(201);
      const { rawToken } = (await mintRes.json()) as { rawToken: string };

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        if (String(input).startsWith(srv.baseUrl)) return origFetch(input, init);
        return new Response(
          JSON.stringify({
            id: 'anth-ok-1',
            choices: [{ message: { role: 'assistant', content: 'hello anthropic' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });

      const firstMsg = await origFetch(`${srv.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${rawToken}`,
        },
        body: JSON.stringify({
          model: 'openrouter/openrouter/free',
          max_tokens: 64,
          messages: [{ role: 'user', content: 'first call' }],
        }),
      });
      expect(firstMsg.status).toBe(200);

      const secondMsg = await origFetch(`${srv.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${rawToken}`,
        },
        body: JSON.stringify({
          model: 'openrouter/openrouter/free',
          max_tokens: 64,
          messages: [{ role: 'user', content: 'second call' }],
        }),
      });
      expect(secondMsg.status).toBe(429);
    } finally {
      await srv.close();
    }
  });

  it('Gate2-B2: RouterService coalesced in-flight requests isolate single-caller abort without premature eviction and abort shared flightSignal cleanly when all callers abort', async () => {
    const providers = (await store.getProviders())!.map((p) => ({
      ...p,
      enabled: p.id === 'groq',
    }));
    await store.saveProviders(providers);
    await store.saveModels([
      {
        id: 'b2-coalesce-model',
        providerId: 'groq',
        displayName: 'B2 Coalesce Model',
        weight: 10,
        tier: 'MEDIUM',
        isClassifier: false,
        enabled: true,
        limits: { rpm: 30, rpd: 1000, tpm: 100000, tpd: 1000000 },
        isFreeVerified: true,
      },
    ]);
    await store.saveApiKeys([makeActiveKey('gk-b2', 'groq', 'gsk_b2_test', 'api.groq.com')]);

    const settings = (await store.getGatewaySettings())!;
    settings.routing.hedgingEnabled = false;
    settings.analyzer.hybridClassifierEnabled = false;
    settings.responseCache = {
      enabled: true,
      ttlSec: 60,
      coalesceInFlight: true,
    };
    await store.saveGatewaySettings(settings);

    const gw = openAccessApp(store);

    // Scenario A: Caller 1 abort isolation + no premature inFlight eviction
    let scenarioAFetchCalls = 0;
    let scenarioASignalAborted = false;
    let markScenarioAFetchStarted!: () => void;
    const scenarioAFetchStarted = new Promise<void>((resolve) => {
      markScenarioAFetchStarted = resolve;
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      scenarioAFetchCalls += 1;
      const sig = init?.signal as AbortSignal | undefined;
      sig?.addEventListener('abort', () => {
        scenarioASignalAborted = true;
      });
      markScenarioAFetchStarted();
      await new Promise((r) => setTimeout(r, 120));
      if (sig?.aborted) {
        scenarioASignalAborted = true;
        throw new DOMException('Aborted', 'AbortError');
      }
      return new Response(
        JSON.stringify({
          id: 'b2-scenario-a',
          choices: [{ message: { role: 'assistant', content: 'coalesced-ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 6, completion_tokens: 3, total_tokens: 9 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const reqA = {
      model: 'auto',
      messages: [{ role: 'user' as const, content: 'gate2-b2-scenario-a' }],
    };
    const c1 = new AbortController();
    const c2 = new AbortController();
    const c3 = new AbortController();

    const p1 = gw.routerService.routeChatCompletion({ request: reqA, signal: c1.signal });
    const p2 = gw.routerService.routeChatCompletion({ request: reqA, signal: c2.signal });

    await scenarioAFetchStarted;
    setTimeout(() => c1.abort(), 15);

    const p3Promise = new Promise<Awaited<ReturnType<typeof gw.routerService.routeChatCompletion>>>(
      (resolve) => {
        setTimeout(() => {
          resolve(gw.routerService.routeChatCompletion({ request: reqA, signal: c3.signal }));
        }, 40);
      },
    );

    const [r1, r2, r3] = await Promise.all([p1, p2, p3Promise]);
    expect(scenarioAFetchCalls).toBe(1);
    expect(scenarioASignalAborted).toBe(false);
    expect(r1.ok).toBe(false);
    expect(r1.ok === false && r1.statusCode).toBe(499);
    expect(r2.ok).toBe(true);
    expect(r2.ok && r2.cacheStatus).toBe('COALESCED');
    expect(r3.ok).toBe(true);
    expect(r3.ok && r3.cacheStatus).toBe('COALESCED');

    // Scenario B: All waiters abort -> shared flightSignal aborts cleanly without UnhandledPromiseRejection
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    try {
      let scenarioBFetchCalls = 0;
      let capturedFetchSignal: AbortSignal | undefined;
      let markScenarioBFetchStarted!: () => void;
      const scenarioBFetchStarted = new Promise<void>((resolve) => {
        markScenarioBFetchStarted = resolve;
      });

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
        scenarioBFetchCalls += 1;
        capturedFetchSignal = init?.signal as AbortSignal | undefined;
        markScenarioBFetchStarted();
        await new Promise((r) => setTimeout(r, 120));
        if (capturedFetchSignal?.aborted) {
          throw new DOMException('Upstream aborted', 'AbortError');
        }
        return new Response(
          JSON.stringify({
            id: 'b2-scenario-b',
            choices: [{ message: { role: 'assistant', content: 'should-not-win' }, finish_reason: 'stop' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });

      const reqB = {
        model: 'auto',
        messages: [{ role: 'user' as const, content: 'gate2-b2-scenario-b' }],
      };
      const b1 = new AbortController();
      const b2 = new AbortController();

      const bp1 = gw.routerService.routeChatCompletion({ request: reqB, signal: b1.signal });
      const bp2 = gw.routerService.routeChatCompletion({ request: reqB, signal: b2.signal });

      await scenarioBFetchStarted;
      b1.abort();
      expect(capturedFetchSignal?.aborted).toBe(false);
      b2.abort();
      expect(capturedFetchSignal?.aborted).toBe(true);

      const [br1, br2] = await Promise.all([bp1, bp2]);
      expect(scenarioBFetchCalls).toBe(1);
      expect(br1.ok).toBe(false);
      expect(br1.ok === false && br1.statusCode).toBe(499);
      expect(br2.ok).toBe(false);
      expect(br2.ok === false && br2.statusCode).toBe(499);

      // Wait for slow mocked fetch timer to finish and verify no unhandled rejection occurred
      await new Promise((r) => setTimeout(r, 140));
      expect(unhandledRejections).toEqual([]);

      // Also verify direct ResponseCacheService execute() rejection after all callers abort causes no unhandledRejection
      const cacheSvc = new ResponseCacheService(store);
      const d1 = new AbortController();
      const d2 = new AbortController();
      let directFlightAborted = false;
      let markDirectExecStarted!: () => void;
      const directExecStarted = new Promise<void>((resolve) => {
        markDirectExecStarted = resolve;
      });
      const runRejectingExecute = (sig?: AbortSignal) =>
        cacheSvc.resolveWithCache({
          request: { model: 'auto', messages: [{ role: 'user', content: 'b2-late-reject' }] },
          settings,
          signal: sig,
          fallbackAnalysis: {
            severity: 'LOW',
            priority: 1,
            taskType: 'general',
            weight: 1,
            reason: 'test',
            stage: 'heuristic',
            heuristicScore: 1,
          },
          estimatedInputTokens: 5,
          providers: new Map(providers.map((p) => [p.id, p])),
          models: [],
          execute: async (flightSig) => {
            flightSig?.addEventListener('abort', () => {
              directFlightAborted = true;
            });
            markDirectExecStarted();
            await new Promise((r) => setTimeout(r, 60));
            throw new Error('Late execute rejection after all callers aborted');
          },
        });

      const dp1 = runRejectingExecute(d1.signal);
      const dp2 = runRejectingExecute(d2.signal);
      await directExecStarted;
      d1.abort();
      d2.abort();
      const [dr1, dr2] = await Promise.all([dp1, dp2]);
      expect(directFlightAborted).toBe(true);
      expect(dr1.ok === false && dr1.statusCode).toBe(499);
      expect(dr2.ok === false && dr2.statusCode).toBe(499);

      await new Promise((r) => setTimeout(r, 90));
      expect(unhandledRejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });

  it('Gate2-Challenger-D008: mixed 413 TPM cooldown + trailing 400 and single 400/1211 unknown-model quarantine both return 503 instead of 400', async () => {
    // 1. Mixed 413 TPM (COOLDOWN_60S) + trailing 400 (CLIENT_BAD_REQUEST) -> 503
    const providers = (await store.getProviders())!.map((p) => ({
      ...p,
      enabled: p.id === 'groq' || p.id === 'google_gemini',
    }));
    await store.saveProviders(providers);
    await store.saveModels([
      {
        id: 'm-groq-413',
        providerId: 'groq',
        displayName: 'Groq 413',
        weight: 10,
        tier: 'MEDIUM',
        isClassifier: false,
        enabled: true,
        limits: { rpm: 30, rpd: 500, tpm: null, tpd: null },
        isFreeVerified: true,
      },
      {
        id: 'm-gem-400',
        providerId: 'google_gemini',
        displayName: 'Gem 400',
        weight: 5,
        tier: 'MEDIUM',
        isClassifier: false,
        enabled: true,
        limits: { rpm: 30, rpd: 500, tpm: null, tpd: null },
        isFreeVerified: true,
      },
    ]);
    await store.saveApiKeys([
      makeActiveKey('k-g-413', 'groq', 'gsk_c8', 'api.groq.com'),
      makeActiveKey('k-gem-400', 'google_gemini', 'AIzaC8', 'generativelanguage.googleapis.com'),
    ]);

    const gw1 = openAccessApp(store);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('groq')) {
        return new Response(
          JSON.stringify({
            error: {
              message: 'Request too large on tokens per minute (TPM): Limit 8000, rate_limit_exceeded',
            },
          }),
          { status: 413, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ error: { message: 'Invalid parameter foo' } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      );
    });

    const mixed413And400 = await gw1.routerService.routeChatCompletion({
      request: { model: 'auto', messages: [{ role: 'user', content: 'd008-413-400' }] },
    });
    expect(mixed413And400.ok).toBe(false);
    if (!mixed413And400.ok) {
      expect(mixed413And400.statusCode).toBe(503);
      expect(mixed413And400.attempts.some((a) => a.actionTaken.startsWith('COOLDOWN_'))).toBe(true);
      expect(mixed413And400.attempts.some((a) => a.actionTaken === 'CLIENT_BAD_REQUEST')).toBe(true);
    }

    // 2. Single 400 code 1211 Unknown Model (QUARANTINED_UNTIL_DAILY_SYNC) -> 503
    const store2 = new MemoryCacheyStore();
    const zaiProviders = getSeedProviders({}).map((p) => ({
      ...p,
      enabled: p.id === 'zai_glm',
    }));
    await store2.saveProviders(zaiProviders);
    await store2.saveModels([
      {
        id: 'glm-retired-1211',
        providerId: 'zai_glm',
        displayName: 'GLM Retired',
        weight: 8,
        tier: 'MEDIUM',
        isClassifier: false,
        enabled: true,
        limits: { rpm: 20, rpd: 500, tpm: null, tpd: null },
        isFreeVerified: true,
      },
    ]);
    await store2.saveApiKeys([makeActiveKey('k-zai-1211', 'zai_glm', 'zai_secret', 'api.z.ai')]);
    await store2.saveGatewaySettings((await store.getGatewaySettings())!);

    const gw2 = openAccessApp(store2);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ error: { code: '1211', message: 'Unknown Model, please check the model code.' } }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      ),
    );

    const single1211 = await gw2.routerService.routeChatCompletion({
      request: { model: 'auto', messages: [{ role: 'user', content: 'd008-1211' }] },
    });
    expect(single1211.ok).toBe(false);
    if (!single1211.ok) {
      expect(single1211.statusCode).toBe(503);
      expect(single1211.attempts).toHaveLength(1);
      expect(single1211.attempts[0].actionTaken).toBe('QUARANTINED_UNTIL_DAILY_SYNC');
    }
  });

  it('Gate2-Challenger-D017: ScopedAgentKey dailyRequestLimit=1 ignores invalid 400 payloads on /v1/embeddings, /v1/responses, and /v1/chat/completions, allows next valid request, and enforces 429 afterwards', async () => {
    const providers = (await store.getProviders())!.map((p) => ({
      ...p,
      enabled: p.id === 'groq',
    }));
    await store.saveProviders(providers);
    const models = getSeedModels();
    models.push({
      id: 'embed-challenger-1',
      providerId: 'groq',
      displayName: 'Embed Challenger',
      weight: 5,
      tier: 'LOW',
      isClassifier: false,
      enabled: true,
      capabilities: { embeddings: true, tools: false },
      limits: { rpm: 30, rpd: 500, tpm: null, tpd: null },
      isFreeVerified: true,
    });
    await store.saveModels(models);
    await store.saveApiKeys([makeActiveKey('gk-ch17', 'groq', 'gsk_ch17', 'api.groq.com')]);

    const settings = (await store.getGatewaySettings())!;
    settings.security.gatewayApiKeys = ['admin-ch17'];
    await store.saveGatewaySettings(settings);

    const gw = openAccessApp(store);
    const srv = await startTestServer(gw.app);
    try {
      const mintRes = await origFetch(`${srv.baseUrl}/api/settings/agent-keys`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: 'Bearer admin-ch17',
        },
        body: JSON.stringify({
          label: 'challenger-limit-1',
          role: 'agent',
          dailyRequestLimit: 1,
          dailyTokenLimit: 10000,
          requirePrivacy: false,
        }),
      });
      expect(mintRes.status).toBe(201);
      const { rawToken } = (await mintRes.json()) as { rawToken: string };

      let upstreamCalls = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.startsWith(srv.baseUrl)) return origFetch(input, init);
        upstreamCalls += 1;
        return new Response(
          JSON.stringify({
            object: 'list',
            data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }],
            usage: { prompt_tokens: 3, total_tokens: 3 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });

      const invalidPayloads: Array<{ path: string; body: unknown }> = [
        { path: '/v1/embeddings', body: { model: 'auto', input: false } },
        { path: '/v1/embeddings', body: { model: 'auto', input: [] } },
        { path: '/v1/embeddings', body: { model: 'auto', input: '   ' } },
        { path: '/v1/responses', body: { model: 'auto', input: {} } },
        {
          path: '/v1/chat/completions',
          body: { model: 'auto', messages: [{ role: 'invalid_role', content: 'hi' }] },
        },
      ];

      for (const item of invalidPayloads) {
        const badRes = await origFetch(`${srv.baseUrl}${item.path}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            Authorization: `Bearer ${rawToken}`,
          },
          body: JSON.stringify(item.body),
        });
        expect(badRes.status).toBe(400);
      }
      expect(upstreamCalls).toBe(0);

      // Valid inference call succeeds using the 1 allowed request budget
      const validRes = await origFetch(`${srv.baseUrl}/v1/embeddings`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${rawToken}`,
        },
        body: JSON.stringify({ model: 'embed-challenger-1', input: 'valid text' }),
      });
      expect(validRes.status).toBe(200);
      expect(upstreamCalls).toBe(1);

      // Subsequent valid inference call is blocked with 429 agent_budget_exceeded
      const exhaustedRes = await origFetch(`${srv.baseUrl}/v1/embeddings`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${rawToken}`,
        },
        body: JSON.stringify({ model: 'embed-challenger-1', input: 'second valid text' }),
      });
      expect(exhaustedRes.status).toBe(429);
      const exhaustedJson = (await exhaustedRes.json()) as { error?: { code?: string } };
      expect(exhaustedJson.error?.code).toBe('agent_budget_exceeded');
      expect(upstreamCalls).toBe(1);
    } finally {
      await srv.close();
    }
  });
});
