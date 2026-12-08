import crypto from 'crypto';
import { estimateMessageTokens } from '../core/promptAnalyzer.service';
import {
  inspectEmbeddedJsonError,
  readStreamChunkWithIdleTimeout,
  ThinkTagFilter,
  ToolCallRescuer,
} from '../core/stream.service';
import { OpenAIMessage } from '../providers/provider.interface';
import { CanonicalChatRequest } from './canonical.types';

function translateAnthropicToolChoice(raw: unknown): unknown {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'string') return raw;
  if (typeof raw !== 'object') return undefined;
  const obj = raw as { type?: string; name?: string };
  if (obj.type === 'auto') return 'auto';
  if (obj.type === 'any') return 'required';
  if (obj.type === 'none') return 'none';
  if (obj.type === 'tool' && obj.name) {
    return { type: 'function', function: { name: obj.name } };
  }
  return raw;
}

function mapAnthropicModelAlias(
  rawModel: string | undefined,
  thinking?: { type?: string },
): string {
  const m = (rawModel || 'auto').trim();
  const lower = m.toLowerCase();
  if (lower === 'auto' && thinking?.type === 'enabled') return 'auto:reasoning';
  if (lower.startsWith('auto') || lower.startsWith('chain:')) return m;
  if (lower.startsWith('claude-opus')) return 'auto:smart';
  if (lower.startsWith('claude-sonnet')) return 'auto:coding';
  if (lower.startsWith('claude-haiku')) return 'auto:fast';
  return m;
}

export function estimateAnthropicInputTokens(body: {
  system?: unknown;
  messages?: Array<{ role: string; content: unknown }>;
  tools?: unknown[];
}): number {
  let chars = 0;
  if (typeof body.system === 'string') {
    chars += body.system.length;
  } else if (Array.isArray(body.system)) {
    chars += JSON.stringify(body.system).length;
  }
  if (Array.isArray(body.messages)) {
    for (const m of body.messages) {
      chars += (typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content || '').length) + 20;
    }
  }
  if (Array.isArray(body.tools)) {
    chars += JSON.stringify(body.tools).length;
  }
  return Math.max(1, Math.ceil(chars / 3.8));
}

