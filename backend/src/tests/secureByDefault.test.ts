import http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGatewayApp, GatewayContainer } from '../app';
import { AccessPolicy } from '../middleware/clientAddress';
import { generateScopedAgentToken } from '../storage/crypto';
import { MemoryCacheyStore } from './memoryStore';

interface Running {
  baseUrl: string;
  close: () => Promise<void>;
}

async function start(container: GatewayContainer): Promise<Running> {
  const server = http.createServer(container.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const LOCAL_POLICY: AccessPolicy = {
  allowOpenAccess: true,
  trustedProxies: [],
  localPeerHosts: [],
  publishedBindAddr: '127.0.0.1',
};

const REMOTE = '192.168.1.20';

describe('Secure-by-default auth matrix (US2, FR-003/FR-004/FR-016)', () => {
  let store: MemoryCacheyStore;
  let running: Running | null = null;

  beforeEach(() => {
    store = new MemoryCacheyStore();
  });

  afterEach(async () => {
    if (running) await running.close();
    running = null;
  });

  async function boot(policy: Partial<AccessPolicy>, remoteAddr?: string): Promise<Running> {
    const container = createGatewayApp(store, {
      accessPolicy: {
        ...LOCAL_POLICY,
        ...policy,
        resolveClientAddress: remoteAddr ? () => remoteAddr : undefined,
      },
    });
    running = await start(container);
    return running;
  }

  it('no keys, no opt-in → 401 open_access_disabled', async () => {
    const r = await boot({ allowOpenAccess: false });
    const res = await fetch(`${r.baseUrl}/api/settings`);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('open_access_disabled');
  });

  it('no keys, opt-in, loopback caller → 200 with admin rights', async () => {
    const r = await boot({ allowOpenAccess: true });
    const res = await fetch(`${r.baseUrl}/api/settings`);
    expect(res.status).toBe(200);
  });

  it('no keys, opt-in, non-loopback caller → 401', async () => {
    const r = await boot({ allowOpenAccess: true }, REMOTE);
    const res = await fetch(`${r.baseUrl}/api/settings`);
    expect(res.status).toBe(401);
  });

  it('non-loopback caller sending a forged loopback X-Forwarded-For still gets 401', async () => {
    const r = await boot({ allowOpenAccess: true }, REMOTE);
    const res = await fetch(`${r.baseUrl}/api/settings`, { headers: { 'X-Forwarded-For': '127.0.0.1' } });
    expect(res.status).toBe(401);
  });

  it('a key exists → no token gets 401 missing_gateway_key, with opt-in on or off', async () => {
    const generated = generateScopedAgentToken();
    await store.saveScopedAgentKeys([
      {
        id: generated.id,
        label: 'ops',
        tokenHash: generated.tokenHash,
        maskedPreview: generated.maskedPreview,
        role: 'agent',
        dailyRequestLimit: null,
        dailyTokenLimit: null,
        requirePrivacy: false,
        enabled: true,
        createdAt: new Date().toISOString(),
      },
    ]);
    for (const allowOpenAccess of [true, false]) {
      const r = await boot({ allowOpenAccess });
      const res = await fetch(`${r.baseUrl}/api/settings`);
      expect(res.status).toBe(401);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('missing_gateway_key');
      await r.close();
      running = null;
    }
  });

  it('a disabled scoped key still counts as a key: no open access, status false (convergence T050)', async () => {
    const generated = generateScopedAgentToken();
    await store.saveScopedAgentKeys([
      {
        id: generated.id,
        label: 'disabled',
        tokenHash: generated.tokenHash,
        maskedPreview: generated.maskedPreview,
        role: 'admin',
        dailyRequestLimit: null,
        dailyTokenLimit: null,
        requirePrivacy: false,
        enabled: false,
        createdAt: new Date().toISOString(),
      },
    ]);
    const r = await boot({ allowOpenAccess: true });
    const res = await fetch(`${r.baseUrl}/api/settings`);
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('missing_gateway_key');
    const status = await fetch(`${r.baseUrl}/api/auth/status`);
    expect(await status.json()).toEqual({ openAccess: false, firstRunAvailable: false });
  });

  it('refused open-access requests are audited by code only, never with a token (convergence T051)', async () => {
    const container = createGatewayApp(store, {
      accessPolicy: { ...LOCAL_POLICY, allowOpenAccess: false },
    });
    const logged: string[] = [];
    const original = container.auditLogger.logSystem.bind(container.auditLogger);
    container.auditLogger.logSystem = (level, message, meta) => {
      logged.push(`${message} ${JSON.stringify(meta ?? {})}`);
      return original(level, message, meta);
    };
    running = await start(container);
    const res = await fetch(`${running.baseUrl}/api/settings`, { headers: { Authorization: 'Bearer reap_nope' } });
    expect(res.status).toBe(401);
    const line = logged.find((l) => l.startsWith('Gateway request refused'));
    expect(line).toBeDefined();
    expect(line).toContain('open_access_disabled');
    expect(line).not.toContain('reap_nope');
  });

  it('health and readiness stay public and expose no auth state', async () => {
    const r = await boot({ allowOpenAccess: false });
    for (const path of ['/health', '/healthz', '/readyz']) {
      const res = await fetch(`${r.baseUrl}${path}`);
      expect(res.status).not.toBe(401);
      const text = await res.text();
      expect(text).not.toMatch(/openAccess|authRequired|gatewayApiKeys|scoped/i);
    }
  });

  it('scoped admin key gets admin and agent roles and can call /v1/models', async () => {
    const generated = generateScopedAgentToken();
    await store.saveScopedAgentKeys([
      {
        id: generated.id,
        label: 'admin-key',
        tokenHash: generated.tokenHash,
        maskedPreview: generated.maskedPreview,
        role: 'admin',
        dailyRequestLimit: null,
        dailyTokenLimit: null,
        requirePrivacy: false,
        enabled: true,
        createdAt: new Date().toISOString(),
      },
    ]);
    const r = await boot({ allowOpenAccess: false });
    const headers = { Authorization: `Bearer ${generated.rawToken}` };
    const models = await fetch(`${r.baseUrl}/v1/models`, { headers });
    expect(models.status).not.toBe(401);
    expect(models.status).not.toBe(403);
    const settings = await fetch(`${r.baseUrl}/api/settings`, { headers });
    expect(settings.status).toBe(200);
  });

  it('scoped agent key cannot reach admin settings', async () => {
    const generated = generateScopedAgentToken();
    await store.saveScopedAgentKeys([
      {
        id: generated.id,
        label: 'agent-key',
        tokenHash: generated.tokenHash,
        maskedPreview: generated.maskedPreview,
        role: 'agent',
        dailyRequestLimit: null,
        dailyTokenLimit: null,
        requirePrivacy: false,
        enabled: true,
        createdAt: new Date().toISOString(),
      },
    ]);
    const r = await boot({ allowOpenAccess: false });
    const res = await fetch(`${r.baseUrl}/api/settings`, {
      headers: { Authorization: `Bearer ${generated.rawToken}` },
    });
    expect(res.status).toBe(403);
  });
});

describe('Auth status endpoint (US4, contracts/auth-api.md)', () => {
  it('local caller with opt-in and no keys sees openAccess true', async () => {
    const store = new MemoryCacheyStore();
    const container = createGatewayApp(store, { accessPolicy: { ...LOCAL_POLICY, allowOpenAccess: true } });
    const r = await start(container);
    try {
      const res = await fetch(`${r.baseUrl}/api/auth/status`);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({ openAccess: true, firstRunAvailable: true });
    } finally {
      await r.close();
    }
  });

  it('non-local caller sees both flags false and no other fields', async () => {
    const store = new MemoryCacheyStore();
    const container = createGatewayApp(store, {
      accessPolicy: { ...LOCAL_POLICY, allowOpenAccess: true, resolveClientAddress: () => REMOTE },
    });
    const r = await start(container);
    try {
      const res = await fetch(`${r.baseUrl}/api/auth/status`);
      expect(await res.json()).toEqual({ openAccess: false, firstRunAvailable: false });
    } finally {
      await r.close();
    }
  });

  it('keys exist → both flags false for a local caller', async () => {
    const store = new MemoryCacheyStore();
    const generated = generateScopedAgentToken();
    await store.saveScopedAgentKeys([
      {
        id: generated.id,
        label: 'k',
        tokenHash: generated.tokenHash,
        maskedPreview: generated.maskedPreview,
        role: 'agent',
        dailyRequestLimit: null,
        dailyTokenLimit: null,
        requirePrivacy: false,
        enabled: true,
        createdAt: new Date().toISOString(),
      },
    ]);
    const container = createGatewayApp(store, { accessPolicy: { ...LOCAL_POLICY, allowOpenAccess: true } });
    const r = await start(container);
    try {
      const res = await fetch(`${r.baseUrl}/api/auth/status`);
      expect(await res.json()).toEqual({ openAccess: false, firstRunAvailable: false });
    } finally {
      await r.close();
    }
  });
});
