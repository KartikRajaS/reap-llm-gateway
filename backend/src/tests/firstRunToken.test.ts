import http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGatewayApp } from '../app';
import { RedisCacheyStore } from '../storage/cachey.redis';
import { getDefaultGatewaySettings } from '../config/freeTierCatalog';
import { ICacheyStore, ScopedAgentKey } from '../storage/cachey.interface';
import { MemoryCacheyStore } from './memoryStore';
import { generateScopedAgentToken } from '../storage/crypto';

const REDIS_URL = process.env.REDIS_TEST_URL;

function emptySettings() {
  return getDefaultGatewaySettings({
    gatewayApiKeys: [],
    redactSecretsInLogs: true,
    logRetentionMax: 5000,
    maxFailoverHops: 12,
  });
}

function entry(): ScopedAgentKey {
  const g = generateScopedAgentToken();
  return {
    id: g.id,
    label: 'first-run-admin',
    tokenHash: g.tokenHash,
    maskedPreview: g.maskedPreview,
    role: 'admin',
    dailyRequestLimit: null,
    dailyTokenLimit: null,
    requirePrivacy: false,
    enabled: true,
    createdAt: new Date().toISOString(),
  };
}

/** Shared contract for every ICacheyStore implementation (Constitution V). */
function storeContract(name: string, makeStore: () => Promise<{ store: ICacheyStore; cleanup: () => Promise<void> }>) {
  describe(`createFirstAdminKeyIfNone contract — ${name}`, () => {
    let store: ICacheyStore;
    let cleanup: () => Promise<void>;

    beforeEach(async () => {
      ({ store, cleanup } = await makeStore());
    });
    afterEach(async () => {
      await cleanup();
    });

    it('creates on an empty store', async () => {
      expect(await store.createFirstAdminKeyIfNone(entry())).toBe('created');
      expect((await store.getScopedAgentKeys()).length).toBe(1);
    });

    it('returns exists when a scoped key already exists, enabled or not', async () => {
      await store.saveScopedAgentKeys([{ ...entry(), enabled: false }]);
      expect(await store.createFirstAdminKeyIfNone(entry())).toBe('exists');
      expect((await store.getScopedAgentKeys()).length).toBe(1);
    });

    it('returns exists when a legacy gateway key is configured', async () => {
      const settings = emptySettings();
      settings.security.gatewayApiKeys = ['legacy-key'];
      await store.saveGatewaySettings(settings);
      expect(await store.createFirstAdminKeyIfNone(entry())).toBe('exists');
      expect((await store.getScopedAgentKeys()).length).toBe(0);
    });

    it('exactly one of two concurrent calls creates', async () => {
      const results = await Promise.all([
        store.createFirstAdminKeyIfNone(entry()),
        store.createFirstAdminKeyIfNone(entry()),
      ]);
      expect(results.filter((r) => r === 'created').length).toBe(1);
      expect(results.filter((r) => r === 'exists').length).toBe(1);
      expect((await store.getScopedAgentKeys()).length).toBe(1);
    });
  });
}

storeContract('MemoryCacheyStore', async () => ({ store: new MemoryCacheyStore(), cleanup: async () => {} }));

const describeRedis = REDIS_URL ? describe : describe.skip;
describeRedis('Redis store parity (requires REDIS_TEST_URL)', () => {
  storeContract('RedisCacheyStore', async () => {
    const store = new RedisCacheyStore(REDIS_URL as string);
    await store.disconnect().catch(() => {});
    const fresh = new RedisCacheyStore(REDIS_URL as string);
    // Reset the keys this contract touches so each case starts empty.
    const reset = async () => {
      await fresh.saveScopedAgentKeys([]);
      await fresh.saveGatewaySettings(emptySettings());
    };
    await reset();
    return { store: fresh, cleanup: reset };
  });
});

describe('POST /api/auth/first-run-token route (US5, contracts/auth-api.md)', () => {
  let server: http.Server | null = null;
  let baseUrl = '';
  let store: MemoryCacheyStore;
  const logged: string[] = [];

  async function boot(allowOpenAccess: boolean, remote?: string) {
    store = new MemoryCacheyStore();
    const container = createGatewayApp(store, {
      accessPolicy: {
        allowOpenAccess,
        trustedProxies: [],
        localPeerHosts: [],
        publishedBindAddr: '127.0.0.1',
        resolveClientAddress: remote ? () => remote : undefined,
      },
    });
    const originalLog = container.auditLogger.logSystem.bind(container.auditLogger);
    container.auditLogger.logSystem = (level, message, meta) => {
      logged.push(`${message} ${JSON.stringify(meta ?? {})}`);
      return originalLog(level, message, meta);
    };
    server = http.createServer(container.app);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
  }

  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
    logged.length = 0;
  });

  it('local open-access caller gets 201 with a 256-bit token, shown once, hash only stored', async () => {
    await boot(true);
    const res = await fetch(`${baseUrl}/api/auth/first-run-token`, { method: 'POST' });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as { rawToken: string; key: Record<string, unknown> };
    expect(body.rawToken).toMatch(/^reap_[A-Za-z0-9_-]{43}$/);
    expect(body.key.role).toBe('admin');
    expect(body.key.label).toBe('first-run-admin');
    expect(body.key).not.toHaveProperty('tokenHash');

    const stored = await store.getScopedAgentKeys();
    expect(stored[0].tokenHash).not.toContain(body.rawToken);

    const settings = await fetch(`${baseUrl}/api/settings`);
    expect(settings.status).toBe(401);
    expect(await (await fetch(`${baseUrl}/api/settings`, { headers: { Authorization: `Bearer ${body.rawToken}` } })).status).toBe(200);
    const again = await fetch(`${baseUrl}/api/auth/first-run-token`, { method: 'POST', headers: { Authorization: `Bearer ${body.rawToken}` } });
    expect(again.status).toBe(403);
    expect(((await again.json()) as { error: { code: string } }).error.code).toBe('first_run_requires_open_access');
  });

  it('the raw token never appears in settings output or audit logs', async () => {
    await boot(true);
    const res = await fetch(`${baseUrl}/api/auth/first-run-token`, { method: 'POST' });
    const { rawToken } = (await res.json()) as { rawToken: string };
    const settingsRes = await fetch(`${baseUrl}/api/settings`, { headers: { Authorization: `Bearer ${rawToken}` } });
    expect(await settingsRes.text()).not.toContain(rawToken);
    expect(logged.join('\n')).not.toContain(rawToken);
    expect(logged.join('\n')).toContain('First-run admin token created');
  });

  it('non-local caller gets 401 open_access_disabled', async () => {
    await boot(true, '192.168.1.20');
    const res = await fetch(`${baseUrl}/api/auth/first-run-token`, { method: 'POST' });
    expect(res.status).toBe(401);
  });

  it('store reporting exists returns 409 first_run_closed', async () => {
    await boot(true);
    store.createFirstAdminKeyIfNone = async () => 'exists';
    const res = await fetch(`${baseUrl}/api/auth/first-run-token`, { method: 'POST' });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('first_run_closed');
  });
});

