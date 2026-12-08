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

  it('applies all auto:* profile hints cleanly (coding, smart, fast, long, vision, reasoning, private, spread)', async () => {
    const store = new MemoryCacheyStore();
    await store.saveProviders(getSeedProviders({}));
    await store.saveModels(getSeedModels());
    const quota = new QuotaService(store);
    const cb = new CircuitBreakerService(store);
    const analyzer = new PromptAnalyzerService(store, quota, cb);

    const baseMsg = [{ role: 'user' as const, content: 'hello' }];

    const coding = analyzer.analyzeHeuristic(baseMsg, 'auto:coding');
    expect(coding.severity).toBe('HIGH');
    expect(coding.taskType).toBe('coding_task');
    expect(coding.weight).toBeGreaterThanOrEqual(7);

    const smart = analyzer.analyzeHeuristic(baseMsg, 'auto:smart');
    expect(smart.severity).toBe('CRITICAL');
    expect(smart.taskType).toBe('smart_orchestration');
    expect(smart.weight).toBeGreaterThanOrEqual(9);

    const reasoning = analyzer.analyzeHeuristic(baseMsg, 'auto:reasoning');
    expect(reasoning.severity).toBe('CRITICAL');
    expect(reasoning.taskType).toBe('deep_reasoning');
    expect(reasoning.weight).toBeGreaterThanOrEqual(9);

    const fast = analyzer.analyzeHeuristic(
      [{ role: 'user', content: 'Refactor microservices distributed architecture and security audit' }],
      'auto:fast',
    );
    expect(fast.severity).toBe('LOW');
    expect(fast.taskType).toBe('fast_inference');
    expect(fast.weight).toBeLessThanOrEqual(3);

    const longCtx = analyzer.analyzeHeuristic(baseMsg, 'auto:long');
    expect(['MEDIUM', 'HIGH', 'CRITICAL']).toContain(longCtx.severity);
    expect(longCtx.taskType).toBe('long_context');

    const vision = analyzer.analyzeHeuristic(baseMsg, 'auto:vision');
    expect(vision.taskType).toBe('multimodal_vision');

    const priv = analyzer.analyzeHeuristic(baseMsg, 'auto:private');
    expect(priv.reason).toContain('auto:private');

    const spread = analyzer.analyzeHeuristic(baseMsg, 'auto:spread');
    expect(spread.reason).toContain('auto:spread');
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
      { profileHint: 'auto:private', requirePrivacy: true },
    );
    expect(privRes.stage).toBe('heuristic');
    expect(calledUrls).toHaveLength(0);
  });
});
