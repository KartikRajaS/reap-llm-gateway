import { describe, expect, it } from 'vitest';
import { getSeedModels, getSeedProviders, ProviderConfig } from '../config/freeTierCatalog';
import { hydrateOrSeedStore } from '../index';
import { isStrictlyFreeModel } from '../providers/provider.registry';
import { MemoryCacheyStore } from './memoryStore';

describe('retired providers and models', () => {
  it('drops removed built-in providers and their models on upgrade, keeping custom ones', async () => {
    const store = new MemoryCacheyStore();
    const base = getSeedProviders({})[0];
    await store.saveProviders([
      ...getSeedProviders({}),
      { ...base, id: 'sambanova', name: 'SambaNova Cloud' },
      { ...base, id: 'mine', name: 'Mine', custom: true } as ProviderConfig,
    ]);
    await store.saveModels([
      ...getSeedModels(),
      { ...getSeedModels()[0], id: 'gpt-oss-120b', providerId: 'sambanova' },
      { ...getSeedModels()[0], id: 'my-model', providerId: 'mine' },
    ]);

    await hydrateOrSeedStore(store);

    const providers = (await store.getProviders())!.map((p) => p.id);
    const models = (await store.getModels())!.map((m) => `${m.providerId}:${m.id}`);
    expect(providers).not.toContain('sambanova');
    expect(providers).toContain('mine');
    expect(models).not.toContain('sambanova:gpt-oss-120b');
    expect(models).toContain('mine:my-model');
  });

  it('keeps zero-quota and dead models out of discovery', () => {
    const byId = new Map(getSeedProviders({}).map((p) => [p.id, p]));
    expect(isStrictlyFreeModel(byId.get('google_gemini')!, { id: 'gemini-3.1-pro-preview' })).toBe(false);
    expect(isStrictlyFreeModel(byId.get('google_gemini')!, { id: 'gemini-3.5-flash-lite' })).toBe(true);
    expect(isStrictlyFreeModel(byId.get('kilo_gateway')!, { id: 'kilo-auto/free' })).toBe(true);
    expect(isStrictlyFreeModel(byId.get('ovh_ai')!, { id: 'whisper-large-v3' })).toBe(false);
  });
});
