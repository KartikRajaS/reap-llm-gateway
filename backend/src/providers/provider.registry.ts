import {
  CatalogModelConfig,
  normalizeCatalogModelDefaults,
  ProviderConfig,
  ProviderId,
  SeverityTier,
} from '../config/freeTierCatalog';
import { GeminiAdapter } from './gemini.adapter';
import { OpenAICompatibleAdapter } from './openaiCompatible.adapter';
import { DiscoveredModel, IProviderAdapter } from './provider.interface';

const openaiAdapter = new OpenAICompatibleAdapter();
const geminiAdapter = new GeminiAdapter();

export function getProviderAdapter(providerId: ProviderId): IProviderAdapter {
  if (providerId === 'google_gemini') {
    return geminiAdapter;
  }
  return openaiAdapter;
}

function inferModelWeightAndTier(modelId: string): {
  weight: number;
  tier: SeverityTier;
  isClassifier: boolean;
  codingOptimized: boolean;
} {
  const lower = modelId.toLowerCase();
  const codingOptimized =
    lower.includes('coder') || lower.includes('codestral') || lower.includes('devstral');

  if (
    lower.includes('3b') ||
    lower.includes('8b') ||
    lower.includes('12b') ||
    lower.includes('20b') ||
    lower.includes('mini') ||
    lower.includes('nemo') ||
    lower.includes('flash-lite')
  ) {
    return { weight: 3, tier: 'LOW', isClassifier: true, codingOptimized };
  }

  if (
    lower.includes('large') ||
    lower.includes('deepseek-r1') ||
    lower.includes('120b') ||
    lower.includes('405b') ||
    lower.includes('pro') ||
    lower.includes('3.8-flash') ||
    lower.includes('codestral') ||
    lower.includes('grok-4')
  ) {
    return { weight: 9, tier: 'CRITICAL', isClassifier: false, codingOptimized };
  }

  if (
    lower.includes('70b') ||
    lower.includes('32b') ||
    lower.includes('27b') ||
    lower.includes('medium') ||
    lower.includes('devstral') ||
    lower.includes('2.5-flash')
  ) {
    return { weight: 7, tier: 'HIGH', isClassifier: false, codingOptimized };
  }

  return { weight: 5, tier: 'MEDIUM', isClassifier: false, codingOptimized };
}

const NON_CHAT_MODEL_RE =
  /(?:^|\/|-|_)(?:lyria|whisper|tts|imagen|veo|flux|sdxl|stable-diffusion|music|audio|rerank|moderation|embed(?:ding)?|aqa|robotics)(?:$|\/|-|_|:)/i;

function isNonChatMediaModel(model: DiscoveredModel): boolean {
  const idLower = model.id.toLowerCase();
  if (NON_CHAT_MODEL_RE.test(idLower)) return true;
  const raw = model.raw as { architecture?: { output_modalities?: unknown } } | undefined;
  if (Array.isArray(raw?.architecture?.output_modalities) && raw.architecture.output_modalities.length > 0) {
    const outputs = raw.architecture.output_modalities.map((m) => String(m).toLowerCase());
    if (!outputs.includes('text')) return true;
  }
  return false;
}

function extractDiscoveredCapabilities(
  item: DiscoveredModel,
): Partial<NonNullable<CatalogModelConfig['capabilities']>> | undefined {
  const raw = item.raw as
    | {
        supported_parameters?: unknown;
        architecture?: { input_modalities?: unknown };
      }
    | undefined;
  if (!raw || typeof raw !== 'object') return undefined;

  const caps: Partial<NonNullable<CatalogModelConfig['capabilities']>> = {};
  let hasAny = false;

  if (Array.isArray(raw.supported_parameters)) {
    const params = new Set(raw.supported_parameters.map((p) => String(p).toLowerCase()));
    caps.tools = params.has('tools') || params.has('tool_choice');
    caps.reasoning = params.has('reasoning') || params.has('include_reasoning');
    caps.structuredOutput = params.has('structured_outputs') || params.has('response_format');
    caps.jsonMode = params.has('response_format') || params.has('structured_outputs');
    hasAny = true;
  }

  if (Array.isArray(raw.architecture?.input_modalities)) {
    const inputs = new Set(raw.architecture!.input_modalities.map((m) => String(m).toLowerCase()));
    caps.vision = inputs.has('image');
    hasAny = true;
  }

  return hasAny ? caps : undefined;
}

/**
 * Listed by the provider but unusable on a free key, as tested on 2026-12-11: Gemini entries have a
 * free quota of 0 (or are closed to new users), NVIDIA entries are retired or always time out, and
 * OpenRouter entries are permanently rate-limited upstream.
 */
