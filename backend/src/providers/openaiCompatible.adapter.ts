import { localRuntimeApiKey } from '../config/env';
import { ProviderConfig } from '../config/freeTierCatalog';
import { inspectEmbeddedJsonError } from '../core/stream.service';
import { sanitizeToolDefinitions } from '../protocols/schemaSanitizer';
import {
  ChatCompletionRequest,
  DiscoveredModel,
  EmbeddingsRequest,
  IProviderAdapter,
  OpenAIMessage,
  ProviderCallResult,
  RateLimitHeaders,
  ValidationResult,
} from './provider.interface';

export function parseDurationToSeconds(raw: string | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const val = Number(trimmed);
    if (val >= 1_000_000_000_000) {
      // UNIX epoch in milliseconds (e.g. OpenRouter X-RateLimit-Reset)
      return Math.max(1, Math.ceil((val - Date.now()) / 1000));
    }
    if (val > 1_000_000_000) {
      // UNIX epoch in seconds
      return Math.max(1, Math.ceil(val - Date.now() / 1000));
    }
    return Math.max(0, Math.ceil(val));
  }

  let totalSeconds = 0;
  let matched = false;
  const regex = /(\d+(?:\.\d+)?)(ms|h|m|s)/gi;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(trimmed)) !== null) {
    matched = true;
    const num = Number(m[1]);
    const unit = m[2].toLowerCase();
    if (unit === 'h') totalSeconds += num * 3600;
    else if (unit === 'm') totalSeconds += num * 60;
    else if (unit === 's') totalSeconds += num;
    else if (unit === 'ms') totalSeconds += num / 1000;
  }

  if (matched) return Math.max(1, Math.ceil(totalSeconds));

  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.max(1, Math.ceil((parsedDate - Date.now()) / 1000));
  }

  return null;
}

