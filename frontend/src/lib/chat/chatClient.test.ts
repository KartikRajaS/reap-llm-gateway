import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildUserContent, parseSseChunk, readDecisionHeaders, streamChat } from './chatClient';

const delta = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;

describe('parseSseChunk', () => {
  it('parses several complete events and leaves no remainder', () => {
    const { events, rest } = parseSseChunk(delta('Hel') + delta('lo'));
    expect(events).toEqual([
      { kind: 'delta', content: 'Hel' },
      { kind: 'delta', content: 'lo' },
    ]);
    expect(rest).toBe('');
  });

  it('keeps an event split across chunk boundaries until it is complete', () => {
    const full = delta('split');
    const cut = Math.floor(full.length / 2);
    const first = parseSseChunk(full.slice(0, cut));
    expect(first.events).toEqual([]);
    const second = parseSseChunk(first.rest + full.slice(cut));
    expect(second.events).toEqual([{ kind: 'delta', content: 'split' }]);
    expect(second.rest).toBe('');
  });

  it('maps [DONE] to a done event', () => {
    expect(parseSseChunk('data: [DONE]\n\n').events).toEqual([{ kind: 'done' }]);
  });

  it('maps an inline error frame to code and message', () => {
    const frame = `data: ${JSON.stringify({ error: { code: 'rate_limited', message: 'Slow down' } })}\n\n`;
    expect(parseSseChunk(frame).events).toEqual([
      { kind: 'error', code: 'rate_limited', message: 'Slow down' },
    ]);
  });

  it('uses a default code for an error frame without one', () => {
    const frame = `data: ${JSON.stringify({ error: { message: 'boom' } })}\n\n`;
    expect(parseSseChunk(frame).events).toEqual([{ kind: 'error', code: 'stream_error', message: 'boom' }]);
  });

  it('accepts CRLF delimiters', () => {
    const frame = `data: ${JSON.stringify({ choices: [{ delta: { content: 'x' } }] })}\r\n\r\n`;
    expect(parseSseChunk(frame).events).toEqual([{ kind: 'delta', content: 'x' }]);
  });

  it('ignores comments, keep-alives, role-only deltas and malformed JSON', () => {
    const input =
      ': keep-alive\n\n' +
      `data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant' } }] })}\n\n` +
      'data: {not json\n\n' +
      delta('ok');
    expect(parseSseChunk(input).events).toEqual([{ kind: 'delta', content: 'ok' }]);
  });
});

describe('readDecisionHeaders', () => {
  it('reads provider, model and hops', () => {
    const headers = new Headers({ 'X-REAP-Provider': 'google_gemini', 'X-REAP-Model': 'gemini-2.5-flash', 'X-REAP-Hops': '2' });
    expect(readDecisionHeaders(headers)).toEqual({ provider: 'google_gemini', model: 'gemini-2.5-flash', hops: 2 });
  });

  it('defaults hops to 0 when missing or not a number', () => {
    expect(readDecisionHeaders(new Headers({ 'X-REAP-Provider': 'p', 'X-REAP-Model': 'm' }))?.hops).toBe(0);
    expect(readDecisionHeaders(new Headers({ 'X-REAP-Provider': 'p', 'X-REAP-Model': 'm', 'X-REAP-Hops': 'x' }))?.hops).toBe(0);
  });

  it('returns null when the gateway sent no decision headers', () => {
    expect(readDecisionHeaders(new Headers())).toBeNull();
  });
});

function sseResponse(chunks: string[], headers: Record<string, string> = {}): Response {
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      chunks.forEach((chunk) => c.enqueue(enc.encode(chunk)));
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream', ...headers } });
}

