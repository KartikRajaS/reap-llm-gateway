import crypto from 'crypto';
import {
  CatalogModelConfig,
  GatewaySettings,
  PromptAnalysisResult,
  ProviderConfig,
} from '../config/freeTierCatalog';
import { ChatCompletionRequest } from '../providers/provider.interface';
import { CachedGatewayResponse, ICacheyStore } from '../storage/cachey.interface';
import type { RoutedCompletionFailure, RoutedCompletionResult } from './router.service';

export const MAX_RESPONSE_CACHE_TTL_SEC = 3600;

function canonicalSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalSerialize(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalSerialize(obj[k])}`)
    .join(',')}}`;
}

interface InFlightCacheEntry {
  promise: Promise<RoutedCompletionResult | RoutedCompletionFailure>;
  controller: AbortController;
  activeWaiters: number;
}

export class ResponseCacheService {
  private inFlight = new Map<string, InFlightCacheEntry>();

  constructor(private store: ICacheyStore) {}

  static clampTtlSec(rawTtl: number | undefined): number {
    if (typeof rawTtl !== 'number' || !Number.isFinite(rawTtl)) return 0;
    return Math.max(0, Math.min(MAX_RESPONSE_CACHE_TTL_SEC, Math.floor(rawTtl)));
  }

  computeRequestHash(params: {
    request: ChatCompletionRequest;
    requirePrivacy?: boolean;
    protocol?: string;
  }): string {
    const req = params.request;
    const keyPayload = {
      model: (req.model || 'auto').trim(),
      messages: req.messages,
      temperature: req.temperature ?? null,
      top_p: req.top_p ?? null,
      max_tokens: req.max_tokens ?? null,
      tools: req.tools ?? null,
      tool_choice: req.tool_choice ?? null,
      response_format: req.response_format ?? null,
      stop: req.stop ?? null,
      requirePrivacy: Boolean(params.requirePrivacy),
      protocol: params.protocol || 'openai_chat',
    };
    return crypto.createHash('sha256').update(canonicalSerialize(keyPayload)).digest('hex');
  }

  async resolveWithCache(params: {
    request: ChatCompletionRequest;
    requirePrivacy?: boolean;
    protocol?: string;
    bypassCache?: boolean;
    signal?: AbortSignal;
    settings: GatewaySettings | null;
    fallbackAnalysis: PromptAnalysisResult;
    estimatedInputTokens: number;
    providers: Map<string, ProviderConfig>;
    models: CatalogModelConfig[];
    execute: (flightSignal?: AbortSignal) => Promise<RoutedCompletionResult | RoutedCompletionFailure>;
  }): Promise<RoutedCompletionResult | RoutedCompletionFailure> {
    const { request, settings, bypassCache, signal: callerSignal } = params;
    const cacheCfg = settings?.responseCache;
    const isEnabled = Boolean(cacheCfg?.enabled);
    const ttlSec = ResponseCacheService.clampTtlSec(cacheCfg?.ttlSec);
    const coalesceInFlight = Boolean(cacheCfg?.coalesceInFlight);

    if (callerSignal?.aborted) {
      return {
        ok: false,
        statusCode: 499,
        error: 'Client aborted request',
        analysis: params.fallbackAnalysis,
        attempts: [],
      };
    }

    if (request.stream || bypassCache || !isEnabled || (ttlSec === 0 && !coalesceInFlight)) {
      const direct = await params.execute(callerSignal);
      if (direct.ok) {
        return { ...direct, cacheStatus: 'BYPASS' };
      }
      return direct;
    }

    const reqHash = this.computeRequestHash({
      request,
      requirePrivacy: params.requirePrivacy,
      protocol: params.protocol,
    });

    if (ttlSec > 0) {
      const hit = await this.store.getCachedResponse(reqHash);
      if (callerSignal?.aborted) {
        return {
          ok: false,
          statusCode: 499,
          error: 'Client aborted request',
          analysis: params.fallbackAnalysis,
          attempts: [],
        };
      }
      if (hit) {
        return this.buildCachedResult(hit, {
          analysis: params.fallbackAnalysis,
          estimatedInputTokens: params.estimatedInputTokens,
          providers: params.providers,
          models: params.models,
        });
      }
    }

    const awaitFlightForCaller = async (
      entry: InFlightCacheEntry,
    ): Promise<RoutedCompletionResult | RoutedCompletionFailure> => {
      entry.activeWaiters += 1;
      let released = false;
      const releaseWaiter = (aborted: boolean) => {
        if (released) return;
        released = true;
        entry.activeWaiters = Math.max(0, entry.activeWaiters - 1);
        if (aborted && entry.activeWaiters === 0) {
          entry.controller.abort();
        }
      };

      if (!callerSignal) {
        try {
          return await entry.promise;
        } finally {
          releaseWaiter(false);
        }
      }

      return new Promise<RoutedCompletionResult | RoutedCompletionFailure>((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          releaseWaiter(true);
          resolve({
            ok: false,
            statusCode: 499,
            error: 'Client aborted request',
            analysis: params.fallbackAnalysis,
            attempts: [],
          });
        };

        if (callerSignal.aborted) {
          onAbort();
          return;
        }

        callerSignal.addEventListener('abort', onAbort, { once: true });
        entry.promise.then(
          (val) => {
            callerSignal.removeEventListener('abort', onAbort);
            if (settled) return;
            settled = true;
            releaseWaiter(false);
            resolve(val);
          },
          (err) => {
            callerSignal.removeEventListener('abort', onAbort);
            if (settled) return;
            settled = true;
            releaseWaiter(false);
            reject(err);
          },
        );
      });
    };

