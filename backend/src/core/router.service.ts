import crypto from 'crypto';
import {
  AutoRoutingStrategy,
  CatalogModelConfig,
  CircuitState,
  PromptAnalysisResult,
  ProviderConfig,
  RouteHealthState,
  RoutingAttempt,
  RoutingCombo,
  SeverityTier,
  StoredApiKey,
} from '../config/freeTierCatalog';
import {
  ChatCompletionRequest,
  EmbeddingsRequest,
  ProviderCallResult,
  ProviderCallSuccess,
} from '../providers/provider.interface';
import { getProviderAdapter } from '../providers/provider.registry';
import { ICacheyStore } from '../storage/cachey.interface';
import { decryptSecret } from '../storage/crypto';
import { AdmissionQueueService } from './admissionQueue.service';
import { CircuitBreakerService, CircuitPermitResult } from './circuitBreaker.service';
import { estimateMessageTokens, estimateRequestTokens, PromptAnalyzerService } from './promptAnalyzer.service';
import { QuotaService } from './quota.service';
import type { ResponseCacheService } from './responseCache.service';
import { StreamOrchestrator } from './stream.service';
import { extractBaseUrlHostname } from './validator.service';

const TIER_ORDER: Record<SeverityTier, number> = {
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
  CRITICAL: 4,
};

const CONTEXT_LENGTH_ERROR_RE =
  /context_length_exceeded|maximum context length|too many tokens|prompt is too long|prompt exceeds max length|"code"\s*:\s*"?1261"?|max_prompt_tokens|exceeds.*context|`max_tokens` must be less than or equal to|maximum value for `max_tokens`/i;

function extractMaxTokensCapFromError(error: string): number | null {
  const match = error.match(/`?max_tokens`?\s+must\s+be\s+less\s+than\s+or\s+equal\s+to\s+`?(\d+)`?/i);
  if (!match) return null;
  const cap = Number(match[1]);
  return Number.isFinite(cap) && cap >= 256 ? cap : null;
}

function extractInputTpmCapFromError(error: string): number | null {
  const match = error.match(/(?:input_token_count|input_tokens_per_min)[\s\S]{0,120}?limit:\s*(\d+)/i);
  if (!match) return null;
  const cap = Number(match[1]);
  return Number.isFinite(cap) && cap >= 1000 ? cap : null;
}

function resolveLegacyModelAlias(rawModel: string): string {
  const lower = rawModel.trim().toLowerCase();
  if (
    lower === '' ||
    lower === 'auto' ||
    lower.startsWith('auto:') ||
    lower.startsWith('claude-opus') ||
    lower.startsWith('claude-sonnet') ||
    lower.startsWith('claude-haiku') ||
    lower === 'gpt-4o' ||
    lower === 'gpt-4o-mini' ||
    lower === 'o1' ||
    lower === 'o3' ||
    lower === 'o3-mini'
  ) {
    return 'auto';
  }
  return rawModel;
}

function normalizeModelRequest(
  rawModel: string,
  models: CatalogModelConfig[],
): {
  requestedModel: string;
  isChain: boolean;
  comboName: string;
  isAuto: boolean;
  legacyPrivacy: boolean;
  legacySpread: boolean;
} {
  const trimmed = (rawModel || 'auto').trim() || 'auto';
  const exactCatalogMatch = models.some(
    (m) => m.id === trimmed || `${m.providerId}/${m.id}` === trimmed,
  );
  if (exactCatalogMatch) {
    return {
      requestedModel: trimmed,
      isChain: false,
      comboName: '',
      isAuto: false,
      legacyPrivacy: false,
      legacySpread: false,
    };
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('chain:')) {
    return {
      requestedModel: trimmed,
      isChain: true,
      comboName: trimmed.slice(6).trim(),
      isAuto: false,
      legacyPrivacy: false,
      legacySpread: false,
    };
  }
  const resolved = resolveLegacyModelAlias(trimmed);
  const isAuto = resolved === 'auto';
  return {
    requestedModel: resolved,
    isChain: false,
    comboName: '',
    isAuto,
    legacyPrivacy: lower === 'auto:private',
    legacySpread: lower === 'auto:spread',
  };
}

export interface CandidateRoute {
  provider: ProviderConfig;
  model: CatalogModelConfig;
  keyId: string;
  keyAlias: string;
  apiKeyPlain: string;
  maxConcurrent: number;
}

export interface RoutedCompletionResult {
  ok: true;
  provider: ProviderConfig;
  model: CatalogModelConfig;
  keyId: string;
  keyAlias: string;
  analysis: PromptAnalysisResult;
  routingReason: string;
  attempts: RoutingAttempt[];
  estimatedInputTokens: number;
  hedged?: boolean;
  ttftMs?: number;
  cacheStatus?: 'HIT' | 'COALESCED' | 'MISS' | 'BYPASS';
  upstream: ProviderCallSuccess;
}

export interface ProviderFailureSummary {
  providerId: string;
  retryAfterSec?: number;
  lastError: string;
}

export interface RoutedCompletionFailure {
  ok: false;
  statusCode: number;
  error: string;
  analysis: PromptAnalysisResult;
  attempts: RoutingAttempt[];
  providerErrors?: ProviderFailureSummary[];
}

interface AttemptExecutionOutcome {
  ok: true;
  candidate: CandidateRoute;
  upstream: ProviderCallSuccess;
  latencyMs: number;
  ttftMs?: number;
  attempt: RoutingAttempt;
  permit: CircuitPermitResult;
}

interface AttemptExecutionFailed {
  ok: false;
  candidate: CandidateRoute;
  statusCode: number;
  error: string;
  isNetworkOrTimeout: boolean;
  isRetiredModel: boolean;
  isAbortedOrLosingHedge: boolean;
  attempt: RoutingAttempt;
}

type SingleAttemptResult = AttemptExecutionOutcome | AttemptExecutionFailed;

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal?.aborted);
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function requestHasImages(request: ChatCompletionRequest): boolean {
  for (const m of request.messages || []) {
    if (Array.isArray(m.content)) {
      if (m.content.some((p) => p.type === 'image_url' || p.type === 'image')) {
        return true;
      }
    }
  }
  return false;
}

export class RouterService {
  private readonly streamOrchestrator: StreamOrchestrator;
  private readonly admissionQueue: AdmissionQueueService;
  private readonly responseCache?: ResponseCacheService;

  constructor(
    private store: ICacheyStore,
    private analyzer: PromptAnalyzerService,
    private quotaService: QuotaService,
    private circuitBreaker: CircuitBreakerService,
    options?: {
      streamOrchestrator?: StreamOrchestrator;
      admissionQueue?: AdmissionQueueService;
      responseCache?: ResponseCacheService;
    },
  ) {
    this.streamOrchestrator = options?.streamOrchestrator ?? new StreamOrchestrator();
    this.admissionQueue = options?.admissionQueue ?? new AdmissionQueueService(store);
    this.responseCache = options?.responseCache;
  }

  async recordStreamLatency(
    provider: ProviderConfig,
    modelId: string,
    keyId: string,
    elapsedMs: number,
  ): Promise<void> {
    if (elapsedMs >= 15_000) {
      await this.circuitBreaker.recordSlowHedge(provider.id, modelId, keyId, elapsedMs);
    }
  }

  async recordPostCommitStreamFailure(params: {
    provider: ProviderConfig;
    modelId: string;
    keyId: string;
    error: string;
    statusCode?: number;
    latencyMs?: number;
    sessionKey?: string;
  }): Promise<void> {
    await this.circuitBreaker.handleFailure({
      provider: params.provider,
      modelId: params.modelId,
      keyId: params.keyId,
      statusCode: params.statusCode ?? 502,
      error: params.error,
      rateLimits: {},
      failureClass: 'transport',
    });
    if (typeof params.latencyMs === 'number' && params.latencyMs >= 15_000) {
      await this.circuitBreaker.recordSlowHedge(
        params.provider.id,
        params.modelId,
        params.keyId,
        params.latencyMs,
      );
    }
    if (params.sessionKey && params.sessionKey.trim()) {
      const sessionHash = crypto
        .createHash('sha256')
        .update(params.sessionKey.trim())
        .digest('hex')
        .slice(0, 16);
      await this.store.setStickyRoute(sessionHash, '', 1);
    }
  }

