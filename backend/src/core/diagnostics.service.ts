import {
  KeyStatus,
  normalizeCatalogModelDefaults,
  ProviderConfig,
  ProviderId,
} from '../config/freeTierCatalog';
import { validateSafeUpstreamUrl } from '../middleware/security.middleware';
import { ICacheyStore } from '../storage/cachey.interface';
import { AuditLoggerService } from './auditLogger.service';
import { getKeyRotationAge } from './validator.service';
import { localRuntimeApiKey } from '../config/env';

export interface DoctorCheckItem {
  providerId: ProviderId;
  providerName: string;
  status: 'READY' | 'DEGRADED' | 'DISABLED' | 'ACTION_REQUIRED';
  summary: string;
  remediation?: string;
  evidenceUrl?: string;
  keyWarnings: Array<{
    keyId: string;
    alias: string;
    status: KeyStatus;
    ageDays: number;
    rotationRecommended: boolean;
    lastError?: string | null;
  }>;
}

export interface DoctorReport {
  generatedAt: string;
  redisHealthy: boolean;
  readyRoutes: number;
  freeOnlyGuard: boolean;
  keylessOptIn: boolean;
  checks: DoctorCheckItem[];
}

export interface LocalRuntimeDiscovery {
  providerId: 'ollama_local' | 'lm_studio' | 'llama_cpp' | 'magnitude_local';
  name: string;
  baseUrl: string;
  reachable: boolean;
  models: string[];
  error?: string;
}

const LOCAL_RUNTIME_CANDIDATES: Array<{
  providerId: 'ollama_local' | 'lm_studio' | 'llama_cpp' | 'magnitude_local';
  name: string;
  urls: string[];
}> = [
  {
    providerId: 'ollama_local',
    name: 'Ollama (Local)',
    urls: ['http://127.0.0.1:11434/v1', 'http://host.docker.internal:11434/v1'],
  },
  {
    providerId: 'lm_studio',
    name: 'LM Studio (Local)',
    urls: ['http://127.0.0.1:1234/v1', 'http://host.docker.internal:1234/v1'],
  },
  {
    providerId: 'llama_cpp',
    name: 'llama.cpp Server (Local)',
    urls: ['http://127.0.0.1:8080/v1', 'http://host.docker.internal:8080/v1'],
  },
  {
    providerId: 'magnitude_local',
    name: 'Magnitude (Local)',
    urls: [
      'http://127.0.0.1:10100/inference/v1',
      'http://host.docker.internal:10100/inference/v1',
    ],
  },
];

const ALLOWED_LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', 'host.docker.internal']);

export class DiagnosticsService {
  constructor(
    private store: ICacheyStore,
    private auditLogger: AuditLoggerService,
  ) {}

  async generateDoctorReport(): Promise<DoctorReport> {
    const [redisHealthy, providers, keys, models, settings, healthStates] = await Promise.all([
      this.store.ping(),
      this.store.getProviders(),
      this.store.getApiKeys(),
      this.store.getModels(),
      this.store.getGatewaySettings(),
      this.store.getAllRouteHealth(),
    ]);

    const keylessOptIn = settings?.routing.keylessOptIn ?? false;
    const freeOnlyGuard = settings?.routing.freeOnlyGuard ?? true;
    const openCircuits = new Map<string, number>();
    const nowMs = Date.now();
    for (const h of healthStates) {
      if (h.state === 'OPEN' && h.expiresAtEpochMs > nowMs) {
        const parts = h.key.split(':');
        const providerId =
          parts[0] === 'model' || parts[0] === 'key' || parts[0] === 'keymodel'
            ? parts[1]
            : parts[0];
        if (providerId) {
          openCircuits.set(providerId, (openCircuits.get(providerId) || 0) + 1);
        }
      }
    }

    const readyProviderIds = new Set<string>();
    const checks: DoctorCheckItem[] = [];

    for (const provider of providers || []) {
      const providerKeys = keys.filter((k) => k.providerId === provider.id);
      const keyWarnings = providerKeys.map((k) => {
        const { ageDays, rotationRecommended } = getKeyRotationAge(k);
        return {
          keyId: k.id,
          alias: k.alias,
          status: k.status,
          ageDays,
          rotationRecommended,
          lastError: k.lastError ?? null,
        };
      });

      const activeKeys = providerKeys.filter((k) => !k.ignored && k.status === 'ACTIVE');
      const exhaustedKeys = providerKeys.filter((k) => k.status === 'QUOTA_EXHAUSTED');
      const invalidKeys = providerKeys.filter((k) => k.status === 'INVALID');
      const staleRotationKeys = keyWarnings.filter((w) => w.rotationRecommended);
      const openCircuitCount = openCircuits.get(provider.id) || 0;

      const item = this.buildProviderCheck({
        provider,
        keyWarnings,
        activeCount: activeKeys.length,
        exhaustedCount: exhaustedKeys.length,
        invalidCount: invalidKeys.length,
        staleRotationCount: staleRotationKeys.length,
        openCircuitCount,
        keylessOptIn,
      });

      if (item.status === 'READY' || item.status === 'DEGRADED') {
        readyProviderIds.add(provider.id);
      }
      checks.push(item);
    }

    const readyRoutes = (models || []).filter(
      (m) => m.enabled && !m.deprecated && readyProviderIds.has(m.providerId),
    ).length;

    return {
      generatedAt: new Date().toISOString(),
      redisHealthy,
      readyRoutes,
      freeOnlyGuard,
      keylessOptIn,
      checks,
    };
  }

