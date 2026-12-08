import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getDefaultGatewaySettings,
  getSeedModels,
  getSeedProviders,
} from '../config/freeTierCatalog';
import { AdmissionQueueService } from '../core/admissionQueue.service';
import { AuditLoggerService } from '../core/auditLogger.service';
import { CircuitBreakerService } from '../core/circuitBreaker.service';
import { PromptAnalyzerService } from '../core/promptAnalyzer.service';
import { QuotaService } from '../core/quota.service';
import { RouterService } from '../core/router.service';
import { ValidatorService } from '../core/validator.service';
import { encryptSecret, maskApiKey } from '../storage/crypto';
import { MemoryCacheyStore } from './memoryStore';

describe('AdmissionQueueService & Multi-Agent Concurrency Fairness (US2)', () => {
  let store: MemoryCacheyStore;
  let router: RouterService;

  beforeEach(async () => {
    store = new MemoryCacheyStore();
    const providers = getSeedProviders({});
    for (const p of providers) {
      p.enabled = p.id === 'groq';
      if (p.id === 'groq') {
        p.rotationStrategy = 'least-loaded';
      }
    }
    await store.saveProviders(providers);
    await store.saveModels(getSeedModels());
    const settings = getDefaultGatewaySettings({
      gatewayApiKeys: [],
      redactSecretsInLogs: true,
      logRetentionMax: 5000,
      maxFailoverHops: 4,
      hedgingEnabled: false,
      maxGlobalConcurrency: 8,
      maxConcurrentPerKey: 2,
      admissionQueueWaitMs: 2500,
    });
    settings.analyzer.hybridClassifierEnabled = false;
    await store.saveGatewaySettings(settings);

    await store.saveApiKeys([
      {
        id: 'groq-k1',
        providerId: 'groq',
        alias: 'groq-key-1',
        encryptedKey: encryptSecret('gsk_concurrent_1'),
        maskedPreview: maskApiKey('gsk_concurrent_1'),
        status: 'ACTIVE',
        ignored: false,
        maxConcurrent: 2,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'groq-k2',
        providerId: 'groq',
        alias: 'groq-key-2',
        encryptedKey: encryptSecret('gsk_concurrent_2'),
        maskedPreview: maskApiKey('gsk_concurrent_2'),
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
    router = new RouterService(store, analyzer, quotaService, circuitBreaker);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('queues 12 parallel requests across 2 keys (maxConcurrent: 2), balances load least-loaded, and releases slots', async () => {
    const keyUseCounts: Record<string, number> = { 'groq-k1': 0, 'groq-k2': 0 };
    let activeTotal = 0;
    let maxObservedTotal = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      activeTotal += 1;
      maxObservedTotal = Math.max(maxObservedTotal, activeTotal);
      const auth = String((init?.headers as Record<string, string>)?.['Authorization'] || '');
      const keyId = auth.includes('gsk_concurrent_1') ? 'groq-k1' : 'groq-k2';
      keyUseCounts[keyId] += 1;

      await new Promise((r) => setTimeout(r, 25));
      activeTotal -= 1;

      return new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'queued ok' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        { status: 200 },
      );
    });

    const results = await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        router.routeChatCompletion({
          request: {
            model: 'auto',
            messages: [{ role: 'user', content: `Task ${idx}: optimize query plan.` }],
          },
        }),
      ),
    );

    expect(results.every((r) => r.ok)).toBe(true);
    // 2 keys * maxConcurrent 2 = max 4 active simultaneously (never all 12 colliding!)
    expect(maxObservedTotal).toBeLessThanOrEqual(4);
    expect(keyUseCounts['groq-k1']).toBeGreaterThanOrEqual(4);
    expect(keyUseCounts['groq-k2']).toBeGreaterThanOrEqual(4);
    expect(await store.getKeyInFlightCount('groq-k1')).toBe(0);
    expect(await store.getKeyInFlightCount('groq-k2')).toBe(0);
  });

  it('returns 429 when admissionQueueWaitMs expires and applies jittered hop backoff', async () => {
    const queue = new AdmissionQueueService(store);
    const held = await queue.acquireSlot({
      keyId: 'busy-key',
      perKeyLimit: 1,
      globalLimit: 4,
      waitMs: 500,
    });
    expect(held.acquired).toBe(true);

    const timedOut = await queue.acquireSlot({
      keyId: 'busy-key',
      perKeyLimit: 1,
      globalLimit: 4,
      waitMs: 80,
    });
    expect(timedOut.acquired).toBe(false);
    if (held.acquired) await held.release();

    const delay = queue.computeHopJitterMs(150, 350);
    expect(delay).toBeGreaterThanOrEqual(150);
    expect(delay).toBeLessThanOrEqual(350);
  });
});
