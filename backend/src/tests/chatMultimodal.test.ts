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
import { openAccessApp } from './helpers/openAccessApp';
import { MemoryCacheyStore } from './memoryStore';

const MB = 1024 * 1024;

async function startTestServer(app: ReturnType<typeof createGatewayApp>['app']) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function activeKey(id: string, providerId: string, secret: string) {
  return {
    id,
    providerId,
    alias: `${providerId}-key`,
    encryptedKey: encryptSecret(secret),
    maskedPreview: maskApiKey(secret),
    status: 'ACTIVE' as const,
    ignored: false,
    createdAt: new Date().toISOString(),
  };
}

/** Free Gemini (vision) plus Groq (text only), both enabled with one active key each. */
async function buildChatStore(): Promise<MemoryCacheyStore> {
  const store = new MemoryCacheyStore();
  const providers = getSeedProviders({});
  for (const p of providers) p.enabled = ['google_gemini', 'groq'].includes(p.id);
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
    activeKey('gem-1', 'google_gemini', 'AIza_chat_test_1'),
    activeKey('groq-1', 'groq', 'gsk_chat_test_1'),
  ]);
  return store;
}

function completionResponse(model = 'mock-model'): Response {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      model,
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('Chat console backend support (feature 004)', () => {
  let store: MemoryCacheyStore;

  beforeEach(async () => {
    store = await buildChatStore();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('GET /v1/models additive fields (contracts C3)', () => {
    it('adds cost_tier, free_verified and context_window and keeps existing fields', async () => {
      const gw = openAccessApp(store);
      const srv = await startTestServer(gw.app);
      try {
        const res = await fetch(`${srv.baseUrl}/v1/models?ready=true`);
        expect(res.status).toBe(200);
        const body = (await res.json()) as { data: Array<Record<string, unknown>> };
        const catalogRows = body.data.filter((r) => r.owned_by !== 'reap-gateway');
        expect(catalogRows.length).toBeGreaterThan(0);
        for (const row of catalogRows) {
          expect(row).toHaveProperty('id');
          expect(row).toHaveProperty('owned_by');
          expect(row).toHaveProperty('tier');
          expect(row).toHaveProperty('weight');
          expect(row).toHaveProperty('capabilities');
          expect(row).toHaveProperty('trains_on_prompts');
          expect(['string', 'object']).toContain(typeof row.cost_tier); // string or null
          expect(typeof row.free_verified).toBe('boolean');
          expect(row.context_window === null || typeof row.context_window === 'number').toBe(true);
        }
        const gemini = catalogRows.find((r) => r.id === 'gemini-3.5-flash-lite');
        expect(gemini).toMatchObject({ free_verified: true, cost_tier: 'free_permanent' });
        expect((gemini as { capabilities: { vision?: boolean } }).capabilities.vision).toBe(true);
      } finally {
        await srv.close();
      }
    });

    it('leaves virtual profile rows unchanged', async () => {
      const gw = openAccessApp(store);
      const srv = await startTestServer(gw.app);
      try {
        const res = await fetch(`${srv.baseUrl}/v1/models?ready=true`);
        const body = (await res.json()) as { data: Array<Record<string, unknown>> };
        const auto = body.data.find((r) => r.id === 'auto');
        expect(auto).toBeDefined();
        expect(auto).not.toHaveProperty('free_verified');
        expect(auto).not.toHaveProperty('cost_tier');
      } finally {
        await srv.close();
      }
    });
  });

  describe('Request body limit on /v1 (research R2)', () => {
    async function postChat(baseUrl: string, approxBytes: number): Promise<Response> {
      const body = JSON.stringify({
        model: 'auto',
        messages: [{ role: 'user', content: 'x'.repeat(approxBytes) }],
      });
      return fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
    }

    it('accepts a body of about 13 MB (not rejected with 413)', async () => {
      const gw = openAccessApp(store);
      const srv = await startTestServer(gw.app);
      try {
        const origFetch = globalThis.fetch.bind(globalThis);
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
          if (String(input).startsWith(srv.baseUrl)) return origFetch(input, init);
          return completionResponse();
        });
        const res = await postChat(srv.baseUrl, 13 * MB);
        expect(res.status).not.toBe(413);
        await res.arrayBuffer();
      } finally {
        await srv.close();
      }
    }, 60_000);

    it('rejects a body over 14 MB with 413', async () => {
      const gw = openAccessApp(store);
      const srv = await startTestServer(gw.app);
      try {
        const res = await postChat(srv.baseUrl, 15 * MB);
        expect(res.status).toBe(413);
        await res.arrayBuffer();
      } finally {
        await srv.close();
      }
    }, 60_000);

    it('keeps the 1 MB limit on non-/v1 JSON routes', async () => {
      const gw = openAccessApp(store);
      const srv = await startTestServer(gw.app);
      try {
        const res = await fetch(`${srv.baseUrl}/api/auth/first-run-token`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ pad: 'x'.repeat(2 * MB) }),
        });
        expect(res.status).toBe(413);
        await res.arrayBuffer();
      } finally {
        await srv.close();
      }
    }, 60_000);
  });

  describe('Vision routing for image requests (research R3)', () => {
    const imageBody = JSON.stringify({
      model: 'auto',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'What is in this image?' },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/4AAQ' } },
          ],
        },
      ],
    });

    function mockUpstream(calls: string[]): void {
      const origFetch = globalThis.fetch.bind(globalThis);
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.startsWith('http://127.0.0.1')) return origFetch(input, init);
        calls.push(url);
        return completionResponse();
      });
    }

    async function postImage(baseUrl: string): Promise<Response> {
      return fetch(`${baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: imageBody,
      });
    }

    it('sends image requests only to a free vision model', async () => {
      const gw = openAccessApp(store);
      const srv = await startTestServer(gw.app);
      const calls: string[] = [];
      try {
        mockUpstream(calls);
        const res = await postImage(srv.baseUrl);
        expect(res.status).toBe(200);
        expect(res.headers.get('X-REAP-Provider')).toBe('google_gemini');
        expect(res.headers.get('X-REAP-Model') ?? '').toMatch(/^gemini-/);
        await res.arrayBuffer();
        expect(calls.length).toBeGreaterThan(0);
        expect(calls.every((u) => u.includes('generativelanguage.googleapis.com'))).toBe(true);
        expect(calls.some((u) => u.includes('api.groq.com'))).toBe(false);
      } finally {
        await srv.close();
      }
    });

    it('fails without reaching the text-only model when no vision model is enabled', async () => {
      const models = await store.getModels();
      for (const m of models) {
        if (m.providerId === 'google_gemini') m.enabled = false;
      }
      await store.saveModels(models);

      const gw = openAccessApp(store);
      const srv = await startTestServer(gw.app);
      const calls: string[] = [];
      try {
        mockUpstream(calls);
        const res = await postImage(srv.baseUrl);
        expect(res.status).not.toBe(200);
        await res.arrayBuffer();
        expect(calls).toEqual([]);
      } finally {
        await srv.close();
      }
    });
  });
});
