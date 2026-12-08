import { z } from 'zod';
import {
  AutoRoutingStrategy,
  CatalogModelConfig,
  GatewaySettings,
  PromptAnalysisResult,
  ProviderConfig,
  SeverityTier,
} from '../config/freeTierCatalog';
import { ChatCompletionRequest, OpenAIMessage } from '../providers/provider.interface';
import { getProviderAdapter } from '../providers/provider.registry';
import { ICacheyStore } from '../storage/cachey.interface';
import { decryptSecret } from '../storage/crypto';
import { CircuitBreakerService } from './circuitBreaker.service';
import { QuotaService } from './quota.service';
import { extractBaseUrlHostname } from './validator.service';

const MiniLlmResponseSchema = z.object({
  severity: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']),
  priority: z.number().min(1).max(10),
  taskType: z.string().min(1).max(60),
  weight: z.number().min(1).max(10),
  selectedStrategy: z
    .enum(['fast', 'coding', 'smart', 'reasoning', 'long', 'vision', 'general'])
    .optional(),
  reason: z.string().min(1).max(300),
});

const CRITICAL_KEYWORDS = [
  'architect',
  'architecture',
  'system design',
  'distributed',
  'security audit',
  'vulnerability',
  'exploit',
  'race condition',
  'deadlock',
  'memory leak',
  'root cause',
  'database migration',
  'zero downtime',
  'production outage',
  'cryptograph',
  'auth bypass',
];

const HIGH_KEYWORDS = [
  'refactor',
  'multi-file',
  'debug',
  'stack trace',
  'exception',
  'optimize',
  'performance',
  'concurrency',
  'algorithm',
  'implement',
  'typescript',
  'unit test',
  'integration test',
  'api endpoint',
  'docker',
  'kubernetes',
  'sql query',
];

const LOW_KEYWORDS = [
  'typo',
  'format',
  'prettier',
  'rename',
  'comment',
  'docstring',
  'autocomplete',
  'hello',
  'hi ',
  'what is',
  'translate',
  'one-liner',
  'boilerplate',
];

const CODING_KEYWORDS = [
  'refactor',
  'multi-file',
  'debug',
  'stack trace',
  'exception',
  'implement',
  'typescript',
  'javascript',
  'python',
  'rust',
  'golang',
  'react',
  'unit test',
  'integration test',
  'api endpoint',
  'docker',
  'kubernetes',
  'sql query',
  'parser',
  'compiler',
  'regex',
  'algorithm',
  'bugfix',
  'write code',
];

const REASONING_KEYWORDS = [
  'prove',
  'theorem',
  'proof',
  'step by step',
  'derive',
  'logic puzzle',
  'mathematical',
  'formal verification',
  'invariant',
];

function detectImageAttachments(messages: OpenAIMessage[]): boolean {
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (part && typeof part === 'object') {
        const type = String((part as { type?: unknown }).type || '');
        if (type === 'image_url' || type === 'input_image' || type === 'image') {
          return true;
        }
      }
    }
  }
  return false;
}

function detectToolUseInMessages(messages: OpenAIMessage[]): boolean {
  return messages.some(
    (m) => m.role === 'tool' || (Array.isArray(m.tool_calls) && m.tool_calls.length > 0),
  );
}

function inferStrategy(params: {
  severity: SeverityTier;
  taskType: string;
  weight: number;
  estimatedTokens: number;
  hasImages: boolean;
  hasTools: boolean;
  hasCodingSignals: boolean;
  hasReasoningSignals: boolean;
}): AutoRoutingStrategy {
  const {
    severity,
    taskType,
    weight,
    estimatedTokens,
    hasImages,
    hasTools,
    hasCodingSignals,
    hasReasoningSignals,
  } = params;
  const lowerTask = taskType.toLowerCase();

  if (hasImages || lowerTask.includes('vision') || lowerTask.includes('image')) {
    return 'vision';
  }
  if (estimatedTokens >= 65536 || lowerTask.includes('long_context')) {
    return 'long';
  }
  if (
    hasReasoningSignals ||
    lowerTask.includes('reason') ||
    lowerTask.includes('proof') ||
    lowerTask.includes('math')
  ) {
    return 'reasoning';
  }
  if (severity === 'CRITICAL' || lowerTask.includes('architecture') || lowerTask.includes('security')) {
    return 'smart';
  }
  if (severity === 'LOW' && weight <= 3 && !hasTools && !hasCodingSignals) {
    return 'fast';
  }
  if (hasCodingSignals || hasTools || /code|coding|debug|refactor|implement|test|sql/.test(lowerTask)) {
    return 'coding';
  }
  if (severity === 'HIGH') {
    return 'smart';
  }
  if (severity === 'LOW') {
    return 'fast';
  }
  return 'general';
}

