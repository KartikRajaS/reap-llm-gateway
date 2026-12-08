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

export function responsesToCanonical(body: Record<string, unknown>): CanonicalChatRequest {
  const messages: OpenAIMessage[] = [];
  if (typeof body.instructions === 'string' && body.instructions.trim()) {
    messages.push({ role: 'system', content: body.instructions });
  }

  const input = body.input;
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const item of input as Array<Record<string, unknown>>) {
      if (item.type === 'function_call') {
        messages.push({
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: String(item.call_id || `call_${crypto.randomBytes(4).toString('hex')}`),
              type: 'function',
              function: {
                name: String(item.name || ''),
                arguments: String(item.arguments || '{}'),
              },
            },
          ],
        });
      } else if (item.type === 'function_call_output') {
        messages.push({
          role: 'tool',
          tool_call_id: String(item.call_id || ''),
          content:
            typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? ''),
        });
      } else if (item.role) {
        const role =
          item.role === 'developer'
            ? 'system'
            : (item.role as 'system' | 'user' | 'assistant' | 'tool');
        if (typeof item.content === 'string') {
          messages.push({ role, content: item.content });
        } else if (Array.isArray(item.content)) {
          const canonicalParts: Array<{ type: string; text?: string; [key: string]: unknown }> = [];
          for (const p of item.content as Array<Record<string, unknown>>) {
            if (
              (p.type === 'input_text' || p.type === 'output_text' || p.type === 'text') &&
              typeof p.text === 'string'
            ) {
              canonicalParts.push({ type: 'text', text: p.text });
            } else if (p.type === 'input_image' || p.type === 'image_url') {
              const url =
                typeof p.image_url === 'string'
                  ? p.image_url
                  : (p.image_url as { url?: string } | undefined)?.url;
              if (url) {
                canonicalParts.push({ type: 'image_url', image_url: { url } });
              }
            } else if (typeof p.text === 'string') {
              canonicalParts.push({ type: 'text', text: p.text });
            }
          }
          const hasImages = canonicalParts.some((p) => p.type === 'image_url');
          messages.push({
            role,
            content: hasImages
              ? canonicalParts
              : canonicalParts.map((p) => p.text || '').filter(Boolean).join('\n'),
          });
        }
      }
    }
  }

  // Only keep function tools; ignore non-function OpenAI built-ins gracefully
  const tools = Array.isArray(body.tools)
    ? (body.tools as Array<Record<string, unknown>>)
        .filter((t) => t.type === 'function')
        .map((t) =>
          t.function
            ? t
            : {
                type: 'function',
                function: {
                  name: String(t.name || ''),
                  description: t.description ? String(t.description) : undefined,
                  parameters: t.parameters ?? { type: 'object', properties: {} },
                },
              },
        )
    : undefined;

  const reasoning = body.reasoning as { effort?: 'low' | 'medium' | 'high' } | undefined;

  return {
    model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'auto',
    messages: messages.length > 0 ? messages : [{ role: 'user', content: '' }],
    max_tokens:
      typeof body.max_output_tokens === 'number'
        ? body.max_output_tokens
        : typeof body.max_tokens === 'number'
          ? body.max_tokens
          : undefined,
    temperature: typeof body.temperature === 'number' ? body.temperature : undefined,
    stream: Boolean(body.stream),
    tools: tools && tools.length > 0 ? tools : undefined,
    tool_choice: body.tool_choice,
    reasoning_effort: reasoning?.effort,
  };
}

