import { z } from 'zod';
import {
  CatalogModelConfig,
  GatewaySettings,
  PromptAnalysisResult,
  ProviderConfig,
  SeverityTier,
  StoredApiKey,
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

export interface AnalyzeOptions {
  profileHint?: string;
  requirePrivacy?: boolean;
}

export class PromptAnalyzerService {
  constructor(
    private store: ICacheyStore,
    private quotaService: QuotaService,
    private circuitBreaker: CircuitBreakerService,
  ) {}

  /**
   * Stage 1: Deterministic heuristic prompt severity & complexity analyzer.
   */
  analyzeHeuristic(messages: OpenAIMessage[], profileHint?: string): PromptAnalysisResult {
    const userMessages = messages.filter((m) => m.role === 'user');
    const latestUserText =
      userMessages.length > 0
        ? extractTextContent(userMessages[userMessages.length - 1].content)
        : messages.map((m) => extractTextContent(m.content)).join('\n');

    const fullText = messages.map((m) => extractTextContent(m.content)).join('\n');
    const lowerLatest = latestUserText.toLowerCase();
    const lowerFull = fullText.toLowerCase();
    const estimatedTokens = estimateMessageTokens(messages);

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
    const lowHits = LOW_KEYWORDS.filter((kw) => lowerLatest.includes(kw));

    if (estimatedTokens > 3000) {
      score += 3;
      signals.push(`large_context(${estimatedTokens}t)`);
    } else if (estimatedTokens > 1000) {
      score += 2;
      signals.push(`medium_context(${estimatedTokens}t)`);
    } else if (estimatedTokens < 80 && criticalHits.length === 0 && highHits.length === 0) {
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
    }

    if (lowHits.length > 0 && criticalHits.length === 0 && codeBlockCount === 0 && !hasStackTrace) {
      score -= 2;
      signals.push(`low_kw(${lowHits[0]})`);
    }

    let clampedWeight = Math.max(1, Math.min(10, Math.round(score)));
    let severity: SeverityTier = 'MEDIUM';
    let taskType = 'general_coding';

    if (clampedWeight >= 9) {
      severity = 'CRITICAL';
      taskType = criticalHits.length > 0 ? 'architecture_security' : 'complex_reasoning';
    } else if (clampedWeight >= 7) {
      severity = 'HIGH';
      taskType = hasStackTrace || hasDiff ? 'debugging_refactor' : 'feature_implementation';
    } else if (clampedWeight >= 4) {
      severity = 'MEDIUM';
      taskType = 'code_assistance';
    } else {
      severity = 'LOW';
      taskType = 'simple_formatting_qa';
    }

    // Apply explicit auto:* profile hints cleanly
    const normalizedHint = (profileHint || '').trim().toLowerCase();
    if (normalizedHint === 'auto:smart' || normalizedHint === 'auto:reasoning') {
      severity = 'CRITICAL';
      clampedWeight = Math.max(9, clampedWeight);
      taskType = normalizedHint === 'auto:reasoning' ? 'deep_reasoning' : 'smart_orchestration';
      signals.push(`profile(${normalizedHint})`);
    } else if (normalizedHint === 'auto:coding') {
      if (TIER_RANK[severity] < TIER_RANK.HIGH) severity = 'HIGH';
      clampedWeight = Math.max(7, clampedWeight);
      taskType = 'coding_task';
      signals.push('profile(auto:coding)');
    } else if (normalizedHint === 'auto:fast') {
      severity = 'LOW';
      clampedWeight = Math.min(3, clampedWeight);
      taskType = 'fast_inference';
      signals.push('profile(auto:fast)');
    } else if (normalizedHint === 'auto:long') {
      if (TIER_RANK[severity] < TIER_RANK.MEDIUM) severity = 'MEDIUM';
      taskType = 'long_context';
      signals.push('profile(auto:long)');
    } else if (normalizedHint === 'auto:vision') {
      taskType = 'multimodal_vision';
      signals.push('profile(auto:vision)');
    } else if (normalizedHint === 'auto:private' || normalizedHint === 'auto:spread') {
      signals.push(`profile(${normalizedHint})`);
    }

    return {
      severity,
      priority: clampedWeight,
      taskType,
      weight: clampedWeight,
      reason:
        signals.length > 0
          ? `Heuristic signals: ${signals.join(', ')}`
          : `Heuristic token length (${estimatedTokens} tokens)`,
      stage: 'heuristic',
      heuristicScore: clampedWeight,
    };
  }

  /**
   * Hybrid Stage 1 + Stage 2 (always-free/local mini-LLM classifier with strict timeout & silent fallback).
   */
  async analyze(messages: OpenAIMessage[], options?: AnalyzeOptions): Promise<PromptAnalysisResult> {
    const profileHint = options?.profileHint;
    const heuristic = this.analyzeHeuristic(messages, profileHint);
    const settings = await this.store.getGatewaySettings();

    if (!settings?.analyzer.hybridClassifierEnabled) {
      return heuristic;
    }
    // Skip extra classifier roundtrip when caller specified an explicit deterministic profile
    const lowerHint = (profileHint || '').toLowerCase();
    if (
      lowerHint &&
      lowerHint !== 'auto' &&
      lowerHint !== 'auto:private' &&
      lowerHint !== 'auto:spread'
    ) {
      return heuristic;
    }

    const classifierCandidate = await this.pickClassifierCandidate(
      settings,
      Boolean(options?.requirePrivacy) || lowerHint === 'auto:private',
    );
    if (!classifierCandidate) {
      return heuristic;
    }

    const userMessages = messages.filter((m) => m.role === 'user');
    const latestText =
      userMessages.length > 0
        ? extractTextContent(userMessages[userMessages.length - 1].content)
        : extractTextContent(messages[messages.length - 1]?.content ?? '');

    const boundedChars = Math.max(200, Math.min(8000, settings.analyzer.maxPreviewChars || 1500));
    const preview = latestText.slice(0, boundedChars);
    const classifierPrompt = `Classify this coding/LLM prompt complexity. Return ONLY valid JSON matching:
{"severity":"LOW"|"MEDIUM"|"HIGH"|"CRITICAL","priority":1-10,"taskType":"short_snake_case","weight":1-10,"reason":"brief reason"}

Context stats: totalEstimatedTokens=${estimateMessageTokens(messages)}, heuristicSeverity=${heuristic.severity}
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
                'You are a strict JSON prompt-complexity classifier. Respond with raw JSON only, no markdown fences.',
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

      return {
        severity: parsed.data.severity,
        priority: Math.round(parsed.data.priority),
        taskType: parsed.data.taskType,
        weight: Math.round(parsed.data.weight),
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

  private async pickClassifierCandidate(
    settings: GatewaySettings,
    requirePrivacy: boolean,
  ): Promise<{
    provider: ProviderConfig;
    model: CatalogModelConfig;
    keyId: string;
    apiKey: string;
  } | null> {
    const [providers, keys, models] = await Promise.all([
      this.store.getProviders(),
      this.store.getApiKeys(),
      this.store.getModels(),
    ]);
    if (!providers || !models) return null;

    const providerMap = new Map(providers.map((p) => [p.id, p]));
    const classifierModels = models.filter((m) => m.enabled && !m.deprecated && m.isClassifier);

    const prefOrder = settings.analyzer.preferredClassifierModels;
    classifierModels.sort((a, b) => {
      const pA = providerMap.get(a.providerId);
      const pB = providerMap.get(b.providerId);
      // Prefer enabled local runtimes (Ollama / LM Studio / llama.cpp) cleanly for Stage-2 classification
      const localA = pA?.authMode === 'local' ? 1 : 0;
      const localB = pB?.authMode === 'local' ? 1 : 0;
      if (localA !== localB) return localB - localA;

      const idxA = prefOrder.indexOf(a.id);
      const idxB = prefOrder.indexOf(b.id);
      if (idxA !== -1 && idxB !== -1) return idxA - idxB;
      if (idxA !== -1) return -1;
      if (idxB !== -1) return 1;
      return a.weight - b.weight;
    });

    for (const model of classifierModels) {
      const provider = providerMap.get(model.providerId);
      if (!provider || !provider.enabled || provider.deprecated) continue;
      if (provider.authMode === 'keyless' && !settings.routing.keylessOptIn) continue;
      if (requirePrivacy && provider.trainsOnPrompts !== false && provider.authMode !== 'local') {
        continue;
      }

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
        const blocked = await this.circuitBreaker.isBlocked(provider.id, model.id, k.id);
        if (blocked) continue;
        const headroom = await this.quotaService.hasHeadroom(provider, model, k.id, 450);
        if (!headroom.ok) continue;

        const reserved = await this.quotaService.reserveRequest(provider, model, k.id, 450);
        if (!reserved.allowed) continue;

        return { provider, model, keyId: k.id, apiKey: k.key };
      }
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
