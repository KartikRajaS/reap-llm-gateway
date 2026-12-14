import {
  AuditLogEntry,
  AuditLogPage,
  CatalogModelConfig,
  ConformanceEvidence,
  ConformanceFeature,
  DashboardSummary,
  DoctorReport,
  GatewayAlert,
  GatewaySettings,
  LocalRuntimeDiscovery,
  ProviderConfig,
  QuotaSnapshot,
  ReplayResponse,
  RoutingCombo,
  SafeApiKey,
  ScopedAgentKey,
  SettingsPayload,
} from '../types';
import type { ModelOption } from '../types/chat';
import { toModelOptions, type ModelRow } from '../lib/chat/models';

const TOKEN_STORAGE_KEY = 'reap_gateway_token';

export interface AuthStatus {
  openAccess: boolean;
  firstRunAvailable: boolean;
}

export interface FirstRunTokenResponse {
  rawToken: string;
  key: { id: string; label: string; maskedPreview: string; role: 'admin' | 'agent' };
}

export function getStoredGatewayToken(): string {
  return localStorage.getItem(TOKEN_STORAGE_KEY) || '';
}

export function setStoredGatewayToken(token: string): void {
  if (token.trim()) {
    localStorage.setItem(TOKEN_STORAGE_KEY, token.trim());
  } else {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
  }
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
  ) {
    super(message);
  }
}

function parseErrorCode(rawText: string): string | undefined {
  try {
    const parsed = JSON.parse(rawText) as { error?: { code?: unknown } };
    return typeof parsed.error?.code === 'string' ? parsed.error.code : undefined;
  } catch {
    return undefined;
  }
}

function parseErrorMessage(rawText: string, fallback: string): string {
  if (!rawText) return fallback;
  try {
    const parsed = JSON.parse(rawText) as { error?: string | { message?: string }; message?: string };
    if (typeof parsed.error === 'string' && parsed.error) return parsed.error;
    if (parsed.error && typeof parsed.error === 'object' && parsed.error.message) {
      return parsed.error.message;
    }
    if (typeof parsed.message === 'string' && parsed.message) return parsed.message;
  } catch {
    // non-JSON error body; return raw text below
  }
  return rawText;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getStoredGatewayToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((init?.headers as Record<string, string>) || {}),
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const res = await fetch(path, { ...init, headers });
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText);
    const msg = parseErrorMessage(text, `HTTP ${res.status}`);
    throw new ApiError(res.status, msg || `HTTP ${res.status}`, parseErrorCode(text));
  }
  const bodyText = await res.text();
  try {
    return JSON.parse(bodyText) as T;
  } catch {
    throw new ApiError(res.status, `Invalid JSON response from ${path}`);
  }
}

/** Free-verified models for the Chat selector, preceded by the automatic option (contracts C3). */
export async function listChatModels(): Promise<ModelOption[]> {
  const body = await request<{ data: ModelRow[] }>('/v1/models?ready=true');
  return toModelOptions(body.data ?? []);
}

