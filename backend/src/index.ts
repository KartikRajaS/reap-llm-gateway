import crypto from 'crypto';
import http from 'http';
import { createGatewayApp } from './app';
import { assertPeerListSyntax, assertStartupSecrets, env } from './config/env';
import { isStrictlyFreeModel } from './providers/provider.registry';
import {
  GatewaySettings,
  getDefaultGatewaySettings,
  getSeedModels,
  getSeedProviders,
  normalizeCatalogModelDefaults,
  normalizeProviderDefaults,
  ProviderId,
  StoredApiKey,
} from './config/freeTierCatalog';
import { ICacheyStore } from './storage/cachey.interface';
import { RedisCacheyStore } from './storage/cachey.redis';
import { encryptSecret, maskApiKey } from './storage/crypto';

function migrateSettingsWithDefaults(
  existing: GatewaySettings | null,
  defaults: GatewaySettings,
): { settings: GatewaySettings; changed: boolean } {
  if (!existing) return { settings: defaults, changed: true };
  const merged: GatewaySettings = {
    analyzer: { ...defaults.analyzer, ...existing.analyzer },
    routing: { ...defaults.routing, ...existing.routing },
    contextSaver: { ...defaults.contextSaver, ...(existing.contextSaver || {}) },
    responseCache: { ...defaults.responseCache, ...(existing.responseCache || {}) },
    security: { ...defaults.security, ...existing.security },
  };
  const changed = JSON.stringify(merged) !== JSON.stringify(existing);
  return { settings: merged, changed };
}

/** Built-in providers removed because their free tier now requires payment. */
const RETIRED_PROVIDER_IDS = new Set<string>(['sambanova', 'mistral', 'mistral_codestral']);

