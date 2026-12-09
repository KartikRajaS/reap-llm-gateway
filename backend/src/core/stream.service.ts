import crypto from 'crypto';
import { combineSignals } from '../providers/openaiCompatible.adapter';

export interface FirstTokenSuccess {
  ok: true;
  ttftMs: number;
  replayStream: ReadableStream<Uint8Array>;
}

export interface FirstTokenFailure {
  ok: false;
  statusCode: number;
  error: string;
}

export type FirstTokenResult = FirstTokenSuccess | FirstTokenFailure;

export async function readStreamChunkWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  options?: { idleTimeoutMs?: number; signal?: AbortSignal },
): Promise<Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>> {
  const idleTimeoutMs = options?.idleTimeoutMs;
  const signal = options?.signal;
  if (signal?.aborted) {
    throw new Error('Client aborted stream');
  }
  if (!idleTimeoutMs || idleTimeoutMs <= 0) {
    if (!signal) {
      return reader.read();
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(new Error('Client aborted stream'));
      signal.addEventListener('abort', onAbort, { once: true });
      reader.read().then(
        (res) => {
          signal.removeEventListener('abort', onAbort);
          resolve(res);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('Client aborted stream'));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      reject(new Error(`Upstream stream idle timeout after ${idleTimeoutMs}ms`));
    }, idleTimeoutMs);

    signal?.addEventListener('abort', onAbort, { once: true });
    reader.read().then(
      (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export function inspectEmbeddedJsonError(
  data: Record<string, unknown> | null | undefined,
): { hasError: boolean; statusCode: number; message: string } {
  if (!data || typeof data !== 'object') {
    return { hasError: false, statusCode: 200, message: '' };
  }
  const errObj = data.error as
    | { message?: unknown; code?: unknown; status?: unknown; type?: unknown }
    | string
    | undefined;
  if (!errObj) {
    return { hasError: false, statusCode: 200, message: '' };
  }
  if (typeof errObj === 'string') {
    return { hasError: true, statusCode: 502, message: errObj };
  }
  if (typeof errObj === 'object') {
    const rawCode = Number(errObj.code ?? errObj.status);
    const statusCode =
      Number.isFinite(rawCode) && rawCode >= 400 && rawCode <= 599 ? rawCode : 502;
    const message =
      typeof errObj.message === 'string' && errObj.message.trim()
        ? errObj.message
        : JSON.stringify(errObj).slice(0, 300);
    return { hasError: true, statusCode, message };
  }
  return { hasError: false, statusCode: 200, message: '' };
}

function isMeaningfulSsePayload(obj: Record<string, unknown>): boolean {
  const choices = obj.choices as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(choices) && choices.length > 0) {
    const delta = choices[0]?.delta as Record<string, unknown> | undefined;
    if (delta) {
      if (typeof delta.content === 'string' && delta.content.trim().length > 0) return true;
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.trim().length > 0) return true;
      if (typeof delta.reasoning === 'string' && delta.reasoning.trim().length > 0) return true;
      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) return true;
    }
    const msg = choices[0]?.message as Record<string, unknown> | undefined;
    if (msg) {
      if (typeof msg.content === 'string' && msg.content.length > 0) return true;
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) return true;
    }
  }

  const eventType = typeof obj.type === 'string' ? obj.type : '';
  if (eventType === 'content_block_delta') {
    const delta = obj.delta as Record<string, unknown> | undefined;
    if (
      delta &&
      (typeof delta.text === 'string' ||
        typeof delta.thinking === 'string' ||
        typeof delta.partial_json === 'string')
    ) {
      return true;
    }
  }
  if (eventType === 'content_block_start') {
    const block = obj.content_block as Record<string, unknown> | undefined;
    if (block?.type === 'tool_use') return true;
  }
  if (
    eventType === 'response.output_text.delta' ||
    eventType === 'response.function_call_arguments.delta' ||
    eventType === 'response.completed'
  ) {
    return true;
  }

  return false;
}

const THINK_OPEN_TAGS = ['<think>', '<thinking>'];
const THINK_CLOSE_TAGS = ['</think>', '</thinking>'];