  private buildProviderCheck(params: {
    provider: ProviderConfig;
    keyWarnings: DoctorCheckItem['keyWarnings'];
    activeCount: number;
    exhaustedCount: number;
    invalidCount: number;
    staleRotationCount: number;
    openCircuitCount: number;
    keylessOptIn: boolean;
  }): DoctorCheckItem {
    const {
      provider,
      keyWarnings,
      activeCount,
      exhaustedCount,
      invalidCount,
      staleRotationCount,
      openCircuitCount,
      keylessOptIn,
    } = params;

    if (
      provider.id === 'cloudflare_ai' &&
      (!provider.accountId || provider.baseUrl.includes('{accountId}'))
    ) {
      return {
        providerId: provider.id,
        providerName: provider.name,
        status: 'ACTION_REQUIRED',
        summary: 'Cloudflare Workers AI is missing CLOUDFLARE_ACCOUNT_ID.',
        remediation:
          'Set your Cloudflare Account ID in Provider Settings and add a Workers AI API token.',
        evidenceUrl: provider.evidenceUrl,
        keyWarnings,
      };
    }

    if (provider.deprecated) {
      return {
        providerId: provider.id,
        providerName: provider.name,
        status: provider.enabled ? 'DEGRADED' : 'DISABLED',
        summary: provider.enabled
          ? 'Provider free tier is deprecated upstream; consider disabling to prevent failed failover hops.'
          : 'Deprecated provider disabled by default.',
        remediation: provider.enabled
          ? 'Disable deprecated provider or switch traffic to Groq, Gemini, NVIDIA NIM, or OpenRouter.'
          : undefined,
        evidenceUrl: provider.evidenceUrl,
        keyWarnings,
      };
    }

    if (!provider.enabled) {
      return {
        providerId: provider.id,
        providerName: provider.name,
        status: 'DISABLED',
        summary:
          provider.authMode === 'keyless'
            ? 'Opt-in keyless provider is disabled by default.'
            : provider.costTier === 'trial_credit'
              ? 'Trial-credit provider disabled by default until opted in.'
              : 'Provider is currently disabled.',
        evidenceUrl: provider.evidenceUrl,
        keyWarnings,
      };
    }

    if (!provider.requiresApiKey) {
      if (provider.authMode === 'keyless' && !keylessOptIn) {
        return {
          providerId: provider.id,
          providerName: provider.name,
          status: 'DISABLED',
          summary: 'Keyless provider requires keylessOptIn=true in Routing Settings.',
          remediation: 'Enable Opt-In Keyless Providers in Routing Settings if desired.',
          evidenceUrl: provider.evidenceUrl,
          keyWarnings,
        };
      }
      return {
        providerId: provider.id,
        providerName: provider.name,
        status: openCircuitCount > 0 ? 'DEGRADED' : 'READY',
        summary:
          openCircuitCount > 0
            ? `${provider.authMode === 'local' ? 'Local' : 'Keyless'} runtime has ${openCircuitCount} open circuit(s).`
            : `${provider.authMode === 'local' ? 'Local' : 'Keyless'} endpoint active.`,
        evidenceUrl: provider.evidenceUrl,
        keyWarnings,
      };
    }

    if (activeCount === 0) {
      const reasons: string[] = [];
      let remediation = `Add at least one valid API key for ${provider.name}.`;
      if (exhaustedCount > 0) {
        reasons.push(`${exhaustedCount} key(s) marked QUOTA_EXHAUSTED`);
        remediation =
          'Wait for upstream quota reset, add a backup key, or rotate depleted keys.';
      }
      if (invalidCount > 0) {
        reasons.push(`${invalidCount} key(s) marked INVALID`);
        remediation = 'Replace or re-validate invalid keys in Provider Keys.';
      }
      return {
        providerId: provider.id,
        providerName: provider.name,
        status: 'ACTION_REQUIRED',
        summary:
          reasons.length > 0
            ? `No usable keys remaining (${reasons.join(', ')}).`
            : 'Enabled provider has no active API keys.',
        remediation,
        evidenceUrl: provider.evidenceUrl,
        keyWarnings,
      };
    }

    const warnings: string[] = [];
    if (exhaustedCount > 0) warnings.push(`${exhaustedCount} exhausted`);
    if (invalidCount > 0) warnings.push(`${invalidCount} invalid`);
    if (staleRotationCount > 0) warnings.push(`${staleRotationCount} key(s) >= 90 days old`);
    if (openCircuitCount > 0) warnings.push(`${openCircuitCount} circuit(s) OPEN`);

    if (warnings.length > 0) {
      return {
        providerId: provider.id,
        providerName: provider.name,
        status: 'DEGRADED',
        summary: `${activeCount} active key(s); notices: ${warnings.join(', ')}.`,
        remediation:
          staleRotationCount > 0
            ? 'Consider rotating API keys older than 90 days for security hygiene.'
            : 'Inspect degraded keys or wait for open circuits to enter HALF_OPEN recovery.',
        evidenceUrl: provider.evidenceUrl,
        keyWarnings,
      };
    }

    return {
      providerId: provider.id,
      providerName: provider.name,
      status: 'READY',
      summary: `${activeCount} active key(s) healthy and ready.`,
      evidenceUrl: provider.evidenceUrl,
      keyWarnings,
    };
  }

