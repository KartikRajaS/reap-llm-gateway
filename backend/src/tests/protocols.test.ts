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
import { ThinkTagFilter, ToolCallRescuer } from '../core/stream.service';
import {
  anthropicToCanonical,
  canonicalToAnthropicJson,
  canonicalToAnthropicSse,
  estimateAnthropicInputTokens,
} from '../protocols/anthropic.translator';
import {
  canonicalToResponsesJson,
  canonicalToResponsesSse,
  responsesToCanonical,
} from '../protocols/responses.translator';
import { sanitizeToolDefinitions } from '../protocols/schemaSanitizer';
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

describe('Multi-Protocol API Surface, Output Normalization & Health Probes (US3)', () => {
  let store: MemoryCacheyStore;

  beforeEach(async () => {
    store = new MemoryCacheyStore();
    const providers = getSeedProviders({});
    for (const p of providers) {
      p.enabled = ['google_gemini', 'groq', 'cloudflare_ai'].includes(p.id);
    }
    await store.saveProviders(providers);

    const models = getSeedModels();
    models.push({
      id: '@cf/baai/bge-large-en-v1.5',
      providerId: 'cloudflare_ai',
      displayName: 'BGE Large EN v1.5',
      weight: 5,
      tier: 'LOW',
      isClassifier: false,
      enabled: true,
      capabilities: { embeddings: true, tools: false },
      limits: { rpm: 60, rpd: 500, tpm: null, tpd: null },
      isFreeVerified: true,
    });
    await store.saveModels(models);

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
        id: 'groq-1',
        providerId: 'groq',
        alias: 'groq-key-1',
        encryptedKey: encryptSecret('gsk_proto_1'),
        maskedPreview: maskApiKey('gsk_proto_1'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'cf-1',
        providerId: 'cloudflare_ai',
        alias: 'cf-key-1',
        encryptedKey: encryptSecret('cf_proto_1'),
        maskedPreview: maskApiKey('cf_proto_1'),
        status: 'ACTIVE',
        ignored: false,
        createdAt: new Date().toISOString(),
      },
    ]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('translates Anthropic /v1/messages JSON + streaming SSE + count_tokens', async () => {
    const reqCanonical = anthropicToCanonical({
      model: 'claude-sonnet-4-5',
      system: [{ type: 'text', text: 'Be concise.' }],
      max_tokens: 256,
      thinking: { type: 'enabled', budget_tokens: 1024 },
      tools: [
        {
          name: 'read_file',
          description: 'Read a workspace file',
          input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        },
      ],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Inspect config' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
          ],
        },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'tu_1', name: 'read_file', input: { path: 'a.ts' } }],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'const x = 1;' }],
        },
      ],
    });

    expect(reqCanonical.model).toBe('auto');
    expect(reqCanonical.reasoning_effort).toBe('high');
    expect(reqCanonical.messages[0].role).toBe('system');
    expect(reqCanonical.messages[2].tool_calls).toHaveLength(1);
    expect(reqCanonical.messages[3]).toMatchObject({ role: 'tool', tool_call_id: 'tu_1' });
    expect(estimateAnthropicInputTokens({ system: 'sys', messages: [{ role: 'user', content: 'hello world' }] })).toBeGreaterThan(0);

    const anthJson = canonicalToAnthropicJson(
      {
        id: 'msg_123',
        model: 'openai/gpt-oss-120b',
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              reasoning_content: 'checking file',
              content: 'Running tool.',
              tool_calls: [
                { id: 'tc_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 9 },
      },
      'claude-sonnet-4-5',
    );
    expect(anthJson.stop_reason).toBe('tool_use');
    expect(anthJson.content.some((c: { type: string }) => c.type === 'thinking')).toBe(true);
    expect(anthJson.content.some((c: { type: string }) => c.type === 'tool_use')).toBe(true);

    // End-to-end HTTP test via createGatewayApp
    const gw = openAccessApp(store);
    const srv = await startTestServer(gw.app);
    try {
      const sseUpstream = new ReadableStream<Uint8Array>({
        start(c) {
          const enc = new TextEncoder();
          c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n'));
          c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Claude!"}}]}\n\ndata: [DONE]\n\n'));
          c.close();
        },
      });
      const origFetch = globalThis.fetch.bind(globalThis);
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        if (String(input).startsWith(srv.baseUrl)) {
          return origFetch(input, init);
        }
        return new Response(sseUpstream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      });

      const streamRes = await fetch(`${srv.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: 'auto',
          max_tokens: 64,
          stream: true,
          messages: [{ role: 'user', content: 'Hi' }],
        }),
      });
      expect(streamRes.status).toBe(200);
      expect(['groq', 'cloudflare_ai']).toContain(streamRes.headers.get('X-REAP-Provider'));
      expect(streamRes.headers.get('X-REAP-Model')).not.toBe('@cf/baai/bge-large-en-v1.5');
      const sseBody = await streamRes.text();
      expect(sseBody).toContain('event: message_start');
      expect(sseBody).toContain('event: content_block_delta');
      expect(sseBody).toContain('event: message_stop');

      const countRes = await fetch(`${srv.baseUrl}/v1/messages/count_tokens`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'Count me cleanly' }] }),
      });
      expect(countRes.status).toBe(200);
      const countJson = (await countRes.json()) as { input_tokens: number };
      expect(countJson.input_tokens).toBeGreaterThan(0);
    } finally {
      await srv.close();
    }
    expect(typeof canonicalToAnthropicSse).toBe('function');
  });

  it('translates OpenAI /v1/responses + /v1/embeddings + /healthz + /readyz + /v1/models?ready=true', async () => {
    const canonical = responsesToCanonical({
      model: 'auto',
      instructions: 'Be brief.',
      input: [
        { role: 'user', content: 'Hello Codex' },
        { type: 'function_call_output', call_id: 'call_1', output: 'done' },
      ],
      reasoning: { effort: 'high' },
      tools: [
        { type: 'web_search_preview' },
        { type: 'function', name: 'run_test', parameters: { type: 'object' } },
      ],
    });
    expect(canonical.messages[0]).toEqual({ role: 'system', content: 'Be brief.' });
    expect(canonical.reasoning_effort).toBe('high');
    expect(canonical.tools).toHaveLength(1); // non-function built-in dropped gracefully

    const respJson = canonicalToResponsesJson(
      {
        id: 'resp_1',
        model: 'openai/gpt-oss-120b',
        choices: [{ message: { role: 'assistant', content: 'Codex OK' } }],
        usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
      },
      'auto',
    );
    expect(respJson.object).toBe('response');
    expect(respJson.output_text).toBe('Codex OK');
    expect(typeof canonicalToResponsesSse).toBe('function');

    const gw = openAccessApp(store);
    const srv = await startTestServer(gw.app);
    try {
      const sseUpstream = new ReadableStream<Uint8Array>({
        start(c) {
          const enc = new TextEncoder();
          c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"Step 1"}}]}\n\ndata: [DONE]\n\n'));
          c.close();
        },
      });
      const origFetch = globalThis.fetch.bind(globalThis);
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.startsWith(srv.baseUrl)) {
          return origFetch(input, init);
        }
        if (url.includes('/embeddings')) {
          return new Response(
            JSON.stringify({ object: 'list', data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }] }),
            { status: 200 },
          );
        }
        return new Response(sseUpstream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      });

      const respSse = await fetch(`${srv.baseUrl}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'auto', input: 'Hello', stream: true }),
      });
      expect(respSse.status).toBe(200);
      const respText = await respSse.text();
      expect(respText).toContain('response.created');
      expect(respText).toContain('response.output_text.delta');
      expect(respText).toContain('response.completed');
      expect(respText).toContain('"sequence_number":0');

      const embRes = await fetch(`${srv.baseUrl}/v1/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'auto', input: 'embed me' }),
      });
      expect(embRes.status).toBe(200);
      const embJson = (await embRes.json()) as { data: Array<{ embedding: number[] }> };
      expect(embJson.data[0].embedding).toEqual([0.1, 0.2]);

      const healthz = await fetch(`${srv.baseUrl}/healthz`);
      expect(healthz.status).toBe(200);

      const readyz = await fetch(`${srv.baseUrl}/readyz`);
      expect(readyz.status).toBe(200);

      const readyModels = await fetch(`${srv.baseUrl}/v1/models?ready=true`);
      const rmJson = (await readyModels.json()) as { data: Array<{ id: string; owned_by?: string }> };
      expect(rmJson.data.some((m) => m.id === 'openai/gpt-oss-120b')).toBe(true);
      const reapVirtualIds = rmJson.data.filter((m) => m.owned_by === 'reap-gateway').map((m) => m.id);
      expect(reapVirtualIds).toEqual(['auto']);
    } finally {
      await srv.close();
    }
  });

  it('extracts cross-chunk <think> tags, rescues <tool_call> payloads, and strips strict Gemini schemas', () => {
    const filter = new ThinkTagFilter();
    const a = filter.push('<thi');
    const b = filter.push('nk>internal plan</thi');
    const c = filter.push('nk>Visible answer');
    const end = filter.flush();
    expect(a.reasoning + b.reasoning + c.reasoning + end.reasoning).toBe('internal plan');
    expect(a.content + b.content + c.content + end.content).toBe('Visible answer');

    const rescuer = new ToolCallRescuer();
    const rescued = rescuer.rescueFromMessage(
      'I will call it.\n<tool_call>{"name":"read_file","arguments":{"path":"src/app.ts"}}</tool_call>',
      [{ type: 'function', function: { name: 'read_file' } }],
    );
    expect(rescued.toolCalls).toHaveLength(1);
    expect(rescued.toolCalls![0].function.name).toBe('read_file');

    const sanitized = sanitizeToolDefinitions([
      {
        type: 'function',
        function: {
          name: 'search',
          parameters: {
            $schema: 'http://json-schema.org/draft-07/schema#',
            type: 'object',
            additionalProperties: false,
            properties: {
              q: { type: 'string', default: '', examples: ['foo'] },
            },
          },
        },
      },
    ]);
    const fnParams = (sanitized[0] as { function: { parameters: Record<string, unknown> } }).function
      .parameters;
    expect(fnParams.$schema).toBeUndefined();
    expect(fnParams.additionalProperties).toBeUndefined();
    const qProp = (fnParams.properties as Record<string, Record<string, unknown>>).q;
    expect(qProp.examples).toBeUndefined();
    expect(qProp.default).toBeUndefined();
  });
});
