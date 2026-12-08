import { ProviderConfig } from '../config/freeTierCatalog';
import {
  combineSignals,
  fetchWithHandshakeTimeout,
  parseRateLimitHeaders,
  parseUpstreamJsonOrError,
  prepareChatPayload,
  resolveProviderBaseUrl,
} from './openaiCompatible.adapter';
import {
  ChatCompletionRequest,
  DiscoveredModel,
  EmbeddingsRequest,
  IProviderAdapter,
  ProviderCallResult,
  ValidationResult,
} from './provider.interface';

export class GeminiAdapter implements IProviderAdapter {
  async validateKey(provider: ProviderConfig, apiKey: string): Promise<ValidationResult> {
    const discoveryUrl =
      provider.modelsDiscoveryUrl || 'https://generativelanguage.googleapis.com/v1beta/models';

    try {
      const response = await fetch(`${discoveryUrl}?pageSize=5`, {
        method: 'GET',
        headers: {
          'x-goog-api-key': apiKey,
        },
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
    const discoveryUrl =
      provider.modelsDiscoveryUrl || 'https://generativelanguage.googleapis.com/v1beta/models';

    const response = await fetch(`${discoveryUrl}?pageSize=200`, {
      method: 'GET',
      headers: {
        'x-goog-api-key': apiKey,
      },
      signal: AbortSignal.timeout(15000),
    });

    if (!response.ok) {
      throw new Error(`Failed to list Gemini models: HTTP ${response.status}`);
    }

    const json = (await response.json()) as {
      models?: Array<{
        name: string;
        displayName?: string;
        inputTokenLimit?: number;
        supportedGenerationMethods?: string[];
      }>;
    };

    const models = json.models || [];
    return models
      .filter(
        (m) =>
          Array.isArray(m.supportedGenerationMethods) &&
          m.supportedGenerationMethods.includes('generateContent'),
      )
      .map((m) => ({
        id: m.name.replace(/^models\//, ''),
        displayName: m.displayName || m.name.replace(/^models\//, ''),
        contextWindow: m.inputTokenLimit,
        raw: m,
      }));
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
    const geminiProvider: ProviderConfig = { ...provider, strictSchema: provider.strictSchema ?? true };
    const payload = prepareChatPayload(geminiProvider, modelId, request);
    const startMs = Date.now();

    try {
      const { response, clearHandshakeTimer } = await fetchWithHandshakeTimeout(
        `${baseUrl}/chat/completions`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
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
            error: 'Gemini streaming response had empty body',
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
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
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