    if (coalesceInFlight) {
      const pending = this.inFlight.get(reqHash);
      if (pending && !pending.controller.signal.aborted) {
        const resolved = await awaitFlightForCaller(pending);
        if (resolved.ok) {
          return {
            ...resolved,
            cacheStatus: 'COALESCED',
            upstream: {
              ...resolved.upstream,
              data: structuredClone(resolved.upstream.data),
            },
          };
        }
        return resolved;
      }
    }

    const flightController = new AbortController();
    const runPromise = (async () => {
      const outcome = await params.execute(flightController.signal);
      if (outcome.ok && !outcome.upstream.isStream && ttlSec > 0 && outcome.upstream.data) {
        await this.store.setCachedResponse(
          reqHash,
          {
            body: structuredClone(outcome.upstream.data),
            providerId: outcome.provider.id,
            modelId: outcome.model.id,
            keyAlias: outcome.keyAlias,
            cachedAt: new Date().toISOString(),
          },
          ttlSec,
        );
      }
      return outcome;
    })();

    const entry: InFlightCacheEntry = {
      promise: runPromise,
      controller: flightController,
      activeWaiters: 0,
    };

    if (coalesceInFlight) {
      this.inFlight.set(reqHash, entry);
    }

    // Keep entry in this.inFlight until runPromise itself settles (even if Caller 1 aborts),
    // and prevent Node 22 UnhandledPromiseRejection if all waiters abort before runPromise rejects.
    void runPromise
      .then(
        () => {},
        (err) => {
          if (entry.activeWaiters === 0) {
            process.stderr.write(
              `${JSON.stringify({
                level: 40,
                time: Date.now(),
                service: 'reap-gateway',
                component: 'ResponseCacheService',
                error: err instanceof Error ? err.message : String(err),
                msg: 'Orphaned single-flight execution rejected after all callers aborted',
              })}\n`,
            );
          }
        },
      )
      .finally(() => {
        if (coalesceInFlight && this.inFlight.get(reqHash) === entry) {
          this.inFlight.delete(reqHash);
        }
      });

    const finalOutcome = await awaitFlightForCaller(entry);
    if (finalOutcome.ok) {
      return {
        ...finalOutcome,
        cacheStatus: ttlSec > 0 || coalesceInFlight ? 'MISS' : 'BYPASS',
      };
    }
    return finalOutcome;
  }

  private buildCachedResult(
    hit: CachedGatewayResponse,
    params: {
      analysis: PromptAnalysisResult;
      estimatedInputTokens: number;
      providers: Map<string, ProviderConfig>;
      models: CatalogModelConfig[];
    },
  ): RoutedCompletionResult {
    const provider = params.providers.get(hit.providerId) || {
      id: hit.providerId,
      name: hit.providerId,
      baseUrl: 'https://cached.local',
      enabled: true,
      requiresApiKey: false,
      rotationStrategy: 'least-loaded' as const,
      quotaScope: 'per_model' as const,
      resetTimezone: 'UTC' as const,
      supportsStreamUsageOption: true,
    };

    const model = params.models.find(
      (m) => m.providerId === hit.providerId && m.id === hit.modelId,
    ) || {
      id: hit.modelId,
      providerId: hit.providerId,
      displayName: hit.modelId,
      weight: 5,
      tier: 'MEDIUM' as const,
      isClassifier: false,
      enabled: true,
      limits: { rpm: null, rpd: null, tpm: null, tpd: null },
      isFreeVerified: true,
    };

    return {
      ok: true,
      provider,
      model,
      keyId: 'cache',
      keyAlias: hit.keyAlias || 'cache',
      analysis: params.analysis,
      routingReason: `Response cache HIT (cachedAt=${hit.cachedAt})`,
      attempts: [],
      estimatedInputTokens: params.estimatedInputTokens,
      hedged: false,
      ttftMs: 0,
      cacheStatus: 'HIT',
      upstream: {
        ok: true,
        statusCode: 200,
        rateLimits: {},
        isStream: false,
        latencyMs: 0,
        ttftMs: 0,
        data: structuredClone(hit.body) as Record<string, unknown>,
      },
    };
  }
}