export async function hydrateOrSeedStore(store: ICacheyStore): Promise<void> {
  const now = Date.now();
  const maxSaneExpiryMs = now + 2 * 86_400_000;
  const [rawQuarantines, rawHealths] = await Promise.all([
    store.getAllQuarantines(),
    store.getAllRouteHealth(),
  ]);
  for (const q of rawQuarantines) {
    if (q.expiresAtEpochMs > maxSaneExpiryMs) {
      await store.clearQuarantine(q.key);
    }
  }
  for (const h of rawHealths) {
    if (h.state !== 'CLOSED' && h.expiresAtEpochMs > maxSaneExpiryMs) {
      await store.saveRouteHealth(
        {
          ...h,
          state: 'CLOSED',
          consecutiveFailures: 0,
          expiresAtEpochMs: 0,
          halfOpenLeaseExpiresAt: null,
        },
        86400,
      );
    }
  }
  const activeQuarantines = await store.getAllQuarantines();
  const quarantinedModelKeys = new Set(
    activeQuarantines.filter((q) => q.status === 'QUARANTINED').map((q) => q.key),
  );

  const seedProviders = getSeedProviders({
    cloudflareAccountId: env.cloudflareAccountId,
    ollamaEnabled: env.ollamaEnabled,
    ollamaBaseUrl: env.ollamaBaseUrl,
    lmStudioEnabled: env.lmStudioEnabled,
    lmStudioBaseUrl: env.lmStudioBaseUrl,
    llamaCppEnabled: env.llamaCppEnabled,
    llamaCppBaseUrl: env.llamaCppBaseUrl,
    magnitudeEnabled: env.magnitudeEnabled,
    magnitudeBaseUrl: env.magnitudeBaseUrl,
    keylessOptIn: env.keylessOptIn,
  });
  let providers = await store.getProviders();
  if (!providers) {
    providers = seedProviders;
    await store.saveProviders(providers);
  } else {
    const seedIds = new Set(seedProviders.map((p) => p.id));
    const storedCount = providers.length;
    // Drop built-in providers that were removed from the catalog; keep user-defined ones.
    providers = providers.filter((p) => p.custom || seedIds.has(p.id));
    const existingIds = new Set(providers.map((p) => p.id));
    const upgraded = providers.map((p) => {
      const normalized = normalizeProviderDefaults(p);
      if (normalized.id === 'cloudflare_ai') {
        if (env.cloudflareAccountId && !normalized.accountId) {
          normalized.accountId = env.cloudflareAccountId;
          normalized.baseUrl = `https://api.cloudflare.com/client/v4/accounts/${env.cloudflareAccountId}/ai/v1`;
          if (!normalized.deprecated) {
            normalized.enabled = true;
          }
        } else if (normalized.accountId && normalized.baseUrl.includes('{accountId}')) {
          normalized.baseUrl = `https://api.cloudflare.com/client/v4/accounts/${normalized.accountId}/ai/v1`;
        }
      }
      return normalized;
    });
    let changed =
      providers.length !== storedCount || JSON.stringify(upgraded) !== JSON.stringify(providers);
    for (const sp of seedProviders) {
      if (!existingIds.has(sp.id)) {
        upgraded.push(sp);
        changed = true;
      }
    }
    providers = upgraded;
    if (changed) await store.saveProviders(providers);
  }

  const providerTierMap = new Map(providers.map((p) => [p.id, p.costTier ?? 'free_permanent']));
  const customProviderSet = new Set(providers.filter((p) => p.custom).map((p) => p.id));
  const providerMap = new Map(providers.map((p) => [p.id, p]));
  const seedModels = getSeedModels();
  const seedModelMap = new Map(seedModels.map((sm) => [`${sm.providerId}:${sm.id}`, sm]));
  let models = await store.getModels();
  if (!models) {
    models = seedModels;
    await store.saveModels(models);
  } else {
    const existingKeys = new Set(models.map((m) => `${m.providerId}:${m.id}`));
    const upgradedModels = models
      .filter((m) => !quarantinedModelKeys.has(`model:${m.providerId}:${m.id}`))
      .filter((m) => !RETIRED_PROVIDER_IDS.has(m.providerId))
      .map((m) => {
      const normalized = normalizeCatalogModelDefaults(m, providerTierMap.get(m.providerId));
      const seed = seedModelMap.get(`${normalized.providerId}:${normalized.id}`);
      const prov = providerMap.get(normalized.providerId);
      const excludedBuiltIn =
        !customProviderSet.has(normalized.providerId) &&
        prov &&
        !isStrictlyFreeModel(prov, { id: normalized.id });
      if (
        normalized.providerId === 'nvidia_nim' &&
        normalized.contextWindow === 32768 &&
        !/qwen2\.5-coder|gemma-3-4b/i.test(normalized.id)
      ) {
        normalized.contextWindow = 131072;
      }
      if ((seed?.deprecated && !customProviderSet.has(normalized.providerId)) || excludedBuiltIn) {
        normalized.deprecated = true;
        normalized.enabled = false;
      }
      return normalized;
    });
    let changed = upgradedModels.length !== models.length || JSON.stringify(upgradedModels) !== JSON.stringify(models);
    for (const sm of seedModels) {
      if (
        !existingKeys.has(`${sm.providerId}:${sm.id}`) &&
        !quarantinedModelKeys.has(`model:${sm.providerId}:${sm.id}`)
      ) {
        upgradedModels.push(sm);
        changed = true;
      }
    }
    models = upgradedModels;
    if (changed) await store.saveModels(models);
  }

  const defaultSettings = getDefaultGatewaySettings({
    gatewayApiKeys: env.gatewayApiKeys,
    redactSecretsInLogs: env.logRedactSecrets,
    logRetentionMax: env.logRetentionMax,
    maxFailoverHops: env.maxFailoverHops,
    firstTokenTimeoutMs: env.firstTokenTimeoutMs,
    hedgingEnabled: env.hedgingEnabled,
    hedgeMaxBytes: env.hedgeMaxBytes,
    waitOnCooldown: env.waitOnCooldown,
    maxCooldownWaitMs: env.maxCooldownWaitMs,
    maxRetiredSkips: env.maxRetiredSkips,
    maxGlobalConcurrency: env.maxGlobalConcurrency,
    maxConcurrentPerKey: env.maxConcurrentPerKey,
    admissionQueueWaitMs: env.admissionQueueWaitMs,
    freeOnlyGuard: env.freeOnlyGuard,
    keylessOptIn: env.keylessOptIn,
    auditBodyMode: env.auditBodyMode,
    responseCacheTtlSec: env.responseCacheTtlSec,
  });
  const existingSettings = await store.getGatewaySettings();
  const migratedSettings = migrateSettingsWithDefaults(existingSettings, defaultSettings);
  if (migratedSettings.changed) {
    await store.saveGatewaySettings(migratedSettings.settings);
  }

  const existingKeys = await store.getApiKeys();
  if (existingKeys.length === 0) {
    const seededKeys: StoredApiKey[] = [];
    const nowIso = new Date().toISOString();

    for (const [providerId, rawKeys] of Object.entries(env.seedKeys) as Array<
      [ProviderId, string[]]
    >) {
      const provider = providers.find((p) => p.id === providerId);
      let pinnedHost: string | undefined;
      if (provider?.baseUrl) {
        try {
          pinnedHost = new URL(provider.baseUrl).hostname;
        } catch {
          pinnedHost = undefined;
        }
      }
      rawKeys.forEach((rawKey, idx) => {
        seededKeys.push({
          id: crypto.randomUUID(),
          providerId,
          alias: `${providerId}-key-${idx + 1}`,
          encryptedKey: encryptSecret(rawKey),
          maskedPreview: maskApiKey(rawKey),
          pinnedHost,
          status: 'UNVERIFIED',
          ignored: false,
          ignoreUntil: null,
          maxConcurrent:
            providerId === 'bazaarlink'
              ? Math.min(env.maxConcurrentPerKey, 2)
              : env.maxConcurrentPerKey,
          ...(providerId === 'bazaarlink' ? { accountTier: 'free_no_credit' as const } : {}),
          createdAt: nowIso,
        });
      });
    }

    if (seededKeys.length > 0) {
      await store.saveApiKeys(seededKeys);
      let changed = false;
      for (const p of providers) {
        if (!p.enabled && !p.deprecated && seededKeys.some((k) => k.providerId === p.id)) {
          p.enabled = true;
          changed = true;
        }
      }
      if (changed) {
        await store.saveProviders(providers);
      }
    }
  } else {
    // Backfill pinnedHost & maxConcurrent on upgraded existing keys
    let keyChanged = false;
    const providerMap = new Map(providers.map((p) => [p.id, p]));
    const upgradedKeys = existingKeys.map((k) => {
      const next = { ...k };
      if (next.maxConcurrent === undefined) {
        next.maxConcurrent = env.maxConcurrentPerKey;
        keyChanged = true;
      }
      if (!next.pinnedHost) {
        const baseUrl = providerMap.get(next.providerId)?.baseUrl;
        if (baseUrl) {
          try {
            next.pinnedHost = new URL(baseUrl).hostname;
            keyChanged = true;
          } catch {
            // ignore templated URLs like cloudflare_ai before accountId
          }
        }
      }
      return next;
    });
    if (keyChanged) {
      await store.saveApiKeys(upgradedKeys);
    }
  }
}