const NON_WORKING_MODELS = new Set([
  'google_gemini:gemini-2.5-flash',
  'google_gemini:gemini-pro-latest',
  'google_gemini:gemini-3.1-pro-preview',
  'google_gemini:gemini-3.1-pro-preview-customtools',
  'google_gemini:gemini-omni-flash-preview',
  'google_gemini:gemini-omni-1.1-flash',
  'google_gemini:gemini-omni-1.2-flash',
  'google_gemini:gemini-4-carbon',
  'google_gemini:gemini-4-neon',
  'nvidia_nim:deepseek-ai/deepseek-r1',
  'nvidia_nim:qwen/qwen2.5-coder-32b-instruct',
  'nvidia_nim:z-ai/glm-5.3-flash',
  'openrouter:google/gemma-4-26b-a4b-it:free',
  'openrouter:google/gemma-4-31b-it:free',
]);

export function isStrictlyFreeModel(provider: ProviderConfig, model: DiscoveredModel): boolean {
  const idLower = model.id.toLowerCase();

  if (NON_WORKING_MODELS.has(`${provider.id}:${idLower}`)) return false;

  if (provider.id === 'openrouter') {
    if (isNonChatMediaModel(model)) return false;
    if (idLower === 'openrouter/free' || idLower.endsWith(':free')) return true;
    const promptPrice = model.pricing?.prompt;
    const completionPrice = model.pricing?.completion;
    return (
      (promptPrice === '0' || promptPrice === 0) &&
      (completionPrice === '0' || completionPrice === 0)
    );
  }

  if (provider.id === 'bazaarlink') {
    if (isNonChatMediaModel(model)) return false;
    const curatedFreeIds = new Set([
      'deepseek/deepseek-flash-free',
      'qwen/qwen3.7-flash',
      'nvidia/nemotron-3.5-lightning-free',
      'reflection/beam-contributor',
      'stealth/glyph-cluster',
      'deepseek/deepseek-v4-flash-0731free',
    ]);
    if (curatedFreeIds.has(idLower)) {
      return true;
    }
    if (idLower === 'auto:free' || !idLower.includes('/')) {
      return false;
    }
    if (idLower.endsWith(':free') && curatedFreeIds.has(idLower.slice(0, -5))) {
      return false;
    }
    const promptPrice = model.pricing?.prompt;
    const completionPrice = model.pricing?.completion;
    return (
      (promptPrice === '0' || promptPrice === 0) &&
      (completionPrice === '0' || completionPrice === 0)
    );
  }

  if (provider.id === 'google_gemini') {
    // Only include free-tier Gemini / Gemma chat models, exclude image/media/embedding/tts/transcribe/404-retired
    if (
      idLower.includes('embedding') ||
      idLower.includes('imagen') ||
      idLower.includes('veo') ||
      idLower.includes('aqa') ||
      idLower.includes('tts') ||
      idLower.includes('robotics') ||
      idLower.includes('native-audio') ||
      idLower.includes('-image') ||
      idLower.includes('nano-banana') ||
      idLower.includes('transcribe') ||
      idLower.includes('computer-use') ||
      idLower === 'gemini-2.5-pro' ||
      idLower === 'gemini-2.5-flash-lite' ||
      idLower === 'gemini-4-argon' ||
      idLower === 'gemma-3-12b-it'
    ) {
      return false;
    }
    return idLower.includes('gemini') || idLower.includes('gemma');
  }

  if (provider.id === 'groq') {
    if (
      idLower.includes('whisper') ||
      idLower.includes('guard') ||
      idLower.includes('tts') ||
      idLower.includes('orpheus')
    ) {
      return false;
    }
    return true;
  }

  if (provider.id === 'nvidia_nim') {
    if (isNonChatMediaModel(model)) return false;
    if (
      idLower.includes('embedqa') ||
      idLower.includes('nemoretriever') ||
      idLower.includes('nemoguard') ||
      idLower.includes('safety-guard') ||
      idLower.includes('content-safety') ||
      idLower.includes('gliner') ||
      idLower.includes('-pii') ||
      idLower.includes('nvclip') ||
      idLower.includes('video-detector') ||
      idLower.includes('riva-translate') ||
      idLower.includes('pplx-decider') ||
      idLower.includes('ising-calibration') ||
      idLower === 'nvidia/llama-3.1-nemotron-70b-instruct' ||
      idLower === 'bigcode/starcoder2-15b' ||
      idLower === 'google/gemma-3-12b-it' ||
      idLower === 'google/gemma-3-4b-it' ||
      idLower === 'nvidia/cosmos-reason2-8b'
    ) {
      return false;
    }
    return true;
  }

  if (provider.id === 'zai_glm') {
    // Only permanent free flash variants on Z.AI (exclude paid glm-5.3-flash / code 1113 tiers)
    return /^glm-4(?:\.5)?-flash(?:x|-250414)?$/i.test(idLower);
  }

  // Kilo's other free models duplicate OpenRouter's pool; OVH's remaining models are metered.
  if (provider.id === 'kilo_gateway') return idLower === 'kilo-auto/free';
  if (provider.id === 'ovh_ai') return idLower === 'gpt-oss-120b';

  if (provider.id === 'huggingface_router') {
    if (
      idLower.includes('whisper') ||
      idLower.includes('tts') ||
      idLower.includes('flux') ||
      idLower.includes('stable-diffusion') ||
      idLower.includes('rerank')
    ) {
      return false;
    }
    return true;
  }

  if (provider.id === 'cloudflare_ai') {
    if (
      idLower.includes('whisper') ||
      idLower.includes('stable-diffusion') ||
      idLower.includes('flux') ||
      idLower.includes('melotts') ||
      idLower.includes('resnet') ||
      idLower.includes('detr')
    ) {
      return false;
    }
    return true;
  }

  if (
    provider.id === 'ollama_local' ||
    provider.id === 'lm_studio' ||
    provider.id === 'llama_cpp' ||
    provider.id === 'magnitude_local'
  ) {
    return !idLower.includes('whisper') && !idLower.includes('tts');
  }

  return true;
}

