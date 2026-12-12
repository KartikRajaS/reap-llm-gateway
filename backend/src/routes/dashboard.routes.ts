import { Request, Response, Router } from 'express';
import { AuditLoggerService } from '../core/auditLogger.service';
import { CatalogSyncService } from '../core/catalogSync.service';
import { QuotaService } from '../core/quota.service';
import { RouterService } from '../core/router.service';
import { requireAdminRole } from '../middleware/auth.middleware';
import { OpenAIMessage } from '../providers/provider.interface';
import { ICacheyStore } from '../storage/cachey.interface';
import { asyncHandler } from './asyncHandler';

export function createDashboardRoutes(deps: {
  store: ICacheyStore;
  quotaService: QuotaService;
  catalogSync: CatalogSyncService;
  auditLogger: AuditLoggerService;
  routerService?: RouterService;
}): Router {
  const router = Router();
  const { store, quotaService, catalogSync, auditLogger, routerService } = deps;

  router.get(
    '/summary',
    asyncHandler(async (_req: Request, res: Response) => {
      const [providers, keys, models, masterCatalog, dailyStats, alerts, quarantines, settings] =
        await Promise.all([
          store.getProviders(),
          store.getApiKeys(),
          store.getModels(),
          store.getMasterCatalog(),
          store.getDailyStats(),
          store.getAlerts(),
          store.getAllQuarantines(),
          store.getGatewaySettings(),
        ]);

      const activeProviders = (providers || []).filter((p) => {
        if (!p.enabled || p.deprecated) return false;
        if (!p.requiresApiKey) return true;
        return keys.some((k) => k.providerId === p.id && !k.ignored && k.status === 'ACTIVE');
      }).length;

      const privacyRoutesActive = (providers || []).filter((p) => {
        if (!p.enabled || p.deprecated) return false;
        if (p.trainsOnPrompts !== false && p.authMode !== 'local') return false;
        if (!p.requiresApiKey) return true;
        return keys.some((k) => k.providerId === p.id && !k.ignored && k.status === 'ACTIVE');
      }).length;

      const activeProviderSet = new Set(
        (providers || []).filter((p) => p.enabled && !p.deprecated).map((p) => p.id),
      );
      const workingModelsToday = (models || []).filter(
        (m) => m.enabled && !m.deprecated && activeProviderSet.has(m.providerId),
      ).length;

      const cacheReads = dailyStats.cacheReadsToday || 0;
      const cacheHits = dailyStats.cacheHitsToday || 0;

      res.json({
        activeProviders,
        totalConfiguredProviders: (providers || []).length,
        workingFreeModelsToday: workingModelsToday,
        totalRequestsToday: dailyStats.totalRequestsToday,
        totalTokensToday: dailyStats.totalTokensToday,
        contextBytesSavedToday: dailyStats.contextBytesSavedToday || 0,
        contextTokensSavedToday: dailyStats.contextTokensSavedToday || 0,
        cacheHitsToday: cacheHits,
        cacheHitRate: cacheReads > 0 ? Math.round((cacheHits / cacheReads) * 100) / 100 : 0,
        failoverEventsToday: dailyStats.failoverEventsToday,
        quarantineEventsToday: dailyStats.quarantineEventsToday,
        activeQuarantinesCount: quarantines.length,
        lastDailySyncAt: masterCatalog?.syncedAt || null,
        alertsCount: alerts.length,
        redisHealthy: store.isHealthy(),
        freeOnlyGuard: settings?.routing.freeOnlyGuard ?? true,
        privacyRoutesActive,
      });
    }),
  );

  router.get(
    '/quotas',
    asyncHandler(async (_req: Request, res: Response) => {
      const [quotas, quarantines] = await Promise.all([
        quotaService.getQuotaMatrix(),
        store.getAllQuarantines(),
      ]);
      res.json({ quotas, quarantines });
    }),
  );

  router.get(
    '/alerts',
    asyncHandler(async (_req: Request, res: Response) => {
      const alerts = await store.getAlerts();
      res.json({ alerts });
    }),
  );

  router.get(
    '/logs',
    asyncHandler(async (req: Request, res: Response) => {
      const page = req.query.page ? Number(req.query.page) : 1;
      const pageSize = req.query.pageSize ? Number(req.query.pageSize) : 25;
      const statusCode = req.query.statusCode ? Number(req.query.statusCode) : undefined;

      const result = await store.queryAuditLogs({
        agentId: typeof req.query.agentId === 'string' ? req.query.agentId : undefined,
        providerId: typeof req.query.providerId === 'string' ? req.query.providerId : undefined,
        modelId: typeof req.query.modelId === 'string' ? req.query.modelId : undefined,
        severity: typeof req.query.severity === 'string' ? req.query.severity : undefined,
        statusCode,
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        page,
        pageSize,
      });

      // The console polls this list, so keep bodies out of it; GET /logs/:id returns the full entry.
      res.json({
        ...result,
        items: result.items.map((item) => ({ ...item, prompt: null, output: null })),
      });
    }),
  );

  router.get(
    '/logs/:id',
    asyncHandler(async (req: Request, res: Response) => {
      const entry = await store.getAuditLogById(String(req.params.id));
      if (!entry) {
        res.status(404).json({ error: 'Audit log entry not found' });
        return;
      }
      res.json({ entry });
    }),
  );

  router.post(
    '/logs/:id/replay',
    requireAdminRole,
    asyncHandler(async (req: Request, res: Response) => {
      if (!routerService) {
        res.status(503).json({ error: 'Router service unavailable for replay' });
        return;
      }

      const entry = await store.getAuditLogById(String(req.params.id));
      if (!entry) {
        res.status(404).json({ error: 'Audit log entry not found' });
        return;
      }

      if (entry.auditBodyMode === 'metadata_only' || !entry.prompt) {
        res.status(400).json({
          error: 'Cannot replay metadata_only audit log entry with stripped prompt body',
        });
        return;
      }

      let messages: OpenAIMessage[] = [];
      if (Array.isArray(entry.prompt)) {
        messages = entry.prompt as OpenAIMessage[];
      } else if (typeof entry.prompt === 'object') {
        const promptObj = entry.prompt as { messages?: OpenAIMessage[]; input?: string };
        if (Array.isArray(promptObj.messages)) {
          messages = promptObj.messages;
        } else if (typeof promptObj.input === 'string') {
          messages = [{ role: 'user', content: promptObj.input }];
        }
      } else if (typeof entry.prompt === 'string') {
        messages = [{ role: 'user', content: entry.prompt }];
      }

      if (messages.length === 0) {
        res.status(400).json({ error: 'Logged request has no replayable messages' });
        return;
      }

      const overrideModel =
        typeof req.body?.model === 'string' && req.body.model.trim()
          ? req.body.model.trim()
          : entry.requestedModel || 'auto';

      const replayStartMs = Date.now();
      const routed = await routerService.routeChatCompletion({
        request: {
          model: overrideModel,
          messages,
          stream: false,
        },
        requirePrivacy:
          req.authContext?.requirePrivacy ||
          String(req.headers['x-reap-privacy'] || '').toLowerCase() === 'true' ||
          entry.routingProfile === 'auto:private',
        bypassCache: true,
        protocol: 'openai_chat',
      });
      const replayedLatencyMs = Date.now() - replayStartMs;

      if (!routed.ok) {
        res.status(routed.statusCode).json({
          originalLogId: entry.id,
          originalProviderId: entry.providerId,
          originalModelId: entry.modelId,
          originalLatencyMs: entry.latencyMs,
          replayedProviderId: 'none',
          replayedModelId: 'none',
          replayedLatencyMs,
          statusCode: routed.statusCode,
          output: '',
          error: routed.error,
        });
        return;
      }

      const data = routed.upstream.data || {};
      const choices = data.choices as
        | Array<{ message?: { content?: string | null; tool_calls?: unknown[] } }>
        | undefined;
      const msg = choices?.[0]?.message;
      const output =
        typeof msg?.content === 'string'
          ? msg.content
          : msg?.tool_calls
            ? JSON.stringify(msg.tool_calls)
            : '';

      const usage = data.usage as
        | { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
        | undefined;
      const totalTokens = usage?.total_tokens ?? routed.estimatedInputTokens;
      await quotaService.recordActualUsage(
        routed.provider,
        routed.model.id,
        routed.keyId,
        totalTokens,
        routed.estimatedInputTokens,
      );

      res.json({
        originalLogId: entry.id,
        originalProviderId: entry.providerId,
        originalModelId: entry.modelId,
        originalLatencyMs: entry.latencyMs,
        replayedProviderId: routed.provider.id,
        replayedModelId: routed.model.id,
        replayedLatencyMs,
        statusCode: routed.upstream.statusCode,
        output,
      });
    }),
  );

  router.post(
    '/sync',
    requireAdminRole,
    asyncHandler(async (_req: Request, res: Response) => {
      const result = await catalogSync.syncDailyMasterCatalog();
      res.json(result);
    }),
  );

  router.get('/stream', (_req: Request, res: Response) => {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);

    const onEvent = (evt: { type: string; payload: unknown; timestamp: string }) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
    };

    auditLogger.events.on('dashboard_event', onEvent);

    const heartbeat = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`: heartbeat\n\n`);
    }, 20000);

    const cleanup = () => {
      clearInterval(heartbeat);
      auditLogger.events.off('dashboard_event', onEvent);
    };

    res.on('close', cleanup);
    res.on('error', cleanup);
  });

  return router;
}