  async routeChatCompletion(params: {
    request: ChatCompletionRequest;
    signal?: AbortSignal;
    requirePrivacy?: boolean;
    spreadSession?: boolean;
    sessionKey?: string;
    bypassCache?: boolean;
    protocol?: string;
  }): Promise<RoutedCompletionResult | RoutedCompletionFailure> {
    const { request, signal, sessionKey } = params;
    const rawRequested = (request.model || 'auto').trim() || 'auto';
    const estimatedInputTokens = estimateRequestTokens(request);

    const [providers, keys, models, settings, combos] = await Promise.all([
      this.store.getProviders(),
      this.store.getApiKeys(),
      this.store.getModels(),
      this.store.getGatewaySettings(),
      this.store.getRoutingCombos(),
    ]);

    if (!providers || !models) {
      const fallbackAnalysis = this.analyzer.analyzeHeuristic(request.messages || []);
      return {
        ok: false,
        statusCode: 503,
        error: 'Gateway catalog not initialized',
        analysis: fallbackAnalysis,
        attempts: [],
      };
    }

    const hasImages = requestHasImages(request);
    const hasTools = Array.isArray(request.tools) && request.tools.length > 0;
    const normalized = normalizeModelRequest(rawRequested, models);
    const { requestedModel, isChain, comboName, isAuto, legacyPrivacy, legacySpread } = normalized;
    const activeCombo: RoutingCombo | undefined = isChain
      ? combos.find((c) => c.name === comboName)
      : undefined;

    const forcePrivacy =
      Boolean(params.requirePrivacy) ||
      legacyPrivacy ||
      Boolean(activeCombo?.requirePrivacy);
    const spreadSession = Boolean(params.spreadSession || legacySpread);

    const heuristicAnalysis = this.analyzer.analyzeHeuristic(request.messages || [], {
      hasTools,
      hasImages,
      reasoningEffort: request.reasoning_effort,
      estimatedTokens: estimatedInputTokens,
    });

    if (isChain && !activeCombo) {
      return {
        ok: false,
        statusCode: 404,
        error: `Named combo 'chain:${comboName}' does not exist`,
        analysis: {
          ...heuristicAnalysis,
          reason: `Named combo requested: chain:${comboName}`,
        },
        attempts: [],
      };
    }

    const providerMap = new Map(providers.map((p) => [p.id, p]));

    const executeDispatch = async (
      dispatchSignal?: AbortSignal,
    ): Promise<RoutedCompletionResult | RoutedCompletionFailure> => {
      const analysis = isAuto
        ? await this.analyzer.analyze(request.messages || [], {
            requirePrivacy: forcePrivacy,
            isExplicitModel: false,
            hasTools,
            hasImages,
            reasoningEffort: request.reasoning_effort,
            estimatedTokens: estimatedInputTokens,
          })
        : {
            ...heuristicAnalysis,
            reason: isChain
              ? `Named combo requested: chain:${comboName}`
              : `Explicit model requested: ${requestedModel}`,
          };

    const maxHops = settings?.routing.maxFailoverHops ?? 12;
    const maxRateLimitSkips = Math.max(maxHops * 4, 36);
    const upstreamTimeoutMs = settings?.routing.upstreamTimeoutMs ?? 60000;
    const allowTierSpill = settings?.routing.allowTierSpill ?? true;
    const maxAttemptsPerProvider = settings?.routing.maxAttemptsPerProvider ?? 3;
    const maxRetiredSkips = settings?.routing.maxRetiredSkips ?? 10;
    const firstTokenTimeoutMs = settings?.routing.firstTokenTimeoutMs ?? 15000;
    const hedgingEnabled = settings?.routing.hedgingEnabled ?? true;
    const hedgeMaxBytes = settings?.routing.hedgeMaxBytes ?? 65536;
    const waitOnCooldown = settings?.routing.waitOnCooldown ?? true;
    const maxCooldownWaitMs = settings?.routing.maxCooldownWaitMs ?? 15000;
    const maxGlobalConcurrency = settings?.routing.maxGlobalConcurrency ?? 16;
    const defaultPerKeyConcurrency = settings?.routing.maxConcurrentPerKey ?? 2;
    const admissionQueueWaitMs = settings?.routing.admissionQueueWaitMs ?? 15000;
    const stickySessionTtlSec = settings?.routing.stickySessionTtlSec ?? 1800;
    const freeOnlyGuard = settings?.routing.freeOnlyGuard ?? true;
    const keylessOptIn = settings?.routing.keylessOptIn ?? false;

    // Only honor explicit caller session affinity (X-Session-Id), never prompt_cache_key,
    // so coding agent conversations rotate freely across healthy models/providers.
    const effectiveSessionKey =
      typeof sessionKey === 'string' && sessionKey.trim() ? sessionKey.trim() : undefined;
    const sessionHash =
      effectiveSessionKey && stickySessionTtlSec > 0
        ? crypto.createHash('sha256').update(effectiveSessionKey).digest('hex').slice(0, 16)
        : null;
    const stickyTarget =
      isAuto && !spreadSession && sessionHash ? await this.store.getStickyRoute(sessionHash) : null;

    const buildCandidates = () =>
      this.buildCandidateList({
        requestedModel,
        isAuto,
        activeCombo,
        analysis,
        allowTierSpill,
        providerMap,
        models,
        keys,
        estimatedInputTokens,
        freeOnlyGuard,
        keylessOptIn,
        requirePrivacy: forcePrivacy,
        hasImages,
        hasTools,
        spreadSession,
        stickyTarget,
      });

    let candidatePairs = await buildCandidates();

    if (candidatePairs.length === 0) {
      return {
        ok: false,
        statusCode: 503,
        error: isAuto
          ? 'No active free-tier providers/models with valid keys and available quota'
          : `Requested model "${requestedModel}" has no active eligible route`,
        analysis,
        attempts: [],
      };
    }

    const payloadBytes = Buffer.byteLength(JSON.stringify(request), 'utf8');
    const canHedge = hedgingEnabled && payloadBytes <= hedgeMaxBytes;

    const attempts: RoutingAttempt[] = [];
    const invalidKeyIdsInRequest = new Set<string>();
    const rateLimitedSharedKeyIds = new Set<string>();
    const failedRouteKeys = new Set<string>();
    const deadProviders = new Set<string>();
    const providerTransientFailures = new Map<string, number>();
    const providerErrorMap = new Map<string, ProviderFailureSummary>();
    let hop = 0;
    let retiredSkips = 0;
    let rateLimitSkips = 0;

    const persistContextCap = async (
      candidate: CandidateRoute,
      attemptedMaxTokens?: number,
    ) => {
      const currentModels = (await this.store.getModels()) || [];
      const target = currentModels.find(
        (m) => m.providerId === candidate.provider.id && m.id === candidate.model.id,
      );
      if (!target) return;
      target.learnedPromptCap = Math.max(1024, estimatedInputTokens - 1);
      if (typeof attemptedMaxTokens === 'number' && attemptedMaxTokens > 0) {
        target.learnedMaxTokens = attemptedMaxTokens;
      }
      await this.store.saveModels(currentModels);
    };

    const persistTpmCap = async (candidate: CandidateRoute, tpmCap: number) => {
      const currentModels = (await this.store.getModels()) || [];
      const target = currentModels.find(
        (m) => m.providerId === candidate.provider.id && m.id === candidate.model.id,
      );
      if (!target) return;
      target.limits = {
        ...target.limits,
        tpm: target.limits.tpm !== null ? Math.min(target.limits.tpm, tpmCap) : tpmCap,
      };
      await this.store.saveModels(currentModels);
    };

    const runLoop = async (
      passCandidates: CandidateRoute[],
      options: { nonBlockingQueueOnly: boolean },
    ) => {
      let soonestCooldownMs: number | null = null;
      const busyQueueSkipped: CandidateRoute[] = [];

      for (let i = 0; i < passCandidates.length; i++) {
        if (hop >= maxHops) break;
        const candidate = passCandidates[i];

        if (invalidKeyIdsInRequest.has(candidate.keyId)) continue;
        if (rateLimitedSharedKeyIds.has(candidate.keyId)) continue;
        if (
          failedRouteKeys.has(
            `${candidate.provider.id}:${candidate.keyId}:${candidate.model.id}`,
          )
        ) {
          continue;
        }
        if (deadProviders.has(candidate.provider.id)) continue;
        const providerAttemptCap =
          candidate.provider.quotaScope === 'per_model'
            ? Math.max(maxAttemptsPerProvider, 4)
            : maxAttemptsPerProvider;
        if ((providerTransientFailures.get(candidate.provider.id) || 0) >= providerAttemptCap) {
          continue;
        }
        if (dispatchSignal?.aborted) {
          return { aborted: true as const, soonestCooldownMs, busyQueueSkipped };
        }

        const blocked = await this.circuitBreaker.isBlocked(
          candidate.provider.id,
          candidate.model.id,
          candidate.keyId,
        );
        if (blocked) {
          soonestCooldownMs =
            soonestCooldownMs === null
              ? blocked.expiresAtEpochMs
              : Math.min(soonestCooldownMs, blocked.expiresAtEpochMs);
          providerErrorMap.set(candidate.provider.id, {
            providerId: candidate.provider.id,
            retryAfterSec: Math.max(1, Math.ceil((blocked.expiresAtEpochMs - Date.now()) / 1000)),
            lastError: blocked.reason,
          });
          continue;
        }

        const headroom = await this.quotaService.hasHeadroom(
          candidate.provider,
          candidate.model,
          candidate.keyId,
          estimatedInputTokens,
        );
        if (!headroom.ok) continue;

        if (hop > 0) {
          await this.admissionQueue.sleepHopJitter(2, 10, dispatchSignal);
        }

        const effectiveQueueWaitMs = options.nonBlockingQueueOnly ? 0 : admissionQueueWaitMs;
        const allowHighReasoning = !isAuto || analysis.selectedStrategy === 'reasoning';
        const effectiveReq = this.prepareOutgoingRequest(
          candidate,
          request,
          forcePrivacy,
          allowHighReasoning,
        );

        const secondary = canHedge
          ? await this.findHedgeSecondary(
              passCandidates,
              i + 1,
              candidate.provider.id,
              invalidKeyIdsInRequest,
              rateLimitedSharedKeyIds,
              failedRouteKeys,
              deadProviders,
              providerTransientFailures,
              maxAttemptsPerProvider,
              estimatedInputTokens,
            )
          : null;

        const nextHopNum = hop + 1;
        let outcome:
          | {
              won: true;
              winner: AttemptExecutionOutcome;
              hedged: boolean;
              extraAttempts: RoutingAttempt[];
            }
          | {
              won: false;
              failures: AttemptExecutionFailed[];
            };

        if (secondary) {
          outcome = await this.executeWithAdaptiveHedge({
            primary: candidate,
            secondary,
            request: effectiveReq,
            forcePrivacy,
            estimatedInputTokens,
            upstreamTimeoutMs,
            firstTokenTimeoutMs,
            maxGlobalConcurrency,
            defaultPerKeyConcurrency,
            admissionQueueWaitMs: effectiveQueueWaitMs,
            hopStart: nextHopNum,
            signal: dispatchSignal,
          });
        } else {
          let single = await this.executeSingleCandidate({
            candidate,
            hopNumber: nextHopNum,
            request: effectiveReq,
            estimatedInputTokens,
            upstreamTimeoutMs,
            firstTokenTimeoutMs,
            maxGlobalConcurrency,
            defaultPerKeyConcurrency,
            admissionQueueWaitMs: effectiveQueueWaitMs,
            signal: dispatchSignal,
          });

          // Single adaptive max_tokens retry on upstream context_length_exceeded or max_tokens cap (400/413)
          if (
            !single.ok &&
            (single.statusCode === 400 || single.statusCode === 413) &&
            CONTEXT_LENGTH_ERROR_RE.test(single.error)
          ) {
            const explicitMaxCap = extractMaxTokensCapFromError(single.error);
            if (explicitMaxCap !== null || (effectiveReq.max_tokens ?? 4096) > 512) {
              const halfMax = Math.max(256, Math.floor((effectiveReq.max_tokens ?? 4096) / 2));
              const reducedMaxTokens =
                explicitMaxCap !== null ? Math.min(explicitMaxCap, effectiveReq.max_tokens ?? explicitMaxCap) : halfMax;
              await persistContextCap(candidate, reducedMaxTokens);
              const retried = await this.executeSingleCandidate({
                candidate,
                hopNumber: nextHopNum,
                request: { ...effectiveReq, max_tokens: reducedMaxTokens },
                estimatedInputTokens,
                upstreamTimeoutMs,
                firstTokenTimeoutMs,
                maxGlobalConcurrency,
                defaultPerKeyConcurrency,
                admissionQueueWaitMs: effectiveQueueWaitMs,
                signal: dispatchSignal,
              });
              single = retried;
              if (!single.ok && CONTEXT_LENGTH_ERROR_RE.test(single.error)) {
                await persistContextCap(candidate);
              }
            } else {
              await persistContextCap(candidate);
            }
          }

          if (single.ok) {
            outcome = { won: true, winner: single, hedged: false, extraAttempts: [] };
          } else {
            outcome = { won: false, failures: [single] };
          }
        }

        if (outcome.won) {
          const { winner, hedged, extraAttempts } = outcome;
          for (const extra of extraAttempts) {
            attempts.push(extra);
          }
          hop = Math.max(hop + 1, winner.attempt.hop);
          attempts.push(winner.attempt);

          if (sessionHash && stickySessionTtlSec > 0) {
            await this.store.setStickyRoute(
              sessionHash,
              `${winner.candidate.provider.id}/${winner.candidate.model.id}`,
              stickySessionTtlSec,
            );
          }

          const routingReason = isAuto
            ? `Selector=auto Strategy=${analysis.selectedStrategy || 'general'} Severity=${analysis.severity} (w=${analysis.weight}, stage=${analysis.stage}) -> ${winner.candidate.provider.id}/${winner.candidate.model.id} (w=${winner.candidate.model.weight}, key=${winner.candidate.keyAlias})${hedged ? ' [HEDGED]' : ''}`
            : `Target=${requestedModel} -> ${winner.candidate.provider.id}/${winner.candidate.model.id} (key=${winner.candidate.keyAlias})${hedged ? ' [HEDGED]' : ''}`;

          return {
            aborted: false as const,
            soonestCooldownMs,
            busyQueueSkipped,
            result: {
              ok: true as const,
              provider: winner.candidate.provider,
              model: winner.candidate.model,
              keyId: winner.candidate.keyId,
              keyAlias: winner.candidate.keyAlias,
              analysis,
              routingReason,
              attempts,
              estimatedInputTokens,
              hedged,
              ttftMs: winner.ttftMs,
              upstream: winner.upstream,
            },
          };
        }

        for (const f of outcome.failures) {
          if (options.nonBlockingQueueOnly && f.attempt.actionTaken === 'ADMISSION_QUEUE_TIMEOUT') {
            busyQueueSkipped.push(f.candidate);
            continue;
          }
          attempts.push(f.attempt);
          failedRouteKeys.add(
            `${f.candidate.provider.id}:${f.candidate.keyId}:${f.candidate.model.id}`,
          );
          providerErrorMap.set(f.candidate.provider.id, {
            providerId: f.candidate.provider.id,
            lastError: f.error,
          });
          if (f.attempt.actionTaken === 'KEY_MARKED_INVALID' || f.attempt.actionTaken === 'KEY_QUOTA_EXHAUSTED') {
            invalidKeyIdsInRequest.add(f.candidate.keyId);
          }
          const isConnectionDown =
            f.isNetworkOrTimeout &&
            /connection failed|econnrefused|enotfound|eai_again|fetch failed/i.test(f.error);
          if (isConnectionDown) {
            deadProviders.add(f.candidate.provider.id);
          }
          if (f.isRetiredModel) {
            retiredSkips += 1;
            if (retiredSkips >= maxRetiredSkips) {
              hop = maxHops;
              break;
            }
          } else if (f.statusCode === 429) {
            retiredSkips = 0;
            rateLimitSkips += 1;
            const learnedTpm = extractInputTpmCapFromError(f.error);
            if (learnedTpm !== null) {
              await persistTpmCap(f.candidate, learnedTpm);
            }
            const isOpenRouterModelOnly429 =
              f.candidate.provider.id === 'openrouter' &&
              !/free-models-per-day|free-models-per-min|daily limit|per day|per-day|insufficient credit|credit balance/i.test(
                f.error,
              );
            if (
              f.candidate.provider.quotaScope === 'provider_shared' &&
              (f.candidate.provider.id !== 'openrouter' || !isOpenRouterModelOnly429)
            ) {
              rateLimitedSharedKeyIds.add(f.candidate.keyId);
            }
            if (rateLimitSkips >= maxRateLimitSkips) {
              hop = maxHops;
              break;
            }
          } else if (!f.isAbortedOrLosingHedge) {
            retiredSkips = 0;
            hop += 1;
            if (
              f.attempt.actionTaken !== 'QUARANTINED_15M' &&
              f.attempt.actionTaken !== 'CLIENT_BAD_REQUEST' &&
              f.attempt.actionTaken !== 'RETIRED_MODEL'
            ) {
              providerTransientFailures.set(
                f.candidate.provider.id,
                (providerTransientFailures.get(f.candidate.provider.id) || 0) + 1,
              );
            }
          }
        }
      }

      return { aborted: false as const, soonestCooldownMs, busyQueueSkipped };
    };

    const firstPass = await runLoop(candidatePairs, {
      nonBlockingQueueOnly: candidatePairs.length > 1 && admissionQueueWaitMs > 0,
    });
    if (firstPass.aborted) {
      return {
        ok: false,
        statusCode: 499,
        error: 'Client aborted request',
        analysis,
        attempts,
      };
    }
    if (firstPass.result) {
      return firstPass.result;
    }

    let soonestCooldownMs = firstPass.soonestCooldownMs;
    if (firstPass.busyQueueSkipped.length > 0 && admissionQueueWaitMs > 0) {
      const rrShift = await this.store.nextRoundRobinIndex(
        '__queue_fairness__',
        firstPass.busyQueueSkipped.length,
      );
      const queuedOrder = [
        ...firstPass.busyQueueSkipped.slice(rrShift),
        ...firstPass.busyQueueSkipped.slice(0, rrShift),
      ];
      const queuedPass = await runLoop(queuedOrder, { nonBlockingQueueOnly: false });
      if (queuedPass.aborted) {
        return {
          ok: false,
          statusCode: 499,
          error: 'Client aborted request',
          analysis,
          attempts,
        };
      }
      if (queuedPass.result) {
        return queuedPass.result;
      }
      if (queuedPass.soonestCooldownMs !== null) {
        soonestCooldownMs = queuedPass.soonestCooldownMs;
      }
    }

    if (
      attempts.length === 0 &&
      waitOnCooldown &&
      maxCooldownWaitMs > 0 &&
      soonestCooldownMs !== null
    ) {
      const waitDurationMs = Math.max(0, soonestCooldownMs - Date.now() + 20);
      if (waitDurationMs > 0 && waitDurationMs <= maxCooldownWaitMs) {
        const waited = await sleepAbortable(waitDurationMs, dispatchSignal);
        if (!waited) {
          return {
            ok: false,
            statusCode: 499,
            error: 'Client aborted request while waiting for cooldown',
            analysis,
            attempts,
          };
        }
        candidatePairs = await buildCandidates();
        const cooldownRetryPass = await runLoop(candidatePairs, { nonBlockingQueueOnly: false });
        if (cooldownRetryPass.result) {
          return cooldownRetryPass.result;
        }
      }
    }

    const lastAttempt = attempts[attempts.length - 1];
    const providerErrors = Array.from(providerErrorMap.values());
    const breakdownText =
      providerErrors.length > 0
        ? ` Provider breakdown: ${providerErrors
            .map(
              (pe) =>
                `${pe.providerId}(${pe.retryAfterSec ? `retry-after=${pe.retryAfterSec}s, ` : ''}${pe.lastError})`,
            )
            .join('; ')}`
        : '';

    const allPayloadRejections =
      attempts.length > 0 &&
      attempts.every(
        (a) =>
          (a.statusCode === 400 || a.statusCode === 413) &&
          a.actionTaken === 'CLIENT_BAD_REQUEST',
      );
    const aggregateStatusCode = allPayloadRejections
      ? (lastAttempt?.statusCode || 400)
      : 503;

      return {
        ok: false,
        statusCode: aggregateStatusCode,
        error: lastAttempt
          ? `All ${attempts.length} routing attempts failed. Last error (${lastAttempt.providerId}/${lastAttempt.modelId}): ${lastAttempt.error}.${breakdownText}`
          : `All candidate providers were blocked by circuit breaker or quota limits.${breakdownText}`,
        analysis,
        attempts,
        providerErrors,
      };
    };

    if (this.responseCache) {
      return this.responseCache.resolveWithCache({
        request,
        requirePrivacy: forcePrivacy,
        protocol: params.protocol,
        bypassCache: params.bypassCache,
        signal,
        settings,
        fallbackAnalysis: heuristicAnalysis,
        estimatedInputTokens,
        providers: providerMap,
        models,
        execute: (flightSignal) => executeDispatch(flightSignal),
      });
    }

    return executeDispatch(signal);
  }

