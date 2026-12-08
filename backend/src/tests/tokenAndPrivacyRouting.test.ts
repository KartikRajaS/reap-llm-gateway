import { afterEach, describe, expect, it, vi } from 'vitest';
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
import { prepareChatPayload } from '../providers/openaiCompatible.adapter';
import { isStrictlyFreeModel } from '../providers/provider.registry';
import { encryptSecret, maskApiKey } from '../storage/crypto';
import { MemoryCacheyStore } from './memoryStore';

describe('Token normalization, OpenRouter ZDR gating & retired NIM model', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('normalizes max_completion_tokens into max_tokens and never sends both', () => {
    const gemini = getSeedProviders({}).find((p) => p.id === 'google_gemini')!;

    const bothPayload = prepareChatPayload(gemini, 'gemini-2.5-flash', {
      model: 'gemini-2.5-flash',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 4096,
      max_completion_tokens: 1024,
    });
    expect(bothPayload.max_tokens).toBe(1024);
    expect('max_completion_tokens' in bothPayload).toBe(false);

    const onlyCompPayload = prepareChatPayload(gemini, 'gemini-2.5-flash', {
      model: 'gemini-2.5-flash',
      messages: [{ role: 'user', content: 'hi' }],
      max_completion_tokens: 2048,
    });
    expect(onlyCompPayload.max_tokens).toBe(2048);
    expect('max_completion_tokens' in onlyCompPayload).toBe(false);
  });

  it('attaches skip_thought_signature_validator for Gemini tool_calls lacking thought_signature', () => {
    const providers = getSeedProviders({});
    const gemini = providers.find((p) => p.id === 'google_gemini')!;
    const groq = providers.find((p) => p.id === 'groq')!;

    const originalMessages = [
      { role: 'user' as const, content: 'run tool' },
      {
        role: 'assistant' as const,
        content: null,
        tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'ls', arguments: '{}' } }],
      },
      { role: 'tool' as const, tool_call_id: 'tc1', content: 'ok' },
    ];

    const geminiPayload = prepareChatPayload(gemini, 'gemini-3.6-flash', {
      model: 'gemini-3.6-flash',
      messages: originalMessages,
    });
    const patchedCall = (geminiPayload.messages[1].tool_calls?.[0] as Record<string, any>)!;
    expect(patchedCall.extra_content?.google?.thought_signature).toBe(
      'skip_thought_signature_validator',
    );
    // Original messages and non-Gemini payloads must remain untouched
    expect((originalMessages[1].tool_calls?.[0] as Record<string, any>).extra_content).toBeUndefined();
    const groqPayload = prepareChatPayload(groq, 'qwen/qwen3.8-27b', {
      model: 'qwen/qwen3.8-27b',
      messages: originalMessages,
    });
    expect((groqPayload.messages[1].tool_calls?.[0] as Record<string, any>).extra_content).toBeUndefined();
  });

  it('excludes non-chat media/guard/embed/TTS/alias models across Gemini, Groq, NIM & BazaarLink', () => {
    const providers = getSeedProviders({});
    const byId = new Map(providers.map((p) => [p.id, p]));

    expect(isStrictlyFreeModel(byId.get('google_gemini')!, { id: 'gemini-2.5-flash-image' })).toBe(false);
    expect(isStrictlyFreeModel(byId.get('google_gemini')!, { id: 'gemini-3.5-transcribe' })).toBe(false);
    expect(isStrictlyFreeModel(byId.get('google_gemini')!, { id: 'gemini-3.6-flash' })).toBe(true);

    expect(isStrictlyFreeModel(byId.get('groq')!, { id: 'canopylabs/orpheus-v1-english' })).toBe(false);
    expect(isStrictlyFreeModel(byId.get('groq')!, { id: 'qwen/qwen3.8-27b' })).toBe(true);

    expect(isStrictlyFreeModel(byId.get('nvidia_nim')!, { id: 'fastino/gliner2-pii' })).toBe(false);
    expect(isStrictlyFreeModel(byId.get('nvidia_nim')!, { id: 'nvidia/nvclip' })).toBe(false);
    expect(isStrictlyFreeModel(byId.get('nvidia_nim')!, { id: 'nvidia/llama-3.1-nemoguard-8b-topic-control' })).toBe(false);
    expect(isStrictlyFreeModel(byId.get('nvidia_nim')!, { id: 'nvidia/llama-3.1-nemotron-70b-instruct' })).toBe(false);
    expect(isStrictlyFreeModel(byId.get('nvidia_nim')!, { id: 'mistralai/mistral-large-4-1t-a52b' })).toBe(true);

    expect(isStrictlyFreeModel(byId.get('bazaarlink')!, { id: 'auto:free' })).toBe(false);
    expect(isStrictlyFreeModel(byId.get('bazaarlink')!, { id: 'deepseek-flash-free' })).toBe(false);
    expect(isStrictlyFreeModel(byId.get('bazaarlink')!, { id: 'deepseek/deepseek-flash-free:free' })).toBe(false);
    expect(isStrictlyFreeModel(byId.get('bazaarlink')!, { id: 'deepseek/deepseek-flash-free' })).toBe(true);
  });

  it('marks retired nvidia/llama-3.1-nemotron-70b-instruct disabled and deprecated', () => {
    const retired = getSeedModels().find((m) => m.id === 'nvidia/llama-3.1-nemotron-70b-instruct');
    expect(retired).toBeDefined();
    expect(retired?.enabled).toBe(false);
    expect(retired?.deprecated).toBe(true);
  });

  it('only forces OpenRouter ZDR when privacy is explicitly required (requirePrivacy)', async () => {
    const store = new MemoryCacheyStore();
    const providers = getSeedProviders({}).map((p) => ({
      ...p,
      enabled: p.id === 'openrouter',
    }));
    await store.saveProviders(providers);
    await store.saveModels(getSeedModels());
    const settings = getDefaultGatewaySettings({
      gatewayApiKeys: [],
      redactSecretsInLogs: true,
      logRetentionMax: 5000,
      maxFailoverHops: 4,
      hedgingEnabled: false,
      waitOnCooldown: false,
    });
    settings.analyzer.hybridClassifierEnabled = false;
    await store.saveGatewaySettings(settings);

    await store.saveApiKeys([
      {
        id: 'or-zdr-test',
        providerId: 'openrouter',
        alias: 'or-1',
        encryptedKey: encryptSecret('sk-or-test'),
        maskedPreview: maskApiKey('sk-or-test'),
        pinnedHost: 'openrouter.ai',
        status: 'ACTIVE',
        ignored: false,
        maxConcurrent: 2,
        createdAt: new Date().toISOString(),
      },
    ]);

    const auditLogger = new AuditLoggerService(store);
    const validator = new ValidatorService(store, auditLogger);
    const quotaService = new QuotaService(store);
    const circuitBreaker = new CircuitBreakerService(store, validator, auditLogger);
    const analyzer = new PromptAnalyzerService(store, quotaService, circuitBreaker);
    const router = new RouterService(store, analyzer, quotaService, circuitBreaker);

    const seenBodies: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      seenBodies.push(JSON.parse(String(init?.body || '{}')));
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-1',
          model: 'openrouter/free',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    await router.routeChatCompletion({
      request: {
        model: 'auto',
        messages: [{ role: 'user', content: 'write code' }],
        max_completion_tokens: 512,
      },
    });
    expect(seenBodies[0].provider).toBeUndefined();
    expect(seenBodies[0].max_tokens).toBe(512);
    expect(seenBodies[0].max_completion_tokens).toBeUndefined();

    await router.routeChatCompletion({
      requirePrivacy: true,
      request: {
        model: 'auto',
        messages: [{ role: 'user', content: 'private prompt' }],
      },
    });
    expect(seenBodies[1].provider).toEqual({ data_collection: 'deny', zdr: true });
  });

  it('applies OpenRouter sharedLimits.rpd updates across all shared models including openrouter/free', () => {
    const openrouter = getSeedProviders({}).find((p) => p.id === 'openrouter')!;
    const openrouterFree = getSeedModels().find(
      (m) => m.providerId === 'openrouter' && m.id === 'openrouter/free',
    )!;
    const quotaService = new QuotaService(new MemoryCacheyStore());

    expect(quotaService.effectiveLimits(openrouter, openrouterFree).rpd).toBe(50);

    const toppedUp = {
      ...openrouter,
      sharedLimits: { ...openrouter.sharedLimits!, rpd: 1000 },
    };
    const staleModel = {
      ...openrouterFree,
      limits: { ...openrouterFree.limits, rpd: 50 },
    };
    expect(quotaService.effectiveLimits(toppedUp, staleModel).rpd).toBe(1000);
  });
});
