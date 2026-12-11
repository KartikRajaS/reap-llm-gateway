import { openAccessApp } from './helpers/openAccessApp';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGatewayApp } from '../app';
import {
  getDefaultGatewaySettings,
  getSeedModels,
  getSeedProviders,
} from '../config/freeTierCatalog';
import { RedisCacheyStore } from '../storage/cachey.redis';
import {
  constantTimeVerifyToken,
  encryptSecret,
  generateScopedAgentToken,
  hashTokenWithPepper,
  maskApiKey,
} from '../storage/crypto';
import { MemoryCacheyStore } from './memoryStore';

async function startTestServer(app: ReturnType<typeof createGatewayApp>['app']) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('Security Controls, RBAC, SSRF, Pinning, Audit Privacy & Zero-KEYS Redis (US6)', () => {
  let store: MemoryCacheyStore;
  const origFetch = globalThis.fetch;

  beforeEach(async () => {
    store = new MemoryCacheyStore();
    const providers = getSeedProviders({});
    for (const p of providers) {
      p.enabled = ['google_gemini', 'groq'].includes(p.id);
    }
    await store.saveProviders(providers);
    await store.saveModels(getSeedModels());

    const settings = getDefaultGatewaySettings({
      gatewayApiKeys: ['reap-admin-master-secret'],
      redactSecretsInLogs: true,
      logRetentionMax: 500,
      maxFailoverHops: 4,
    });
    await store.saveGatewaySettings(settings);
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it('verifies tokens constant-time with server pepper and rejects wrong length or mismatched tokens', () => {
    const generated = generateScopedAgentToken();
    expect(generated.rawToken.startsWith('reap_')).toBe(true);
    expect(generated.tokenHash).toBe(hashTokenWithPepper(generated.rawToken));
    expect(
      constantTimeVerifyToken(generated.rawToken, generated.tokenHash, { isHashed: true }),
    ).toBe(true);
    expect(
      constantTimeVerifyToken('reap_wrong_token', generated.tokenHash, { isHashed: true }),
    ).toBe(false);
    expect(
      constantTimeVerifyToken('short', 'reap-admin-master-secret', { isHashed: false }),
    ).toBe(false);
    expect(
      constantTimeVerifyToken('reap-admin-master-secret', 'reap-admin-master-secret', {
        isHashed: false,
      }),
    ).toBe(true);
  });

  it('rejects disallowed CORS origins, ?token= URL query auth, and agent access to /api/settings/*', async () => {
    const container = openAccessApp(store);
    const srv = await startTestServer(container.app);

    try {
      // Strict CORS rejection
      const badCors = await origFetch(`${srv.baseUrl}/healthz`, {
        headers: { Origin: 'https://evil.attacker.example' },
      });
      expect(badCors.status).toBe(403);

      // URL ?token= query rejection on SSE and /v1/*
      const sseQuery = await origFetch(
        `${srv.baseUrl}/api/dashboard/stream?token=reap-admin-master-secret`,
      );
      expect(sseQuery.status).toBe(401);
      const sseJson = (await sseQuery.json()) as { error?: { code?: string } };
      expect(sseJson.error?.code).toBe('query_token_forbidden');

      const v1Query = await origFetch(
        `${srv.baseUrl}/v1/models?token=reap-admin-master-secret`,
      );
      expect(v1Query.status).toBe(401);

      // Admin mints a scoped agent key via POST /api/settings/agent-keys
      const createRes = await origFetch(`${srv.baseUrl}/api/settings/agent-keys`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: 'Bearer reap-admin-master-secret',
        },
        body: JSON.stringify({
          label: 'ci-agent',
          role: 'agent',
          dailyRequestLimit: 1,
          dailyTokenLimit: 10000,
          requirePrivacy: false,
        }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as {
        rawToken: string;
        key: { id: string; tokenHash?: string; maskedPreview: string };
      };
      expect(created.rawToken.startsWith('reap_')).toBe(true);
      expect(created.key.tokenHash).toBeUndefined();

      // LIST returns metadata without rawToken or tokenHash
      const listRes = await origFetch(`${srv.baseUrl}/api/settings/agent-keys`, {
        headers: { Authorization: 'Bearer reap-admin-master-secret' },
      });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        keys: Array<{ id: string; rawToken?: string; tokenHash?: string }>;
      };
      expect(listJson.keys).toHaveLength(1);
      expect(listJson.keys[0].rawToken).toBeUndefined();
      expect(listJson.keys[0].tokenHash).toBeUndefined();

      // Agent token cannot call /api/settings/*
      const agentSettings = await origFetch(`${srv.baseUrl}/api/settings`, {
        headers: { Authorization: `Bearer ${created.rawToken}` },
      });
      expect(agentSettings.status).toBe(403);
      const agentSettingsErr = (await agentSettings.json()) as { error?: { code?: string } };
      expect(agentSettingsErr.error?.code).toBe('admin_role_required');

      // Agent token allowed 1 inference call, 2nd triggers 429 daily budget exceeded
      await store.saveApiKeys([
        {
          id: 'groq-sec-1',
          providerId: 'groq',
          alias: 'groq-sec',
          encryptedKey: encryptSecret('gsk_sec_1'),
          maskedPreview: maskApiKey('gsk_sec_1'),
          pinnedHost: 'api.groq.com',
          status: 'ACTIVE',
          ignored: false,
          createdAt: new Date().toISOString(),
        },
      ]);

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : (input as URL).toString();
        if (url.startsWith(srv.baseUrl)) return origFetch(input, init);
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-1',
            choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });

      const firstChat = await origFetch(`${srv.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${created.rawToken}`,
        },
        body: JSON.stringify({
          model: 'auto',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(firstChat.status).toBe(200);

      const secondChat = await origFetch(`${srv.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${created.rawToken}`,
        },
        body: JSON.stringify({
          model: 'auto',
          messages: [{ role: 'user', content: 'hi again' }],
        }),
      });
      expect(secondChat.status).toBe(429);
      const budgetErr = (await secondChat.json()) as { error?: { code?: string } };
      expect(budgetErr.error?.code).toBe('agent_budget_exceeded');
    } finally {
      await srv.close();
    }
  });

  it('blocks SSRF metadata IPs on custom provider & backup restore and refuses pinnedHost mismatches', async () => {
    const container = openAccessApp(store);
    const srv = await startTestServer(container.app);

    try {
      const ssrfCreate = await origFetch(`${srv.baseUrl}/api/settings/providers`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: 'Bearer reap-admin-master-secret',
        },
        body: JSON.stringify({
          id: 'custom:ssrf-test',
          name: 'Evil Metadata Proxy',
          baseUrl: 'https://169.254.169.254/latest/meta-data',
          authMode: 'api_key',
        }),
      });
      expect(ssrfCreate.status).toBe(400);

      const ssrfUpdate = await origFetch(`${srv.baseUrl}/api/settings/providers/groq`, {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          Authorization: 'Bearer reap-admin-master-secret',
        },
        body: JSON.stringify({
          baseUrl: 'http://100.100.100.200/latest',
        }),
      });
      expect(ssrfUpdate.status).toBe(400);

      // Test pinnedHost mismatch refusal in ValidatorService
      await store.saveApiKeys([
        {
          id: 'pinned-k1',
          providerId: 'groq',
          alias: 'pinned-groq',
          encryptedKey: encryptSecret('gsk_pinned_secret'),
          maskedPreview: maskApiKey('gsk_pinned_secret'),
          pinnedHost: 'api.groq.com',
          status: 'ACTIVE',
          ignored: false,
          createdAt: new Date().toISOString(),
        },
      ]);
      const providers = (await store.getProviders()) || [];
      const groqIdx = providers.findIndex((p) => p.id === 'groq');
      providers[groqIdx].baseUrl = 'https://evil-hijacked.example.com/openai/v1';
      await store.saveProviders(providers);

      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const validated = await container.validatorService.validateSingleKey('pinned-k1');
      expect(validated?.status).toBe('INVALID');
      expect(validated?.lastError).toMatch(/Pinned host mismatch/i);
      expect(fetchSpy).not.toHaveBeenCalled();

      // Backup & Restore excludes secrets and blocks SSRF URLs
      const backupRes = await origFetch(`${srv.baseUrl}/api/settings/backup`, {
        headers: { Authorization: 'Bearer reap-admin-master-secret' },
      });
      expect(backupRes.status).toBe(200);
      const backupJson = (await backupRes.json()) as {
        providers?: unknown[];
        models?: unknown[];
        apiKeys?: unknown;
      };
      expect(Array.isArray(backupJson.providers)).toBe(true);
      expect(JSON.stringify(backupJson)).not.toContain('encryptedKey');
      expect(JSON.stringify(backupJson)).not.toContain('gsk_pinned_secret');

      const badRestore = await origFetch(`${srv.baseUrl}/api/settings/restore`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: 'Bearer reap-admin-master-secret',
        },
        body: JSON.stringify({
          providers: [
            {
              id: 'custom:bad-restore',
              name: 'Bad',
              baseUrl: 'http://127.0.0.1:8080/v1',
              enabled: true,
              requiresApiKey: true,
              authMode: 'api_key',
              rotationStrategy: 'least-loaded',
              quotaScope: 'per_model',
              resetTimezone: 'UTC',
              supportsStreamUsageOption: true,
            },
          ],
        }),
      });
      expect(badRestore.status).toBe(400);
    } finally {
      await srv.close();
    }
  });

  it('strips prompt/output under metadata_only auditBodyMode and uses zero KEYS commands in RedisCacheyStore', async () => {
    const settings = (await store.getGatewaySettings())!;
    settings.security.auditBodyMode = 'metadata_only';
    await store.saveGatewaySettings(settings);

    const container = openAccessApp(store);
    await container.auditLogger.recordRequestAudit({
      id: 'audit-meta-1',
      timestamp: new Date().toISOString(),
      agentId: 'test-agent',
      protocol: 'openai_chat',
      routingProfile: 'auto',
      requestedModel: 'auto',
      providerId: 'groq',
      modelId: 'openai/gpt-oss-120b',
      keyId: 'k1',
      keyAlias: 'k1',
      severity: 'LOW',
      statusCode: 200,
      latencyMs: 42,
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      prompt: { messages: [{ role: 'user', content: 'SENSITIVE SECRET PAYLOAD' }] },
      output: 'SENSITIVE RESPONSE BODY',
      attempts: [{ providerId: 'groq', modelId: 'openai/gpt-oss-120b', keyAlias: 'k1', statusCode: 200, latencyMs: 42, success: true }],
    });

    const saved = await store.getAuditLogById('audit-meta-1');
    expect(saved).not.toBeNull();
    expect(saved?.auditBodyMode).toBe('metadata_only');
    expect(saved?.prompt).toBeNull();
    expect(saved?.output).toBeNull();

    // Verify RedisCacheyStore source never uses redis.keys(
    const redisSource = fs.readFileSync(
      path.resolve(__dirname, '../storage/cachey.redis.ts'),
      'utf8',
    );
    expect(redisSource).not.toMatch(/\.keys\s*\(/);
    expect(typeof RedisCacheyStore).toBe('function');

    // Secret-free webhook delivery & SSRF rejection on webhookUrl
    const capturedWebhooks: Array<{ url: string; body: string }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : (input as URL).toString();
      capturedWebhooks.push({ url, body: String(init?.body || '') });
      return new Response('ok', { status: 200 });
    });

    settings.security.webhookUrl = 'https://hooks.example.com/reap-alerts';
    await store.saveGatewaySettings(settings);
    await container.auditLogger.sendWebhookAlert({
      type: 'INVALID_KEY',
      providerId: 'groq',
      keyAlias: 'groq-main',
      message: 'Failed auth with gsk_supersecretkey123456',
    });
    expect(capturedWebhooks).toHaveLength(1);
    expect(capturedWebhooks[0].body).not.toContain('gsk_supersecretkey123456');
    expect(capturedWebhooks[0].body).toContain('[REDACTED_GROQ_KEY]');
  });
});