export function extractTextContent(content: OpenAIMessage['content']): string {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

export function estimateMessageTokens(messages: OpenAIMessage[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += extractTextContent(m.content).length + 16;
  }
  return Math.max(1, Math.ceil(chars / 4));
}

export function estimateRequestTokens(
  request: Pick<ChatCompletionRequest, 'messages' | 'tools' | 'tool_choice'>,
): number {
  let tokens = estimateMessageTokens(request.messages || []);
  let extraChars = 0;
  for (const m of request.messages || []) {
    if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      extraChars += JSON.stringify(m.tool_calls).length;
    }
  }
  if (Array.isArray(request.tools) && request.tools.length > 0) {
    extraChars += JSON.stringify(request.tools).length;
  }
  if (request.tool_choice !== undefined) {
    extraChars += JSON.stringify(request.tool_choice).length;
  }
  if (extraChars > 0) {
    tokens += Math.ceil(extraChars / 4);
  }
  return Math.max(1, tokens);
}

export interface HeuristicOptions {
  hasTools?: boolean;
  hasImages?: boolean;
  reasoningEffort?: string;
  estimatedTokens?: number;
}

export interface AnalyzeOptions extends HeuristicOptions {
  requirePrivacy?: boolean;
  isExplicitModel?: boolean;
}

export class PromptAnalyzerService {
  constructor(
    private store: ICacheyStore,
    private quotaService: QuotaService,
    private circuitBreaker: CircuitBreakerService,
  ) {}

