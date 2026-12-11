import crypto from 'crypto';
import { Request, Response, Router } from 'express';
import { z } from 'zod';
import {
  CatalogModelConfig,
  GatewaySettings,
  isValidComboName,
  isValidCustomProviderId,
  normalizeCatalogModelDefaults,
  normalizeProviderDefaults,
  ProviderConfig,
  ProviderId,
  RoutingCombo,
  ScopedAgentKey,
  StoredApiKey,
} from '../config/freeTierCatalog';
import { AuditLoggerService } from '../core/auditLogger.service';
import {
  ValidatorService,
  extractBaseUrlHostname,
  getKeyRotationAge,
} from '../core/validator.service';
import { validateSafeUpstreamUrl } from '../middleware/security.middleware';
import { ICacheyStore } from '../storage/cachey.interface';
import { encryptSecret, generateScopedAgentToken, maskApiKey } from '../storage/crypto';
import { asyncHandler } from './asyncHandler';

const CreateAgentKeySchema = z.object({
  label: z.string().trim().min(1).max(80),
  role: z.enum(['agent', 'admin']).default('agent'),
  dailyRequestLimit: z.number().int().min(1).nullable().default(null),
  dailyTokenLimit: z.number().int().min(1).nullable().default(null),
  requirePrivacy: z.boolean().default(false),
});

const RestoreBackupSchema = z.object({
  providers: z.array(z.record(z.unknown())).optional(),
  models: z.array(z.record(z.unknown())).optional(),
  combos: z.array(z.record(z.unknown())).optional(),
  settings: z
    .object({
      analyzer: z.record(z.unknown()).optional(),
      routing: z.record(z.unknown()).optional(),
      contextSaver: z.record(z.unknown()).optional(),
      responseCache: z.record(z.unknown()).optional(),
      security: z
        .object({
          redactSecretsInLogs: z.boolean().optional(),
          logRetentionMax: z.number().int().min(50).max(100000).optional(),
          auditBodyMode: z.enum(['full', 'redacted', 'metadata_only']).optional(),
          webhookUrl: z.string().url().nullable().optional(),
        })
        .optional(),
    })
    .optional(),
});

const CreateCustomProviderSchema = z.object({
  id: z.string().regex(/^custom:[a-z0-9_-]{2,40}$/),
  name: z.string().min(1).max(80),
  baseUrl: z.string().url(),
  authMode: z.enum(['api_key', 'keyless', 'local']).optional().default('api_key'),
  trainsOnPrompts: z.union([z.boolean(), z.literal('unknown')]).optional().default('unknown'),
  costTier: z.enum(['free_permanent', 'free_keyless', 'trial_credit', 'local', 'paid']).optional().default('free_permanent'),
  strictSchema: z.boolean().optional().default(false),
  defaultModelId: z.string().min(1).max(120).optional(),
});

const UpdateProviderSchema = z.object({
  enabled: z.boolean().optional(),
  rotationStrategy: z.enum(['round-robin', 'highest-remaining-quota', 'least-loaded']).optional(),
  baseUrl: z.string().url().optional(),
  accountId: z.string().optional(),
  trainsOnPrompts: z.union([z.boolean(), z.literal('unknown')]).optional(),
  zeroDataRetention: z.boolean().optional(),
  strictSchema: z.boolean().optional(),
  egressProxyUrl: z.string().url().nullable().optional(),
  sharedLimits: z
    .object({
      rpm: z.number().nullable().optional(),
      rpd: z.number().nullable().optional(),
      tpm: z.number().nullable().optional(),
      tpd: z.number().nullable().optional(),
      rpmo: z.number().nullable().optional(),
      tpmo: z.number().nullable().optional(),
    })
    .optional(),
});

const CreateKeySchema = z.object({
  providerId: z.string(),
  alias: z.string().min(1).max(60),
  apiKey: z.string().min(4),
  maxConcurrent: z.number().int().min(1).max(32).optional(),
  accountTier: z.enum(['free_no_credit', 'free_with_credit']).optional(),
  rpdLimitOverride: z.number().int().min(1).max(100000).nullable().optional(),
});

const UpdateKeySchema = z.object({
  alias: z.string().min(1).max(60).optional(),
  apiKey: z.string().min(4).optional(),
  maxConcurrent: z.number().int().min(1).max(32).optional(),
  accountTier: z.enum(['free_no_credit', 'free_with_credit']).optional(),
  rpdLimitOverride: z.number().int().min(1).max(100000).nullable().optional(),
});

const IgnoreKeySchema = z.object({
  durationMinutes: z.number().positive().optional(),
});