  async previewRoutes(params: {
    prompt: string;
    profile?: string;
    requirePrivacy?: boolean;
  }): Promise<{
    analysis: PromptAnalysisResult;
    candidates: Array<{ providerId: string; modelId: string; weight: number; tier: SeverityTier; trainsOnPrompts: boolean | 'unknown' }>;
  }> {
    const request: ChatCompletionRequest = {
      model: params.profile || 'auto',
      messages: [{ role: 'user', content: params.prompt }],
    };
    const [providers, keys, models, settings, combos] = await Promise.all([
      this.store.getProviders(),
      this.store.getApiKeys(),
      this.store.getModels(),
      this.store.getGatewaySettings(),
      this.store.getRoutingCombos(),
    ]);
    const estimatedInputTokens = estimateMessageTokens(request.messages);
    const normalized = normalizeModelRequest(params.profile || 'auto', models || []);
    const { requestedModel, isChain, comboName, isAuto, legacyPrivacy, legacySpread } = normalized;
    const activeCombo = isChain && combos ? combos.find((c) => c.name === comboName) : undefined;
    const forcePrivacy =
      Boolean(params.requirePrivacy) ||
      legacyPrivacy ||
      Boolean(activeCombo?.requirePrivacy);

    const analysis = isAuto
      ? await this.analyzer.analyze(request.messages, {
          requirePrivacy: forcePrivacy,
          isExplicitModel: false,
          estimatedTokens: estimatedInputTokens,
        })
      : this.analyzer.analyzeHeuristic(request.messages, {
          estimatedTokens: estimatedInputTokens,
        });

    if (!providers || !models) {
      return { analysis, candidates: [] };
    }
    const providerMap = new Map(providers.map((p) => [p.id, p]));
    const built = await this.buildCandidateList({
      requestedModel,
      isAuto,
      activeCombo,
      analysis,
      allowTierSpill: settings?.routing.allowTierSpill ?? true,
      providerMap,
      models,
      keys,
      estimatedInputTokens,
      freeOnlyGuard: settings?.routing.freeOnlyGuard ?? true,
      keylessOptIn: settings?.routing.keylessOptIn ?? false,
      requirePrivacy: forcePrivacy,
      hasImages: false,
      spreadSession: legacySpread,
      stickyTarget: null,
      advanceRotation: false,
    });
    const seen = new Set<string>();
    const candidates: Array<{ providerId: string; modelId: string; weight: number; tier: SeverityTier; trainsOnPrompts: boolean | 'unknown' }> = [];
    for (const c of built) {
      const k = `${c.provider.id}:${c.model.id}`;
      if (seen.has(k)) continue;
      seen.add(k);
      candidates.push({
        providerId: c.provider.id,
        modelId: c.model.id,
        weight: c.model.weight,
        tier: c.model.tier,
        trainsOnPrompts: c.provider.trainsOnPrompts ?? 'unknown',
      });
    }
    return { analysis, candidates };
  }