/**
 * Stateful cross-chunk splitter extracting <think>...</think> and <thinking>...</thinking>
 * across arbitrary SSE / UTF-8 chunk boundaries into `reasoning` vs `content`.
 */
export class ThinkTagFilter {
  private buffer = '';
  private insideThink = false;

  private findEarliestTag(text: string, tags: string[]): { index: number; tag: string } | null {
    let bestIdx = -1;
    let bestTag = '';
    const lower = text.toLowerCase();
    for (const tag of tags) {
      const idx = lower.indexOf(tag);
      if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
        bestIdx = idx;
        bestTag = tag;
      }
    }
    return bestIdx === -1 ? null : { index: bestIdx, tag: bestTag };
  }

  private trailingPartialTagLength(text: string, tags: string[]): number {
    const lower = text.toLowerCase();
    const maxLen = Math.max(...tags.map((t) => t.length)) - 1;
    for (let len = Math.min(maxLen, lower.length); len > 0; len--) {
      const suffix = lower.slice(-len);
      if (tags.some((t) => t.startsWith(suffix))) {
        return len;
      }
    }
    return 0;
  }

  push(chunk: string): { content: string; reasoning: string } {
    this.buffer += chunk;
    let content = '';
    let reasoning = '';

    while (this.buffer.length > 0) {
      if (!this.insideThink) {
        const hit = this.findEarliestTag(this.buffer, THINK_OPEN_TAGS);
        if (hit) {
          content += this.buffer.slice(0, hit.index);
          this.buffer = this.buffer.slice(hit.index + hit.tag.length);
          this.insideThink = true;
          continue;
        }
        const hold = this.trailingPartialTagLength(this.buffer, THINK_OPEN_TAGS);
        content += this.buffer.slice(0, this.buffer.length - hold);
        this.buffer = this.buffer.slice(this.buffer.length - hold);
        break;
      } else {
        const hit = this.findEarliestTag(this.buffer, THINK_CLOSE_TAGS);
        if (hit) {
          reasoning += this.buffer.slice(0, hit.index);
          this.buffer = this.buffer.slice(hit.index + hit.tag.length);
          this.insideThink = false;
          continue;
        }
        const hold = this.trailingPartialTagLength(this.buffer, THINK_CLOSE_TAGS);
        reasoning += this.buffer.slice(0, this.buffer.length - hold);
        this.buffer = this.buffer.slice(this.buffer.length - hold);
        break;
      }
    }

    return { content, reasoning };
  }

  flush(): { content: string; reasoning: string } {
    const rem = this.buffer;
    this.buffer = '';
    return this.insideThink ? { content: '', reasoning: rem } : { content: rem, reasoning: '' };
  }
}

export interface RescuedToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

/**
 * Rescues plain-text `<tool_call>...</tool_call>`, `<function=name>...</function>`,
 * or bare JSON tool payloads emitted by open-weight models when `tools` were supplied.
 */
export class ToolCallRescuer {
  private allowedNames(tools?: unknown[]): Set<string> {
    const set = new Set<string>();
    if (!Array.isArray(tools)) return set;
    for (const t of tools) {
      if (!t || typeof t !== 'object') continue;
      const obj = t as { type?: string; name?: string; function?: { name?: string } };
      if (obj.function?.name) set.add(obj.function.name);
      else if (obj.name) set.add(obj.name);
    }
    return set;
  }