  /**
   * Stage 1: Deterministic heuristic severity, capability & strategy analyzer for `auto`.
   */
  analyzeHeuristic(
    messages: OpenAIMessage[],
    options?: HeuristicOptions | string,
  ): PromptAnalysisResult {
    const opts: HeuristicOptions = typeof options === 'string' ? {} : options || {};
    const userMessages = messages.filter((m) => m.role === 'user');
    const latestUserText =
      userMessages.length > 0
        ? extractTextContent(userMessages[userMessages.length - 1].content)
        : messages.map((m) => extractTextContent(m.content)).join('\n');

    const fullText = messages.map((m) => extractTextContent(m.content)).join('\n');
    const lowerLatest = latestUserText.toLowerCase();
    const lowerFull = fullText.toLowerCase();
    const estimatedTokens = opts.estimatedTokens ?? estimateMessageTokens(messages);

    const hasImages = Boolean(opts.hasImages || detectImageAttachments(messages));
    const hasTools = Boolean(opts.hasTools || detectToolUseInMessages(messages));
    const hasReasoningReq = Boolean(opts.reasoningEffort);

    const codeBlockMatches = fullText.match(/```/g) || [];
    const codeBlockCount = Math.floor(codeBlockMatches.length / 2);
    const hasDiff =
      fullText.includes('diff --git') ||
      /^@@\s+-\d+/m.test(fullText) ||
      /^[+-]{3}\s+/m.test(fullText);
    const hasStackTrace =
      /at\s+.+\(.+:\d+:\d+\)/.test(fullText) ||
      fullText.includes('Traceback (most recent call last)') ||
      /Error:\s+.+\n\s+at\s+/m.test(fullText);

    let score = 3; // Baseline MEDIUM-LOW
    const signals: string[] = [];

    const criticalHits = CRITICAL_KEYWORDS.filter((kw) => lowerLatest.includes(kw));
    const highHits = HIGH_KEYWORDS.filter((kw) => lowerLatest.includes(kw) || lowerFull.includes(kw));
    const codingHits = CODING_KEYWORDS.filter((kw) => lowerLatest.includes(kw) || lowerFull.includes(kw));
    const reasoningHits = REASONING_KEYWORDS.filter(
      (kw) => lowerLatest.includes(kw) || lowerFull.includes(kw),
    );
    const lowHits = LOW_KEYWORDS.filter((kw) => lowerLatest.includes(kw));

    if (estimatedTokens > 3000) {
      score += 3;
      signals.push(`large_context(${estimatedTokens}t)`);
    } else if (estimatedTokens > 1000) {
      score += 2;
      signals.push(`medium_context(${estimatedTokens}t)`);
    } else if (
      estimatedTokens < 80 &&
      criticalHits.length === 0 &&
      highHits.length === 0 &&
      codingHits.length === 0 &&
      reasoningHits.length === 0 &&
      !hasTools
    ) {
      score -= 1;
    }

    if (codeBlockCount >= 3) {
      score += 2;
      signals.push(`code_blocks(${codeBlockCount})`);
    } else if (codeBlockCount >= 1) {
      score += 1;
      signals.push(`code_block(${codeBlockCount})`);
    }

    if (hasDiff) {
      score += 2;
      signals.push('git_diff');
    }

    if (hasStackTrace) {
      score += 2;
      signals.push('stack_trace');
    }

    if (hasTools) {
      score += 1;
      signals.push('tools_active');
    }

    if (criticalHits.length >= 2) {
      score = Math.max(score + 5, 9);
      signals.push(`critical_kw(${criticalHits.slice(0, 3).join(',')})`);
    } else if (criticalHits.length === 1) {
      score = Math.max(score + 4, 8);
      signals.push(`critical_kw(${criticalHits[0]})`);
    } else if (highHits.length >= 2) {
      score += 3;
      signals.push(`high_kw(${highHits.slice(0, 2).join(',')})`);
    } else if (highHits.length === 1) {
      score += 2;
      signals.push(`high_kw(${highHits[0]})`);
    } else if (codingHits.length > 0 && lowHits.length === 0) {
      score = Math.max(score + 2, 5);
      signals.push(`coding_kw(${codingHits[0]})`);
    }

    if (hasReasoningReq || reasoningHits.length > 0) {
      score = Math.max(score + 3, 7);
      signals.push(hasReasoningReq ? `reasoning(${opts.reasoningEffort})` : `reasoning_kw(${reasoningHits[0]})`);
    }

    if (hasImages) {
      score = Math.max(score, 5);
      signals.push('multimodal_image');
    }

    if (
      lowHits.length > 0 &&
      criticalHits.length === 0 &&
      highHits.length === 0 &&
      codingHits.length === 0 &&
      reasoningHits.length === 0 &&
      codeBlockCount === 0 &&
      !hasStackTrace &&
      !hasDiff &&
      !hasTools
    ) {
      score -= 2;
      signals.push(`low_kw(${lowHits[0]})`);
    }

    const clampedWeight = Math.max(1, Math.min(10, Math.round(score)));
    let severity: SeverityTier = 'MEDIUM';
    let taskType = 'general_assistance';

    const hasCodingSignals =
      codeBlockCount > 0 || hasDiff || hasStackTrace || hasTools || codingHits.length > 0;
    const hasReasoningSignals = hasReasoningReq || reasoningHits.length > 0;

    if (hasImages) {
      severity = clampedWeight >= 9 ? 'CRITICAL' : clampedWeight >= 7 ? 'HIGH' : 'MEDIUM';
      taskType = 'multimodal_vision';
    } else if (estimatedTokens >= 65536) {
      severity = clampedWeight >= 9 ? 'CRITICAL' : 'HIGH';
      taskType = 'long_context';
    } else if (hasReasoningSignals && (clampedWeight >= 7 || !hasCodingSignals)) {
      severity = clampedWeight >= 9 ? 'CRITICAL' : 'HIGH';
      taskType = 'deep_reasoning';
    } else if (clampedWeight >= 9) {
      severity = 'CRITICAL';
      taskType = criticalHits.length > 0 ? 'architecture_security' : 'complex_reasoning';
    } else if (clampedWeight >= 7) {
      severity = 'HIGH';
      taskType = hasStackTrace || hasDiff ? 'debugging_refactor' : 'feature_implementation';
    } else if (clampedWeight >= 4) {
      severity = 'MEDIUM';
      taskType = hasCodingSignals ? 'code_assistance' : 'general_assistance';
    } else {
      severity = 'LOW';
      taskType = 'simple_formatting_qa';
    }

    const selectedStrategy = inferStrategy({
      severity,
      taskType,
      weight: clampedWeight,
      estimatedTokens,
      hasImages,
      hasTools,
      hasCodingSignals,
      hasReasoningSignals,
    });
    signals.push(`auto->${selectedStrategy}`);

    return {
      severity,
      priority: clampedWeight,
      taskType,
      weight: clampedWeight,
      selectedStrategy,
      reason:
        signals.length > 0
          ? `Heuristic signals: ${signals.join(', ')}`
          : `Heuristic token length (${estimatedTokens} tokens)`,
      stage: 'heuristic',
      heuristicScore: clampedWeight,
    };
  }

  /**
   * Hybrid Stage 1 + Stage 2 (cheaper / high-availability mini-LLM decision maker with strict timeout & silent fallback).
   */
  async analyze(messages: OpenAIMessage[], options?: AnalyzeOptions): Promise<PromptAnalysisResult> {
    const heuristic = this.analyzeHeuristic(messages, options);
    const settings = await this.store.getGatewaySettings();

    if (!settings?.analyzer.hybridClassifierEnabled || options?.isExplicitModel) {
      return heuristic;
    }

    const classifierCandidate = await this.pickClassifierCandidate(
      settings,
      Boolean(options?.requirePrivacy),
    );
    if (!classifierCandidate) {
      return heuristic;
    }

    const estimatedTokens = options?.estimatedTokens ?? estimateMessageTokens(messages);
    const hasImages = Boolean(options?.hasImages || detectImageAttachments(messages));
    const hasTools = Boolean(options?.hasTools || detectToolUseInMessages(messages));
    const hasReasoningSignals = Boolean(options?.reasoningEffort);

    const userMessages = messages.filter((m) => m.role === 'user');
    const latestText =
      userMessages.length > 0
        ? extractTextContent(userMessages[userMessages.length - 1].content)
        : extractTextContent(messages[messages.length - 1]?.content ?? '');

    const boundedChars = Math.max(200, Math.min(8000, settings.analyzer.maxPreviewChars || 1500));
    const preview = latestText.slice(0, boundedChars);
    const classifierPrompt = `Classify this request for automatic LLM routing. Return ONLY valid JSON matching:
{"severity":"LOW"|"MEDIUM"|"HIGH"|"CRITICAL","priority":1-10,"taskType":"short_snake_case","weight":1-10,"selectedStrategy":"fast"|"coding"|"smart"|"reasoning"|"long"|"vision"|"general","reason":"brief reason"}

Context stats: totalEstimatedTokens=${estimatedTokens}, hasTools=${hasTools}, hasImages=${hasImages}, heuristicSeverity=${heuristic.severity}, heuristicStrategy=${heuristic.selectedStrategy}
Prompt preview:
${preview}`;

    const STAGE2_RESERVED_TOKENS = 450;
    try {
      const adapter = getProviderAdapter(classifierCandidate.provider.id);
      const result = await adapter.chatCompletion({
        provider: classifierCandidate.provider,
        apiKey: classifierCandidate.apiKey,
        modelId: classifierCandidate.model.id,
        timeoutMs: settings.analyzer.classifierTimeoutMs || 1800,
        request: {
          model: classifierCandidate.model.id,
          temperature: 0,
          max_tokens: 180,
          stream: false,
          messages: [
            {
              role: 'system',
              content:
                'You are a strict JSON routing decision-maker. Pick the optimal severity and routing strategy cleanly. Respond with raw JSON only, no markdown fences.',
            },
            { role: 'user', content: classifierPrompt },
          ],
        },
      });

      if (!result.ok || result.isStream || !result.data) {
        await this.quotaService.refundRequest(
          classifierCandidate.provider,
          classifierCandidate.model,
          classifierCandidate.keyId,
          STAGE2_RESERVED_TOKENS,
        );
        return { ...heuristic, stage: 'heuristic_fallback' };
      }

      const usage = result.data.usage as { total_tokens?: number } | undefined;
      const actualTokens =
        typeof usage?.total_tokens === 'number' && usage.total_tokens > 0
          ? usage.total_tokens
          : STAGE2_RESERVED_TOKENS;

      await Promise.all([
        this.quotaService.syncLiveHeaders(
          classifierCandidate.provider,
          classifierCandidate.model.id,
          classifierCandidate.keyId,
          result.rateLimits,
        ),
        this.quotaService.recordActualUsage(
          classifierCandidate.provider,
          classifierCandidate.model.id,
          classifierCandidate.keyId,
          actualTokens,
          STAGE2_RESERVED_TOKENS,
        ),
      ]);

      const choices = result.data.choices as Array<{ message?: { content?: string } }> | undefined;
      const rawContent = choices?.[0]?.message?.content?.trim() || '';
      const jsonMatch = rawContent.match(/\{[\s\S]*\}/);
      if (!jsonMatch) {
        return { ...heuristic, stage: 'heuristic_fallback' };
      }

      const parsed = MiniLlmResponseSchema.safeParse(JSON.parse(jsonMatch[0]));
      if (!parsed.success) {
        return { ...heuristic, stage: 'heuristic_fallback' };
      }

      const stageWeight = Math.max(1, Math.min(10, Math.round(parsed.data.weight)));
      let resolvedStrategy: AutoRoutingStrategy =
        parsed.data.selectedStrategy ??
        inferStrategy({
          severity: parsed.data.severity,
          taskType: parsed.data.taskType,
          weight: stageWeight,
          estimatedTokens,
          hasImages,
          hasTools,
          hasCodingSignals: heuristic.selectedStrategy === 'coding' || hasTools,
          hasReasoningSignals,
        });

      // Preserve hard payload capability requirements over text classification
      if (hasImages) {
        resolvedStrategy = 'vision';
      } else if (estimatedTokens >= 65536) {
        resolvedStrategy = 'long';
      } else if (hasReasoningSignals && resolvedStrategy !== 'smart') {
        resolvedStrategy = 'reasoning';
      }

      return {
        severity: parsed.data.severity,
        priority: Math.max(1, Math.min(10, Math.round(parsed.data.priority))),
        taskType: parsed.data.taskType,
        weight: stageWeight,
        selectedStrategy: resolvedStrategy,
        reason: parsed.data.reason,
        stage: 'mini_llm',
        classifierModel: `${classifierCandidate.provider.id}/${classifierCandidate.model.id}`,
        heuristicScore: heuristic.heuristicScore,
      };
    } catch {
      await this.quotaService
        .refundRequest(
          classifierCandidate.provider,
          classifierCandidate.model,
          classifierCandidate.keyId,
          STAGE2_RESERVED_TOKENS,
        )
        .catch(() => {});
      return { ...heuristic, stage: 'heuristic_fallback' };
    }
  }

  /**
   * Selects the cheapest, healthy, highest-availability classifier model to act as `auto` decision maker.
   */
  private async pickClassifierCandidate(
    settings: GatewaySettings,
    requirePrivacy: boolean,
  ): Promise<{
    provider: ProviderConfig;
    model: CatalogModelConfig;
    keyId: string;
    apiKey: string;
  } | null> {
    const [providers, keys, models, quarantines] = await Promise.all([
      this.store.getProviders(),
      this.store.getApiKeys(),
      this.store.getModels(),
      this.store.getAllQuarantines(),
    ]);
    if (!providers || !models) return null;

    const quarantinedKeys = new Set(
      quarantines.filter((q) => q.status === 'QUARANTINED').map((q) => q.key),
    );
    const providerMap = new Map(providers.map((p) => [p.id, p]));
    const freeOnlyGuard = settings.routing.freeOnlyGuard;
    const prefOrder = settings.analyzer.preferredClassifierModels;

    interface ScoredCandidate {
      provider: ProviderConfig;
      model: CatalogModelConfig;
      keyId: string;
      apiKey: string;
      isLocal: number;
      tierCost: number;
      prefIdx: number;
      availabilityScore: number;
      ewmaLatencyMs: number;
    }

    const viable: ScoredCandidate[] = [];

    for (const model of models) {
      if (!model.enabled || model.deprecated || !model.isClassifier) continue;
      const provider = providerMap.get(model.providerId);
      if (!provider || !provider.enabled || provider.deprecated) continue;
      if (freeOnlyGuard && (model.costTier === 'paid' || provider.costTier === 'paid' || !model.isFreeVerified)) {
        continue;
      }
      if (provider.authMode === 'keyless' && !settings.routing.keylessOptIn) continue;
      if (requirePrivacy && provider.trainsOnPrompts !== false && provider.authMode !== 'local') {
        continue;
      }
      if (quarantinedKeys.has(`model:${provider.id}:${model.id}`)) continue;

      const eligibleKeys: Array<{ id: string; key: string }> = [];
      if (!provider.requiresApiKey) {
        eligibleKeys.push({ id: QuotaService.resolveKeyIdForProvider(provider), key: '' });
      } else {
        const currentHost = extractBaseUrlHostname(provider);
        const activeKeys = keys.filter(
          (k) => k.providerId === provider.id && !k.ignored && k.status === 'ACTIVE',
        );
        for (const k of activeKeys) {
          if (k.pinnedHost && currentHost && k.pinnedHost !== currentHost) continue;
          try {
            eligibleKeys.push({ id: k.id, key: decryptSecret(k.encryptedKey) });
          } catch {
            // Skip unreadable key
          }
        }
      }

      for (const k of eligibleKeys) {
        const [blocked, headroom, health] = await Promise.all([
          this.circuitBreaker.isBlocked(provider.id, model.id, k.id),
          this.quotaService.hasHeadroom(provider, model, k.id, 450),
          this.store.getRouteHealth(`${provider.id}:${model.id}:${k.id}`),
        ]);
        if (blocked || !headroom.ok) continue;

        const prefIdx = prefOrder.indexOf(model.id);
        viable.push({
          provider,
          model,
          keyId: k.id,
          apiKey: k.key,
          isLocal: provider.authMode === 'local' ? 1 : 0,
          tierCost: TIER_RANK[model.tier],
          prefIdx: prefIdx === -1 ? 999 : prefIdx,
          availabilityScore: headroom.remainingScore,
          ewmaLatencyMs: health?.ewmaLatencyMs ?? 1500,
        });
      }
    }

    viable.sort((a, b) => {
      if (a.isLocal !== b.isLocal) return b.isLocal - a.isLocal;
      if (a.tierCost !== b.tierCost) return a.tierCost - b.tierCost;
      if (a.prefIdx !== b.prefIdx) return a.prefIdx - b.prefIdx;
      if (a.availabilityScore !== b.availabilityScore) return b.availabilityScore - a.availabilityScore;
      return a.ewmaLatencyMs - b.ewmaLatencyMs;
    });

    for (const candidate of viable) {
      const reserved = await this.quotaService.reserveRequest(
        candidate.provider,
        candidate.model,
        candidate.keyId,
        450,
      );
      if (!reserved.allowed) continue;

      return {
        provider: candidate.provider,
        model: candidate.model,
        keyId: candidate.keyId,
        apiKey: candidate.apiKey,
      };
    }

    return null;
  }
}

const TIER_RANK: Record<SeverityTier, number> = {
  LOW: 1,
  MEDIUM: 2,
  HIGH: 3,
  CRITICAL: 4,
};