export const api = {
  getAuthStatus: () => request<AuthStatus>('/api/auth/status'),
  createFirstRunToken: () => request<FirstRunTokenResponse>('/api/auth/first-run-token', { method: 'POST' }),
  getSummary: () => request<DashboardSummary>('/api/dashboard/summary'),
  getQuotas: () =>
    request<{ quotas: QuotaSnapshot[]; quarantines: unknown[] }>('/api/dashboard/quotas'),
  getAlerts: () => request<{ alerts: GatewayAlert[] }>('/api/dashboard/alerts'),
  getLogs: (params: Record<string, string | number | undefined>) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== '') qs.set(k, String(v));
    }
    return request<AuditLogPage>(`/api/dashboard/logs?${qs.toString()}`);
  },
  getLogById: (id: string) =>
    request<{ entry: AuditLogEntry }>(`/api/dashboard/logs/${encodeURIComponent(id)}`),
  triggerSync: () =>
    request<{ syncedAt: string; totalModels: number; syncedProviders: string[] }>(
      '/api/dashboard/sync',
      { method: 'POST' },
    ),

  getSettings: () => request<SettingsPayload>('/api/settings'),
  updateProvider: (providerId: string, body: Partial<ProviderConfig>) =>
    request<{ provider: ProviderConfig }>(
      `/api/settings/providers/${encodeURIComponent(providerId)}`,
      {
        method: 'PUT',
        body: JSON.stringify(body),
      },
    ),
  createKey: (body: {
    providerId: string;
    alias: string;
    apiKey: string;
    accountTier?: 'free_no_credit' | 'free_with_credit';
    rpdLimitOverride?: number | null;
  }) =>
    request<{ key: SafeApiKey }>('/api/settings/keys', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateKey: (
    keyId: string,
    body: {
      alias?: string;
      apiKey?: string;
      accountTier?: 'free_no_credit' | 'free_with_credit';
      rpdLimitOverride?: number | null;
    },
  ) =>
    request<{ key: SafeApiKey }>(`/api/settings/keys/${encodeURIComponent(keyId)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  deleteKey: (keyId: string) =>
    request<{ deleted: boolean }>(`/api/settings/keys/${encodeURIComponent(keyId)}`, {
      method: 'DELETE',
    }),
  validateKey: (keyId: string) =>
    request<{ key: SafeApiKey }>(`/api/settings/keys/${encodeURIComponent(keyId)}/validate`, {
      method: 'POST',
    }),
  ignoreKey: (keyId: string, durationMinutes?: number) =>
    request<{ key: SafeApiKey }>(`/api/settings/keys/${encodeURIComponent(keyId)}/ignore`, {
      method: 'POST',
      body: JSON.stringify(durationMinutes ? { durationMinutes } : {}),
    }),
  unignoreKey: (keyId: string) =>
    request<{ key: SafeApiKey }>(`/api/settings/keys/${encodeURIComponent(keyId)}/unignore`, {
      method: 'POST',
    }),
  updateModel: (
    providerId: string,
    modelId: string,
    body: Partial<CatalogModelConfig>,
  ) =>
    request<{ model: CatalogModelConfig }>(
      `/api/settings/models/${encodeURIComponent(providerId)}/${encodeURIComponent(modelId)}`,
      {
        method: 'PUT',
        body: JSON.stringify(body),
      },
    ),
  updateAnalyzer: (body: {
    hybridClassifierEnabled?: boolean;
    classifierTimeoutMs?: number;
    maxPreviewChars?: number;
    preferredClassifierModels?: string[];
    maxFailoverHops?: number;
    upstreamTimeoutMs?: number;
    allowTierSpill?: boolean;
    maxAttemptsPerProvider?: number;
    maxRetiredSkips?: number;
    waitOnCooldown?: boolean;
    maxCooldownWaitMs?: number;
    firstTokenTimeoutMs?: number;
    hedgingEnabled?: boolean;
    hedgeMaxBytes?: number;
    maxGlobalConcurrency?: number;
    maxConcurrentPerKey?: number;
    admissionQueueWaitMs?: number;
    stickySessionTtlSec?: number;
    freeOnlyGuard?: boolean;
    keylessOptIn?: boolean;
    contextSaver?: Partial<GatewaySettings['contextSaver']>;
    responseCache?: Partial<GatewaySettings['responseCache']>;
  }) =>
    request<{ settings: GatewaySettings }>('/api/settings/analyzer', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  updateSecurity: (body: {
    gatewayApiKeys?: string[];
    redactSecretsInLogs?: boolean;
    logRetentionMax?: number;
    auditBodyMode?: GatewaySettings['security']['auditBodyMode'];
    webhookUrl?: string | null;
  }) =>
    request<{ settings: GatewaySettings }>('/api/settings/security', {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  getChains: () => request<{ combos: RoutingCombo[] }>('/api/settings/chains'),
  saveChains: (combos: RoutingCombo[]) =>
    request<{ combos: RoutingCombo[] }>('/api/settings/chains', {
      method: 'PUT',
      body: JSON.stringify({ combos }),
    }),
  deleteChain: (name: string) =>
    request<{ deleted: boolean; name: string }>(`/api/settings/chains/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    }),
  createCustomProvider: (body: {
    id: string;
    name: string;
    baseUrl: string;
    authMode?: 'api_key' | 'keyless' | 'local';
    costTier?: 'free_permanent' | 'free_keyless' | 'trial_credit' | 'local' | 'paid';
    trainsOnPrompts?: boolean | 'unknown';
    strictSchema?: boolean;
    defaultModelId?: string;
  }) =>
    request<{ provider: ProviderConfig }>('/api/settings/providers', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deleteCustomProvider: (providerId: string) =>
    request<{ deleted: boolean; providerId: string }>(
      `/api/settings/providers/${encodeURIComponent(providerId)}`,
      { method: 'DELETE' },
    ),
  getDoctorReport: () => request<DoctorReport>('/api/diagnostics/doctor'),
  runConformance: (body?: {
    providerId?: string;
    modelId?: string;
    probes?: ConformanceFeature[];
  }) =>
    request<{ ranAt: string; targetsProbed: number; results: ConformanceEvidence[] }>(
      '/api/diagnostics/conformance/run',
      {
        method: 'POST',
        body: JSON.stringify(body ?? {}),
      },
    ),
  discoverLocalRuntimes: () =>
    request<{ runtimes: LocalRuntimeDiscovery[] }>('/api/diagnostics/local/discover'),
  importLocalRuntime: (body: {
    providerId: 'ollama_local' | 'lm_studio' | 'llama_cpp' | 'magnitude_local';
    baseUrl: string;
    models: string[];
  }) =>
    request<{ provider: ProviderConfig; importedCount: number }>(
      '/api/diagnostics/local/import',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  getAgentKeys: () =>
    request<{ keys: Array<Omit<ScopedAgentKey, 'tokenHash'>> }>('/api/settings/agent-keys'),
  createAgentKey: (body: {
    label: string;
    role: 'agent' | 'admin';
    dailyRequestLimit: number | null;
    dailyTokenLimit: number | null;
    requirePrivacy: boolean;
  }) =>
    request<{ rawToken: string; key: Omit<ScopedAgentKey, 'tokenHash'> }>(
      '/api/settings/agent-keys',
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    ),
  deleteAgentKey: (keyId: string) =>
    request<{ deleted: boolean; keyId: string }>(
      `/api/settings/agent-keys/${encodeURIComponent(keyId)}`,
      { method: 'DELETE' },
    ),
  getBackup: () =>
    request<{
      version: number;
      exportedAt: string;
      providers: ProviderConfig[];
      models: CatalogModelConfig[];
      combos: RoutingCombo[];
      settings: GatewaySettings | null;
    }>('/api/settings/backup'),
  restoreBackup: (payload: Record<string, unknown>) =>
    request<{
      restored: boolean;
      providersCount: number;
      modelsCount: number;
      combosCount: number;
    }>('/api/settings/restore', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  replayLog: (id: string, body?: { model?: string }) =>
    request<ReplayResponse>(`/api/dashboard/logs/${encodeURIComponent(id)}/replay`, {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),

  /**
   * Subscribe to Dashboard SSE events using Authorization header (never ?token= query strings).
   * Automatically reconnects with bounded exponential backoff, stopping on 401/403 or abort.
   */
  subscribeDashboardEvents: (
    onEvent: (eventType: string) => void,
    onError?: (err: ApiError) => void,
  ): (() => void) => {
    const controller = new AbortController();
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;

    const sleepWithAbort = (ms: number): Promise<void> =>
      new Promise((resolve) => {
        if (controller.signal.aborted) {
          resolve();
          return;
        }
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          controller.signal.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        controller.signal.addEventListener('abort', onAbort, { once: true });
      });

    (async () => {
      let attempt = 0;
      while (!controller.signal.aborted) {
        const token = getStoredGatewayToken();
        const headers: Record<string, string> = {};
        if (token) {
          headers['Authorization'] = `Bearer ${token}`;
        }

        try {
          const res = await fetch('/api/dashboard/stream', {
            method: 'GET',
            headers,
            signal: controller.signal,
          });

          if (!res.ok) {
            const text = await res.text().catch(() => res.statusText);
            const err = new ApiError(res.status, parseErrorMessage(text, `HTTP ${res.status}`));
            onError?.(err);
            if (res.status === 401 || res.status === 403) {
              return;
            }
          } else if (!res.body) {
            onError?.(new ApiError(502, 'Dashboard event stream returned an empty response body'));
          } else {
            attempt = 0;
            const reader = res.body.getReader();
            activeReader = reader;
            const decoder = new TextDecoder();
            let buffer = '';
            try {
              while (!controller.signal.aborted) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const frames = buffer.split(/\r?\n\r?\n/);
                buffer = frames.pop() || '';
                for (const frame of frames) {
                  const eventLine = frame
                    .split(/\r?\n/)
                    .find((l) => l.startsWith('event:'))
                    ?.slice(6)
                    .trim();
                  if (eventLine && eventLine !== 'connected') {
                    onEvent(eventLine);
                  }
                }
              }
            } finally {
              activeReader = null;
              await reader.cancel().catch(() => undefined);
            }
          }
        } catch (err) {
          if (controller.signal.aborted) return;
          const apiErr =
            err instanceof ApiError
              ? err
              : new ApiError(0, err instanceof Error ? err.message : 'Dashboard SSE connection lost');
          onError?.(apiErr);
        }

        if (controller.signal.aborted) return;
        const delayMs = Math.min(30_000, 1000 * Math.pow(2, attempt));
        attempt = Math.min(attempt + 1, 5);
        await sleepWithAbort(delayMs);
      }
    })();

    return () => {
      controller.abort();
      void activeReader?.cancel().catch(() => undefined);
    };
  },
};