  async discoverLocalRuntimes(): Promise<LocalRuntimeDiscovery[]> {
    const providers = (await this.store.getProviders()) || [];
    const results: LocalRuntimeDiscovery[] = [];

    for (const candidate of LOCAL_RUNTIME_CANDIDATES) {
      const configuredProvider = providers.find((p) => p.id === candidate.providerId);
      const urlsToProbe = [...candidate.urls];
      if (configuredProvider?.baseUrl && !urlsToProbe.includes(configuredProvider.baseUrl)) {
        try {
          const parsed = validateSafeUpstreamUrl(configuredProvider.baseUrl, {
            allowLoopbackHttp: true,
            label: `${candidate.name} URL`,
          });
          if (ALLOWED_LOCAL_HOSTS.has(parsed.hostname.toLowerCase())) {
            urlsToProbe.unshift(configuredProvider.baseUrl);
          }
        } catch {
          // ignore non-loopback custom base URL during local probe
        }
      }

      let found: LocalRuntimeDiscovery | null = null;
      let lastError: string | undefined;

      for (const baseUrl of urlsToProbe) {
        try {
          const parsed = validateSafeUpstreamUrl(baseUrl, {
            allowLoopbackHttp: true,
            label: candidate.name,
          });
          if (!ALLOWED_LOCAL_HOSTS.has(parsed.hostname.toLowerCase())) continue;

          const modelsUrl = `${baseUrl.replace(/\/$/, '')}/models`;
          const localKey = localRuntimeApiKey(candidate.providerId);
          const res = await fetch(modelsUrl, {
            method: 'GET',
            headers: localKey ? { Authorization: `Bearer ${localKey}` } : undefined,
            signal: AbortSignal.timeout(1500),
          });
          if (res.status === 401 || res.status === 403) {
            lastError =
              candidate.providerId === 'magnitude_local'
                ? `HTTP ${res.status}: set MAGNITUDE_API_KEY to Magnitude's network key`
                : `HTTP ${res.status}`;
            continue;
          }
          if (!res.ok) {
            lastError = `HTTP ${res.status}`;
            continue;
          }
          const json = (await res.json()) as {
            data?: Array<{ id?: string }>;
            models?: Array<{ id?: string; name?: string }>;
          };
          const models = Array.isArray(json.data)
            ? json.data.map((m) => m.id).filter((id): id is string => Boolean(id))
            : Array.isArray(json.models)
              ? json.models
                  .map((m) => m.id || m.name)
                  .filter((id): id is string => Boolean(id))
              : [];

          found = {
            providerId: candidate.providerId,
            name: candidate.name,
            baseUrl,
            reachable: true,
            models,
          };
          break;
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
        }
      }

      results.push(
        found ?? {
          providerId: candidate.providerId,
          name: candidate.name,
          baseUrl: urlsToProbe[0],
          reachable: false,
          models: [],
          error: lastError || 'Connection refused',
        },
      );
    }

    this.auditLogger.logSystem('info', 'Local runtime discovery completed', {
      reachable: results.filter((r) => r.reachable).map((r) => r.providerId),
    });

    return results;
  }

