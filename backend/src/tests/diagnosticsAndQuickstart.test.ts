import { openAccessApp } from './helpers/openAccessApp';
import http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGatewayApp } from '../app';
import {
  getDefaultGatewaySettings,
  getSeedModels,
  getSeedProviders,
} from '../config/freeTierCatalog';
import { encryptSecret, maskApiKey } from '../storage/crypto';
import { MemoryCacheyStore } from './memoryStore';

async function startTestServer(app: ReturnType<typeof createGatewayApp>['app']) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('Diagnostics, Conformance Canaries & Quickstart Scenarios (US5 / T076)', () => {
  let store: MemoryCacheyStore;
  const origFetch = globalThis.fetch;

  beforeEach(async () => {
    store = new MemoryCacheyStore();
    const providers = getSeedProviders({});
    for (const p of providers) {
      p.enabled = ['google_gemini', 'groq', 'openrouter', 'nvidia_nim', 'cloudflare_ai'].includes(
        p.id,
      );
    }
    await store.saveProviders(providers);
    await store.saveModels(getSeedModels());
    await store.saveGatewaySettings(
      getDefaultGatewaySettings({
        gatewayApiKeys: ['reap-admin-test'],
        redactSecretsInLogs: true,
        logRetentionMax: 200,
        maxFailoverHops: 4,
      }),
    );

    const oldDate = new Date(Date.now() - 100 * 86_400_000).toISOString();
    await store.saveApiKeys([
      {
        id: 'groq-diag-1',
        providerId: 'groq',
        alias: 'groq-old-key',
        encryptedKey: encryptSecret('gsk_diag_secret_1'),
        maskedPreview: maskApiKey('gsk_diag_secret_1'),
        pinnedHost: 'api.groq.com',
        status: 'ACTIVE',
        ignored: false,
        createdAt: oldDate,
      },
      {
        id: 'gem-diag-1',
        providerId: 'google_gemini',
        alias: 'gemini-exhausted',
        encryptedKey: encryptSecret('AIza_diag_secret_1'),
        maskedPreview: maskApiKey('AIza_diag_secret_1'),
        pinnedHost: 'generativelanguage.googleapis.com',
        status: 'QUOTA_EXHAUSTED',
        ignored: false,
        lastError: 'Upstream 402 Quota Exhausted',
        createdAt: new Date().toISOString(),
      },
    ]);
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('produces actionable doctor report with 90-day rotation, QUOTA_EXHAUSTED & Cloudflare ID alerts', async () => {
    const container = openAccessApp(store);
    const srv = await startTestServer(container.app);

    try {
      const healthz = await origFetch(`${srv.baseUrl}/healthz`);
      expect(healthz.status).toBe(200);
      const readyz = await origFetch(`${srv.baseUrl}/readyz`);
      expect(readyz.status).toBe(200);

      const doctorRes = await origFetch(`${srv.baseUrl}/api/diagnostics/doctor`, {
        headers: { Authorization: 'Bearer reap-admin-test' },
      });
      expect(doctorRes.status).toBe(200);
      const report = (await doctorRes.json()) as {
        redisHealthy: boolean;
        readyRoutes: number;
        checks: Array<{
          providerId: string;
          status: string;
          summary: string;
          keyWarnings: Array<{ ageDays: number; rotationRecommended: boolean }>;
        }>;
      };

      expect(report.redisHealthy).toBe(true);
      expect(report.readyRoutes).toBeGreaterThan(0);

      const groqCheck = report.checks.find((c) => c.providerId === 'groq');
      expect(groqCheck?.status).toBe('DEGRADED');
      expect(groqCheck?.keyWarnings[0].rotationRecommended).toBe(true);
      expect(groqCheck?.keyWarnings[0].ageDays).toBeGreaterThanOrEqual(99);

      const gemCheck = report.checks.find((c) => c.providerId === 'google_gemini');
      expect(gemCheck?.status).toBe('ACTION_REQUIRED');
      expect(gemCheck?.summary).toContain('QUOTA_EXHAUSTED');

      const cfCheck = report.checks.find((c) => c.providerId === 'cloudflare_ai');
      expect(cfCheck?.status).toBe('ACTION_REQUIRED');
      expect(cfCheck?.summary).toContain('CLOUDFLARE_ACCOUNT_ID');
    } finally {
      await srv.close();
    }
  });

  it('executes <=16-token conformance canaries without saving prompts or outputs', async () => {
    const container = openAccessApp(store);
    const srv = await startTestServer(container.app);

    try {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : (input as URL).toString();
        if (url.startsWith(srv.baseUrl)) return origFetch(input, init);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        expect(Number(body.max_tokens)).toBeLessThanOrEqual(16);

        if (body.stream) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n',
                ),
              );
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        if (body.tools) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'call_1',
                        type: 'function',
                        function: { name: 'echo_ping', arguments: '{"ping":"pong"}' },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (body.response_format) {
          return new Response(
            JSON.stringify({ choices: [{ message: { role: 'assistant', content: '{"ok":true}' } }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });

      const runRes = await origFetch(`${srv.baseUrl}/api/diagnostics/conformance/run`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: 'Bearer reap-admin-test',
        },
        body: JSON.stringify({ providerId: 'groq' }),
      });
      expect(runRes.status).toBe(200);
      const runJson = (await runRes.json()) as {
        targetsProbed: number;
        results: Array<{
          targetKey: string;
          fingerprint: string;
          features: Record<string, { status: string }>;
          rolling7d: { passes: number; attempts: number };
        }>;
      };

      expect(runJson.targetsProbed).toBe(1);
      const ev = runJson.results[0];
      expect(ev.targetKey).toContain('groq:');
      expect(ev.fingerprint).toHaveLength(64);
      expect(ev.features.chat.status).toBe('PASS');
      expect(ev.features.streaming.status).toBe('PASS');
      expect(ev.features.tools.status).toBe('PASS');
      expect(ev.features.json_schema.status).toBe('PASS');
      expect(ev.rolling7d.attempts).toBe(5);

      const serialized = JSON.stringify(ev);
      expect(serialized).not.toContain('Reply with OK');
      expect(serialized).not.toContain('{"ok":true}');

      // Verify conformance surfaces in /api/dashboard/quotas
      const quotasRes = await origFetch(`${srv.baseUrl}/api/dashboard/quotas`, {
        headers: { Authorization: 'Bearer reap-admin-test' },
      });
      expect(quotasRes.status).toBe(200);
      const quotasJson = (await quotasRes.json()) as {
        quotas: Array<{ providerId: string; conformance?: { targetKey: string } | null }>;
      };
      expect(
        quotasJson.quotas.some((q) => q.providerId === 'groq' && q.conformance?.targetKey === ev.targetKey),
      ).toBe(true);
    } finally {
      await srv.close();
    }
  });
});
