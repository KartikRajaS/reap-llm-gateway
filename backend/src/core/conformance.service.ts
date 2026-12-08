import crypto from 'crypto';
import {
  CatalogModelConfig,
  ConformanceEvidence,
  ConformanceFeature,
  ConformanceFeatureResult,
  ConformanceStatus,
  ProviderConfig,
  ProviderId,
} from '../config/freeTierCatalog';
import { resolveProviderBaseUrl } from '../providers/openaiCompatible.adapter';
import { ChatCompletionRequest, ProviderCallResult } from '../providers/provider.interface';
import { getProviderAdapter } from '../providers/provider.registry';
import { ICacheyStore } from '../storage/cachey.interface';
import { decryptSecret } from '../storage/crypto';
import { AuditLoggerService } from './auditLogger.service';
import { StreamOrchestrator } from './stream.service';
import { extractBaseUrlHostname } from './validator.service';

export const DEFAULT_CONFORMANCE_PROBES: ConformanceFeature[] = [
  'chat',
  'streaming',
  'tools',
  'json_schema',
  'vision',
];

const TINY_PNG_DATA_URI =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

export function computeTargetFingerprint(
  providerId: string,
  baseUrl: string,
  modelId: string,
): string {
  return crypto
    .createHash('sha256')
    .update(`${providerId}\0${baseUrl}\0${modelId}`)
    .digest('hex');
}

function classifyHttpStatus(statusCode: number, message: string): ConformanceStatus {
  if (statusCode === 401 || statusCode === 402 || statusCode === 403 || statusCode === 429 || statusCode === 503 || statusCode === 504) {
    return 'UNAVAILABLE';
  }
  const lower = message.toLowerCase();
  if (
    statusCode === 400 ||
    statusCode === 422 ||
    statusCode === 501 ||
    lower.includes('unsupported') ||
    lower.includes('not support') ||
    lower.includes('does not support') ||
    lower.includes('vision') ||
    lower.includes('image') ||
    lower.includes('response_format') ||
    lower.includes('tool')
  ) {
    return 'UNSUPPORTED';
  }
  return 'FAIL';
}

function buildProbeRequest(
  probe: ConformanceFeature,
  modelId: string,
  nonce?: string,
): ChatCompletionRequest {
  switch (probe) {
    case 'streaming':
      return {
        model: modelId,
        stream: true,
        max_tokens: 16,
        temperature: 0,
        messages: [{ role: 'user', content: 'Reply with OK.' }],
      };
    case 'tools':
      return {
        model: modelId,
        max_tokens: 16,
        temperature: 0,
        messages: [{ role: 'user', content: 'Call echo_ping with ping="pong".' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'echo_ping',
              description: 'Ping verification tool',
              parameters: {
                type: 'object',
                properties: { ping: { type: 'string' } },
                required: ['ping'],
              },
            },
          },
        ],
        tool_choice: { type: 'function', function: { name: 'echo_ping' } },
      };
    case 'json_schema':
      return {
        model: modelId,
        max_tokens: 16,
        temperature: 0,
        messages: [{ role: 'user', content: 'Return ONLY JSON: {"ok":true}' }],
        response_format: { type: 'json_object' },
      };
    case 'vision':
      return {
        model: modelId,
        max_tokens: 16,
        temperature: 0,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Reply with OK.' },
              { type: 'image_url', image_url: { url: TINY_PNG_DATA_URI } },
            ],
          },
        ],
      };
    case 'nonce_identity':
      return {
        model: modelId,
        max_tokens: 16,
        temperature: 0,
        messages: [{ role: 'user', content: `Reply ONLY with: ${nonce || 'reap-check'}` }],
      };
    case 'chat':
    default:
      return {
        model: modelId,
        max_tokens: 16,
        temperature: 0,
        messages: [{ role: 'user', content: 'Reply with OK.' }],
      };
  }
}

export class ConformanceService {
  private streamOrchestrator = new StreamOrchestrator();

  constructor(
    private store: ICacheyStore,
    private auditLogger: AuditLoggerService,
  ) {}

