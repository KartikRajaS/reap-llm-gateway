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
import { ValidatorService } from '../core/validator.service';
import { encryptSecret, maskApiKey } from '../storage/crypto';
import { MemoryCacheyStore } from './memoryStore';

describe('PromptAnalyzerService', () => {
  let store: MemoryCacheyStore;
  let analyzer: PromptAnalyzerService;

  beforeEach(async () => {
    store = new MemoryCacheyStore();
    await store.saveProviders(getSeedProviders({}));
    await store.saveModels(getSeedModels());
    await store.saveGatewaySettings(
      getDefaultGatewaySettings({
        gatewayApiKeys: [],
        redactSecretsInLogs: true,
        logRetentionMax: 5000,
        maxFailoverHops: 6,
      }),
    );

    const auditLogger = new AuditLoggerService(store);
    const validator = new ValidatorService(store, auditLogger);
    const quotaService = new QuotaService(store);
    const circuitBreaker = new CircuitBreakerService(store, validator, auditLogger);
    analyzer = new PromptAnalyzerService(store, quotaService, circuitBreaker);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('classifies simple typo/formatting prompts as LOW severity', () => {
    const res = analyzer.analyzeHeuristic([
      { role: 'user', content: 'Fix typo in this comment: hello world' },
    ]);
    expect(res.severity).toBe('LOW');
    expect(res.weight).toBeLessThanOrEqual(3);
    expect(res.stage).toBe('heuristic');
  });

  it('classifies debugging/refactor prompts with stack traces or diffs as HIGH or CRITICAL', () => {
    const res = analyzer.analyzeHeuristic([
      {
        role: 'user',
        content: `Please debug and refactor this multi-file TypeScript issue.
\`\`\`ts
export async function run() { throw new Error('boom'); }
\`\`\`
Error: boom
    at run (/app/src/runner.ts:14:9)
diff --git a/src/runner.ts b/src/runner.ts
@@ -10,2 +10,3 @@`,
      },
    ]);
    expect(['HIGH', 'CRITICAL']).toContain(res.severity);
    expect(res.weight).toBeGreaterThanOrEqual(7);
  });

  it('classifies architecture & security audits as CRITICAL', () => {
    const res = analyzer.analyzeHeuristic([
      {
        role: 'user',
        content:
          'Perform a distributed system architecture and security audit for auth bypass and race condition vulnerabilities across our database migration pipeline.',
      },
    ]);
    expect(res.severity).toBe('CRITICAL');
    expect(res.weight).toBeGreaterThanOrEqual(9);
  });

  it('uses Stage 2 mini-LLM classifier when enabled and active key exists', async () => {
    await store.saveApiKeys([
      {
        id: 'groq-key-1',
        providerId: 'groq',
        alias: 'groq-primary',
        encryptedKey: encryptSecret('gsk_test_1234567890'),
        maskedPreview: maskApiKey('gsk_test_1234567890'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
    ]);

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  severity: 'HIGH',
                  priority: 8,
                  taskType: 'api_debugging',
                  weight: 8,
                  reason: 'Requires diagnosing async retry logic',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const res = await analyzer.analyze([
      { role: 'user', content: 'Help me investigate why retries fail.' },
    ]);

    expect(res.stage).toBe('mini_llm');
    expect(res.severity).toBe('HIGH');
    expect(res.weight).toBe(8);
    expect(res.classifierModel).toBe('groq/openai/gpt-oss-20b');
  });

  it('silently falls back to Stage 1 heuristic when mini-LLM times out or returns invalid JSON', async () => {
    await store.saveApiKeys([
      {
        id: 'groq-key-1',
        providerId: 'groq',
        alias: 'groq-primary',
        encryptedKey: encryptSecret('gsk_test_1234567890'),
        maskedPreview: maskApiKey('gsk_test_1234567890'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
    ]);

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'not valid json at all' } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const res = await analyzer.analyze([
      {
        role: 'user',
        content: 'Perform an architecture and security audit for a distributed race condition',
      },
    ]);

    expect(res.stage).toBe('heuristic_fallback');
    expect(res.severity).toBe('CRITICAL');
  });

  it('dynamically selects internal strategy (fast, coding, smart, reasoning, long, vision) from prompt & request signals under single auto selector', async () => {
    const localStore = new MemoryCacheyStore();
    await localStore.saveProviders(getSeedProviders({}));
    await localStore.saveModels(getSeedModels());
    const quota = new QuotaService(localStore);
    const cb = new CircuitBreakerService(localStore);
    const localAnalyzer = new PromptAnalyzerService(localStore, quota, cb);

    const fast = localAnalyzer.analyzeHeuristic([
      { role: 'user', content: 'Fix typo in this comment: hello world' },
    ]);
    expect(fast.severity).toBe('LOW');
    expect(fast.selectedStrategy).toBe('fast');
    expect(fast.weight).toBeLessThanOrEqual(3);

    const coding = localAnalyzer.analyzeHeuristic(
      [{ role: 'user', content: 'Implement a TypeScript parser and unit test for SQL query tokens' }],
      { hasTools: true },
    );
    expect(['MEDIUM', 'HIGH']).toContain(coding.severity);
    expect(coding.selectedStrategy).toBe('coding');

    const smart = localAnalyzer.analyzeHeuristic([
      {
        role: 'user',
        content:
          'Perform a distributed system architecture and security audit for auth bypass and race condition vulnerabilities across our database migration pipeline.',
      },
    ]);
    expect(smart.severity).toBe('CRITICAL');
    expect(smart.selectedStrategy).toBe('smart');
    expect(smart.weight).toBeGreaterThanOrEqual(9);

    const reasoning = localAnalyzer.analyzeHeuristic(
      [{ role: 'user', content: 'Prove this mathematical theorem step by step and derive invariants.' }],
      { reasoningEffort: 'high' },
    );
    expect(['HIGH', 'CRITICAL']).toContain(reasoning.severity);
    expect(reasoning.selectedStrategy).toBe('reasoning');

    const longCtx = localAnalyzer.analyzeHeuristic(
      [{ role: 'user', content: 'Summarize this huge log' }],
      { estimatedTokens: 70000 },
    );
    expect(['HIGH', 'CRITICAL']).toContain(longCtx.severity);
    expect(longCtx.selectedStrategy).toBe('long');

    const vision = localAnalyzer.analyzeHeuristic([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Describe chart' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ],
      },
    ]);
    expect(vision.selectedStrategy).toBe('vision');
  });

  it('prefers cheaper and highest-availability classifier models as Stage 2 decision maker', async () => {
    const localStore = new MemoryCacheyStore();
    const providers = getSeedProviders({});
    for (const p of providers) {
      p.enabled = ['google_gemini', 'groq', 'cerebras'].includes(p.id);
    }
    await localStore.saveProviders(providers);
    await localStore.saveModels(getSeedModels());
    await localStore.saveGatewaySettings(
      getDefaultGatewaySettings({
        gatewayApiKeys: [],
        redactSecretsInLogs: true,
        logRetentionMax: 100,
        maxFailoverHops: 4,
      }),
    );
    await localStore.saveApiKeys([
      {
        id: 'gem-med',
        providerId: 'google_gemini',
        alias: 'gem-med',
        encryptedKey: encryptSecret('AIza_med_key'),
        maskedPreview: maskApiKey('AIza_med_key'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'cer-low',
        providerId: 'cerebras',
        alias: 'cer-low',
        encryptedKey: encryptSecret('csk_low_key'),
        maskedPreview: maskApiKey('csk_low_key'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
    ]);

    const quota = new QuotaService(localStore);
    const cb = new CircuitBreakerService(localStore);
    const localAnalyzer = new PromptAnalyzerService(localStore, quota, cb);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '{"severity":"HIGH","priority":8,"taskType":"coding_task","weight":8,"selectedStrategy":"coding","reason":"code refactor task"}',
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    // Cerebras llama3.1-8b (LOW tier, 14400 RPD) MUST win over Gemini 3.1 Flash Lite (MEDIUM tier, 500 RPD)
    const decision = await localAnalyzer.analyze([{ role: 'user', content: 'Refactor auth module' }]);
    expect(decision.stage).toBe('mini_llm');
    expect(decision.classifierModel).toBe('cerebras/llama3.1-8b');
    expect(decision.selectedStrategy).toBe('coding');
  });

  it('prefers local classifier runtimes when enabled and respects requirePrivacy exclusions', async () => {
    const store = new MemoryCacheyStore();
    const providers = getSeedProviders({ ollamaEnabled: true });
    for (const p of providers) {
      p.enabled = ['google_gemini', 'groq', 'ollama_local'].includes(p.id);
    }
    await store.saveProviders(providers);
    await store.saveModels(getSeedModels());
    await store.saveGatewaySettings(
      getDefaultGatewaySettings({
        gatewayApiKeys: [],
        redactSecretsInLogs: true,
        logRetentionMax: 100,
        maxFailoverHops: 4,
      }),
    );

    const quota = new QuotaService(store);
    const cb = new CircuitBreakerService(store);
    const analyzer = new PromptAnalyzerService(store, quota, cb);

    const calledUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      calledUrls.push(typeof input === 'string' ? input : (input as URL).toString());
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '{"severity":"MEDIUM","priority":5,"taskType":"general","weight":5,"reason":"local classifier"}',
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const localRes = await analyzer.analyze([{ role: 'user', content: 'Summarize readme' }]);
    expect(localRes.stage).toBe('mini_llm');
    expect(calledUrls[0]).toContain('11434');

    // Now disable local ollama and provide only google_gemini (trainsOnPrompts: true);
    // requirePrivacy=true must skip gemini classifier and fall back deterministically!
    for (const p of providers) {
      p.enabled = p.id === 'google_gemini';
    }
    await store.saveProviders(providers);
    await store.saveApiKeys([
      {
        id: 'gem-cls-1',
        providerId: 'google_gemini',
        alias: 'gem-cls',
        encryptedKey: encryptSecret('AIza_cls_123456'),
        maskedPreview: maskApiKey('AIza_cls_123456'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
    ]);

    calledUrls.length = 0;
    const privRes = await analyzer.analyze(
      [{ role: 'user', content: 'Confidential company snippet' }],
      { requirePrivacy: true },
    );
    expect(privRes.stage).toBe('heuristic');
    expect(calledUrls).toHaveLength(0);
  });
});