  rescueFromMessage(
    content: string,
    declaredTools?: unknown[],
  ): { cleanedContent: string; toolCalls?: RescuedToolCall[] } {
    const allowed = this.allowedNames(declaredTools);
    if (!content || allowed.size === 0) {
      return { cleanedContent: content };
    }

    const rescued: RescuedToolCall[] = [];
    let cleaned = content;

    // Pattern 1: <tool_call>{"name": "...", "arguments": {...}}</tool_call>
    cleaned = cleaned.replace(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi, (full, inner: string) => {
      try {
        const parsed = JSON.parse(inner) as { name?: string; arguments?: unknown };
        if (parsed.name && allowed.has(parsed.name)) {
          rescued.push({
            id: `call_${crypto.randomBytes(6).toString('hex')}`,
            type: 'function',
            function: {
              name: parsed.name,
              arguments:
                typeof parsed.arguments === 'string'
                  ? parsed.arguments
                  : JSON.stringify(parsed.arguments ?? {}),
            },
          });
          return '';
        }
      } catch {
        // leave text untouched if unparseable
      }
      return full;
    });

    // Pattern 2: <function=name>{...}</function>
    cleaned = cleaned.replace(/<function=([^>\s]+)>\s*([\s\S]*?)\s*<\/function>/gi, (full, name: string, argsRaw: string) => {
      if (!allowed.has(name)) return full;
      rescued.push({
        id: `call_${crypto.randomBytes(6).toString('hex')}`,
        type: 'function',
        function: {
          name,
          arguments: argsRaw.trim() || '{}',
        },
      });
      return '';
    });

    // Pattern 3: bare top-level JSON {"name": "...", "arguments": {...}}
    if (rescued.length === 0) {
      const bareMatch = cleaned.trim().match(/^\{[\s\S]*"name"\s*:\s*"([^"]+)"[\s\S]*\}$/);
      if (bareMatch && allowed.has(bareMatch[1])) {
        try {
          const parsed = JSON.parse(cleaned.trim()) as { name?: string; arguments?: unknown; parameters?: unknown };
          if (parsed.name && allowed.has(parsed.name)) {
            rescued.push({
              id: `call_${crypto.randomBytes(6).toString('hex')}`,
              type: 'function',
              function: {
                name: parsed.name,
                arguments: JSON.stringify(parsed.arguments ?? parsed.parameters ?? {}),
              },
            });
            cleaned = '';
          }
        } catch {
          // ignore
        }
      }
    }

    return {
      cleanedContent: cleaned.trim(),
      toolCalls: rescued.length > 0 ? rescued : undefined,
    };
  }
}

/**
 * Buffers upstream SSE bytes until at least one meaningful delta (or inline error / EOF / timeout)
 * occurs BEFORE committing HTTP 200 headers to the gateway client.
 */
export class StreamOrchestrator {
  async awaitFirstMeaningfulEvent(
    stream: ReadableStream<Uint8Array>,
    options: { firstTokenTimeoutMs: number; externalSignal?: AbortSignal },
  ): Promise<FirstTokenResult> {
    const startMs = Date.now();
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const bufferedChunks: Uint8Array[] = [];
    let lineBuffer = '';
    const signal = combineSignals(Math.max(20, options.firstTokenTimeoutMs), options.externalSignal);

    const cancelSafely = async () => {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel errors
      }
    };

    try {
      while (true) {
        if (signal.aborted) {
          await cancelSafely();
          return {
            ok: false,
            statusCode: options.externalSignal?.aborted ? 499 : 504,
            error: options.externalSignal?.aborted
              ? 'Client aborted stream before first token'
              : `First meaningful token timed out after ${options.firstTokenTimeoutMs}ms`,
          };
        }

        const readResult = await new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
          const onAbort = () => reject(new Error('FIRST_TOKEN_TIMEOUT'));
          signal.addEventListener('abort', onAbort, { once: true });
          reader
            .read()
            .then((res) => {
              signal.removeEventListener('abort', onAbort);
              resolve(res);
            })
            .catch((err) => {
              signal.removeEventListener('abort', onAbort);
              reject(err);
            });
        });

