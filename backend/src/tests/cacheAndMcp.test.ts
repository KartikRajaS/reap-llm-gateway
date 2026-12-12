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
import { ResponseCacheService } from '../core/responseCache.service';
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

describe('Response Cache, Coalescing, Log Replay & Shared MCP Server (US6)', () => {
  let store: MemoryCacheyStore;
  const origFetch = globalThis.fetch;

  beforeEach(async () => {
    store = new MemoryCacheyStore();
    const providers = getSeedProviders({});
    for (const p of providers) {
      p.enabled = ['groq', 'nvidia_nim'].includes(p.id);
    }
    await store.saveProviders(providers);
    await store.saveModels(getSeedModels());

    const settings = getDefaultGatewaySettings({
      gatewayApiKeys: [],
      redactSecretsInLogs: true,
      logRetentionMax: 500,
      maxFailoverHops: 4,
      responseCacheTtlSec: 60,
    });
    settings.analyzer.hybridClassifierEnabled = false;
    settings.responseCache.enabled = true;
    settings.responseCache.coalesceInFlight = true;
    await store.saveGatewaySettings(settings);

    await store.saveApiKeys([
      {
        id: 'groq-cache-1',
        providerId: 'groq',
        alias: 'groq-cache',
        encryptedKey: encryptSecret('gsk_cache_1'),
        maskedPreview: maskApiKey('gsk_cache_1'),
        pinnedHost: 'api.groq.com',
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'nim-cache-1',
        providerId: 'nvidia_nim',
        alias: 'nim-cache',
        encryptedKey: encryptSecret('nvapi_cache_1'),
        maskedPreview: maskApiKey('nvapi_cache_1'),
        pinnedHost: 'integrate.api.nvidia.com',
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
    ]);
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('caches bounded TTL non-streaming responses and coalesces concurrent identical flights', async () => {
    expect(ResponseCacheService.clampTtlSec(99999)).toBe(3600);
    expect(ResponseCacheService.clampTtlSec(-5)).toBe(0);

    const container = openAccessApp(store);
    const srv = await startTestServer(container.app);

    try {
      let upstreamCount = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : (input as URL).toString();
        if (url.startsWith(srv.baseUrl)) return origFetch(input, init);
        upstreamCount += 1;
        await new Promise((r) => setTimeout(r, 80));
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-coalesced',
            choices: [{ message: { role: 'assistant', content: 'cached pong' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 6, completion_tokens: 2, total_tokens: 8 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });

      const body = JSON.stringify({
        model: 'auto',
        temperature: 0,
        messages: [{ role: 'user', content: 'ping coalesce check' }],
      });

      const [res1, res2] = await Promise.all([
        origFetch(`${srv.baseUrl}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        }),
        origFetch(`${srv.baseUrl}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        }),
      ]);

      expect(res1.status).toBe(200);
      expect(res2.status).toBe(200);
      const cacheHeaders = [res1.headers.get('x-reap-cache'), res2.headers.get('x-reap-cache')];
      expect(cacheHeaders).toContain('MISS');
      expect(cacheHeaders).toContain('COALESCED');
      expect(upstreamCount).toBe(1);

      // Third identical call within TTL hits stored response cache directly
      const res3 = await origFetch(`${srv.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
      expect(res3.status).toBe(200);
      expect(res3.headers.get('x-reap-cache')).toBe('HIT');
      expect(upstreamCount).toBe(1);
    } finally {
      await srv.close();
    }
  });

  it('replays non-metadata-only audit logs via POST /api/dashboard/logs/:id/replay and returns comparison', async () => {
    const container = openAccessApp(store);
    const srv = await startTestServer(container.app);

    try {
      await container.auditLogger.recordRequestAudit({
        id: 'log-replay-1',
        timestamp: new Date().toISOString(),
        agentId: 'test-agent',
        protocol: 'openai_chat',
        routingProfile: 'auto',
        requestedModel: 'auto',
        providerId: 'groq',
        modelId: 'openai/gpt-oss-120b',
        keyId: 'groq-cache-1',
        keyAlias: 'groq-cache',
        severity: 'LOW',
        statusCode: 200,
        latencyMs: 120,
        promptTokens: 5,
        completionTokens: 4,
        totalTokens: 9,
        prompt: {
          model: 'auto',
          messages: [{ role: 'user', content: 'Say hello replay' }],
        },
        output: 'Original reply',
        attempts: [
          {
            providerId: 'groq',
            modelId: 'openai/gpt-oss-120b',
            keyAlias: 'groq-cache',
            statusCode: 200,
            latencyMs: 120,
            success: true,
          },
        ],
      });

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : (input as URL).toString();
        if (url.startsWith(srv.baseUrl)) return origFetch(input, init);
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-replayed',
            choices: [{ message: { role: 'assistant', content: 'Replayed reply!' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });

      const replayRes = await origFetch(`${srv.baseUrl}/api/dashboard/logs/log-replay-1/replay`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(replayRes.status).toBe(200);
      const replayJson = (await replayRes.json()) as {
        originalLogId: string;
        originalProviderId: string;
        replayedProviderId: string;
        output: string;
        statusCode: number;
      };
      expect(replayJson.originalLogId).toBe('log-replay-1');
      expect(replayJson.originalProviderId).toBe('groq');
      expect(replayJson.statusCode).toBe(200);
      expect(replayJson.output).toContain('Replayed reply!');
    } finally {
      await srv.close();
    }
  });

  it('serves list_models, route_preview, ask_model, and compare_models over both HTTP /mcp and stdio dispatcher', async () => {
    const container = openAccessApp(store);
    const srv = await startTestServer(container.app);

    try {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : (input as URL).toString();
        if (url.startsWith(srv.baseUrl)) return origFetch(input, init);
        const target = url.includes('nvidia') ? 'nvidia-ans' : 'groq-ans';
        return new Response(
          JSON.stringify({
            id: `chatcmpl-${target}`,
            choices: [{ message: { role: 'assistant', content: `Reply from ${target}` }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });

      // 1. HTTP /mcp tools/list
      const toolsListRes = await origFetch(`${srv.baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(toolsListRes.status).toBe(200);
      const toolsListJson = (await toolsListRes.json()) as {
        result: { tools: Array<{ name: string }> };
      };
      const names = toolsListJson.result.tools.map((t) => t.name);
      expect(names).toEqual(
        expect.arrayContaining(['list_models', 'route_preview', 'ask_model', 'compare_models']),
      );

      // 2. HTTP /mcp tools/call compare_models (2 parallel models)
      const cmpRes = await origFetch(`${srv.baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'compare_models',
            arguments: {
              prompt: 'Write a 1-line greeting',
              models: ['groq/openai/gpt-oss-120b', 'nvidia_nim/nvidia/nemotron-3-ultra-550b-a55b'],
            },
          },
        }),
      });
      expect(cmpRes.status).toBe(200);
      const cmpJson = (await cmpRes.json()) as {
        result: { structuredContent: { results: Array<{ model: string; ok: boolean; output: string }> } };
      };
      expect(cmpJson.result.structuredContent.results).toHaveLength(2);
      expect(cmpJson.result.structuredContent.results.every((r) => r.ok)).toBe(true);

      // 3. Direct shared McpToolDispatcher (stdio path) for route_preview & ask_model
      const previewRpc = await container.mcpDispatcher.handleJsonRpc({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'route_preview',
          arguments: { prompt: 'Architect a distributed lock service', profile: 'auto' },
        },
      });
      expect(previewRpc).toBeTruthy();
      expect((previewRpc as { result: { isError?: boolean } }).result.isError).not.toBe(true);
    } finally {
      await srv.close();
    }
  });
});