const UpdateModelSchema = z.object({
  enabled: z.boolean().optional(),
  weight: z.number().min(1).max(10).optional(),
  tier: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']).optional(),
  isClassifier: z.boolean().optional(),
  limits: z
    .object({
      rpm: z.number().nullable().optional(),
      rpd: z.number().nullable().optional(),
      tpm: z.number().nullable().optional(),
      tpd: z.number().nullable().optional(),
    })
    .optional(),
});

const UpdateRoutingAndAnalyzerSchema = z.object({
  hybridClassifierEnabled: z.boolean().optional(),
  classifierTimeoutMs: z.number().min(300).max(10000).optional(),
  maxPreviewChars: z.number().min(200).max(8000).optional(),
  preferredClassifierModels: z.array(z.string()).optional(),
  maxFailoverHops: z.number().min(1).max(20).optional(),
  upstreamTimeoutMs: z.number().min(1000).max(300000).optional(),
  allowTierSpill: z.boolean().optional(),
  maxAttemptsPerProvider: z.number().min(1).max(10).optional(),
  maxRetiredSkips: z.number().min(1).max(30).optional(),
  waitOnCooldown: z.boolean().optional(),
  maxCooldownWaitMs: z.number().min(0).max(60000).optional(),
  firstTokenTimeoutMs: z.number().min(1000).max(60000).optional(),
  hedgingEnabled: z.boolean().optional(),
  hedgeMaxBytes: z.number().min(1024).max(1048576).optional(),
  maxGlobalConcurrency: z.number().min(1).max(256).optional(),
  maxConcurrentPerKey: z.number().min(1).max(32).optional(),
  admissionQueueWaitMs: z.number().min(0).max(60000).optional(),
  stickySessionTtlSec: z.number().min(0).max(7200).optional(),
  freeOnlyGuard: z.boolean().optional(),
  keylessOptIn: z.boolean().optional(),
  contextSaver: z
    .object({
      enabled: z.boolean().optional(),
      maxToolMessageBytes: z.number().min(1024).max(131072).optional(),
      stripAnsi: z.boolean().optional(),
      collapseRepeats: z.boolean().optional(),
    })
    .optional(),
  responseCache: z
    .object({
      enabled: z.boolean().optional(),
      ttlSec: z.number().min(0).max(3600).optional(),
      coalesceInFlight: z.boolean().optional(),
    })
    .optional(),
});

const UpdateSecuritySchema = z.object({
  gatewayApiKeys: z.array(z.string()).optional(),
  redactSecretsInLogs: z.boolean().optional(),
  logRetentionMax: z.number().min(100).max(50000).optional(),
  auditBodyMode: z.enum(['full', 'redacted', 'metadata_only']).optional(),
  webhookUrl: z.string().url().nullable().optional(),
});

const SaveCombosSchema = z.object({
  combos: z.array(
    z.object({
      name: z.string().refine(isValidComboName, 'Combo name must match [a-z0-9_-]{2,40}'),
      description: z.string().max(200).optional(),
      legs: z
        .array(z.object({ providerId: z.string().min(1), modelId: z.string().min(1) }))
        .min(1)
        .max(20),
      fallbackToAuto: z.boolean().default(false),
      requirePrivacy: z.boolean().default(false),
    }),
  ),
});

function sanitizeKeysForResponse(keys: StoredApiKey[]) {
  return keys.map(({ encryptedKey: _enc, ...rest }) => {
    const { ageDays, rotationRecommended } = getKeyRotationAge(rest);
    return {
      ...rest,
      ageDays,
      rotationRecommended,
    };
  });
}