  async runProbes(params?: {
    providerId?: ProviderId;
    modelId?: string;
    probes?: ConformanceFeature[];
  }): Promise<ConformanceEvidence[]> {
    const [providers, keys, models, settings] = await Promise.all([
      this.store.getProviders(),
      this.store.getApiKeys(),
      this.store.getModels(),
      this.store.getGatewaySettings(),
    ]);

    if (!providers || !models) return [];

    const requestedProbes =
      params?.probes && params.probes.length > 0 ? params.probes : DEFAULT_CONFORMANCE_PROBES;

    const targetProviders = params?.providerId
      ? providers.filter((p) => p.id === params.providerId)
      : providers.filter((p) => {
          if (!p.enabled || p.deprecated) return false;
          if (p.authMode === 'keyless' && !(settings?.routing.keylessOptIn ?? false)) return false;
          if (!p.requiresApiKey) return true;
          return keys.some((k) => k.providerId === p.id && !k.ignored && k.status === 'ACTIVE');
        });

    const results: ConformanceEvidence[] = [];

    for (const provider of targetProviders) {
      const candidateModels = models
        .filter((m) => {
          if (m.providerId !== provider.id || !m.enabled || m.deprecated) return false;
          if (m.capabilities?.embeddings && !m.capabilities?.tools && !m.capabilities?.jsonMode) {
            return false;
          }
          if (params?.modelId) return m.id === params.modelId;
          return true;
        })
        .sort((a, b) => b.weight - a.weight);

      const targetModel = candidateModels[0];
      if (!targetModel) continue;

      const activeKeys = keys.filter(
        (k) => k.providerId === provider.id && !k.ignored && k.status === 'ACTIVE',
      );
      const currentHost = extractBaseUrlHostname(provider);
      let apiKey = '';
      let hasCredential = !provider.requiresApiKey;
      if (provider.requiresApiKey) {
        for (const k of activeKeys) {
          if (k.pinnedHost && currentHost && k.pinnedHost !== currentHost) continue;
          try {
            apiKey = decryptSecret(k.encryptedKey);
            hasCredential = true;
            break;
          } catch {
            // Skip unreadable key
          }
        }
      }

      const evidence = await this.probeSingleTarget({
        provider,
        model: targetModel,
        apiKey,
        hasCredential,
        probes: requestedProbes,
      });

      await this.store.saveConformance(evidence);
      results.push(evidence);
    }

    this.auditLogger.logSystem('info', 'Conformance canary suite completed', {
      targetsProbed: results.length,
      probes: requestedProbes,
    });

    return results;
  }