function parseIntHeader(headers: Headers, name: string): number | null {
  const val = headers.get(name);
  if (val === null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

export function parseRateLimitHeaders(headers: Headers): RateLimitHeaders {
  return {
    rpmLimit:
      parseIntHeader(headers, 'x-ratelimit-limit-requests') ??
      parseIntHeader(headers, 'x-ratelimit-limit-requests-minute'),
    rpmRemaining:
      parseIntHeader(headers, 'x-ratelimit-remaining-requests') ??
      parseIntHeader(headers, 'x-ratelimit-remaining-requests-minute'),
    rpmResetSeconds: parseDurationToSeconds(
      headers.get('x-ratelimit-reset-requests') ?? headers.get('x-ratelimit-reset'),
    ),
    tpmLimit:
      parseIntHeader(headers, 'x-ratelimit-limit-tokens') ??
      parseIntHeader(headers, 'x-ratelimit-limit-tokens-minute'),
    tpmRemaining:
      parseIntHeader(headers, 'x-ratelimit-remaining-tokens') ??
      parseIntHeader(headers, 'x-ratelimit-remaining-tokens-minute'),
    tpmResetSeconds: parseDurationToSeconds(
      headers.get('x-ratelimit-reset-tokens') ?? headers.get('x-ratelimit-reset-tokens-minute'),
    ),
    rpdLimit: parseIntHeader(headers, 'x-ratelimit-limit-requests-day'),
    rpdRemaining: parseIntHeader(headers, 'x-ratelimit-remaining-requests-day'),
    rpdResetSeconds: parseDurationToSeconds(headers.get('x-ratelimit-reset-requests-day')),
    retryAfterSeconds: parseDurationToSeconds(headers.get('retry-after')),
  };
}

export function resolveCloudflareAccountId(provider: ProviderConfig): string {
  const explicit = provider.accountId?.trim();
  if (explicit && !explicit.includes('{accountId}')) {
    return explicit;
  }
  const match = provider.baseUrl.match(/\/accounts\/([^/]+)\//i);
  if (match && match[1] && !match[1].includes('{accountId}')) {
    return match[1];
  }
  return '';
}

export function resolveProviderBaseUrl(provider: ProviderConfig): string {
  if (provider.id === 'cloudflare_ai') {
    const accountId = resolveCloudflareAccountId(provider);
    if (accountId) {
      return provider.baseUrl.replace('{accountId}', accountId).replace(/\/+$/, '');
    }
  }
  return provider.baseUrl.replace(/\/+$/, '');
}

export function combineSignals(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!externalSignal) return timeoutSignal;
  return AbortSignal.any([timeoutSignal, externalSignal]);
}

export async function fetchWithHandshakeTimeout(
  url: string,
  init: RequestInit,
  options: { timeoutMs: number; externalSignal?: AbortSignal; isStream?: boolean },
): Promise<{ response: Response; clearHandshakeTimer: () => void }> {
  if (!options.isStream) {
    const response = await fetch(url, {
      ...init,
      signal: combineSignals(options.timeoutMs, options.externalSignal),
    });
    return { response, clearHandshakeTimer: () => {} };
  }

  const handshakeController = new AbortController();
  const timer = setTimeout(() => {
    handshakeController.abort(
      new DOMException(`Upstream stream handshake timed out after ${options.timeoutMs}ms`, 'TimeoutError'),
    );
  }, Math.max(20, options.timeoutMs));

  const onExternalAbort = () => {
    handshakeController.abort(options.externalSignal?.reason);
  };

  if (options.externalSignal) {
    if (options.externalSignal.aborted) {
      clearTimeout(timer);
      handshakeController.abort(options.externalSignal.reason);
    } else {
      options.externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  try {
    const response = await fetch(url, {
      ...init,
      signal: handshakeController.signal,
    });
    return {
      response,
      clearHandshakeTimer: () => {
        clearTimeout(timer);
      },
    };
  } catch (err) {
    clearTimeout(timer);
    if (options.externalSignal) {
      options.externalSignal.removeEventListener('abort', onExternalAbort);
    }
    throw err;
  }
}

export async function parseUpstreamJsonOrError(
  response: Response,
  rateLimits: RateLimitHeaders,
  startMs: number,
): Promise<ProviderCallResult> {
  const rawText = await response.text();
  let data: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        statusCode: 502,
        error: `Upstream returned non-object JSON payload: ${rawText.slice(0, 200)}`,
        rateLimits,
      };
    }
    data = parsed as Record<string, unknown>;
  } catch {
    return {
      ok: false,
      statusCode: 502,
      error: `Upstream returned invalid JSON (HTTP ${response.status}): ${rawText.slice(0, 200)}`,
      rateLimits,
    };
  }

  const embedded = inspectEmbeddedJsonError(data);
  if (embedded.hasError) {
    return {
      ok: false,
      statusCode: embedded.statusCode,
      error: embedded.message,
      rateLimits,
      isEmbeddedError: true,
    };
  }
  return {
    ok: true,
    statusCode: response.status,
    rateLimits,
    isStream: false,
    latencyMs: Date.now() - startMs,
    data,
  };
}

const STRICT_UNSUPPORTED_PARAMS = [
  'frequency_penalty',
  'presence_penalty',
  'logit_bias',
  'logprobs',
  'top_logprobs',
  'user',
  'store',
  'metadata',
  'service_tier',
  'parallel_tool_calls',
  'reasoning',
  'prompt_cache_key',
] as const;

function sanitizeMessagesForUpstream(messages: OpenAIMessage[]): OpenAIMessage[] {
  return (messages || []).map((msg) => {
    const hasToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
    const sanitized: OpenAIMessage = {
      role: msg.role === 'developer' ? 'system' : msg.role,
      content: msg.content === undefined ? (hasToolCalls ? null : '') : msg.content,
    };
    if (msg.name !== undefined) {
      sanitized.name = msg.name;
    }
    if (hasToolCalls) {
      sanitized.tool_calls = msg.tool_calls;
    }
    if (msg.tool_call_id !== undefined) {
      sanitized.tool_call_id = msg.tool_call_id;
    }
    return sanitized;
  });
}

function attachGeminiThoughtSignatures(messages: OpenAIMessage[]): OpenAIMessage[] {
  return messages.map((msg) => {
    if (!Array.isArray(msg.tool_calls) || msg.tool_calls.length === 0) {
      return msg;
    }
    const patchedCalls = msg.tool_calls.map((rawTc) => {
      if (!rawTc || typeof rawTc !== 'object') return rawTc;
      const tc = rawTc as Record<string, unknown>;
      const existingExtra =
        tc.extra_content && typeof tc.extra_content === 'object'
          ? (tc.extra_content as Record<string, unknown>)
          : {};
      const existingGoogle =
        existingExtra.google && typeof existingExtra.google === 'object'
          ? (existingExtra.google as Record<string, unknown>)
          : {};
      if (typeof existingGoogle.thought_signature === 'string' && existingGoogle.thought_signature.length > 0) {
        return tc;
      }
      return {
        ...tc,
        extra_content: {
          ...existingExtra,
          google: {
            ...existingGoogle,
            thought_signature: 'skip_thought_signature_validator',
          },
        },
      };
    });
    return { ...msg, tool_calls: patchedCalls };
  });
}

export function prepareChatPayload(
  provider: ProviderConfig,
  modelId: string,
  request: ChatCompletionRequest,
): ChatCompletionRequest {
  const sanitizedMessages = sanitizeMessagesForUpstream(request.messages);
  const payload: ChatCompletionRequest = {
    ...request,
    model: modelId,
    messages:
      provider.id === 'google_gemini'
        ? attachGeminiThoughtSignatures(sanitizedMessages)
        : sanitizedMessages,
  };

  // Many OpenAI-compatible upstreams (notably Google Gemini) reject requests
  // that specify both `max_tokens` and `max_completion_tokens`.
  const maxComp = payload.max_completion_tokens;
  if (typeof maxComp === 'number' && Number.isFinite(maxComp)) {
    if (typeof payload.max_tokens === 'number' && Number.isFinite(payload.max_tokens)) {
      payload.max_tokens = Math.min(payload.max_tokens, maxComp);
    } else {
      payload.max_tokens = maxComp;
    }
    delete payload.max_completion_tokens;
  } else if ('max_completion_tokens' in payload) {
    delete payload.max_completion_tokens;
  }

  if (provider.id === 'google_gemini' || provider.strictSchema) {
    for (const key of STRICT_UNSUPPORTED_PARAMS) {
      delete payload[key];
    }
    if (provider.id !== 'openrouter') {
      delete payload.provider;
    }
  }

  if (provider.strictSchema && Array.isArray(payload.tools) && payload.tools.length > 0) {
    payload.tools = sanitizeToolDefinitions(payload.tools);
  }

  if (request.stream && provider.supportsStreamUsageOption) {
    payload.stream_options = { ...(request.stream_options || {}), include_usage: true };
  } else {
    delete payload.stream_options;
  }

  return payload;
}

export class OpenAICompatibleAdapter implements IProviderAdapter {
  private buildHeaders(provider: ProviderConfig, apiKey: string): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (provider.requiresApiKey && apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`;
    } else if (provider.authMode === 'local') {
      const localKey = localRuntimeApiKey(provider.id);
      if (localKey) headers['Authorization'] = `Bearer ${localKey}`;
    }
    if (provider.id === 'openrouter') {
      headers['HTTP-Referer'] = 'https://reap-gateway.local';
      headers['X-Title'] = 'REAP LLM Gateway';
    }
    return headers;
  }

  async validateKey(provider: ProviderConfig, apiKey: string): Promise<ValidationResult> {
    if (provider.id === 'cloudflare_ai') {
      const accountId = resolveCloudflareAccountId(provider);
      if (!accountId) {
        return { valid: false, statusCode: 400, error: 'Cloudflare Account ID is not configured' };
      }
      try {
        const response = await fetch(
          `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/models/search?per_page=1`,
          {
            method: 'GET',
            headers: this.buildHeaders(provider, apiKey),
            signal: AbortSignal.timeout(10000),
          },
        );
        const bodyText = await response.text().catch(() => '');
        if (response.ok) {
          try {
            const parsed = JSON.parse(bodyText) as { success?: boolean; errors?: Array<{ message?: string }> };
            if (parsed && parsed.success === false) {
              const errMsg = parsed.errors?.map((e) => e.message).filter(Boolean).join('; ') || bodyText.slice(0, 300);
              return { valid: false, statusCode: response.status, error: errMsg || 'Cloudflare API rejected credentials' };
            }
          } catch {
            // Non-JSON 2xx fallback
          }
          return { valid: true, statusCode: response.status };
        }
        return {
          valid: false,
          statusCode: response.status,
          error: `HTTP ${response.status}: ${bodyText.slice(0, 300) || response.statusText}`,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { valid: false, error: `Connection failed: ${msg}` };
      }
    }

    const baseUrl = resolveProviderBaseUrl(provider);

    try {
      const response = await fetch(`${baseUrl}/models`, {
        method: 'GET',
        headers: this.buildHeaders(provider, apiKey),
        signal: AbortSignal.timeout(10000),
      });

      if (response.ok) {
        return { valid: true, statusCode: response.status };
      }

      const body = await response.text().catch(() => '');
      return {
        valid: false,
        statusCode: response.status,
        error: `HTTP ${response.status}: ${body.slice(0, 300) || response.statusText}`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { valid: false, error: `Connection failed: ${msg}` };
    }
  }

  async listModels(provider: ProviderConfig, apiKey: string): Promise<DiscoveredModel[]> {
    let modelsUrl: string;
    if (provider.id === 'cloudflare_ai') {
      const accountId = resolveCloudflareAccountId(provider);
      if (!accountId) {
        return [];
      }
      modelsUrl = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/models/search?per_page=100`;
    } else {
      const baseUrl = resolveProviderBaseUrl(provider);
      modelsUrl = `${baseUrl}/models`;
    }

    const response = await fetch(modelsUrl, {
      method: 'GET',
      headers: this.buildHeaders(provider, apiKey),
      signal: AbortSignal.timeout(15000),
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch models for ${provider.id}: HTTP ${response.status}`);
    }

    const json = (await response.json()) as {
      data?: Array<Record<string, unknown>>;
      result?: Array<Record<string, unknown>>;
    };

    const rows = Array.isArray(json.data)
      ? json.data
      : Array.isArray(json.result)
        ? json.result
        : [];

    return rows
      .filter((item) => typeof item.id === 'string' || typeof item.name === 'string')
      .map((item) => {
        const id =
          provider.id === 'cloudflare_ai' && typeof item.name === 'string' && item.name.startsWith('@')
            ? item.name
            : String(item.id || item.name);
        const pricing = item.pricing as { prompt?: string | number; completion?: string | number } | undefined;
        return {
          id,
          displayName: typeof item.name === 'string' ? item.name : id,
          contextWindow:
            typeof item.context_length === 'number'
              ? item.context_length
              : typeof item.max_model_len === 'number'
                ? item.max_model_len
                : undefined,
          pricing,
          raw: item,
        };
      });
  }

  async chatCompletion(params: {
    provider: ProviderConfig;
    apiKey: string;
    modelId: string;
    request: ChatCompletionRequest;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<ProviderCallResult> {
    const { provider, apiKey, modelId, request, timeoutMs, signal } = params;
    const baseUrl = resolveProviderBaseUrl(provider);
    const payload = prepareChatPayload(provider, modelId, request);
    const startMs = Date.now();

    try {
      const { response, clearHandshakeTimer } = await fetchWithHandshakeTimeout(
        `${baseUrl}/chat/completions`,
        {
          method: 'POST',
          headers: this.buildHeaders(provider, apiKey),
          body: JSON.stringify(payload),
        },
        { timeoutMs, externalSignal: signal, isStream: Boolean(request.stream) },
      );

      const rateLimits = parseRateLimitHeaders(response.headers);

      if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        clearHandshakeTimer();
        return {
          ok: false,
          statusCode: response.status,
          error: errorText.slice(0, 600) || response.statusText || `HTTP ${response.status}`,
          rateLimits,
        };
      }

      if (request.stream) {
        clearHandshakeTimer();
        if (!response.body) {
          return {
            ok: false,
            statusCode: 502,
            error: 'Upstream streaming response had empty body',
            rateLimits,
          };
        }
        return {
          ok: true,
          statusCode: response.status,
          rateLimits,
          isStream: true,
          latencyMs: Date.now() - startMs,
          stream: response.body,
        };
      }

      return await parseUpstreamJsonOrError(response, rateLimits, startMs);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isTimeout = msg.toLowerCase().includes('abort') || msg.toLowerCase().includes('timeout');
      return {
        ok: false,
        statusCode: isTimeout ? 504 : 503,
        error: msg,
        rateLimits: {},
        isNetworkOrTimeout: true,
      };
    }
  }

  async embeddings(params: {
    provider: ProviderConfig;
    apiKey: string;
    modelId: string;
    request: EmbeddingsRequest;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<ProviderCallResult> {
    const { provider, apiKey, modelId, request, timeoutMs, signal } = params;
    const baseUrl = resolveProviderBaseUrl(provider);
    const startMs = Date.now();

    try {
      const response = await fetch(`${baseUrl}/embeddings`, {
        method: 'POST',
        headers: this.buildHeaders(provider, apiKey),
        body: JSON.stringify({ ...request, model: modelId }),
        signal: combineSignals(timeoutMs, signal),
      });
      const rateLimits = parseRateLimitHeaders(response.headers);
      if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        return {
          ok: false,
          statusCode: response.status,
          error: errorText.slice(0, 600) || response.statusText || `HTTP ${response.status}`,
          rateLimits,
        };
      }
      return await parseUpstreamJsonOrError(response, rateLimits, startMs);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isTimeout = msg.toLowerCase().includes('abort') || msg.toLowerCase().includes('timeout');
      return {
        ok: false,
        statusCode: isTimeout ? 504 : 503,
        error: msg,
        rateLimits: {},
        isNetworkOrTimeout: true,
      };
    }
  }
}