function applyAnalyzerAndRoutingPatch(
  settings: GatewaySettings,
  data: z.infer<typeof UpdateRoutingAndAnalyzerSchema>,
): GatewaySettings {
  settings.analyzer = {
    ...settings.analyzer,
    hybridClassifierEnabled: data.hybridClassifierEnabled ?? settings.analyzer.hybridClassifierEnabled,
    classifierTimeoutMs: data.classifierTimeoutMs ?? settings.analyzer.classifierTimeoutMs,
    maxPreviewChars: data.maxPreviewChars ?? settings.analyzer.maxPreviewChars,
    preferredClassifierModels: data.preferredClassifierModels ?? settings.analyzer.preferredClassifierModels,
  };

  settings.routing = {
    ...settings.routing,
    maxFailoverHops: data.maxFailoverHops ?? settings.routing.maxFailoverHops,
    upstreamTimeoutMs: data.upstreamTimeoutMs ?? settings.routing.upstreamTimeoutMs,
    allowTierSpill: data.allowTierSpill ?? settings.routing.allowTierSpill,
    maxAttemptsPerProvider: data.maxAttemptsPerProvider ?? settings.routing.maxAttemptsPerProvider,
    maxRetiredSkips: data.maxRetiredSkips ?? settings.routing.maxRetiredSkips,
    waitOnCooldown: data.waitOnCooldown ?? settings.routing.waitOnCooldown,
    maxCooldownWaitMs: data.maxCooldownWaitMs ?? settings.routing.maxCooldownWaitMs,
    firstTokenTimeoutMs: data.firstTokenTimeoutMs ?? settings.routing.firstTokenTimeoutMs,
    hedgingEnabled: data.hedgingEnabled ?? settings.routing.hedgingEnabled,
    hedgeMaxBytes: data.hedgeMaxBytes ?? settings.routing.hedgeMaxBytes,
    maxGlobalConcurrency: data.maxGlobalConcurrency ?? settings.routing.maxGlobalConcurrency,
    maxConcurrentPerKey: data.maxConcurrentPerKey ?? settings.routing.maxConcurrentPerKey,
    admissionQueueWaitMs: data.admissionQueueWaitMs ?? settings.routing.admissionQueueWaitMs,
    stickySessionTtlSec: data.stickySessionTtlSec ?? settings.routing.stickySessionTtlSec,
    freeOnlyGuard: data.freeOnlyGuard ?? settings.routing.freeOnlyGuard,
    keylessOptIn: data.keylessOptIn ?? settings.routing.keylessOptIn,
  };

  if (data.contextSaver) {
    settings.contextSaver = {
      ...settings.contextSaver,
      enabled: data.contextSaver.enabled ?? settings.contextSaver.enabled,
      maxToolMessageBytes: data.contextSaver.maxToolMessageBytes ?? settings.contextSaver.maxToolMessageBytes,
      stripAnsi: data.contextSaver.stripAnsi ?? settings.contextSaver.stripAnsi,
      collapseRepeats: data.contextSaver.collapseRepeats ?? settings.contextSaver.collapseRepeats,
    };
  }

  if (data.responseCache) {
    settings.responseCache = {
      ...settings.responseCache,
      enabled: data.responseCache.enabled ?? settings.responseCache.enabled,
      ttlSec: data.responseCache.ttlSec ?? settings.responseCache.ttlSec,
      coalesceInFlight: data.responseCache.coalesceInFlight ?? settings.responseCache.coalesceInFlight,
    };
  }

  return settings;
}