export function canonicalToResponsesJson(
  upstreamData: Record<string, unknown>,
  requestedModel: string,
  declaredTools?: unknown[],
) {
  const choices = (upstreamData.choices as Array<Record<string, unknown>>) || [];
  const msg = (choices[0]?.message as Record<string, unknown>) || {};
  const rawContent = typeof msg.content === 'string' ? msg.content : '';
  const thinkFilter = new ThinkTagFilter();
  const s1 = thinkFilter.push(rawContent);
  const s2 = thinkFilter.flush();
  let textContent = s1.content + s2.content;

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

  const output: Array<Record<string, unknown>> = [];
  if (textContent || !toolCalls?.length) {
    output.push({
      id: `msg_${crypto.randomBytes(6).toString('hex')}`,
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: textContent, annotations: [] }],
    });
  }
  if (toolCalls) {
    for (const tc of toolCalls) {
      output.push({
        id: `fc_${crypto.randomBytes(6).toString('hex')}`,
        type: 'function_call',
        status: 'completed',
        call_id: tc.id || `call_${crypto.randomBytes(5).toString('hex')}`,
        name: tc.function?.name || 'function',
        arguments: tc.function?.arguments || '{}',
      });
    }
  }

  const usage =
    (upstreamData.usage as {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
    }) || {};

  return {
    id: `resp_${crypto.randomBytes(8).toString('hex')}`,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: 'completed',
    model: requestedModel,
    output,
    output_text: textContent,
    usage: {
      input_tokens: usage.prompt_tokens ?? 0,
      output_tokens: usage.completion_tokens ?? 0,
      total_tokens: usage.total_tokens ?? (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0),
    },
  };
}