  private async probeSingleTarget(params: {
    provider: ProviderConfig;
    model: CatalogModelConfig;
    apiKey: string;
    hasCredential: boolean;
    probes: ConformanceFeature[];
  }): Promise<ConformanceEvidence> {
    const { provider, model, apiKey, hasCredential, probes } = params;
    const targetKey = `${provider.id}:${model.id}`;
    const fingerprint = computeTargetFingerprint(
      provider.id,
      resolveProviderBaseUrl(provider),
      model.id,
    );
    const existing = await this.store.getConformance(targetKey);
    const resetRolling = !existing || existing.fingerprint !== fingerprint;

    const features: Partial<Record<ConformanceFeature, ConformanceFeatureResult>> = resetRolling
      ? {}
      : { ...existing.features };

    let newPasses = 0;
    let newAttempts = 0;

    for (const probe of probes) {
      const checkedAt = new Date().toISOString();
      newAttempts += 1;

      if (!hasCredential) {
        features[probe] = {
          status: 'UNAVAILABLE',
          classification: 'no_active_credential',
          latencyMs: 0,
          checkedAt,
        };
        continue;
      }

      if (probe === 'vision' && model.capabilities?.vision === false) {
        features[probe] = {
          status: 'UNSUPPORTED',
          classification: 'model_capability_false',
          latencyMs: 0,
          checkedAt,
        };
        continue;
      }

      const nonce = probe === 'nonce_identity' ? `reap_${crypto.randomBytes(4).toString('hex')}` : undefined;
      const request = buildProbeRequest(probe, model.id, nonce);
      const adapter = getProviderAdapter(provider.id);
      const startMs = Date.now();

      let callResult: ProviderCallResult;
      try {
        callResult = await adapter.chatCompletion({
          provider,
          apiKey,
          modelId: model.id,
          request,
          timeoutMs: 8000,
        });
      } catch (err) {
        features[probe] = {
          status: 'UNAVAILABLE',
          classification: err instanceof Error ? err.name : 'network_error',
          latencyMs: Date.now() - startMs,
          checkedAt,
        };
        continue;
      }

      const latencyMs = callResult.ok
        ? callResult.latencyMs ?? Date.now() - startMs
        : Date.now() - startMs;
      if (!callResult.ok) {
        features[probe] = {
          status: classifyHttpStatus(callResult.statusCode, callResult.error),
          classification: `http_${callResult.statusCode}`,
          latencyMs,
          checkedAt,
        };
        continue;
      }

      const evaluated = await this.evaluateSuccess(probe, callResult, nonce);
      if (evaluated.status === 'PASS') {
        newPasses += 1;
      }
      features[probe] = {
        status: evaluated.status,
        classification: evaluated.classification,
        latencyMs,
        checkedAt,
      };
    }

    const prevPasses = resetRolling ? 0 : existing.rolling7d.passes;
    const prevAttempts = resetRolling ? 0 : existing.rolling7d.attempts;

    return {
      targetKey,
      providerId: provider.id,
      modelId: model.id,
      fingerprint,
      features,
      rolling7d: {
        passes: prevPasses + newPasses,
        attempts: prevAttempts + newAttempts,
      },
    };
  }

  private async evaluateSuccess(
    probe: ConformanceFeature,
    callResult: Extract<ProviderCallResult, { ok: true }>,
    nonce?: string,
  ): Promise<{ status: ConformanceStatus; classification: string }> {
    if (probe === 'streaming') {
      if (!callResult.stream) {
        return { status: 'FAIL', classification: 'missing_stream' };
      }
      const firstToken = await this.streamOrchestrator.awaitFirstMeaningfulEvent(callResult.stream, {
        firstTokenTimeoutMs: 8000,
      });
      if (!firstToken.ok) {
        return {
          status: classifyHttpStatus(firstToken.statusCode, firstToken.error),
          classification: `stream_error_${firstToken.statusCode}`,
        };
      }
      await firstToken.replayStream.cancel().catch(() => {});
      return { status: 'PASS', classification: 'stream_first_token_ok' };
    }

    const choices = (callResult.data?.choices as Array<Record<string, unknown>> | undefined) || [];
    const message = (choices[0]?.message as Record<string, unknown> | undefined) || {};
    const content = typeof message.content === 'string' ? message.content : '';
    const reasoning =
      typeof message.reasoning === 'string'
        ? message.reasoning
        : typeof message.reasoning_content === 'string'
          ? message.reasoning_content
          : '';
    const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];

    if (probe === 'tools') {
      if (toolCalls.length > 0) {
        return { status: 'PASS', classification: 'tool_call_ok' };
      }
      return { status: 'FAIL', classification: 'no_tool_call_emitted' };
    }

    if (probe === 'json_schema') {
      const cleaned = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
      try {
        const parsed = JSON.parse(cleaned) as unknown;
        if (parsed && typeof parsed === 'object') {
          return { status: 'PASS', classification: 'valid_json_ok' };
        }
      } catch {
        // fallback FAIL
      }
      return { status: 'FAIL', classification: 'invalid_json_output' };
    }

    if (probe === 'nonce_identity') {
      if (nonce && content.includes(nonce)) {
        return { status: 'PASS', classification: 'nonce_verified' };
      }
      return { status: 'FAIL', classification: 'nonce_mismatch' };
    }

    // 'chat' or 'vision'
    if (content.trim().length > 0 || reasoning.trim().length > 0 || toolCalls.length > 0) {
      return { status: 'PASS', classification: 'response_ok' };
    }

    return { status: 'FAIL', classification: 'empty_response' };
  }
}