export function anthropicToCanonical(body: Record<string, unknown>): CanonicalChatRequest {
  const thinking = body.thinking as { type?: string; budget_tokens?: number } | undefined;
  const messages: OpenAIMessage[] = [];

  if (typeof body.system === 'string' && body.system.trim()) {
    messages.push({ role: 'system', content: body.system });
  } else if (Array.isArray(body.system)) {
    const sysText = (body.system as Array<{ type?: string; text?: string }>)
      .map((p) => (p.type === 'text' ? p.text || '' : ''))
      .filter(Boolean)
      .join('\n');
    if (sysText) messages.push({ role: 'system', content: sysText });
  }

  const rawMsgs = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : [];
  for (const msg of rawMsgs) {
    const role = msg.role === 'assistant' ? 'assistant' : 'user';
    if (typeof msg.content === 'string') {
      messages.push({ role, content: msg.content });
      continue;
    }
    if (!Array.isArray(msg.content)) continue;

    const parts: Array<{ type: string; text?: string; [key: string]: unknown }> = [];
    const toolCalls: unknown[] = [];

    for (const block of msg.content as Array<Record<string, unknown>>) {
      if (block.type === 'text') {
        parts.push({ type: 'text', text: String(block.text || '') });
      } else if (block.type === 'image') {
        const src = block.source as { type?: string; media_type?: string; data?: string; url?: string } | undefined;
        if (src?.type === 'base64' && src.data) {
          parts.push({
            type: 'image_url',
            image_url: { url: `data:${src.media_type || 'image/png'};base64,${src.data}` },
          });
        } else if (src?.url) {
          parts.push({ type: 'image_url', image_url: { url: src.url } });
        }
      } else if (block.type === 'tool_use' && role === 'assistant') {
        toolCalls.push({
          id: String(block.id || `call_${crypto.randomBytes(4).toString('hex')}`),
          type: 'function',
          function: {
            name: String(block.name || ''),
            arguments: JSON.stringify(block.input ?? {}),
          },
        });
      } else if (block.type === 'tool_result') {
        let resultContent = '';
        if (typeof block.content === 'string') {
          resultContent = block.content;
        } else if (Array.isArray(block.content)) {
          const texts = (block.content as Array<{ type?: string; text?: string }>)
            .map((p) =>
              p && typeof p === 'object' && p.type === 'text' && typeof p.text === 'string'
                ? p.text
                : '',
            )
            .filter(Boolean);
          resultContent = texts.length > 0 ? texts.join('\n') : JSON.stringify(block.content);
        } else {
          resultContent = JSON.stringify(block.content ?? '');
        }
        messages.push({
          role: 'tool',
          tool_call_id: String(block.tool_use_id || ''),
          content: resultContent,
        });
      }
    }

    if (parts.length > 0 || toolCalls.length > 0) {
      const entry: OpenAIMessage = {
        role,
        content:
          parts.length === 1 && parts[0].type === 'text'
            ? parts[0].text || ''
            : parts.length > 0
              ? parts
              : null,
      };
      if (toolCalls.length > 0) entry.tool_calls = toolCalls;
      messages.push(entry);
    }
  }

  const tools = Array.isArray(body.tools)
    ? (body.tools as Array<Record<string, unknown>>).map((t) => ({
        type: 'function',
        function: {
          name: String(t.name || ''),
          description: t.description ? String(t.description) : undefined,
          parameters: t.input_schema ?? { type: 'object', properties: {} },
        },
      }))
    : undefined;

  return {
    model: mapAnthropicModelAlias(body.model as string | undefined, thinking),
    messages: messages.length > 0 ? messages : [{ role: 'user', content: '' }],
    max_tokens: typeof body.max_tokens === 'number' ? body.max_tokens : 4096,
    temperature: typeof body.temperature === 'number' ? body.temperature : undefined,
    top_p: typeof body.top_p === 'number' ? body.top_p : undefined,
    stop: Array.isArray(body.stop_sequences) ? (body.stop_sequences as string[]) : undefined,
    stream: Boolean(body.stream),
    tools,
    tool_choice: translateAnthropicToolChoice(body.tool_choice),
    reasoning_effort: thinking?.type === 'enabled' ? 'high' : undefined,
  };
}

export function canonicalToAnthropicJson(
  upstreamData: Record<string, unknown>,
  requestedModel: string,
  declaredTools?: unknown[],
) {
  const choices = (upstreamData.choices as Array<Record<string, unknown>>) || [];
  const first = choices[0] || {};
  const msg = (first.message as Record<string, unknown>) || {};
  const rawContent = typeof msg.content === 'string' ? msg.content : '';
  const explicitReasoning =
    typeof msg.reasoning_content === 'string'
      ? msg.reasoning_content
      : typeof msg.reasoning === 'string'
        ? msg.reasoning
        : '';

  const thinkFilter = new ThinkTagFilter();
  const f1 = thinkFilter.push(rawContent);
  const f2 = thinkFilter.flush();
  const thinkingText = [explicitReasoning, f1.reasoning, f2.reasoning].filter(Boolean).join('');
  let textContent = f1.content + f2.content;

  let toolCalls = Array.isArray(msg.tool_calls)
    ? (msg.tool_calls as Array<{ id?: string; function?: { name?: string; arguments?: string } }>)
    : undefined;

  if (!toolCalls && declaredTools && textContent) {
    const rescued = new ToolCallRescuer().rescueFromMessage(textContent, declaredTools);
    if (rescued.toolCalls) {
      toolCalls = rescued.toolCalls;
      textContent = rescued.cleanedContent;
    }
  }

  const contentBlocks: Array<Record<string, unknown>> = [];
  if (thinkingText) {
    contentBlocks.push({ type: 'thinking', thinking: thinkingText });
  }
  if (textContent) {
    contentBlocks.push({ type: 'text', text: textContent });
  }
  if (toolCalls) {
    for (const tc of toolCalls) {
      let inputObj: unknown = {};
      try {
        inputObj = JSON.parse(tc.function?.arguments || '{}');
      } catch {
        inputObj = { raw: tc.function?.arguments || '' };
      }
      contentBlocks.push({
        type: 'tool_use',
        id: tc.id || `toolu_${crypto.randomBytes(6).toString('hex')}`,
        name: tc.function?.name || 'unknown',
        input: inputObj,
      });
    }
  }
  if (contentBlocks.length === 0) {
    contentBlocks.push({ type: 'text', text: '' });
  }

  const rawFinish = String(first.finish_reason || 'stop');
  const stopReason =
    toolCalls && toolCalls.length > 0
      ? 'tool_use'
      : rawFinish === 'length'
        ? 'max_tokens'
        : 'end_turn';

  const usage = (upstreamData.usage as { prompt_tokens?: number; completion_tokens?: number }) || {};
  return {
    id: String(upstreamData.id || `msg_${crypto.randomBytes(8).toString('hex')}`),
    type: 'message',
    role: 'assistant',
    model: requestedModel,
    content: contentBlocks,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: usage.prompt_tokens ?? 0,
      output_tokens: usage.completion_tokens ?? 0,
    },
  };
}