  async routeEmbeddings(params: {
    request: EmbeddingsRequest;
    signal?: AbortSignal;
    requirePrivacy?: boolean;
  }): Promise<
    | {
        ok: true;
        provider: ProviderConfig;
        model: CatalogModelConfig;
        keyId: string;
        keyAlias: string;
        estimatedInputTokens: number;
        attempts: RoutingAttempt[];
        upstream: ProviderCallSuccess;
      }
    | { ok: false; statusCode: number; error: string; attempts: RoutingAttempt[] }
  > {
    const [providers, keys, models, settings] = await Promise.all([
      this.store.getProviders(),
      this.store.getApiKeys(),
      this.store.getModels(),
      this.store.getGatewaySettings(),
    ]);
    if (!providers || !models) {
      return { ok: false, statusCode: 503, error: 'Gateway catalog not initialized', attempts: [] };
    }

    const providerMap = new Map(providers.map((p) => [p.id, p]));
    const freeOnlyGuard = settings?.routing.freeOnlyGuard ?? true;
    const keylessOptIn = settings?.routing.keylessOptIn ?? false;
    const reqModel = (params.request.model || 'auto').trim();
    const isAuto = reqModel === '' || reqModel.toLowerCase().startsWith('auto');
    const rawInputText = Array.isArray(params.request.input)
      ? params.request.input.join('\n')
      : String(params.request.input || '');
    const estimatedInputTokens = Math.max(1, Math.ceil(rawInputText.length / 4));

    const eligible = models.filter((m) => {
      if (!m.enabled || m.deprecated || !m.capabilities?.embeddings) return false;
      const p = providerMap.get(m.providerId);
      if (!p || !p.enabled || p.deprecated) return false;
      if (freeOnlyGuard && (m.costTier === 'paid' || p.costTier === 'paid' || !m.isFreeVerified)) return false;
      if (!keylessOptIn && p.authMode === 'keyless') return false;
      if (params.requirePrivacy && p.trainsOnPrompts !== false && p.authMode !== 'local') return false;
      if (!isAuto && m.id !== reqModel && `${p.id}/${m.id}` !== reqModel) return false;
      return true;
    });

    const attempts: RoutingAttempt[] = [];
    let hop = 0;

    for (const model of eligible) {
      const provider = providerMap.get(model.providerId)!;
      const adapter = getProviderAdapter(provider.id);
      if (!adapter.embeddings) continue;

      const currentHost = extractBaseUrlHostname(provider);
      const candidateKeys = provider.requiresApiKey
        ? keys.filter((k) => k.providerId === provider.id && !k.ignored && k.status === 'ACTIVE')
        : [
            {
              id: QuotaService.resolveKeyIdForProvider(provider),
              alias: provider.authMode === 'keyless' ? 'keyless-guest' : 'local-endpoint',
              encryptedKey: '',
            } as unknown as StoredApiKey,
          ];

      for (const k of candidateKeys) {
        if (params.signal?.aborted) {
          return { ok: false, statusCode: 499, error: 'Client aborted embeddings request', attempts };
        }
        if (k.pinnedHost && currentHost && k.pinnedHost !== currentHost) {
          continue;
        }
        let plain = '';
        if (provider.requiresApiKey) {
          try {
            plain = decryptSecret(k.encryptedKey);
          } catch {
            continue;
          }
        }

        const permit = await this.circuitBreaker.acquirePermit(provider.id, model.id, k.id);
        if (permit.blocked) {
          hop += 1;
          attempts.push({
            hop,
            providerId: provider.id,
            modelId: model.id,
            keyId: k.id,
            keyAlias: k.alias,
            statusCode: 503,
            success: false,
            latencyMs: 0,
            error: permit.reason || 'Circuit blocked',
            actionTaken: 'CIRCUIT_BLOCKED',
          });
          continue;
        }

        const headroom = await this.quotaService.hasHeadroom(provider, model, k.id, estimatedInputTokens);
        if (!headroom.ok) {
          await this.circuitBreaker.releaseUnusedProbe(provider.id, model.id, k.id, permit);
          continue;
        }

        const reserved = await this.quotaService.reserveRequest(provider, model, k.id, estimatedInputTokens);
        if (!reserved.allowed) {
          await this.circuitBreaker.releaseUnusedProbe(provider.id, model.id, k.id, permit);
          continue;
        }

        hop += 1;
        const startMs = Date.now();
        try {
          const res = await adapter.embeddings({
            provider,
            apiKey: plain,
            modelId: model.id,
            request: params.request,
            timeoutMs: settings?.routing.upstreamTimeoutMs ?? 30000,
            signal: params.signal,
          });
          const latencyMs = Date.now() - startMs;

          if (res.ok) {
            const usage = res.data?.usage as { total_tokens?: number } | undefined;
            const actualTokens =
              typeof usage?.total_tokens === 'number' && usage.total_tokens > 0
                ? usage.total_tokens
                : estimatedInputTokens;
            await Promise.all([
              this.circuitBreaker.recordSuccess(provider.id, model.id, k.id, {
                latencyMs,
                leaseGeneration: permit.leaseGeneration,
                scopeLeases: permit.scopeLeases,
              }),
              this.quotaService.syncLiveHeaders(provider, model.id, k.id, res.rateLimits),
              this.quotaService.recordActualUsage(provider, model.id, k.id, actualTokens, estimatedInputTokens),
            ]);
            attempts.push({
              hop,
              providerId: provider.id,
              modelId: model.id,
              keyId: k.id,
              keyAlias: k.alias,
              statusCode: res.statusCode,
              success: true,
              latencyMs,
            });
            return {
              ok: true,
              provider,
              model,
              keyId: k.id,
              keyAlias: k.alias,
              estimatedInputTokens,
              attempts,
              upstream: res,
            };
          }

          await this.quotaService.refundRequest(provider, model, k.id, estimatedInputTokens);
          const actionTaken = await this.circuitBreaker.handleFailure({
            provider,
            modelId: model.id,
            keyId: k.id,
            statusCode: res.statusCode,
            error: res.error,
            rateLimits: res.rateLimits,
            leaseGeneration: permit.leaseGeneration,
            scopeLeases: permit.scopeLeases,
          });
          await this.quotaService.syncLiveHeaders(provider, model.id, k.id, res.rateLimits);
          attempts.push({
            hop,
            providerId: provider.id,
            modelId: model.id,
            keyId: k.id,
            keyAlias: k.alias,
            statusCode: res.statusCode,
            success: false,
            latencyMs,
            error: res.error,
            actionTaken,
          });
        } catch (err) {
          await this.quotaService.refundRequest(provider, model, k.id, estimatedInputTokens);
          await this.circuitBreaker.releaseUnusedProbe(provider.id, model.id, k.id, permit);
          const msg = err instanceof Error ? err.message : String(err);
          attempts.push({
            hop,
            providerId: provider.id,
            modelId: model.id,
            keyId: k.id,
            keyAlias: k.alias,
            statusCode: 503,
            success: false,
            latencyMs: Date.now() - startMs,
            error: msg,
            actionTaken: 'EXCEPTION_REFUNDED',
          });
        }
      }
    }

    return {
      ok: false,
      statusCode: 503,
      error: 'No active embedding-capable free routes available',
      attempts,
    };
  }