export function createSettingsRoutes(deps: {
  store: ICacheyStore;
  validatorService: ValidatorService;
  auditLogger: AuditLoggerService;
}): Router {
  const router = Router();
  const { store, validatorService, auditLogger } = deps;

  router.get(
    '/',
    asyncHandler(async (_req: Request, res: Response) => {
      const [providers, keys, models, settings, masterCatalog, combos, scopedKeys] =
        await Promise.all([
          store.getProviders(),
          store.getApiKeys(),
          store.getModels(),
          store.getGatewaySettings(),
          store.getMasterCatalog(),
          store.getRoutingCombos(),
          store.getScopedAgentKeys(),
        ]);

      const activeModels = (models || []).filter((m) => m.enabled && !m.deprecated);

      res.json({
        providers: providers || [],
        keys: sanitizeKeysForResponse(keys),
        models: activeModels,
        settings,
        lastSyncedAt: masterCatalog?.syncedAt || null,
        combos,
        scopedAgentKeys: scopedKeys.map(({ tokenHash: _hash, ...rest }) => rest),
      });
    }),
  );

  router.post(
    '/providers',
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = CreateCustomProviderSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.message });
        return;
      }

      const data = parsed.data;
      try {
        validateSafeUpstreamUrl(data.baseUrl, {
          allowLoopbackHttp: data.authMode === 'local',
          label: 'Custom provider baseUrl',
        });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
        return;
      }

      const providers = (await store.getProviders()) || [];
      if (providers.some((p) => p.id === data.id)) {
        res.status(409).json({ error: `Provider '${data.id}' already exists` });
        return;
      }

      const newProvider: ProviderConfig = normalizeProviderDefaults({
        id: data.id as ProviderId,
        name: data.name.trim(),
        baseUrl: data.baseUrl.replace(/\/+$/, ''),
        enabled: data.authMode !== 'keyless',
        requiresApiKey: data.authMode === 'api_key',
        authMode: data.authMode,
        costTier: data.costTier,
        trainsOnPrompts: data.trainsOnPrompts,
        rotationStrategy: 'least-loaded',
        quotaScope: 'per_model',
        resetTimezone: 'UTC',
        supportsStreamUsageOption: true,
        strictSchema: data.strictSchema,
        custom: true,
        verifiedAt: new Date().toISOString().slice(0, 10),
      });

      providers.push(newProvider);
      await store.saveProviders(providers);

      if (data.defaultModelId) {
        const models = (await store.getModels()) || [];
        models.push(
          normalizeCatalogModelDefaults({
            id: data.defaultModelId.trim(),
            providerId: newProvider.id,
            displayName: `${newProvider.name} (${data.defaultModelId.trim()})`,
            weight: 6,
            tier: 'HIGH',
            isClassifier: false,
            enabled: true,
            costTier: newProvider.costTier,
            limits: { rpm: null, rpd: null, tpm: null, tpd: null },
            isFreeVerified: newProvider.costTier !== 'paid',
          }),
        );
        await store.saveModels(models);
      }

      res.status(201).json({ provider: newProvider });
    }),
  );

  router.delete(
    '/providers/:providerId',
    asyncHandler(async (req: Request, res: Response) => {
      const providerId = String(req.params.providerId);
      if (!isValidCustomProviderId(providerId)) {
        res.status(400).json({ error: 'Only custom:* providers can be deleted' });
        return;
      }

      const providers = (await store.getProviders()) || [];
      const remainingProviders = providers.filter((p) => p.id !== providerId);
      if (remainingProviders.length === providers.length) {
        res.status(404).json({ error: 'Custom provider not found' });
        return;
      }

      const [keys, models] = await Promise.all([store.getApiKeys(), store.getModels()]);
      await Promise.all([
        store.saveProviders(remainingProviders),
        store.saveApiKeys(keys.filter((k) => k.providerId !== providerId)),
        store.saveModels((models || []).filter((m) => m.providerId !== providerId)),
      ]);

      res.json({ deleted: true, providerId });
    }),
  );

  router.put(
    '/providers/:providerId',
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = UpdateProviderSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.message });
        return;
      }

      const providers = (await store.getProviders()) || [];
      const idx = providers.findIndex((p) => p.id === req.params.providerId);
      if (idx === -1) {
        res.status(404).json({ error: 'Provider not found' });
        return;
      }

      const current = providers[idx];
      let normalizedBaseUrl = parsed.data.baseUrl
        ? parsed.data.baseUrl.replace(/\/+$/, '')
        : undefined;
      if (normalizedBaseUrl) {
        try {
          validateSafeUpstreamUrl(normalizedBaseUrl, {
            allowLoopbackHttp: current.authMode === 'local' || current.id === 'ollama_local',
            label: 'Provider baseUrl',
          });
        } catch (err) {
          res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
          return;
        }
      }
      if (parsed.data.egressProxyUrl) {
        try {
          validateSafeUpstreamUrl(parsed.data.egressProxyUrl, {
            allowLoopbackHttp: true,
            allowSocks5: true,
            label: 'Egress proxy URL',
          });
        } catch (err) {
          res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
          return;
        }
      }

      const nextAccountId =
        parsed.data.accountId !== undefined ? parsed.data.accountId.trim() : current.accountId;
      if (
        current.id === 'cloudflare_ai' &&
        parsed.data.accountId !== undefined &&
        !normalizedBaseUrl
      ) {
        const accountSegment = nextAccountId || '{accountId}';
        normalizedBaseUrl = `https://api.cloudflare.com/client/v4/accounts/${accountSegment}/ai/v1`;
      }

      providers[idx] = {
        ...current,
        enabled: parsed.data.enabled ?? current.enabled,
        rotationStrategy: parsed.data.rotationStrategy ?? current.rotationStrategy,
        baseUrl: normalizedBaseUrl ?? current.baseUrl,
        accountId: nextAccountId,
        trainsOnPrompts: parsed.data.trainsOnPrompts ?? current.trainsOnPrompts,
        zeroDataRetention: parsed.data.zeroDataRetention ?? current.zeroDataRetention,
        strictSchema: parsed.data.strictSchema ?? current.strictSchema,
        egressProxyUrl:
          parsed.data.egressProxyUrl === null
            ? undefined
            : (parsed.data.egressProxyUrl ?? current.egressProxyUrl),
        sharedLimits: parsed.data.sharedLimits
          ? {
              rpm:
                parsed.data.sharedLimits.rpm !== undefined
                  ? parsed.data.sharedLimits.rpm
                  : (current.sharedLimits?.rpm ?? null),
              rpd:
                parsed.data.sharedLimits.rpd !== undefined
                  ? parsed.data.sharedLimits.rpd
                  : (current.sharedLimits?.rpd ?? null),
              tpm:
                parsed.data.sharedLimits.tpm !== undefined
                  ? parsed.data.sharedLimits.tpm
                  : (current.sharedLimits?.tpm ?? null),
              tpd:
                parsed.data.sharedLimits.tpd !== undefined
                  ? parsed.data.sharedLimits.tpd
                  : (current.sharedLimits?.tpd ?? null),
              rpmo:
                parsed.data.sharedLimits.rpmo !== undefined
                  ? parsed.data.sharedLimits.rpmo
                  : current.sharedLimits?.rpmo,
              tpmo:
                parsed.data.sharedLimits.tpmo !== undefined
                  ? parsed.data.sharedLimits.tpmo
                  : current.sharedLimits?.tpmo,
            }
          : current.sharedLimits,
      };

      await store.saveProviders(providers);
      auditLogger.emitDashboardEvent('quota', { providerId: current.id });
      res.json({ provider: providers[idx] });
    }),
  );

  router.post(
    '/keys',
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = CreateKeySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.message });
        return;
      }

      const providers = (await store.getProviders()) || [];
      const provider = providers.find((p) => p.id === parsed.data.providerId);
      if (!provider) {
        res.status(404).json({ error: 'Unknown providerId' });
        return;
      }

      const keys = await store.getApiKeys();
      const newKey: StoredApiKey = {
        id: crypto.randomUUID(),
        providerId: parsed.data.providerId as ProviderId,
        alias: parsed.data.alias.trim(),
        encryptedKey: encryptSecret(parsed.data.apiKey.trim()),
        maskedPreview: maskApiKey(parsed.data.apiKey.trim()),
        pinnedHost: extractBaseUrlHostname(provider) ?? undefined,
        status: 'UNVERIFIED',
        ignored: false,
        ignoreUntil: null,
        maxConcurrent:
          parsed.data.providerId === 'bazaarlink'
            ? Math.min(parsed.data.maxConcurrent ?? 2, 2)
            : (parsed.data.maxConcurrent ?? 2),
        ...(parsed.data.providerId === 'bazaarlink'
          ? { accountTier: parsed.data.accountTier ?? 'free_no_credit' }
          : parsed.data.accountTier
            ? { accountTier: parsed.data.accountTier }
            : {}),
        ...(parsed.data.rpdLimitOverride !== undefined
          ? { rpdLimitOverride: parsed.data.rpdLimitOverride }
          : {}),
        createdAt: new Date().toISOString(),
      };

      keys.push(newKey);
      await store.saveApiKeys(keys);

      if (!provider.enabled) {
        provider.enabled = true;
        await store.saveProviders(providers);
      }

      const validated = await validatorService.validateSingleKey(newKey.id);
      const { encryptedKey: _enc, ...safeKey } = validated || newKey;
      res.status(201).json({ key: safeKey });
    }),
  );

  router.put(
    '/keys/:keyId',
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = UpdateKeySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.message });
        return;
      }

      const [keys, providers] = await Promise.all([store.getApiKeys(), store.getProviders()]);
      const idx = keys.findIndex((k) => k.id === req.params.keyId);
      if (idx === -1) {
        res.status(404).json({ error: 'API key not found' });
        return;
      }

      const existing = keys[idx];
      const provider = (providers || []).find((p) => p.id === existing.providerId);
      const rotatedSecret = Boolean(parsed.data.apiKey);

      keys[idx] = {
        ...existing,
        alias: parsed.data.alias ? parsed.data.alias.trim() : existing.alias,
        encryptedKey: parsed.data.apiKey
          ? encryptSecret(parsed.data.apiKey.trim())
          : existing.encryptedKey,
        maskedPreview: parsed.data.apiKey
          ? maskApiKey(parsed.data.apiKey.trim())
          : existing.maskedPreview,
        pinnedHost: rotatedSecret
          ? (provider ? extractBaseUrlHostname(provider) ?? existing.pinnedHost : existing.pinnedHost)
          : existing.pinnedHost,
        maxConcurrent:
          existing.providerId === 'bazaarlink'
            ? Math.min(parsed.data.maxConcurrent ?? existing.maxConcurrent ?? 2, 2)
            : (parsed.data.maxConcurrent ?? existing.maxConcurrent),
        accountTier: parsed.data.accountTier ?? existing.accountTier,
        rpdLimitOverride:
          parsed.data.rpdLimitOverride !== undefined
            ? parsed.data.rpdLimitOverride
            : existing.rpdLimitOverride,
        ignored: rotatedSecret ? false : existing.ignored,
        ignoreUntil: rotatedSecret ? null : existing.ignoreUntil,
        status: rotatedSecret ? 'UNVERIFIED' : existing.status,
      };

      await store.saveApiKeys(keys);
      const shouldRevalidate = rotatedSecret || parsed.data.alias !== undefined || existing.status === 'UNVERIFIED';
      const validated = shouldRevalidate ? await validatorService.validateSingleKey(existing.id) : keys[idx];
      const { encryptedKey: _enc, ...safeKey } = validated || keys[idx];
      res.json({ key: safeKey });
    }),
  );

  router.delete(
    '/keys/:keyId',
    asyncHandler(async (req: Request, res: Response) => {
      const keys = await store.getApiKeys();
      const filtered = keys.filter((k) => k.id !== req.params.keyId);
      if (filtered.length === keys.length) {
        res.status(404).json({ error: 'API key not found' });
        return;
      }

      await store.saveApiKeys(filtered);
      await store.removeAlertsForKey(String(req.params.keyId));
      auditLogger.emitDashboardEvent('alerts', await store.getAlerts());
      res.json({ deleted: true });
    }),
  );

  router.post(
    '/keys/:keyId/validate',
    asyncHandler(async (req: Request, res: Response) => {
      const validated = await validatorService.validateSingleKey(String(req.params.keyId));
      if (!validated) {
        res.status(404).json({ error: 'API key not found' });
        return;
      }
      const { encryptedKey: _enc, ...safeKey } = validated;
      res.json({ key: safeKey });
    }),
  );

  router.post(
    '/keys/:keyId/ignore',
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = IgnoreKeySchema.safeParse(req.body || {});
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.message });
        return;
      }
      const updated = await validatorService.ignoreKey(
        String(req.params.keyId),
        parsed.data.durationMinutes,
      );
      if (!updated) {
        res.status(404).json({ error: 'API key not found' });
        return;
      }
      const { encryptedKey: _enc, ...safeKey } = updated;
      res.json({ key: safeKey });
    }),
  );

  router.post(
    '/keys/:keyId/unignore',
    asyncHandler(async (req: Request, res: Response) => {
      const updated = await validatorService.unignoreKey(String(req.params.keyId));
      if (!updated) {
        res.status(404).json({ error: 'API key not found' });
        return;
      }
      const { encryptedKey: _enc, ...safeKey } = updated;
      res.json({ key: safeKey });
    }),
  );

  router.put(
    '/models/:providerId/:modelId(*)',
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = UpdateModelSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.message });
        return;
      }

      const models = (await store.getModels()) || [];
      const idx = models.findIndex(
        (m) => m.providerId === req.params.providerId && m.id === req.params.modelId,
      );
      if (idx === -1) {
        res.status(404).json({ error: 'Model not found in catalog' });
        return;
      }

      const current = models[idx];
      models[idx] = {
        ...current,
        enabled: parsed.data.enabled ?? current.enabled,
        weight: parsed.data.weight ?? current.weight,
        tier: parsed.data.tier ?? current.tier,
        isClassifier: parsed.data.isClassifier ?? current.isClassifier,
        limits: parsed.data.limits
          ? {
              ...current.limits,
              rpm: parsed.data.limits.rpm !== undefined ? parsed.data.limits.rpm : current.limits.rpm,
              rpd: parsed.data.limits.rpd !== undefined ? parsed.data.limits.rpd : current.limits.rpd,
              tpm: parsed.data.limits.tpm !== undefined ? parsed.data.limits.tpm : current.limits.tpm,
              tpd: parsed.data.limits.tpd !== undefined ? parsed.data.limits.tpd : current.limits.tpd,
            }
          : current.limits,
      };

      await store.saveModels(models);
      auditLogger.emitDashboardEvent('quota', { modelId: current.id });
      res.json({ model: models[idx] });
    }),
  );

  const handleAnalyzerOrRoutingPut = asyncHandler(async (req: Request, res: Response) => {
    const parsed = UpdateRoutingAndAnalyzerSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.message });
      return;
    }

    const settings = await store.getGatewaySettings();
    if (!settings) {
      res.status(500).json({ error: 'Gateway settings not initialized' });
      return;
    }

    applyAnalyzerAndRoutingPatch(settings, parsed.data);
    await store.saveGatewaySettings(settings);
    res.json({ settings });
  });

  router.put('/analyzer', handleAnalyzerOrRoutingPut);
  router.put('/routing', handleAnalyzerOrRoutingPut);

  router.put(
    '/security',
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = UpdateSecuritySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.message });
        return;
      }

      if (parsed.data.webhookUrl) {
        try {
          validateSafeUpstreamUrl(parsed.data.webhookUrl, {
            allowLoopbackHttp: false,
            label: 'Webhook URL',
          });
        } catch (err) {
          res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
          return;
        }
      }

      const settings = await store.getGatewaySettings();
      if (!settings) {
        res.status(500).json({ error: 'Gateway settings not initialized' });
        return;
      }

      settings.security = {
        ...settings.security,
        gatewayApiKeys: parsed.data.gatewayApiKeys ?? settings.security.gatewayApiKeys,
        redactSecretsInLogs: parsed.data.redactSecretsInLogs ?? settings.security.redactSecretsInLogs,
        logRetentionMax: parsed.data.logRetentionMax ?? settings.security.logRetentionMax,
        auditBodyMode: parsed.data.auditBodyMode ?? settings.security.auditBodyMode,
        webhookUrl:
          parsed.data.webhookUrl === undefined ? settings.security.webhookUrl : parsed.data.webhookUrl,
      };

      await store.saveGatewaySettings(settings);
      res.json({ settings });
    }),
  );

  router.get(
    '/chains',
    asyncHandler(async (_req: Request, res: Response) => {
      const combos = await store.getRoutingCombos();
      res.json({ combos });
    }),
  );

  router.put(
    '/chains',
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = SaveCombosSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.message });
        return;
      }

      const providers = (await store.getProviders()) || [];
      const providerMap = new Map(providers.map((p) => [p.id, p]));
      for (const combo of parsed.data.combos) {
        if (combo.requirePrivacy) {
          for (const leg of combo.legs) {
            const p = providerMap.get(leg.providerId);
            if (!p || (p.trainsOnPrompts !== false && p.authMode !== 'local')) {
              res.status(400).json({
                error: `Combo '${combo.name}' requires privacy, but leg '${leg.providerId}/${leg.modelId}' trains on prompts or is unverified`,
              });
              return;
            }
          }
        }
      }

      const combosToSave: RoutingCombo[] = parsed.data.combos;
      await store.saveRoutingCombos(combosToSave);
      res.json({ combos: combosToSave });
    }),
  );

  router.delete(
    '/chains/:name',
    asyncHandler(async (req: Request, res: Response) => {
      const name = String(req.params.name);
      const combos = await store.getRoutingCombos();
      const filtered = combos.filter((c) => c.name !== name);
      if (filtered.length === combos.length) {
        res.status(404).json({ error: `Combo '${name}' not found` });
        return;
      }
      await store.saveRoutingCombos(filtered);
      res.json({ deleted: true, name });
    }),
  );

  // Scoped Agent Key Management (T065)
  router.get(
    '/agent-keys',
    asyncHandler(async (_req: Request, res: Response) => {
      const scopedKeys = await store.getScopedAgentKeys();
      const sanitized = scopedKeys.map(({ tokenHash: _hash, ...rest }) => rest);
      res.json({ keys: sanitized });
    }),
  );

  router.post(
    '/agent-keys',
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = CreateAgentKeySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.message });
        return;
      }

      const generated = generateScopedAgentToken();
      const newEntry: ScopedAgentKey = {
        id: generated.id,
        label: parsed.data.label,
        tokenHash: generated.tokenHash,
        maskedPreview: generated.maskedPreview,
        role: parsed.data.role,
        dailyRequestLimit: parsed.data.dailyRequestLimit,
        dailyTokenLimit: parsed.data.dailyTokenLimit,
        requirePrivacy: parsed.data.requirePrivacy,
        enabled: true,
        createdAt: new Date().toISOString(),
      };

      const existing = await store.getScopedAgentKeys();
      existing.push(newEntry);
      await store.saveScopedAgentKeys(existing);

      const { tokenHash: _hash, ...safeKey } = newEntry;
      auditLogger.logSystem('info', 'Minted new scoped agent token', {
        id: newEntry.id,
        label: newEntry.label,
        role: newEntry.role,
      });
      res.status(201).json({
        rawToken: generated.rawToken,
        key: safeKey,
      });
    }),
  );

  router.delete(
    '/agent-keys/:keyId',
    asyncHandler(async (req: Request, res: Response) => {
      const keyId = String(req.params.keyId);
      const existing = await store.getScopedAgentKeys();
      const next = existing.filter((k) => k.id !== keyId);
      if (next.length === existing.length) {
        res.status(404).json({ error: 'Scoped agent key not found' });
        return;
      }
      await store.saveScopedAgentKeys(next);
      res.json({ deleted: true, keyId });
    }),
  );

  // Non-Secret Configuration Backup & SSRF-Validated Restore (T065)
  router.get(
    '/backup',
    asyncHandler(async (_req: Request, res: Response) => {
      const [providers, models, settings, combos] = await Promise.all([
        store.getProviders(),
        store.getModels(),
        store.getGatewaySettings(),
        store.getRoutingCombos(),
      ]);

      const safeSettings = settings
        ? {
            ...settings,
            security: {
              ...settings.security,
              gatewayApiKeys: [],
              webhookUrl: null,
            },
          }
        : null;

      res.json({
        version: 2,
        exportedAt: new Date().toISOString(),
        providers: providers || [],
        models: models || [],
        combos: combos || [],
        settings: safeSettings,
      });
    }),
  );

  router.post(
    '/restore',
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = RestoreBackupSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.message });
        return;
      }

      const { providers, models, combos, settings: incomingSettings } = parsed.data;

      let validatedProviders: ProviderConfig[] | undefined;
      if (providers) {
        validatedProviders = [];
        for (const rawProv of providers) {
          const prov = rawProv as unknown as ProviderConfig;
          if (!prov.id || !prov.baseUrl) {
            res.status(400).json({ error: 'Every restored provider must include id and baseUrl' });
            return;
          }
          const authMode =
            prov.authMode ?? (prov.requiresApiKey ? 'api_key' : String(prov.id).includes('local') ? 'local' : 'keyless');
          try {
            validateSafeUpstreamUrl(prov.baseUrl, {
              allowLoopbackHttp: authMode === 'local',
              label: `Restored provider (${prov.id}) baseUrl`,
            });
            if (prov.egressProxyUrl) {
              validateSafeUpstreamUrl(prov.egressProxyUrl, {
                allowLoopbackHttp: true,
                allowSocks5: true,
                label: `Restored provider (${prov.id}) egressProxyUrl`,
              });
            }
          } catch (err) {
            res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
            return;
          }
          validatedProviders.push(normalizeProviderDefaults(prov));
        }
      }

      if (incomingSettings?.security?.webhookUrl) {
        try {
          validateSafeUpstreamUrl(incomingSettings.security.webhookUrl, {
            allowLoopbackHttp: false,
            label: 'Restored webhookUrl',
          });
        } catch (err) {
          res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
          return;
        }
      }

      if (validatedProviders) {
        await store.saveProviders(validatedProviders);
      }

      if (models) {
        const normalizedModels = models.map((m) =>
          normalizeCatalogModelDefaults(m as unknown as CatalogModelConfig),
        );
        await store.saveModels(normalizedModels);
      }

      if (combos) {
        await store.saveRoutingCombos(combos as unknown as RoutingCombo[]);
      }

      if (incomingSettings) {
        const current = await store.getGatewaySettings();
        if (current) {
          const merged: GatewaySettings = {
            analyzer: { ...current.analyzer, ...(incomingSettings.analyzer as Partial<GatewaySettings['analyzer']>) },
            routing: { ...current.routing, ...(incomingSettings.routing as Partial<GatewaySettings['routing']>) },
            contextSaver: {
              ...current.contextSaver,
              ...(incomingSettings.contextSaver as Partial<GatewaySettings['contextSaver']>),
            },
            responseCache: {
              ...current.responseCache,
              ...(incomingSettings.responseCache as Partial<GatewaySettings['responseCache']>),
            },
            security: {
              ...current.security,
              redactSecretsInLogs:
                incomingSettings.security?.redactSecretsInLogs ?? current.security.redactSecretsInLogs,
              logRetentionMax:
                incomingSettings.security?.logRetentionMax ?? current.security.logRetentionMax,
              auditBodyMode:
                incomingSettings.security?.auditBodyMode ?? current.security.auditBodyMode,
              // Preserve existing gatewayApiKeys & secrets across non-secret restore
              gatewayApiKeys: current.security.gatewayApiKeys,
              webhookUrl:
                incomingSettings.security?.webhookUrl !== undefined
                  ? incomingSettings.security.webhookUrl
                  : current.security.webhookUrl,
            },
          };
          await store.saveGatewaySettings(merged);
        }
      }

      res.json({
        restored: true,
        providersCount: validatedProviders?.length ?? 0,
        modelsCount: models?.length ?? 0,
        combosCount: combos?.length ?? 0,
      });
    }),
  );

  return router;
}