/**
 * Translate upstream OpenAI SSE stream into compliant Anthropic Messages SSE stream,
 * keeping cross-chunk <think> separation intact.
 */
export async function* canonicalToAnthropicSse(
  upstreamStream: ReadableStream<Uint8Array>,
  options: {
    model: string;
    estimatedInputTokens: number;
    idleTimeoutMs?: number;
    signal?: AbortSignal;
  },
): AsyncGenerator<{
  sse: string;
  assembledOutput: string;
  inputTokens?: number;
  outputTokens?: number;
  error?: string;
}> {
  const msgId = `msg_${crypto.randomBytes(8).toString('hex')}`;
  yield {
    sse: `event: message_start\ndata: ${JSON.stringify({
      type: 'message_start',
      message: {
        id: msgId,
        type: 'message',
        role: 'assistant',
        model: options.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: options.estimatedInputTokens, output_tokens: 0 },
      },
    })}\n\n`,
    assembledOutput: '',
  };

  const reader = upstreamStream.getReader();
  const decoder = new TextDecoder();
  const thinkFilter = new ThinkTagFilter();
  let sseBuf = '';
  let blockIndex = 0;
  let activeBlockType: 'thinking' | 'text' | null = null;
  let activeToolIndex: number | null = null;
  let sawToolCall = false;
  let stopReason: 'end_turn' | 'tool_use' | 'max_tokens' = 'end_turn';
  let outputTokens = 0;
  let inputTokens = options.estimatedInputTokens;
  let assembled = '';

  const closeCurrentBlock = () => {
    if (activeBlockType !== null || activeToolIndex !== null) {
      const idx = blockIndex;
      blockIndex += 1;
      activeBlockType = null;
      activeToolIndex = null;
      return `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: idx })}\n\n`;
    }
    return '';
  };

  const openBlock = (type: 'thinking' | 'text') => {
    let out = '';
    if (activeBlockType !== type) {
      out += closeCurrentBlock();
      activeBlockType = type;
      const block = type === 'thinking' ? { type: 'thinking', thinking: '' } : { type: 'text', text: '' };
      out += `event: content_block_start\ndata: ${JSON.stringify({
        type: 'content_block_start',
        index: blockIndex,
        content_block: block,
      })}\n\n`;
    }
    return out;
  };

  try {
    while (true) {
      const { done, value } = await readStreamChunkWithIdleTimeout(reader, {
        idleTimeoutMs: options.idleTimeoutMs,
        signal: options.signal,
      });
      if (done) {
        sseBuf += decoder.decode();
        if (!sseBuf.trim()) break;
      } else {
        sseBuf += decoder.decode(value, { stream: true });
      }

      const lines = done ? sseBuf.split('\n') : sseBuf.split('\n');
      if (done) {
        sseBuf = '';
      } else {
        sseBuf = lines.pop() || '';
      }

      for (const raw of lines) {
        const line = raw.trim();
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;

        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(payload) as Record<string, unknown>;
        } catch {
          continue;
        }

        const embeddedErr = inspectEmbeddedJsonError(obj);
        if (embeddedErr.hasError) {
          throw new Error(embeddedErr.message);
        }

        const usage = obj.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined;
        if (usage?.prompt_tokens !== undefined) inputTokens = usage.prompt_tokens;
        if (usage?.completion_tokens !== undefined) outputTokens = usage.completion_tokens;

        const choice = (obj.choices as Array<Record<string, unknown>> | undefined)?.[0];
        if (!choice) continue;

        if (choice.finish_reason === 'length') stopReason = 'max_tokens';
        const delta = choice.delta as
          | {
              content?: string;
              reasoning_content?: string;
              reasoning?: string;
              tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>;
            }
          | undefined;
        if (!delta) continue;

        let chunkOut = '';
        const explicitReasoning = delta.reasoning_content ?? delta.reasoning;
        if (typeof explicitReasoning === 'string' && explicitReasoning.length > 0) {
          chunkOut += openBlock('thinking');
          chunkOut += `event: content_block_delta\ndata: ${JSON.stringify({
            type: 'content_block_delta',
            index: blockIndex,
            delta: { type: 'thinking_delta', thinking: explicitReasoning },
          })}\n\n`;
        }

        if (typeof delta.content === 'string' && delta.content.length > 0) {
          const split = thinkFilter.push(delta.content);
          if (split.reasoning) {
            chunkOut += openBlock('thinking');
            chunkOut += `event: content_block_delta\ndata: ${JSON.stringify({
              type: 'content_block_delta',
              index: blockIndex,
              delta: { type: 'thinking_delta', thinking: split.reasoning },
            })}\n\n`;
          }
          if (split.content) {
            assembled += split.content;
            chunkOut += openBlock('text');
            chunkOut += `event: content_block_delta\ndata: ${JSON.stringify({
              type: 'content_block_delta',
              index: blockIndex,
              delta: { type: 'text_delta', text: split.content },
            })}\n\n`;
          }
        }

        if (Array.isArray(delta.tool_calls)) {
          sawToolCall = true;
          stopReason = 'tool_use';
          for (const tc of delta.tool_calls) {
            const tIdx = tc.index ?? 0;
            if (activeToolIndex !== tIdx) {
              chunkOut += closeCurrentBlock();
              activeToolIndex = tIdx;
              chunkOut += `event: content_block_start\ndata: ${JSON.stringify({
                type: 'content_block_start',
                index: blockIndex,
                content_block: {
                  type: 'tool_use',
                  id: tc.id || `toolu_${crypto.randomBytes(5).toString('hex')}`,
                  name: tc.function?.name || 'tool',
                  input: {},
                },
              })}\n\n`;
            }
            if (tc.function?.arguments) {
              assembled += tc.function.arguments;
              chunkOut += `event: content_block_delta\ndata: ${JSON.stringify({
                type: 'content_block_delta',
                index: blockIndex,
                delta: { type: 'input_json_delta', partial_json: tc.function.arguments },
              })}\n\n`;
            }
          }
        }

        if (chunkOut) {
          yield { sse: chunkOut, assembledOutput: assembled };
        }
      }
      if (done) break;
    }

    const tail = thinkFilter.flush();
    let finalSse = '';
    if (tail.reasoning) {
      finalSse += openBlock('thinking');
      finalSse += `event: content_block_delta\ndata: ${JSON.stringify({
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'thinking_delta', thinking: tail.reasoning },
      })}\n\n`;
    }
    if (tail.content) {
      assembled += tail.content;
      finalSse += openBlock('text');
      finalSse += `event: content_block_delta\ndata: ${JSON.stringify({
        type: 'content_block_delta',
        index: blockIndex,
        delta: { type: 'text_delta', text: tail.content },
      })}\n\n`;
    }
    finalSse += closeCurrentBlock();

    const finalOutTokens = outputTokens || Math.max(1, estimateMessageTokens([{ role: 'assistant', content: assembled }]));
    if (sawToolCall) stopReason = 'tool_use';
    finalSse += `event: message_delta\ndata: ${JSON.stringify({
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: finalOutTokens },
    })}\n\n`;
    finalSse += `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`;

    yield {
      sse: finalSse,
      assembledOutput: assembled,
      inputTokens,
      outputTokens: finalOutTokens,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    yield {
      sse: `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: errMsg } })}\n\n`,
      assembledOutput: assembled,
      error: errMsg,
    };
  } finally {
    await reader.cancel().catch(() => {});
  }
}