  private prepareOutgoingRequest(
    candidate: CandidateRoute,
    request: ChatCompletionRequest,
    forcePrivacy: boolean,
    allowHighReasoning = true,
  ): ChatCompletionRequest {
    const out: ChatCompletionRequest = { ...request };
    if (!allowHighReasoning && out.reasoning_effort === 'high') {
      out.reasoning_effort = 'low';
    }
    if (candidate.provider.id === 'openrouter' && forcePrivacy) {
      out.provider = { ...(request.provider || {}), data_collection: 'deny', zdr: true };
    }
    if (typeof out.max_completion_tokens === 'number' && Number.isFinite(out.max_completion_tokens)) {
      out.max_tokens =
        typeof out.max_tokens === 'number' && Number.isFinite(out.max_tokens)
          ? Math.min(out.max_tokens, out.max_completion_tokens)
          : out.max_completion_tokens;
      delete out.max_completion_tokens;
    } else if ('max_completion_tokens' in out) {
      delete out.max_completion_tokens;
    }
    const maxAllowed = candidate.model.learnedMaxTokens ?? candidate.model.maxOutputTokens;
    if (maxAllowed && (!out.max_tokens || out.max_tokens > maxAllowed)) {
      out.max_tokens = maxAllowed;
    }
    return out;
  }

  private async findHedgeSecondary(
    candidates: CandidateRoute[],
    startIdx: number,
    primaryProviderId: string,
    invalidKeyIds: Set<string>,
    rateLimitedSharedKeyIds: Set<string>,
    failedRouteKeys: Set<string>,
    deadProviders: Set<string>,
    providerTransientFailures: Map<string, number>,
    maxAttemptsPerProvider: number,
    estimatedInputTokens: number,
  ): Promise<CandidateRoute | null> {
    for (let j = startIdx; j < candidates.length; j++) {
      const cand = candidates[j];
      if (cand.provider.id === primaryProviderId) continue;
      if (invalidKeyIds.has(cand.keyId)) continue;
      if (rateLimitedSharedKeyIds.has(cand.keyId)) continue;
      if (failedRouteKeys.has(`${cand.provider.id}:${cand.keyId}:${cand.model.id}`)) continue;
      if (deadProviders.has(cand.provider.id)) continue;
      const cap =
        cand.provider.quotaScope === 'per_model'
          ? Math.max(maxAttemptsPerProvider, 4)
          : maxAttemptsPerProvider;
      if ((providerTransientFailures.get(cand.provider.id) || 0) >= cap) continue;
      const blocked = await this.circuitBreaker.isBlocked(cand.provider.id, cand.model.id, cand.keyId);
      if (blocked) continue;
      const headroom = await this.quotaService.hasHeadroom(
        cand.provider,
        cand.model,
        cand.keyId,
        estimatedInputTokens,
      );
      if (!headroom.ok) continue;
      return cand;
    }
    return null;
  }

  private async computeAdaptiveHedgeDelayMs(
    candidate: CandidateRoute,
    isStreaming: boolean,
    upstreamTimeoutMs: number,
  ): Promise<number> {
    const ewmaMs = await this.circuitBreaker.getModelEwmaLatencyMs(
      candidate.provider.id,
      candidate.model.id,
    );
    const defaultFloor = isStreaming ? 2000 : 4000;
    const cap = isStreaming ? 6000 : 12000;
    const unmeasured = isStreaming ? 3500 : 6000;
    if (ewmaMs === null) {
      return upstreamTimeoutMs < defaultFloor ? Math.max(50, Math.floor(upstreamTimeoutMs * 0.4)) : unmeasured;
    }
    const raw = Math.round(3 * ewmaMs);
    const floor = upstreamTimeoutMs < defaultFloor ? Math.max(20, raw) : defaultFloor;
    return Math.min(cap, Math.max(floor, raw));
  }

  private async executeWithAdaptiveHedge(params: {
    primary: CandidateRoute;
    secondary: CandidateRoute;
    request: ChatCompletionRequest;
    forcePrivacy: boolean;
    estimatedInputTokens: number;
    upstreamTimeoutMs: number;
    firstTokenTimeoutMs: number;
    maxGlobalConcurrency: number;
    defaultPerKeyConcurrency: number;
    admissionQueueWaitMs: number;
    hopStart: number;
    signal?: AbortSignal;
  }): Promise<
    | { won: true; winner: AttemptExecutionOutcome; hedged: boolean; extraAttempts: RoutingAttempt[] }
    | { won: false; failures: AttemptExecutionFailed[] }
  > {
    const {
      primary,
      secondary,
      request,
      forcePrivacy,
      estimatedInputTokens,
      upstreamTimeoutMs,
      firstTokenTimeoutMs,
      maxGlobalConcurrency,
      defaultPerKeyConcurrency,
      admissionQueueWaitMs,
      hopStart,
      signal,
    } = params;

    const hedgeDelayMs = await this.computeAdaptiveHedgeDelayMs(
      primary,
      Boolean(request.stream),
      upstreamTimeoutMs,
    );

    const primaryAbort = new AbortController();
    const secondaryAbort = new AbortController();
    const forwardAbort = () => {
      primaryAbort.abort();
      secondaryAbort.abort();
    };
    signal?.addEventListener('abort', forwardAbort, { once: true });

    const startMs = Date.now();
    const primaryPromise = this.executeSingleCandidate({
      candidate: primary,
      hopNumber: hopStart,
      request,
      estimatedInputTokens,
      upstreamTimeoutMs,
      firstTokenTimeoutMs,
      maxGlobalConcurrency,
      defaultPerKeyConcurrency,
      admissionQueueWaitMs,
      signal: primaryAbort.signal,
    });

    const raceTimer = await new Promise<'primary_done' | 'hedge_fire'>((resolve) => {
      const timer = setTimeout(() => resolve('hedge_fire'), hedgeDelayMs);
      void primaryPromise.finally(() => {
        clearTimeout(timer);
        resolve('primary_done');
      });
    });

    if (raceTimer === 'primary_done') {
      const pRes = await primaryPromise;
      signal?.removeEventListener('abort', forwardAbort);
      if (pRes.ok) {
        return { won: true, winner: pRes, hedged: false, extraAttempts: [] };
      }
      const sRes = await this.executeSingleCandidate({
        candidate: secondary,
        hopNumber: hopStart + 1,
        request: this.prepareOutgoingRequest(
          secondary,
          request,
          forcePrivacy,
          request.reasoning_effort === 'high' && secondary.model.capabilities?.reasoning !== false,
        ),
        estimatedInputTokens,
        upstreamTimeoutMs,
        firstTokenTimeoutMs,
        maxGlobalConcurrency,
        defaultPerKeyConcurrency,
        admissionQueueWaitMs,
        signal: secondaryAbort.signal,
      });
      if (sRes.ok) {
        return { won: true, winner: sRes, hedged: false, extraAttempts: [pRes.attempt] };
      }
      return { won: false, failures: [pRes, sRes] };
    }

    const secondaryPromise = this.executeSingleCandidate({
      candidate: secondary,
      hopNumber: hopStart + 1,
      request: this.prepareOutgoingRequest(
        secondary,
        request,
        forcePrivacy,
        request.reasoning_effort === 'high' && secondary.model.capabilities?.reasoning !== false,
      ),
      estimatedInputTokens,
      upstreamTimeoutMs,
      firstTokenTimeoutMs,
      maxGlobalConcurrency,
      defaultPerKeyConcurrency,
      admissionQueueWaitMs,
      signal: secondaryAbort.signal,
    });

    const firstDone = await Promise.race([
      primaryPromise.then((res) => ({ which: 'primary' as const, res })),
      secondaryPromise.then((res) => ({ which: 'secondary' as const, res })),
    ]);

    if (firstDone.res.ok) {
      const isPrimaryWinner = firstDone.which === 'primary';
      if (isPrimaryWinner) {
        secondaryAbort.abort();
      } else {
        primaryAbort.abort();
        await this.circuitBreaker.recordSlowHedge(
          primary.provider.id,
          primary.model.id,
          primary.keyId,
          Date.now() - startMs,
        );
      }

      const loserOutcome = await (isPrimaryWinner ? secondaryPromise : primaryPromise);
      signal?.removeEventListener('abort', forwardAbort);
      const extraAttempts: RoutingAttempt[] = [];
      if (loserOutcome.ok) {
        if (loserOutcome.upstream.stream) {
          await loserOutcome.upstream.stream.cancel().catch(() => {});
        }
        await this.quotaService.refundRequest(
          loserOutcome.candidate.provider,
          loserOutcome.candidate.model,
          loserOutcome.candidate.keyId,
          estimatedInputTokens,
        );
        await this.circuitBreaker.releaseUnusedProbe(
          loserOutcome.candidate.provider.id,
          loserOutcome.candidate.model.id,
          loserOutcome.candidate.keyId,
          loserOutcome.permit,
        );
        extraAttempts.push({
          ...loserOutcome.attempt,
          success: false,
          actionTaken: 'HEDGE_LOSER_REFUNDED',
        });
      } else {
        extraAttempts.push(loserOutcome.attempt);
      }
      return {
        won: true,
        winner: firstDone.res,
        hedged: true,
        extraAttempts,
      };
    }

    const otherRes = await (firstDone.which === 'primary' ? secondaryPromise : primaryPromise);
    signal?.removeEventListener('abort', forwardAbort);
    if (otherRes.ok) {
      return {
        won: true,
        winner: otherRes,
        hedged: true,
        extraAttempts: [firstDone.res.attempt],
      };
    }
    return {
      won: false,
      failures: firstDone.which === 'primary' ? [firstDone.res, otherRes] : [otherRes, firstDone.res],
    };
  }