describe('streamChat', () => {
  let storage: Record<string, string>;

  beforeEach(() => {
    storage = {};
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage[k] ?? null,
      setItem: (k: string, v: string) => {
        storage[k] = v;
      },
      removeItem: (k: string) => {
        delete storage[k];
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const messages = [{ role: 'user' as const, content: 'hi' }];

  it('streams tokens, reports completion and the answering model', async () => {
    const fetchMock = vi.fn(async () =>
      sseResponse([delta('Hello '), delta('world'), 'data: [DONE]\n\n'], {
        'X-REAP-Provider': 'groq',
        'X-REAP-Model': 'llama',
        'X-REAP-Hops': '1',
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const tokens: string[] = [];
    const result = await streamChat({ messages, model: 'auto', onToken: (t) => tokens.push(t) });
    expect(tokens.join('')).toBe('Hello world');
    expect(result).toMatchObject({ status: 'complete', text: 'Hello world', answeredBy: { provider: 'groq', model: 'llama', hops: 1 } });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/v1/chat/completions');
    expect(JSON.parse(String(init.body))).toMatchObject({ model: 'auto', stream: true, messages });
  });

  it('sends Authorization only when a token is stored', async () => {
    const fetchMock = vi.fn(async () => sseResponse(['data: [DONE]\n\n']));
    vi.stubGlobal('fetch', fetchMock);
    await streamChat({ messages, model: 'auto', onToken: () => {} });
    expect((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].headers).not.toHaveProperty('Authorization');

    storage['reap_gateway_token'] = 'tok_123';
    await streamChat({ messages, model: 'auto', onToken: () => {} });
    expect((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].headers).toMatchObject({ Authorization: 'Bearer tok_123' });
  });

  it('returns code unauthorized on 401 and keeps the gateway message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: { code: 'open_access_disabled', message: 'Locked' } }), { status: 401 })),
    );
    const result = await streamChat({ messages, model: 'auto', onToken: () => {} });
    expect(result.status).toBe('failed');
    expect(result.error).toEqual({ code: 'unauthorized', message: 'Locked' });
  });

  it('returns the gateway error code and message unchanged for other failures', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: { code: 'no_eligible_route', message: 'Nothing available' } }), { status: 503 })),
    );
    const result = await streamChat({ messages, model: 'auto', onToken: () => {} });
    expect(result).toMatchObject({ status: 'failed', error: { code: 'no_eligible_route', message: 'Nothing available' } });
  });

  it('marks a stream that ends without [DONE] as incomplete and keeps the partial text', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([delta('partial')])));
    const result = await streamChat({ messages, model: 'auto', onToken: () => {} });
    expect(result).toMatchObject({ status: 'incomplete', text: 'partial' });
  });

  it('marks an inline error after some text as incomplete, and before any text as failed', async () => {
    const errFrame = `data: ${JSON.stringify({ error: { code: 'upstream_down', message: 'cut' } })}\n\n`;
    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([delta('some'), errFrame])));
    const partial = await streamChat({ messages, model: 'auto', onToken: () => {} });
    expect(partial).toMatchObject({ status: 'incomplete', text: 'some', error: { code: 'upstream_down' } });

    vi.stubGlobal('fetch', vi.fn(async () => sseResponse([errFrame])));
    const none = await streamChat({ messages, model: 'auto', onToken: () => {} });
    expect(none).toMatchObject({ status: 'failed', text: '', error: { code: 'upstream_down' } });
  });

  it('reads a plain JSON completion when the gateway does not stream', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'whole answer' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    const tokens: string[] = [];
    const result = await streamChat({ messages, model: 'auto', onToken: (t) => tokens.push(t) });
    expect(result).toMatchObject({ status: 'complete', text: 'whole answer' });
    expect(tokens).toEqual(['whole answer']);
  });

  it('keeps partial text and reports incomplete when the request is aborted mid-stream', async () => {
    const controller = new AbortController();
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(delta('so far')));
      },
      pull() {
        return new Promise(() => {});
      },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })));
    const result = await streamChat({
      messages,
      model: 'auto',
      signal: controller.signal,
      onToken: () => controller.abort(),
    });
    expect(result).toMatchObject({ status: 'incomplete', text: 'so far' });
  });
});

describe('buildUserContent', () => {
  it('returns a plain string when there is no image', () => {
    expect(buildUserContent('hello', [])).toBe('hello');
  });

  it('builds a text part plus one image_url part per image', () => {
    expect(buildUserContent('look at this', ['data:image/jpeg;base64,AA'])).toEqual([
      { type: 'text', text: 'look at this' },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AA' } },
    ]);
  });

  it('omits the text part when the text is empty', () => {
    expect(buildUserContent('', ['data:image/png;base64,BB'])).toEqual([
      { type: 'image_url', image_url: { url: 'data:image/png;base64,BB' } },
    ]);
  });

  it('keeps image order for multiple images', () => {
    expect(buildUserContent('two', ['data:a', 'data:b'])).toEqual([
      { type: 'text', text: 'two' },
      { type: 'image_url', image_url: { url: 'data:a' } },
      { type: 'image_url', image_url: { url: 'data:b' } },
    ]);
  });
});
