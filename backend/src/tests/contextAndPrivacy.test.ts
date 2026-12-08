import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getDefaultGatewaySettings,
  getSeedModels,
  getSeedProviders,
} from '../config/freeTierCatalog';
import { AuditLoggerService } from '../core/auditLogger.service';
import { CircuitBreakerService } from '../core/circuitBreaker.service';
import { ContextTrimmerService } from '../core/contextTrimmer.service';
import { PromptAnalyzerService } from '../core/promptAnalyzer.service';
import { QuotaService } from '../core/quota.service';
import { RouterService } from '../core/router.service';
import { ValidatorService } from '../core/validator.service';
import { encryptSecret, maskApiKey } from '../storage/crypto';
import { MemoryCacheyStore } from './memoryStore';

describe('ContextTrimmerService, Routing Profiles, Privacy Guard & Named Combos (US4)', () => {
  let store: MemoryCacheyStore;
  let router: RouterService;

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
      maxFailoverHops: 6,
      hedgingEnabled: false,
      waitOnCooldown: false,
      freeOnlyGuard: true,
    });
    settings.analyzer.hybridClassifierEnabled = false;
    await store.saveGatewaySettings(settings);

    await store.saveApiKeys([
      {
        id: 'gem-1',
        providerId: 'google_gemini',
        alias: 'gem-1',
        encryptedKey: encryptSecret('AIza_priv_1'),
        maskedPreview: maskApiKey('AIza_priv_1'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'groq-1',
        providerId: 'groq',
        alias: 'groq-1',
        encryptedKey: encryptSecret('gsk_priv_1'),
        maskedPreview: maskApiKey('gsk_priv_1'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'nim-1',
        providerId: 'nvidia_nim',
        alias: 'nim-1',
        encryptedKey: encryptSecret('nvapi_priv_1'),
        maskedPreview: maskApiKey('nvapi_priv_1'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
    ]);

    const auditLogger = new AuditLoggerService(store);
    const validator = new ValidatorService(store, auditLogger);
    const quotaService = new QuotaService(store);
    const circuitBreaker = new CircuitBreakerService(store, validator, auditLogger);
    const analyzer = new PromptAnalyzerService(store, quotaService, circuitBreaker);
    router = new RouterService(store, analyzer, quotaService, circuitBreaker);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('compacts noisy tool outputs while stripping ANSI, collapsing \\r/duplicates, and preserving stack traces', () => {
    const trimmer = new ContextTrimmerService();
    const longFiller = Array.from({ length: 400 }, (_, i) =>
      `\x1b[32mline ${i}\x1b[0m: Building module ok`,
    ).join('\n');
    const noisyToolLog = [
      'Starting compile...\rProgress 10%\rProgress 100%',
      'PASS unit check',
      'PASS unit check',
      'PASS unit check',
      longFiller,
      'TypeError: Cannot read property "x" of undefined\n    at Runner.exec (/app/src/runner.ts:42:11)',
    ].join('\n');

    const res = trimmer.trimMessages(
      [
        { role: 'user', content: 'Fix failing test' },
        { role: 'tool', tool_call_id: 'call_1', content: noisyToolLog },
      ],
      { enabled: true, maxToolMessageBytes: 1200, stripAnsi: true, collapseRepeats: true },
    );

    expect(res.trimmedMessages).toBe(1);
    expect(res.bytesSaved).toBeGreaterThan(500);
    expect(res.estimatedTokensSaved).toBeGreaterThan(100);
    const out = String(res.messages[1].content);
    expect(out).not.toContain('\x1b[');
    expect(out).not.toContain('Progress 10%\r');
    expect(out).toContain('TypeError: Cannot read property "x" of undefined');
    expect(out).toContain('at Runner.exec (/app/src/runner.ts:42:11)');
  });

  it('enforces freeOnlyGuard and requirePrivacy filtering under single auto selector (blocking trainsOnPrompts: true providers)', async () => {
    const models = (await store.getModels())!;
    models.push({
      id: 'paid/gpt-5',
      providerId: 'groq',
      displayName: 'Paid GPT-5',
      weight: 10,
      tier: 'CRITICAL',
      isClassifier: false,
      enabled: true,
      costTier: 'paid',
      limits: { rpm: 10, rpd: 100, tpm: null, tpd: null },
      isFreeVerified: false,
    });
    await store.saveModels(models);

    // Paid model rejected immediately when freeOnlyGuard=true
    const paidRes = await router.routeChatCompletion({
      request: { model: 'paid/gpt-5', messages: [{ role: 'user', content: 'hi' }] },
    });
    expect(paidRes.ok).toBe(false);

    // requirePrivacy=true with model=auto MUST skip google_gemini (trainsOnPrompts: true) and route to groq/nim (trainsOnPrompts: false)
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'private ok' } }] }),
        { status: 200 },
      ),
    );
    const privRes = await router.routeChatCompletion({
      requirePrivacy: true,
      request: {
        model: 'auto',
        messages: [{ role: 'user', content: 'Analyze confidential architectural trade secret.' }],
      },
    });
    expect(privRes.ok).toBe(true);
    if (privRes.ok) {
      expect(privRes.provider.id).not.toBe('google_gemini');
      expect(privRes.provider.trainsOnPrompts).toBe(false);
    }
  });

  it('dynamically routes vision, reasoning, coding, fast, long, and spread requests through single auto selector', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'routed ok' } }] }),
        { status: 200 },
      ),
    );

    const visionRes = await router.routeChatCompletion({
      request: {
        model: 'auto',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'describe chart' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
            ],
          },
        ],
      },
    });
    expect(visionRes.ok).toBe(true);
    if (visionRes.ok) {
      expect(visionRes.analysis.selectedStrategy).toBe('vision');
      expect(visionRes.model.capabilities?.vision).toBe(true);
    }

    const reasonRes = await router.routeChatCompletion({
      request: {
        model: 'auto',
        reasoning_effort: 'high',
        messages: [{ role: 'user', content: 'prove theorem step by step' }],
      },
    });
    expect(reasonRes.ok).toBe(true);
    if (reasonRes.ok) {
      expect(reasonRes.analysis.selectedStrategy).toBe('reasoning');
      expect(reasonRes.model.capabilities?.reasoning).toBe(true);
    }

    const codingRes = await router.routeChatCompletion({
      request: {
        model: 'auto',
        messages: [{ role: 'user', content: 'Implement a Rust parser and unit test for CLI flags' }],
      },
    });
    expect(codingRes.ok).toBe(true);
    if (codingRes.ok) {
      expect(codingRes.analysis.selectedStrategy).toBe('coding');
      expect(
        codingRes.model.codingOptimized ||
          codingRes.model.tier === 'HIGH' ||
          codingRes.model.tier === 'CRITICAL',
      ).toBeTruthy();
    }

    const fastRes = await router.routeChatCompletion({
      request: { model: 'auto', messages: [{ role: 'user', content: 'Fix typo: hello world' }] },
    });
    expect(fastRes.ok).toBe(true);
    if (fastRes.ok) expect(fastRes.analysis.selectedStrategy).toBe('fast');

    const longRes = await router.routeChatCompletion({
      request: {
        model: 'auto',
        messages: [{ role: 'user', content: 'Summarize book '.repeat(20000) }],
      },
    });
    expect(longRes.ok).toBe(true);
    if (longRes.ok) {
      expect(longRes.analysis.selectedStrategy).toBe('long');
      expect(longRes.model.contextWindow).toBeGreaterThanOrEqual(131072);
    }

    const spreadProviders = new Set<string>();
    for (let i = 0; i < 3; i++) {
      const sRes = await router.routeChatCompletion({
        spreadSession: true,
        sessionKey: 'sticky-ignored-when-spread',
        request: { model: 'auto', messages: [{ role: 'user', content: `spread call ${i}` }] },
      });
      if (sRes.ok) spreadProviders.add(sRes.provider.id);
    }
    expect(spreadProviders.size).toBeGreaterThanOrEqual(2);
  });

  it('honors named combos (chain:<name>), sticky sessions, and single adaptive max_tokens retry on context overflow', async () => {
    await store.saveRoutingCombos([
      {
        name: 'custom-chain',
        description: 'NIM then Groq',
        legs: [
          { providerId: 'nvidia_nim', modelId: 'qwen/qwen2.5-coder-32b-instruct' },
          { providerId: 'groq', modelId: 'openai/gpt-oss-120b' },
        ],
        fallbackToAuto: false,
        requirePrivacy: true,
      },
    ]);

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      // Leg 1 fails with context_length_exceeded -> adaptive retry halves max_tokens!
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { message: 'context_length_exceeded: maximum context length 32768', code: 400 },
          }),
          { status: 400 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'retried smaller max_tokens ok' } }] }),
          { status: 200 },
        ),
      )
      // Sticky session call reuses the winning model
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'sticky hit' } }] }),
          { status: 200 },
        ),
      );

    const res = await router.routeChatCompletion({
      sessionKey: 'sess-abc',
      request: {
        model: 'chain:custom-chain',
        max_tokens: 4096,
        messages: [{ role: 'user', content: 'Refactor large module' }],
      },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.provider.id).toBe('nvidia_nim');
    expect(res.model.id).toBe('qwen/qwen2.5-coder-32b-instruct');

    // Verify learnedPromptCap persisted onto model
    const updatedModels = (await store.getModels())!;
    const updatedNim = updatedModels.find(
      (m) => m.providerId === 'nvidia_nim' && m.id === 'qwen/qwen2.5-coder-32b-instruct',
    );
    expect(updatedNim?.learnedMaxTokens).toBeLessThan(4096);
    expect(updatedNim?.learnedPromptCap).toBeGreaterThan(0);

    // Sticky session stays on nvidia_nim
    const stickyRes = await router.routeChatCompletion({
      sessionKey: 'sess-abc',
      request: {
        model: 'auto',
        messages: [{ role: 'user', content: 'Follow up question' }],
      },
    });
    expect(stickyRes.ok).toBe(true);
    if (stickyRes.ok) {
      expect(stickyRes.provider.id).toBe('nvidia_nim');
    }
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });
});