  private async executeSingleCandidate(params: {
    candidate: CandidateRoute;
    hopNumber: number;
    request: ChatCompletionRequest;
    estimatedInputTokens: number;
    upstreamTimeoutMs: number;
    firstTokenTimeoutMs: number;
    maxGlobalConcurrency: number;
    defaultPerKeyConcurrency: number;
    admissionQueueWaitMs: number;
    signal?: AbortSignal;
  }): Promise<SingleAttemptResult> {
    const {
      candidate,
      hopNumber,
      request,
      estimatedInputTokens,
      upstreamTimeoutMs,
      firstTokenTimeoutMs,
      maxGlobalConcurrency,
      defaultPerKeyConcurrency,
      admissionQueueWaitMs,
      signal,
    } = params;

    const permit = await this.circuitBreaker.acquirePermit(
      candidate.provider.id,
      candidate.model.id,
      candidate.keyId,
    );
    if (permit.blocked) {
      return {
        ok: false,
        candidate,
        statusCode: 503,
        error: permit.reason || 'Circuit open or probe locked',
        isNetworkOrTimeout: false,
        isRetiredModel: false,
        isAbortedOrLosingHedge: true,
        attempt: {
          hop: hopNumber,
          providerId: candidate.provider.id,
          modelId: candidate.model.id,
          keyId: candidate.keyId,
          keyAlias: candidate.keyAlias,
          statusCode: 503,
          success: false,
          latencyMs: 0,
          error: permit.reason || 'Circuit blocked',
          actionTaken: 'CIRCUIT_BLOCKED',
        },
      };
    }

    const slot = await this.admissionQueue.acquireSlot({
      keyId: candidate.keyId,
      perKeyLimit: candidate.maxConcurrent || defaultPerKeyConcurrency,
      globalLimit: maxGlobalConcurrency,
      waitMs: admissionQueueWaitMs,
      signal,
    });

    if (!slot.acquired) {
      await this.circuitBreaker.releaseUnusedProbe(
        candidate.provider.id,
        candidate.model.id,
        candidate.keyId,
        permit,
      );
      return {
        ok: false,
        candidate,
        statusCode: 429,
        error: slot.reason,
        isNetworkOrTimeout: false,
        isRetiredModel: false,
        isAbortedOrLosingHedge: Boolean(signal?.aborted),
        attempt: {
          hop: hopNumber,
          providerId: candidate.provider.id,
          modelId: candidate.model.id,
          keyId: candidate.keyId,
          keyAlias: candidate.keyAlias,
          statusCode: 429,
          success: false,
          latencyMs: 0,
          error: slot.reason,
          actionTaken: 'ADMISSION_QUEUE_TIMEOUT',
        },
      };
    }

    let quotaReserved = false;
    try {
      const reserved = await this.quotaService.reserveRequest(
        candidate.provider,
        candidate.model,
        candidate.keyId,
        estimatedInputTokens,
      );
      if (!reserved.allowed) {
        await this.circuitBreaker.releaseUnusedProbe(
          candidate.provider.id,
          candidate.model.id,
          candidate.keyId,
          permit,
        );
        return {
          ok: false,
          candidate,
          statusCode: 429,
          error: reserved.reason || 'Quota limit reached',
          isNetworkOrTimeout: false,
          isRetiredModel: false,
          isAbortedOrLosingHedge: true,
          attempt: {
            hop: hopNumber,
            providerId: candidate.provider.id,
            modelId: candidate.model.id,
            keyId: candidate.keyId,
            keyAlias: candidate.keyAlias,
            statusCode: 429,
            success: false,
            latencyMs: 0,
            error: reserved.reason || 'Quota limit reached',
            actionTaken: 'QUOTA_SKIP',
          },
        };
      }
      quotaReserved = true;

      const startMs = Date.now();
      const adapter = getProviderAdapter(candidate.provider.id);
      const effectiveTimeoutMs = request.stream
        ? Math.min(upstreamTimeoutMs, Math.max(firstTokenTimeoutMs, 15000))
        : upstreamTimeoutMs;
      let upstream: ProviderCallResult = await adapter.chatCompletion({
        provider: candidate.provider,
        apiKey: candidate.apiKeyPlain,
        modelId: candidate.model.id,
        request,
        timeoutMs: effectiveTimeoutMs,
        signal,
      });

      const latencyMs = Date.now() - startMs;
      let ttftMs: number | undefined;

      if (upstream.ok && upstream.isStream && upstream.stream) {
        const probe = await this.streamOrchestrator.awaitFirstMeaningfulEvent(upstream.stream, {
          firstTokenTimeoutMs,
          externalSignal: signal,
        });
        if (!probe.ok) {
          upstream = {
            ok: false,
            statusCode: probe.statusCode,
            error: probe.error,
            rateLimits: upstream.rateLimits,
            isNetworkOrTimeout: probe.statusCode === 504,
          };
        } else {
          ttftMs = probe.ttftMs;
          upstream = {
            ...upstream,
            stream: probe.replayStream,
            ttftMs: probe.ttftMs,
          };
        }
      }

      if (upstream.ok && !signal?.aborted) {
        await Promise.all([
          this.circuitBreaker.recordSuccess(
            candidate.provider.id,
            candidate.model.id,
            candidate.keyId,
            {
              latencyMs,
              ttftMs,
              leaseGeneration: permit.leaseGeneration,
              scopeLeases: permit.scopeLeases,
            },
          ),
          this.quotaService.syncLiveHeaders(
            candidate.provider,
            candidate.model.id,
            candidate.keyId,
            upstream.rateLimits,
          ),
        ]);

        return {
          ok: true,
          candidate,
          upstream,
          latencyMs,
          ttftMs,
          permit,
          attempt: {
            hop: hopNumber,
            providerId: candidate.provider.id,
            modelId: candidate.model.id,
            keyId: candidate.keyId,
            keyAlias: candidate.keyAlias,
            statusCode: upstream.statusCode,
            success: true,
            latencyMs,
          },
        };
      }

      if (upstream.ok && upstream.stream) {
        await upstream.stream.cancel().catch(() => {});
      }

      if (quotaReserved) {
        await this.quotaService.refundRequest(
          candidate.provider,
          candidate.model,
          candidate.keyId,
          estimatedInputTokens,
        );
        quotaReserved = false;
      }

      const wasAborted = Boolean(signal?.aborted);
      if (wasAborted) {
        await this.circuitBreaker.releaseUnusedProbe(
          candidate.provider.id,
          candidate.model.id,
          candidate.keyId,
          permit,
        );
        return {
          ok: false,
          candidate,
          statusCode: 499,
          error: 'Aborted / hedge loser cancelled cleanly',
          isNetworkOrTimeout: false,
          isRetiredModel: false,
          isAbortedOrLosingHedge: true,
          attempt: {
            hop: hopNumber,
            providerId: candidate.provider.id,
            modelId: candidate.model.id,
            keyId: candidate.keyId,
            keyAlias: candidate.keyAlias,
            statusCode: 499,
            success: false,
            latencyMs,
            error: 'Aborted / hedge loser cancelled',
            actionTaken: 'HEDGE_CANCELLED_REFUNDED',
          },
        };
      }

      const failStatus = upstream.ok ? 502 : upstream.statusCode;
      const failErr = upstream.ok ? 'Aborted' : upstream.error;
      const rateLimits = upstream.rateLimits;

      const actionTaken = await this.circuitBreaker.handleFailure({
        provider: candidate.provider,
        modelId: candidate.model.id,
        keyId: candidate.keyId,
        statusCode: failStatus,
        error: failErr,
        rateLimits,
        leaseGeneration: permit.leaseGeneration,
        scopeLeases: permit.scopeLeases,
      });

      await this.quotaService.syncLiveHeaders(
        candidate.provider,
        candidate.model.id,
        candidate.keyId,
        rateLimits,
      );

      return {
        ok: false,
        candidate,
        statusCode: failStatus,
        error: failErr,
        isNetworkOrTimeout: Boolean(!upstream.ok && upstream.isNetworkOrTimeout),
        isRetiredModel:
          failStatus === 410 || actionTaken === 'QUARANTINED_UNTIL_DAILY_SYNC',
        isAbortedOrLosingHedge: false,
        attempt: {
          hop: hopNumber,
          providerId: candidate.provider.id,
          modelId: candidate.model.id,
          keyId: candidate.keyId,
          keyAlias: candidate.keyAlias,
          statusCode: failStatus,
          success: false,
          latencyMs,
          error: failErr,
          actionTaken,
        },
      };
    } catch (err) {
      if (quotaReserved) {
        await this.quotaService.refundRequest(
          candidate.provider,
          candidate.model,
          candidate.keyId,
          estimatedInputTokens,
        );
      }
      await this.circuitBreaker.releaseUnusedProbe(
        candidate.provider.id,
        candidate.model.id,
        candidate.keyId,
        permit,
      );
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        candidate,
        statusCode: 503,
        error: msg,
        isNetworkOrTimeout: true,
        isRetiredModel: false,
        isAbortedOrLosingHedge: Boolean(signal?.aborted),
        attempt: {
          hop: hopNumber,
          providerId: candidate.provider.id,
          modelId: candidate.model.id,
          keyId: candidate.keyId,
          keyAlias: candidate.keyAlias,
          statusCode: 503,
          success: false,
          latencyMs: 0,
          error: msg,
          actionTaken: 'EXCEPTION_REFUNDED',
        },
      };
    } finally {
      await slot.release();
    }
  }

  private async buildCandidateList(params: {
    requestedModel: string;
    isAuto: boolean;
    activeCombo?: RoutingCombo;
    analysis: PromptAnalysisResult;
    allowTierSpill: boolean;
    providerMap: Map<string, ProviderConfig>;
    models: CatalogModelConfig[];
    keys: StoredApiKey[];
    estimatedInputTokens: number;
    freeOnlyGuard: boolean;
    keylessOptIn: boolean;
    requirePrivacy: boolean;
    hasImages: boolean;
    hasTools?: boolean;
    spreadSession?: boolean;
    stickyTarget?: string | null;
    advanceRotation?: boolean;
  }): Promise<CandidateRoute[]> {
    const {
      requestedModel,
      isAuto,
      activeCombo,
      analysis,
      allowTierSpill,
      providerMap,
      models,
      keys,
      estimatedInputTokens,
      freeOnlyGuard,
      keylessOptIn,
      requirePrivacy,
      hasImages,
      hasTools = false,
      spreadSession = false,
      stickyTarget,
      advanceRotation = true,
    } = params;

    const strategy: AutoRoutingStrategy =
      hasImages
        ? 'vision'
        : analysis.selectedStrategy ||
          (analysis.severity === 'CRITICAL'
            ? 'smart'
            : analysis.severity === 'LOW'
              ? 'fast'
              : 'general');

    // Pre-fetch quarantines and circuit health once so pool partitioning is fast & race-free
    const [allQuarantines, allHealths] = await Promise.all([
      this.store.getAllQuarantines(),
      this.store.getAllRouteHealth(),
    ]);
    const nowMs = Date.now();
    const quarantineByKey = new Map<string, CircuitState>();
    for (const q of allQuarantines) {
      if (q.expiresAtEpochMs > nowMs) {
        quarantineByKey.set(q.key, q);
      }
    }
    const healthByKey = new Map<string, RouteHealthState>();
    for (const h of allHealths) {
      healthByKey.set(h.key, h);
    }
    const keyById = new Map(keys.map((k) => [k.id, k]));

    const isCandidateCircuitBlocked = (
      providerId: ProviderConfig['id'],
      modelId: string,
      keyId: string,
    ): { blocked: boolean; permanentQuarantine: boolean } => {
      const scopes = [
        `keymodel:${providerId}:${keyId}:${modelId}`,
        `key:${providerId}:${keyId}`,
        `model:${providerId}:${modelId}`,
      ];
      for (const s of scopes) {
        const q = quarantineByKey.get(s);
        if (q && q.expiresAtEpochMs > nowMs) {
          return { blocked: true, permanentQuarantine: q.status === 'QUARANTINED' };
        }
      }
      for (const s of scopes) {
        const h = healthByKey.get(s);
        if (!h) continue;
        if (h.state === 'OPEN' && h.expiresAtEpochMs > nowMs) {
          return { blocked: true, permanentQuarantine: false };
        }
        if (h.state === 'HALF_OPEN' && (h.halfOpenLeaseExpiresAt ?? 0) > nowMs) {
          return { blocked: true, permanentQuarantine: false };
        }
      }
      return { blocked: false, permanentQuarantine: false };
    };

    const isEmbeddingsOnlyModel = (m: CatalogModelConfig): boolean =>
      Boolean(
        m.capabilities?.embeddings &&
          !m.capabilities?.tools &&
          !m.capabilities?.jsonMode &&
          !m.capabilities?.reasoning,
      );

    const isModelPermitted = (m: CatalogModelConfig, skipContextFilter = false): boolean => {
      if (!m.enabled || m.deprecated) return false;
      const modelQuarantine = quarantineByKey.get(`model:${m.providerId}:${m.id}`);
      if (modelQuarantine && modelQuarantine.status === 'QUARANTINED') return false;
      if (isEmbeddingsOnlyModel(m)) return false;
      if (!hasTools && m.providerId === 'openrouter' && m.id === 'scaledown/toolcall:free') {
        return false;
      }
      const p = providerMap.get(m.providerId);
      if (!p || !p.enabled || p.deprecated) return false;
      if (freeOnlyGuard && (m.costTier === 'paid' || p.costTier === 'paid' || !m.isFreeVerified)) {
        return false;
      }
      if (!keylessOptIn && p.authMode === 'keyless') {
        return false;
      }
      if (requirePrivacy && p.trainsOnPrompts !== false && p.authMode !== 'local') {
        return false;
      }
      if (!skipContextFilter) {
        const cap = m.learnedPromptCap ?? m.contextWindow;
        if (cap && estimatedInputTokens > cap) return false;
      }
      return true;
    };

    const getModelEwmaLatencyMs = (providerId: ProviderConfig['id'], modelId: string): number =>
      healthByKey.get(`model:${providerId}:${modelId}`)?.ewmaLatencyMs ?? 0;
    const isModelSluggish = (m: CatalogModelConfig): boolean =>
      getModelEwmaLatencyMs(m.providerId, m.id) > 35_000;

    const targetTierRank = TIER_ORDER[analysis.severity];
    const ampleContextThreshold = Math.max(estimatedInputTokens * 1.5, 100_000);
    const sortModels = (list: CatalogModelConfig[]) => {
      list.sort((a, b) => {
        if (hasTools) {
          const toolA = a.capabilities?.tools === false ? -1 : a.capabilities?.tools ? 1 : 0;
          const toolB = b.capabilities?.tools === false ? -1 : b.capabilities?.tools ? 1 : 0;
          if (toolA !== toolB) return toolB - toolA;
        }
        const slowA = isModelSluggish(a) ? 1 : 0;
        const slowB = isModelSluggish(b) ? 1 : 0;
        if (slowA !== slowB) return slowA - slowB;
        if (isAuto && strategy === 'long') {
          const ampleA = (a.contextWindow || 0) >= ampleContextThreshold ? 1 : 0;
          const ampleB = (b.contextWindow || 0) >= ampleContextThreshold ? 1 : 0;
          if (ampleA !== ampleB) return ampleB - ampleA;
        }
        if (isAuto && strategy === 'coding') {
          const codeDiff = Number(Boolean(b.codingOptimized)) - Number(Boolean(a.codingOptimized));
          if (codeDiff !== 0) return codeDiff;
        }
        if (isAuto && strategy === 'fast') {
          const tierDiff = TIER_ORDER[a.tier] - TIER_ORDER[b.tier];
          if (tierDiff !== 0) return tierDiff;
        }
        if (isAuto && (strategy === 'smart' || strategy === 'reasoning')) {
          const capDiff = TIER_ORDER[b.tier] - TIER_ORDER[a.tier];
          if (capDiff !== 0) return capDiff;
        }
        const distA = Math.abs(TIER_ORDER[a.tier] - targetTierRank);
        const distB = Math.abs(TIER_ORDER[b.tier] - targetTierRank);
        if (distA !== distB) return distA - distB;
        const scoreDiff = (b.benchmarkScore || b.weight * 10) - (a.benchmarkScore || a.weight * 10);
        if (scoreDiff !== 0) return scoreDiff;
        if (a.weight !== b.weight) return b.weight - a.weight;
        return Number(Boolean(b.codingOptimized)) - Number(Boolean(a.codingOptimized));
      });
    };

    const appendCandidatesForModels = async (orderedModels: CatalogModelConfig[], interleave: boolean) => {
      const perProviderQueues = new Map<string, CandidateRoute[]>();
      const providerOrder: string[] = [];
      const lowQuotaNamedFailover: CandidateRoute[] = [];
      const lowQuotaFreeFallback: CandidateRoute[] = [];
      const cooldownTail: CandidateRoute[] = [];

      const pushCandidate = async (cand: CandidateRoute) => {
        const cb = isCandidateCircuitBlocked(cand.provider.id, cand.model.id, cand.keyId);
        if (cb.permanentQuarantine) return;
        if (cb.blocked) {
          if (interleave) {
            cooldownTail.push(cand);
          } else {
            let queue = perProviderQueues.get(cand.provider.id);
            if (!queue) {
              queue = [];
              perProviderQueues.set(cand.provider.id, queue);
              providerOrder.push(cand.provider.id);
            }
            queue.push(cand);
          }
          return;
        }

        const keyObj = keyById.get(cand.keyId);
        if (interleave) {
          const hr = await this.quotaService.hasHeadroom(
            cand.provider,
            cand.model,
            cand.keyId,
            estimatedInputTokens,
            keyObj,
          );
          if (!hr.ok) return;
        }

        const effLimits = this.quotaService.effectiveLimits(cand.provider, cand.model, keyObj);
        const isLowQuotaOpenRouter =
          interleave &&
          cand.provider.id === 'openrouter' &&
          effLimits.rpd !== null &&
          effLimits.rpd !== undefined &&
          effLimits.rpd <= 50;

        if (isLowQuotaOpenRouter) {
          if (cand.model.id === 'openrouter/free') {
            lowQuotaFreeFallback.push(cand);
          } else {
            lowQuotaNamedFailover.push(cand);
          }
          return;
        }

        let queue = perProviderQueues.get(cand.provider.id);
        if (!queue) {
          queue = [];
          perProviderQueues.set(cand.provider.id, queue);
          providerOrder.push(cand.provider.id);
        }
        queue.push(cand);
      };

      for (const model of orderedModels) {
        const provider = providerMap.get(model.providerId);
        if (!provider) continue;

        if (!provider.requiresApiKey) {
          await pushCandidate({
            provider,
            model,
            keyId: QuotaService.resolveKeyIdForProvider(provider),
            keyAlias: provider.authMode === 'keyless' ? 'keyless-guest' : 'local-endpoint',
            apiKeyPlain: '',
            maxConcurrent: 8,
          });
          continue;
        }

        const activeKeys = keys.filter(
          (k) => k.providerId === provider.id && !k.ignored && k.status === 'ACTIVE',
        );
        if (activeKeys.length === 0) continue;

        const orderedKeys = await this.orderKeysForProvider(
          provider,
          model,
          activeKeys,
          estimatedInputTokens,
        );

        const currentHost = extractBaseUrlHostname(provider);
        for (const k of orderedKeys) {
          if (k.pinnedHost && currentHost && k.pinnedHost !== currentHost) continue;
          try {
            const plaintext = decryptSecret(k.encryptedKey);
            await pushCandidate({
              provider,
              model,
              keyId: k.id,
              keyAlias: k.alias,
              apiKeyPlain: plaintext,
              maxConcurrent: k.maxConcurrent ?? 2,
            });
          } catch {
            // Skip corrupt encrypted key
          }
        }
      }

      if (!interleave) {
        return orderedModels.flatMap((m) =>
          (perProviderQueues.get(m.providerId) || []).filter((c) => c.model.id === m.id),
        );
      }

      const primaryProviders = [...providerOrder];

      if (isAuto && primaryProviders.length > 1 && advanceRotation) {
        const rotKey = spreadSession ? '__spread__' : `__provider_rot__:auto:${strategy}`;
        const shift = await this.store.nextRoundRobinIndex(rotKey, primaryProviders.length);
        const rotated = [...primaryProviders.slice(shift), ...primaryProviders.slice(0, shift)];
        primaryProviders.splice(0, primaryProviders.length, ...rotated);
      }

      // Pool-based per-provider model rotation across severity-compatible models
      // (including high-quota openrouter/free for keys > 50 RPD)
      if (isAuto) {
        for (const pid of primaryProviders) {
          const queue = perProviderQueues.get(pid);
          if (!queue || queue.length <= 1) continue;
          const byModel: CandidateRoute[][] = [];
          const modelIndices = new Map<string, number>();
          for (const cand of queue) {
            let idx = modelIndices.get(cand.model.id);
            if (idx === undefined) {
              idx = byModel.length;
              modelIndices.set(cand.model.id, idx);
              byModel.push([]);
            }
            byModel[idx].push(cand);
          }
          if (byModel.length <= 1) continue;
          const topTierDist = Math.abs(TIER_ORDER[byModel[0][0].model.tier] - targetTierRank);
          const topScore = byModel[0][0].model.benchmarkScore || byModel[0][0].model.weight * 10;
          const hasFastModel = byModel.some((grp) => !isModelSluggish(grp[0].model));
          const bandModels: CandidateRoute[][] = [];
          const tailModels: CandidateRoute[][] = [];
          for (const grp of byModel) {
            const m = grp[0].model;
            if (hasFastModel && isModelSluggish(m)) {
              tailModels.push(grp);
              continue;
            }
            const tierDist = Math.abs(TIER_ORDER[m.tier] - targetTierRank);
            const score = m.benchmarkScore || m.weight * 10;
            const inPool =
              (pid === 'openrouter' && m.id === 'openrouter/free') ||
              (tierDist <= Math.max(1, topTierDist) && score >= topScore - 25);
            if (inPool) {
              bandModels.push(grp);
            } else {
              tailModels.push(grp);
            }
          }
          if (bandModels.length > 1) {
            const mShift = advanceRotation
              ? await this.store.nextRoundRobinIndex(
                  `__model_rot__:auto:${strategy}:${pid}`,
                  bandModels.length,
                )
              : 0;
            const rotatedBand = [...bandModels.slice(mShift), ...bandModels.slice(0, mShift)];
            perProviderQueues.set(pid, [...rotatedBand, ...tailModels].flat());
          } else if (tailModels.length > 0) {
            perProviderQueues.set(pid, [...bandModels, ...tailModels].flat());
          }
        }
      }

      const interleaveOrder = (pids: string[]): CandidateRoute[] => {
        const out: CandidateRoute[] = [];
        const maxLen = Math.max(0, ...pids.map((pid) => perProviderQueues.get(pid)?.length || 0));
        for (let round = 0; round < maxLen; round++) {
          for (const pid of pids) {
            const list = perProviderQueues.get(pid);
            if (list && round < list.length) {
              out.push(list[round]);
            }
          }
        }
        return out;
      };

      return [
        ...interleaveOrder(primaryProviders),
        ...lowQuotaNamedFailover,
        ...lowQuotaFreeFallback,
        ...cooldownTail,
      ];
    };

    if (activeCombo) {
      const modelByKey = new Map(models.map((m) => [`${m.providerId}/${m.id}`, m]));
      const legModels: CatalogModelConfig[] = [];
      for (const leg of activeCombo.legs) {
        const found = modelByKey.get(`${leg.providerId}/${leg.modelId}`);
        if (found && isModelPermitted(found)) {
          legModels.push(found);
        }
      }
      const legCandidates = await appendCandidatesForModels(legModels, false);
      if (!activeCombo.fallbackToAuto) {
        return legCandidates;
      }
      let autoFallbackModels = models.filter(
        (m) =>
          isModelPermitted(m) &&
          !legModels.some((lm) => lm.providerId === m.providerId && lm.id === m.id),
      );
      if (hasTools) {
        const toolCapable = autoFallbackModels.filter((m) => m.capabilities?.tools !== false);
        if (toolCapable.length > 0) autoFallbackModels = toolCapable;
      }
      sortModels(autoFallbackModels);
      const fallbackCandidates = await appendCandidatesForModels(autoFallbackModels, true);
      return [...legCandidates, ...fallbackCandidates];
    }

    let eligibleModels = models.filter((m) => isModelPermitted(m));
    if (eligibleModels.length === 0) {
      // Relax context filter cleanly as last resort
      eligibleModels = models.filter((m) => isModelPermitted(m, true));
    }

    if (!isAuto) {
      const explicitMatches = eligibleModels.filter(
        (m) => m.id === requestedModel || `${m.providerId}/${m.id}` === requestedModel,
      );
      return appendCandidatesForModels(explicitMatches, true);
    }

    if (hasTools) {
      const toolCapable = eligibleModels.filter((m) => m.capabilities?.tools !== false);
      if (toolCapable.length > 0) eligibleModels = toolCapable;
    }

    // Apply `auto`'s dynamically chosen strategy cleanly
    if (strategy === 'vision' || hasImages) {
      const vis = eligibleModels.filter((m) => m.capabilities?.vision);
      if (vis.length > 0) {
        eligibleModels = vis;
      } else if (hasImages) {
        // Never send image parts to a text-only model: fail instead (feature 004, FR-011).
        eligibleModels = [];
      }
    } else if (strategy === 'reasoning') {
      const rsn = eligibleModels.filter((m) => m.capabilities?.reasoning);
      if (rsn.length > 0) eligibleModels = rsn;
    } else if (strategy === 'long') {
      const longCtx = eligibleModels.filter((m) => (m.contextWindow || 0) >= 65536);
      if (longCtx.length > 0) eligibleModels = longCtx;
    }

    if (
      !allowTierSpill &&
      isAuto &&
      strategy !== 'vision' &&
      strategy !== 'long' &&
      strategy !== 'reasoning'
    ) {
      eligibleModels = eligibleModels.filter((m) => m.tier === analysis.severity);
    }

    sortModels(eligibleModels);

    const interleaved = await appendCandidatesForModels(eligibleModels, true);

    // Promote healthy sticky session route to front when present (skip under spreadSession or fallback openrouter/free)
    if (
      stickyTarget &&
      !spreadSession &&
      stickyTarget !== 'openrouter/openrouter/free'
    ) {
      const idx = interleaved.findIndex(
        (c) => `${c.provider.id}/${c.model.id}` === stickyTarget,
      );
      if (idx > 0) {
        const chosen = interleaved[idx];
        const tierOk = TIER_ORDER[chosen.model.tier] >= targetTierRank - 1;
        const speedOk = !isModelSluggish(chosen.model);
        const blocked = await this.circuitBreaker.isBlocked(
          chosen.provider.id,
          chosen.model.id,
          chosen.keyId,
        );
        if (!blocked && tierOk && speedOk) {
          interleaved.splice(idx, 1);
          interleaved.unshift(chosen);
        }
      }
    }

    return interleaved;
  }

  private async orderKeysForProvider(
    provider: ProviderConfig,
    model: CatalogModelConfig,
    activeKeys: StoredApiKey[],
    estimatedInputTokens: number,
  ): Promise<StoredApiKey[]> {
    if (activeKeys.length <= 1) return activeKeys;

    if (provider.rotationStrategy === 'least-loaded') {
      const scored = await Promise.all(
        activeKeys.map(async (key, idx) => {
          const [inFlight, hr] = await Promise.all([
            this.store.getKeyInFlightCount(key.id),
            this.quotaService.hasHeadroom(provider, model, key.id, estimatedInputTokens, key),
          ]);
          return { key, inFlight, quotaScore: hr.ok ? hr.remainingScore : -1, idx };
        }),
      );
      scored.sort((a, b) => {
        if (a.inFlight !== b.inFlight) return a.inFlight - b.inFlight;
        if (a.quotaScore !== b.quotaScore) return b.quotaScore - a.quotaScore;
        return a.idx - b.idx;
      });
      return scored.map((s) => s.key);
    }

    if (provider.rotationStrategy === 'highest-remaining-quota') {
      const scored = await Promise.all(
        activeKeys.map(async (key) => {
          const hr = await this.quotaService.hasHeadroom(
            provider,
            model,
            key.id,
            estimatedInputTokens,
            key,
          );
          return { key, score: hr.ok ? hr.remainingScore : -1 };
        }),
      );
      scored.sort((a, b) => b.score - a.score);
      return scored.map((s) => s.key);
    }

    const startIdx = await this.store.nextRoundRobinIndex(provider.id, activeKeys.length);
    return [
      ...activeKeys.slice(startIdx),
      ...activeKeys.slice(0, startIdx),
    ];
  }
}