async function bootstrap(): Promise<void> {
  // Secret guard runs before any network I/O so unsafe production starts exit immediately.
  let startupWarnings: string[];
  try {
    startupWarnings = assertStartupSecrets(env).warnings;
    assertPeerListSyntax(env);
  } catch (err) {
    process.stderr.write(`FATAL: ${(err as Error).message}\n`);
    process.exit(1);
    return;
  }
  for (const message of startupWarnings) {
    process.stderr.write(
      `${JSON.stringify({ level: 40, time: Date.now(), service: 'reap-gateway', msg: message })}\n`,
    );
  }

  const maskedRedisUrl = env.redisUrl.replace(/:[^:@/]+@/, ':***@');
  const store = new RedisCacheyStore(env.redisUrl);

  try {
    await store.connect();
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `${JSON.stringify({
        level: 60,
        time: Date.now(),
        service: 'reap-gateway',
        redisUrl: maskedRedisUrl,
        error: errMsg,
        hint: 'Verify REDIS_URL is reachable (docker-compose exposes reap-redis on port 6378)',
        msg: 'Failed to connect to Redis CacheyStore during startup',
      })}\n`,
    );
    await store.disconnect().catch(() => {});
    throw err;
  }

  let gateway: ReturnType<typeof createGatewayApp> | null = null;
  try {
    await hydrateOrSeedStore(store);

    gateway = createGatewayApp(store);
    gateway.auditLogger.logSystem('info', 'Connected to Redis CacheyStore', {
      redisUrl: maskedRedisUrl,
    });


    gateway.accessPeers.start((msg) => gateway!.auditLogger.logSystem('warn', msg));

    const [startupSettings, startupScopedKeys] = await Promise.all([
      store.getGatewaySettings(),
      store.getScopedAgentKeys(),
    ]);
    const hasAnyKey =
      (startupSettings?.security.gatewayApiKeys.length || 0) > 0 ||
      startupScopedKeys.length > 0;
    if (!hasAnyKey && !env.allowOpenAccess) {
      gateway.auditLogger.logSystem(
        'warn',
        'No gateway keys configured and ALLOW_OPEN_ACCESS is not set; all requests will get 401. Set ALLOW_OPEN_ACCESS=true, open the console from this machine and create an admin token.',
      );
    }

    // Validate configured API keys on startup (non-fatal if invalid!)
    const validatedKeys = await gateway.validatorService.validateAllKeys();
    const invalidCount = validatedKeys.filter((k) => k.status === 'INVALID' && !k.ignored).length;
    if (invalidCount > 0) {
      gateway.auditLogger.logSystem(
        'warn',
        `${invalidCount} API key(s) failed startup validation; server continuing cleanly`,
      );
    }

    // Sync daily master catalog from active/valid providers
    await gateway.catalogSync.syncDailyMasterCatalog();
    gateway.catalogSync.startScheduler();

    const server = await new Promise<http.Server>((resolve, reject) => {
      const srv = gateway!.app.listen(env.port);
      const onListenError = (err: NodeJS.ErrnoException) => {
        gateway!.auditLogger.logSystem('error', 'Failed to bind HTTP listening port', {
          port: env.port,
          code: err.code || 'UNKNOWN',
          error: err.message,
        });
        reject(err);
      };
      srv.once('error', onListenError);
      srv.once('listening', () => {
        srv.off('error', onListenError);
        gateway!.auditLogger.logSystem('info', `REAP LLM Gateway listening on port ${env.port}`);
        resolve(srv);
      });
    });

    server.on('error', (err: NodeJS.ErrnoException) => {
      gateway!.auditLogger.logSystem('error', 'HTTP server runtime error', {
        port: env.port,
        code: err.code || 'UNKNOWN',
        error: err.message,
      });
    });

    let shuttingDown = false;
    const shutdown = (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      gateway!.auditLogger.logSystem('info', 'Shutting down REAP LLM Gateway', { signal });
      gateway!.catalogSync.stopScheduler();
      gateway!.auditLogger.events.emit('shutdown');
      gateway!.auditLogger.events.removeAllListeners('dashboard_event');

      let finalized = false;
      const finalize = async (forced: boolean) => {
        if (finalized) return;
        finalized = true;
        clearTimeout(forceTimer);
        if (forced) {
          gateway!.auditLogger.logSystem(
            'warn',
            'Force closing remaining HTTP/SSE connections after drain timeout',
          );
          server.closeAllConnections?.();
        }
        try {
          await store.disconnect();
        } catch (err) {
          gateway!.auditLogger.logSystem('warn', 'Error disconnecting Redis store during shutdown', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        process.exit(0);
      };

      const forceTimer = setTimeout(() => {
        void finalize(true);
      }, 5000);
      forceTimer.unref();

      server.close(() => {
        void finalize(false);
      });
      server.closeIdleConnections?.();
    };

    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
  } catch (err) {
    gateway?.catalogSync.stopScheduler();
    await store.disconnect().catch(() => {});
    throw err;
  }
}

if (require.main === module) {
  bootstrap().catch((err) => {
    const errMsg = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `${JSON.stringify({
        level: 60,
        time: Date.now(),
        service: 'reap-gateway',
        error: errMsg,
        msg: 'Fatal startup error',
      })}\n`,
    );
    process.exit(1);
  });
}