        if (readResult.done) {
          lineBuffer += decoder.decode();
          const tailLines = lineBuffer.split('\n');
          let tailMeaningfulSse: Uint8Array | null = null;
          for (const rawTail of tailLines) {
            const trimmedTail = rawTail.trim();
            if (!trimmedTail || trimmedTail.startsWith(':') || trimmedTail.startsWith('event:')) continue;
            const payloadTail = trimmedTail.startsWith('data:') ? trimmedTail.slice(5).trim() : trimmedTail;
            if (!payloadTail || payloadTail === '[DONE]') continue;
            try {
              const obj = JSON.parse(payloadTail) as Record<string, unknown>;
              const embeddedErr = inspectEmbeddedJsonError(obj);
              if (embeddedErr.hasError) {
                return {
                  ok: false,
                  statusCode: embeddedErr.statusCode,
                  error: embeddedErr.message,
                };
              }
              if (isMeaningfulSsePayload(obj)) {
                const choices = obj.choices as Array<Record<string, unknown>> | undefined;
                if (Array.isArray(choices) && choices.length > 0 && choices[0]?.message && !choices[0]?.delta) {
                  const sseObj = {
                    ...obj,
                    choices: choices.map((c) => ({
                      ...c,
                      delta: c.message,
                    })),
                  };
                  tailMeaningfulSse = new TextEncoder().encode(
                    `data: ${JSON.stringify(sseObj)}\n\ndata: [DONE]\n\n`,
                  );
                } else {
                  const newlineBytes = new TextEncoder().encode('\n\n');
                  const prefix = trimmedTail.startsWith('data:')
                    ? bufferedChunks
                    : [new TextEncoder().encode(`data: ${payloadTail}`)];
                  const combined = new Uint8Array(
                    prefix.reduce((acc, b) => acc + b.byteLength, 0) + newlineBytes.byteLength,
                  );
                  let offset = 0;
                  for (const b of prefix) {
                    combined.set(b, offset);
                    offset += b.byteLength;
                  }
                  combined.set(newlineBytes, offset);
                  tailMeaningfulSse = combined;
                }
                break;
              }
            } catch {
              // Non-JSON trailing fragment
            }
          }

          if (tailMeaningfulSse) {
            const ttftMs = Date.now() - startMs;
            const replayStream = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(tailMeaningfulSse!);
                controller.close();
              },
            });
            return { ok: true, ttftMs, replayStream };
          }

          return {
            ok: false,
            statusCode: 502,
            error: 'Upstream stream closed without emitting any meaningful tokens',
          };
        }

        const chunk = readResult.value;
        bufferedChunks.push(chunk);
        lineBuffer += decoder.decode(chunk, { stream: true });
        const lines = lineBuffer.split('\n');
        lineBuffer = lines.pop() || '';

        let sawMeaningful = false;
        for (const rawLine of lines) {
          const trimmed = rawLine.trim();
          if (!trimmed || trimmed.startsWith(':') || trimmed.startsWith('event:')) continue;
          const payload = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed;
          if (!payload || payload === '[DONE]') continue;

          try {
            const obj = JSON.parse(payload) as Record<string, unknown>;
            const embeddedErr = inspectEmbeddedJsonError(obj);
            if (embeddedErr.hasError) {
              await cancelSafely();
              return {
                ok: false,
                statusCode: embeddedErr.statusCode,
                error: embeddedErr.message,
              };
            }
            if (isMeaningfulSsePayload(obj)) {
              sawMeaningful = true;
            }
          } catch {
            // Wait for complete JSON SSE frame
          }
        }

        if (sawMeaningful) {
          const ttftMs = Date.now() - startMs;
          const replayStream = new ReadableStream<Uint8Array>({
            start(controller) {
              for (const b of bufferedChunks) {
                controller.enqueue(b);
              }
            },
            async pull(controller) {
              try {
                const { done, value } = await reader.read();
                if (done) {
                  controller.close();
                  return;
                }
                if (value) controller.enqueue(value);
              } catch (err) {
                controller.error(err);
              }
            },
            async cancel() {
              await cancelSafely();
            },
          });
          return { ok: true, ttftMs, replayStream };
        }
      }
    } catch (err) {
      await cancelSafely();
      const msg = err instanceof Error ? err.message : String(err);
      const isClientAbort = Boolean(options.externalSignal?.aborted) || msg === 'CLIENT_ABORTED';
      const isTimeout = !isClientAbort && (msg === 'FIRST_TOKEN_TIMEOUT' || signal.aborted);
      return {
        ok: false,
        statusCode: isClientAbort ? 499 : isTimeout ? 504 : 502,
        error: isClientAbort
          ? 'Client disconnected'
          : isTimeout
            ? `First meaningful token timed out after ${options.firstTokenTimeoutMs}ms`
            : msg,
      };
    }
  }
}