/**
 * Intersects/enriches discovered live API models with baseline catalog limits & user overrides.
 */
export function mergeDiscoveredModels(params: {
  provider: ProviderConfig;
  discovered: DiscoveredModel[];
  existingModels: CatalogModelConfig[];
  quarantinedKeys?: Set<string>;
}): CatalogModelConfig[] {
  const { provider, discovered, existingModels, quarantinedKeys } = params;
  const existingMap = new Map<string, CatalogModelConfig>();
  for (const m of existingModels) {
    if (m.providerId === provider.id) {
      existingMap.set(m.id, m);
    }
  }

  const merged: CatalogModelConfig[] = [];
  const seenIds = new Set<string>();

  for (const item of discovered) {
    if (!isStrictlyFreeModel(provider, item)) continue;
    if (quarantinedKeys?.has(`model:${provider.id}:${item.id}`)) continue;
    seenIds.add(item.id);
    const existing = existingMap.get(item.id);
    const discoveredCaps = extractDiscoveredCapabilities(item);
    const defaultContextWindow =
      provider.id === 'nvidia_nim' &&
      !/qwen2\.5-coder|gemma-3-4b/i.test(item.id)
        ? 131072
        : undefined;
    if (existing) {
      const upgradedCtx =
        provider.id === 'nvidia_nim' &&
        existing.contextWindow === 32768 &&
        defaultContextWindow
          ? defaultContextWindow
          : existing.contextWindow;
      merged.push(
        normalizeCatalogModelDefaults(
          {
            ...existing,
            displayName: existing.displayName || item.displayName || item.id,
            contextWindow: item.contextWindow ?? upgradedCtx,
            capabilities: discoveredCaps
              ? { ...(existing.capabilities || {}), ...discoveredCaps }
              : existing.capabilities,
            discoveredFromApi: true,
            isFreeVerified: true,
            deprecated: false,
          },
          provider.costTier ?? 'free_permanent',
        ),
      );
    } else {
      const inferred = inferModelWeightAndTier(item.id);
      merged.push(
        normalizeCatalogModelDefaults(
          {
            id: item.id,
            providerId: provider.id,
            displayName: item.displayName || item.id,
            weight: inferred.weight,
            tier: inferred.tier,
            isClassifier: inferred.isClassifier,
            enabled: true,
            codingOptimized: inferred.codingOptimized,
            contextWindow: item.contextWindow ?? defaultContextWindow,
            capabilities: discoveredCaps,
            limits: provider.sharedLimits
              ? { ...provider.sharedLimits }
              : provider.id === 'nvidia_nim'
                ? { rpm: 40, rpd: null, tpm: null, tpd: null }
                : { rpm: 30, rpd: 500, tpm: null, tpd: null },
            isFreeVerified: true,
            discoveredFromApi: true,
            deprecated: false,
          },
          provider.costTier ?? 'free_permanent',
        ),
      );
    }
  }

  // Keep manually-configured/valid models, removing models absent upstream or no longer matching free/chat rules
  for (const existing of existingMap.values()) {
    if (!seenIds.has(existing.id)) {
      const isVirtualRouter = provider.id === 'openrouter' && existing.id === 'openrouter/free';
      const removedFromUpstream =
        !isVirtualRouter && discovered.length > 0 && existing.discoveredFromApi === true;
      const excludedNonChat = !isStrictlyFreeModel(provider, { id: existing.id });
      if (removedFromUpstream || excludedNonChat || existing.deprecated) {
        continue;
      }
      merged.push(
        normalizeCatalogModelDefaults(
          {
            ...existing,
            discoveredFromApi: existing.discoveredFromApi ?? false,
            deprecated: false,
          },
          provider.costTier ?? 'free_permanent',
        ),
      );
    }
  }

  return merged;
}