export async function* canonicalToResponsesSse(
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
  const responseId = `resp_${crypto.randomBytes(8).toString('hex')}`;
  const msgItemId = `msg_${crypto.randomBytes(6).toString('hex')}`;
  let seq = 0;
  const emit = (type: string, body: Record<string, unknown>) => {
    const payload = { ...body, type, sequence_number: seq++ };
    return `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  };

  yield {
    sse: emit('response.created', {
      response: {
        id: responseId,
        object: 'response',
        status: 'in_progress',
        model: options.model,
        output: [],
      },
    }),
    assembledOutput: '',
  };

  const reader = upstreamStream.getReader();
  const decoder = new TextDecoder();
  const thinkFilter = new ThinkTagFilter();
  let buf = '';
  let assembled = '';
  let textOutput = '';
  let inputTokens = options.estimatedInputTokens;
  let outputTokens = 0;

  let nextOutputIndex = 0;
  let msgOutputIndex: number | null = null;
  let msgClosed = false;
  const completedOutput: Array<Record<string, unknown>> = [];

  interface ToolCallTrack {
    outputIndex: number;
    itemId: string;
    callId: string;
    name: string;
    args: string;
    closed: boolean;
  }
  const toolTracks = new Map<number, ToolCallTrack>();

  const ensureMessageOpen = (): string => {
    if (msgOutputIndex !== null) return '';
    msgOutputIndex = nextOutputIndex++;
    return (
      emit('response.output_item.added', {
        output_index: msgOutputIndex,
        item: {
          id: msgItemId,
          type: 'message',
          role: 'assistant',
          status: 'in_progress',
          content: [],
        },
      }) +
      emit('response.content_part.added', {
        item_id: msgItemId,
        output_index: msgOutputIndex,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      })
    );
  };

  const closeMessageIfOpen = (): string => {
    if (msgOutputIndex === null || msgClosed) return '';
    msgClosed = true;
    const part = { type: 'output_text', text: textOutput, annotations: [] };
    completedOutput.push({
      id: msgItemId,
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [part],
    });
    return (
      emit('response.output_text.done', {
        item_id: msgItemId,
        output_index: msgOutputIndex,
        content_index: 0,
        text: textOutput,
      }) +
      emit('response.content_part.done', {
        item_id: msgItemId,
        output_index: msgOutputIndex,
        content_index: 0,
        part,
      }) +
      emit('response.output_item.done', {
        output_index: msgOutputIndex,
        item: {
          id: msgItemId,
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [part],
        },
      })
    );
  };

  try {
    while (true) {
      const { done, value } = await readStreamChunkWithIdleTimeout(reader, {
        idleTimeoutMs: options.idleTimeoutMs,
        signal: options.signal,
      });
      if (done) {
        buf += decoder.decode();
        if (!buf.trim()) break;
      } else {
        buf += decoder.decode(value, { stream: true });
      }
      const lines = buf.split('\n');
      buf = done ? '' : lines.pop() || '';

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

        const delta = (
          obj.choices as
            | Array<{
                delta?: {
                  content?: string;
                  tool_calls?: Array<{
                    index?: number;
                    id?: string;
                    function?: { name?: string; arguments?: string };
                  }>;
                };
              }>
            | undefined
        )?.[0]?.delta;
        if (!delta) continue;

        let outSse = '';
        if (typeof delta.content === 'string' && delta.content) {
          const split = thinkFilter.push(delta.content);
          if (split.content) {
            outSse += ensureMessageOpen();
            textOutput += split.content;
            assembled += split.content;
            outSse += emit('response.output_text.delta', {
              item_id: msgItemId,
              output_index: msgOutputIndex,
              content_index: 0,
              delta: split.content,
            });
          }
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const tIdx = tc.index ?? 0;
            let track = toolTracks.get(tIdx);
            if (!track) {
              outSse += closeMessageIfOpen();
              const outIdx = nextOutputIndex++;
              const fcId = tc.id ? `fc_${tc.id}` : `fc_${crypto.randomBytes(6).toString('hex')}`;
              const callId = tc.id || `call_${crypto.randomBytes(5).toString('hex')}`;
              track = {
                outputIndex: outIdx,
                itemId: fcId,
                callId,
                name: tc.function?.name || 'function',
                args: '',
                closed: false,
              };
              toolTracks.set(tIdx, track);
              outSse += emit('response.output_item.added', {
                output_index: track.outputIndex,
                item: {
                  id: track.itemId,
                  type: 'function_call',
                  status: 'in_progress',
                  call_id: track.callId,
                  name: track.name,
                  arguments: '',
                },
              });
            } else if (tc.function?.name && track.name === 'function') {
              track.name = tc.function.name;
            }
            if (tc.function?.arguments) {
              track.args += tc.function.arguments;
              assembled += tc.function.arguments;
              outSse += emit('response.function_call_arguments.delta', {
                item_id: track.itemId,
                output_index: track.outputIndex,
                delta: tc.function.arguments,
              });
            }
          }
        }

        if (outSse) {
          yield { sse: outSse, assembledOutput: assembled };
        }
      }
      if (done) break;
    }

    const tail = thinkFilter.flush();
    let closingSse = '';
    if (tail.content) {
      closingSse += ensureMessageOpen();
      textOutput += tail.content;
      assembled += tail.content;
      closingSse += emit('response.output_text.delta', {
        item_id: msgItemId,
        output_index: msgOutputIndex,
        content_index: 0,
        delta: tail.content,
      });
    }

    if (msgOutputIndex !== null) {
      closingSse += closeMessageIfOpen();
    } else if (toolTracks.size === 0) {
      closingSse += ensureMessageOpen();
      closingSse += closeMessageIfOpen();
    }

    for (const track of toolTracks.values()) {
      if (track.closed) continue;
      track.closed = true;
      const doneItem = {
        id: track.itemId,
        type: 'function_call',
        status: 'completed',
        call_id: track.callId,
        name: track.name,
        arguments: track.args,
      };
      completedOutput.push(doneItem);
      closingSse += emit('response.function_call_arguments.done', {
        item_id: track.itemId,
        output_index: track.outputIndex,
        arguments: track.args,
      });
      closingSse += emit('response.output_item.done', {
        output_index: track.outputIndex,
        item: doneItem,
      });
    }

    const finalOut =
      outputTokens || Math.max(1, estimateMessageTokens([{ role: 'assistant', content: assembled }]));
    closingSse += emit('response.completed', {
      response: {
        id: responseId,
        object: 'response',
        status: 'completed',
        model: options.model,
        output: completedOutput,
        output_text: textOutput,
        usage: {
          input_tokens: inputTokens,
          output_tokens: finalOut,
          total_tokens: inputTokens + finalOut,
        },
      },
    });

    yield {
      sse: closingSse,
      assembledOutput: assembled,
      inputTokens,
      outputTokens: finalOut,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    yield {
      sse: emit('response.failed', {
        response: {
          id: responseId,
          object: 'response',
          status: 'failed',
          model: options.model,
          output: completedOutput,
          error: { message: errMsg, type: 'stream_error' },
        },
      }),
      assembledOutput: assembled,
      error: errMsg,
    };
  } finally {
    await reader.cancel().catch(() => {});
  }
}
