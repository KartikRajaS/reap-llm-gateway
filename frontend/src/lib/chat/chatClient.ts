import { getStoredGatewayToken } from '../../api/client';
import type { AnsweredBy } from '../../types/chat';

/**
 * Chat transport (contracts C1/C2): POST /v1/chat/completions with streaming.
 * Message text and attachment data are never logged from this module.
 */

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface ChatApiMessage {
  role: 'system' | 'user' | 'assistant';
  /** Plain string when there is no image; content parts otherwise (contracts C1). */
  content: string | ContentPart[];
}

/**
 * Builds the wire content for a user message: a plain string when there are
 * no images, otherwise a text part (when non-empty) plus one image_url part
 * per image, in order (contracts C1).
 */
export function buildUserContent(text: string, imageDataUrls: readonly string[]): string | ContentPart[] {
  if (imageDataUrls.length === 0) return text;
  const parts: ContentPart[] = [];
  if (text) parts.push({ type: 'text', text });
  for (const url of imageDataUrls) {
    parts.push({ type: 'image_url', image_url: { url } });
  }
  return parts;
}

export type SseEvent =
  | { kind: 'delta'; content: string }
  | { kind: 'done' }
  | { kind: 'error'; code: string; message: string };

/**
 * Parses as many complete server-sent events as the buffer holds.
 * Returns the unparsed remainder so a split event can be completed by the next chunk.
 */
export function parseSseChunk(buffer: string): { events: SseEvent[]; rest: string } {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const blocks = normalized.split('\n\n');
  const rest = blocks.pop() ?? '';
  const events: SseEvent[] = [];

  for (const block of blocks) {
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
    }
    if (dataLines.length === 0) continue;
    const data = dataLines.join('\n');
    if (data.trim() === '[DONE]') {
      events.push({ kind: 'done' });
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      continue;
    }
    const obj = parsed as {
      error?: string | { code?: unknown; message?: unknown };
      choices?: Array<{ delta?: { content?: unknown } }>;
    };
    if (obj.error !== undefined && obj.error !== null) {
      if (typeof obj.error === 'string') {
        events.push({ kind: 'error', code: 'stream_error', message: obj.error });
      } else {
        events.push({
          kind: 'error',
          code: typeof obj.error.code === 'string' && obj.error.code ? obj.error.code : 'stream_error',
          message: typeof obj.error.message === 'string' && obj.error.message ? obj.error.message : 'Stream error',
        });
      }
      continue;
    }
    const content = obj.choices?.[0]?.delta?.content;
    if (typeof content === 'string' && content.length > 0) {
      events.push({ kind: 'delta', content });
    }
  }
  return { events, rest };
}

/** Reads the gateway's routing decision headers. Returns null when none were sent. */
export function readDecisionHeaders(headers: Pick<Headers, 'get'>): AnsweredBy | null {
  const provider = headers.get('X-REAP-Provider');
  const model = headers.get('X-REAP-Model');
  if (!provider && !model) return null;
  const hops = Number.parseInt(headers.get('X-REAP-Hops') ?? '', 10);
  return { provider: provider ?? '', model: model ?? '', hops: Number.isFinite(hops) ? hops : 0 };
}

export interface StreamChatOptions {
  messages: ChatApiMessage[];
  /** `auto` or a specific model id. */
  model: string;
  signal?: AbortSignal;
  onToken: (token: string) => void;
}

export interface StreamChatError {
  code: string;
  message: string;
}

export interface StreamChatResult {
  status: 'complete' | 'incomplete' | 'failed';
  text: string;
  answeredBy: AnsweredBy | null;
  error: StreamChatError | null;
}

function failed(error: StreamChatError, answeredBy: AnsweredBy | null = null): StreamChatResult {
  return { status: 'failed', text: '', answeredBy, error };
}

function parseGatewayError(rawText: string, status: number): StreamChatError {
  let code: string | undefined;
  let message: string | undefined;
  try {
    const parsed = JSON.parse(rawText) as { error?: string | { code?: unknown; message?: unknown }; message?: unknown };
    if (typeof parsed.error === 'string') {
      message = parsed.error;
    } else if (parsed.error && typeof parsed.error === 'object') {
      if (typeof parsed.error.code === 'string') code = parsed.error.code;
      if (typeof parsed.error.message === 'string') message = parsed.error.message;
    } else if (typeof parsed.message === 'string') {
      message = parsed.message;
    }
  } catch {
    // Non-JSON body (for example a proxy error page): fall back to the status.
  }
  return {
    code: status === 401 ? 'unauthorized' : (code ?? `http_${status}`),
    message: message ?? `HTTP ${status}`,
  };
}

export async function streamChat(options: StreamChatOptions): Promise<StreamChatResult> {
  const { messages, model, signal, onToken } = options;
  const token = getStoredGatewayToken();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  let res: Response;
  try {
    res = await fetch('/v1/chat/completions', {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, stream: true, messages }),
      signal,
    });
  } catch {
    if (signal?.aborted) return failed({ code: 'aborted', message: 'Request cancelled' });
    return failed({ code: 'network_error', message: 'Could not reach the gateway' });
  }

  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    return failed(parseGatewayError(raw, res.status));
  }

  const answeredBy = readDecisionHeaders(res.headers);

  if ((res.headers.get('content-type') ?? '').includes('application/json')) {
    try {
      const body = (await res.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
      const content = body.choices?.[0]?.message?.content;
      if (typeof content === 'string' && content.length > 0) {
        onToken(content);
        return { status: 'complete', text: content, answeredBy, error: null };
      }
    } catch {
      // fall through to the empty response error
    }
    return failed({ code: 'empty_response', message: 'The model returned no answer' }, answeredBy);
  }

  const reader = res.body?.getReader();
  if (!reader) return failed({ code: 'empty_response', message: 'The model returned no answer' }, answeredBy);

  // A pending read does not always honour the abort signal, so cancel the reader explicitly.
  signal?.addEventListener('abort', () => void reader.cancel().catch(() => {}), { once: true });

  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let sawDone = false;
  let streamError: StreamChatError | null = null;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parsed = parseSseChunk(buffer);
      buffer = parsed.rest;
      for (const ev of parsed.events) {
        if (ev.kind === 'delta') {
          text += ev.content;
          onToken(ev.content);
        } else if (ev.kind === 'done') {
          sawDone = true;
        } else {
          streamError = { code: ev.code, message: ev.message };
        }
      }
      if (sawDone || streamError) {
        await reader.cancel().catch(() => {});
        break;
      }
      if (signal?.aborted) {
        streamError = { code: 'aborted', message: 'Request cancelled' };
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } catch {
    streamError = signal?.aborted
      ? { code: 'aborted', message: 'Request cancelled' }
      : { code: 'network_error', message: 'The connection was lost' };
  }

  if (streamError) {
    return { status: text ? 'incomplete' : 'failed', text, answeredBy, error: streamError };
  }
  if (sawDone) {
    if (!text) return failed({ code: 'empty_response', message: 'The model returned no answer' }, answeredBy);
    return { status: 'complete', text, answeredBy, error: null };
  }
  if (text) {
    return {
      status: 'incomplete',
      text,
      answeredBy,
      error: { code: 'stream_interrupted', message: 'The answer was cut off' },
    };
  }
  return failed({ code: 'empty_response', message: 'The model returned no answer' }, answeredBy);
}