  async importLocalRuntime(params: {
    providerId: 'ollama_local' | 'lm_studio' | 'llama_cpp' | 'magnitude_local';
    baseUrl: string;
    models: string[];
  }): Promise<{ provider: ProviderConfig; importedCount: number }> {
    const parsed = validateSafeUpstreamUrl(params.baseUrl, {
      allowLoopbackHttp: true,
      label: 'Local runtime URL',
    });
    if (!ALLOWED_LOCAL_HOSTS.has(parsed.hostname.toLowerCase())) {
      throw new Error('Local runtime URL must use a literal loopback hostname');
    }

    const [providers, existingModels] = await Promise.all([
      this.store.getProviders(),
      this.store.getModels(),
    ]);
    const list = providers || [];
    const idx = list.findIndex((p) => p.id === params.providerId);
    if (idx === -1) {
      throw new Error(`Unknown local runtime provider: ${params.providerId}`);
    }

    const updatedProvider: ProviderConfig = {
      ...list[idx],
      baseUrl: params.baseUrl.replace(/\/+$/, ''),
      enabled: true,
    };
    list[idx] = updatedProvider;
    await this.store.saveProviders(list);

    const modelList = [...(existingModels || [])];
    const existingSet = new Set(
      modelList.filter((m) => m.providerId === params.providerId).map((m) => m.id),
    );
    let importedCount = 0;

    for (const modelId of params.models) {
      const cleanId = modelId.trim();
      if (!cleanId || existingSet.has(cleanId)) continue;
      existingSet.add(cleanId);
      const isEmbed = /embed|bge|minilm/i.test(cleanId);
      const isCoding = /coder|code|qwen|deepseek|starcoder/i.test(cleanId);
      modelList.push(
        normalizeCatalogModelDefaults(
          {
            id: cleanId,
            providerId: params.providerId,
            displayName: `${updatedProvider.name}: ${cleanId}`,
            weight: isCoding ? 6 : 5,
            tier: isCoding ? 'HIGH' : 'MEDIUM',
            isClassifier: !isEmbed,
            enabled: true,
            codingOptimized: isCoding,
            contextWindow: 32768,
            limits: { rpm: null, rpd: null, tpm: null, tpd: null },
            isFreeVerified: true,
            discoveredFromApi: true,
          },
          'local',
        ),
      );
      importedCount += 1;
    }

    await this.store.saveModels(modelList);
    this.auditLogger.logSystem('info', 'Imported local runtime models', {
      providerId: params.providerId,
      baseUrl: updatedProvider.baseUrl,
      importedCount,
    });
    return { provider: updatedProvider, importedCount };
  }
}
