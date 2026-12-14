import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env, localRuntimeApiKey } from '../config/env';
import { getSeedProviders, ProviderConfig } from '../config/freeTierCatalog';
import { AuditLoggerService } from '../core/auditLogger.service';
import { DiagnosticsService } from '../core/diagnostics.service';
import { hydrateOrSeedStore } from '../index';
import { OpenAICompatibleAdapter } from '../providers/openaiCompatible.adapter';
import { isStrictlyFreeModel } from '../providers/provider.registry';
import { MemoryCacheyStore } from './memoryStore';

const BASE_URL = 'http://127.0.0.1:10100/inference/v1';

function magnitude(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  const seed = getSeedProviders({ magnitudeEnabled: true, magnitudeBaseUrl: BASE_URL }).find(
    (p) => p.id === 'magnitude_local',
  )!;
  return { ...seed, ...overrides };
}

function okModels(ids: string[]) {
  return new Response(JSON.stringify({ object: 'list', data: ids.map((id) => ({ id, object: 'model' })) }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function authHeader(call: unknown[]): string | undefined {
  const init = call[1] as RequestInit | undefined;
  const headers = (init?.headers ?? {}) as Record<string, string>;
  return headers['Authorization'];
}

describe('magnitude_local provider', () => {
  const savedKey = env.magnitudeApiKey;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    env.magnitudeApiKey = savedKey;
    vi.unstubAllGlobals();
  });

  it('is seeded as a private local provider, disabled unless enabled', () => {
    const off = getSeedProviders({}).find((p) => p.id === 'magnitude_local')!;
    expect(off.enabled).toBe(false);
    expect(off.baseUrl).toBe('http://host.docker.internal:10100/inference/v1');

    const on = magnitude();
    expect(on).toMatchObject({
      enabled: true,
      baseUrl: BASE_URL,
      requiresApiKey: false,
      authMode: 'local',
      costTier: 'local',
      trainsOnPrompts: false,
    });
  });

  it('is added to an existing store on upgrade', async () => {
    const store = new MemoryCacheyStore();
    await store.saveProviders(getSeedProviders({}).filter((p) => p.id !== 'magnitude_local'));
    await hydrateOrSeedStore(store);
    expect((await store.getProviders())!.map((p) => p.id)).toContain('magnitude_local');
  });

  it('accepts discovered chat models but not speech models', () => {
    const p = magnitude();
    expect(isStrictlyFreeModel(p, { id: 'qwen3.8-flash-next' })).toBe(true);
    expect(isStrictlyFreeModel(p, { id: 'whisper-large' })).toBe(false);
  });

  it('only hands out a key for magnitude_local', () => {
    env.magnitudeApiKey = 'mag-network-key-0123456789';
    expect(localRuntimeApiKey('magnitude_local')).toBe('mag-network-key-0123456789');
    expect(localRuntimeApiKey('ollama_local')).toBe('');
  });

  it('sends the network key as a bearer token when it is set', async () => {
    env.magnitudeApiKey = 'mag-network-key-0123456789';
    fetchMock.mockResolvedValue(okModels(['qwen3.8-flash-next']));

    const models = await new OpenAICompatibleAdapter().listModels(magnitude(), '');

    expect(models.map((m) => m.id)).toEqual(['qwen3.8-flash-next']);
    expect(fetchMock.mock.calls[0][0]).toBe(`${BASE_URL}/models`);
    expect(authHeader(fetchMock.mock.calls[0])).toBe('Bearer mag-network-key-0123456789');
  });

  it('sends no Authorization header without a key', async () => {
    env.magnitudeApiKey = '';
    fetchMock.mockResolvedValue(okModels(['m']));
    await new OpenAICompatibleAdapter().listModels(magnitude(), '');
    expect(authHeader(fetchMock.mock.calls[0])).toBeUndefined();
  });

  it('never sends the Magnitude key to another local runtime', async () => {
    env.magnitudeApiKey = 'mag-network-key-0123456789';
    fetchMock.mockResolvedValue(okModels(['llama3']));
    const ollama = getSeedProviders({ ollamaEnabled: true, ollamaBaseUrl: 'http://127.0.0.1:11434/v1' }).find(
      (p) => p.id === 'ollama_local',
    )!;
    await new OpenAICompatibleAdapter().listModels(ollama, '');
    expect(authHeader(fetchMock.mock.calls[0])).toBeUndefined();
  });

  it('is found by local runtime discovery and imported', async () => {
    env.magnitudeApiKey = 'mag-network-key-0123456789';
    fetchMock.mockImplementation(async (url: string) =>
      url.startsWith('http://127.0.0.1:10100/') ? okModels(['qwen3.8-flash-next']) : new Response('', { status: 404 }),
    );
    const store = new MemoryCacheyStore();
    await store.saveProviders(getSeedProviders({}));
    const logger = { logSystem: vi.fn() } as unknown as AuditLoggerService;
    const diagnostics = new DiagnosticsService(store, logger);

    const found = (await diagnostics.discoverLocalRuntimes()).find((r) => r.providerId === 'magnitude_local')!;
    expect(found).toMatchObject({ reachable: true, baseUrl: BASE_URL, models: ['qwen3.8-flash-next'] });
    const probe = fetchMock.mock.calls.find((c) => String(c[0]).startsWith('http://127.0.0.1:10100/'))!;
    expect(authHeader(probe)).toBe('Bearer mag-network-key-0123456789');

    const { provider, importedCount } = await diagnostics.importLocalRuntime({
      providerId: 'magnitude_local',
      baseUrl: found.baseUrl,
      models: found.models,
    });
    expect(provider.enabled).toBe(true);
    expect(importedCount).toBe(1);
    expect((await store.getModels())!.some((m) => m.providerId === 'magnitude_local')).toBe(true);
  });

  it('explains a rejected key during discovery', async () => {
    env.magnitudeApiKey = '';
    fetchMock.mockImplementation(async (url: string) =>
      new Response('', { status: String(url).includes(':10100/') ? 401 : 404 }),
    );
    const store = new MemoryCacheyStore();
    await store.saveProviders(getSeedProviders({}));
    const logger = { logSystem: vi.fn() } as unknown as AuditLoggerService;

    const found = (await new DiagnosticsService(store, logger).discoverLocalRuntimes()).find(
      (r) => r.providerId === 'magnitude_local',
    )!;
    expect(found.reachable).toBe(false);
    expect(found.error).toContain('MAGNITUDE_API_KEY');
  });
});
