import express, { Express, Request, Response } from 'express';
import { env } from './config/env';
import { AuditLoggerService } from './core/auditLogger.service';
import { CatalogSyncService } from './core/catalogSync.service';
import { CircuitBreakerService } from './core/circuitBreaker.service';
import { ConformanceService } from './core/conformance.service';
import { ContextTrimmerService } from './core/contextTrimmer.service';
import { DiagnosticsService } from './core/diagnostics.service';
import { McpToolDispatcher } from './core/mcp.service';
import { PromptAnalyzerService } from './core/promptAnalyzer.service';
import { QuotaService } from './core/quota.service';
import { ResponseCacheService } from './core/responseCache.service';
import { RouterService } from './core/router.service';
import { ValidatorService } from './core/validator.service';
import { agentContextMiddleware } from './middleware/agentContext.middleware';
import {
  AccessPolicy,
  buildAccessPolicyFromEnv,
  createResolvedPeers,
  ResolvedPeers,
} from './middleware/clientAddress';
import { authStatusHandler, firstRunTokenHandler } from './routes/auth.routes';
import {
  createAuthMiddleware,
  ExternalAuthHook,
  requireAdminRole,
} from './middleware/auth.middleware';
import { applySecurityMiddleware, errorHandlerMiddleware } from './middleware/security.middleware';
import { createAnthropicRoutes } from './routes/anthropic.routes';
import { asyncHandler } from './routes/asyncHandler';
import { createDashboardRoutes } from './routes/dashboard.routes';
import { createDiagnosticsRoutes } from './routes/diagnostics.routes';
import { createMcpRoutes } from './routes/mcp.routes';
import { createOpenAIRoutes } from './routes/openai.routes';
import { createSettingsRoutes } from './routes/settings.routes';
import { ICacheyStore } from './storage/cachey.interface';

export interface GatewayContainer {
  app: Express;
  store: ICacheyStore;
  auditLogger: AuditLoggerService;
  validatorService: ValidatorService;
  quotaService: QuotaService;
  circuitBreaker: CircuitBreakerService;
  promptAnalyzer: PromptAnalyzerService;
  routerService: RouterService;
  catalogSync: CatalogSyncService;
  contextTrimmer: ContextTrimmerService;
  conformanceService: ConformanceService;
  diagnosticsService: DiagnosticsService;
  responseCache: ResponseCacheService;
  mcpDispatcher: McpToolDispatcher;
  accessPeers: ResolvedPeers;
}

export function createGatewayApp(
  store: ICacheyStore,
  options?: { externalAuthHook?: ExternalAuthHook; accessPolicy?: AccessPolicy },
): GatewayContainer {
  const app = express();
  const accessPolicy = options?.accessPolicy ?? buildAccessPolicyFromEnv();
  const accessPeers = createResolvedPeers(accessPolicy);
  // Believe X-Forwarded-For only when the direct peer is a named trusted proxy (secure-by-default FR-005).
  app.set('trust proxy', (address: string) => accessPeers.trustedProxies.matches(address));

  applySecurityMiddleware(app);

  const auditLogger = new AuditLoggerService(store);
  const validatorService = new ValidatorService(store, auditLogger);
  const quotaService = new QuotaService(store);
  const circuitBreaker = new CircuitBreakerService(store, validatorService, auditLogger);
  const promptAnalyzer = new PromptAnalyzerService(store, quotaService, circuitBreaker);
  const responseCache = new ResponseCacheService(store);
  const routerService = new RouterService(store, promptAnalyzer, quotaService, circuitBreaker, {
    responseCache,
  });
  const catalogSync = new CatalogSyncService(store, quotaService, circuitBreaker, auditLogger);
  const contextTrimmer = new ContextTrimmerService();
  const conformanceService = new ConformanceService(store, auditLogger);
  const diagnosticsService = new DiagnosticsService(store, auditLogger);
  const mcpDispatcher = new McpToolDispatcher(store, routerService, quotaService);

  const authMiddleware = createAuthMiddleware(store, options?.externalAuthHook, {
    policy: accessPolicy,
    peers: accessPeers,
    onRefusal: (code, req) =>
      auditLogger.logSystem('warn', 'Gateway request refused', {
        code,
        method: req.method,
        path: req.path,
      }),
  });
  const authRouteDeps = { store, policy: accessPolicy, peers: accessPeers, auditLogger };

  app.get(
    '/health',
    asyncHandler(async (_req: Request, res: Response) => {
      const redisOk = await store.ping();
      res.status(redisOk ? 200 : 503).json({
        status: redisOk ? 'ok' : 'degraded',
        service: 'reap-llm-gateway',
        redisHealthy: redisOk,
        timestamp: new Date().toISOString(),
      });
    }),
  );

  app.get('/healthz', (_req: Request, res: Response) => {
    res.status(200).json({
      status: 'alive',
      service: 'reap-llm-gateway',
      timestamp: new Date().toISOString(),
    });
  });

  app.get(
    '/readyz',
    asyncHandler(async (_req: Request, res: Response) => {
      const [redisOk, providers, keys, models] = await Promise.all([
        store.ping(),
        store.getProviders(),
        store.getApiKeys(),
        store.getModels(),
      ]);
      const activeProviderIds = new Set(
        (providers || [])
          .filter((p) => {
            if (!p.enabled || p.deprecated) return false;
            if (!p.requiresApiKey) return true;
            return keys.some((k) => k.providerId === p.id && !k.ignored && k.status === 'ACTIVE');
          })
          .map((p) => p.id),
      );
      const activeRoutes = (models || []).filter(
        (m) => m.enabled && !m.deprecated && activeProviderIds.has(m.providerId),
      ).length;

      const ready = redisOk && activeRoutes > 0;
      res.status(ready ? 200 : 503).json({
        status: ready ? 'ready' : 'not_ready',
        redisHealthy: redisOk,
        activeRoutes,
        timestamp: new Date().toISOString(),
      });
    }),
  );

  app.get('/api/auth/status', asyncHandler(authStatusHandler(authRouteDeps)));
  app.post(
    '/api/auth/first-run-token',
    authMiddleware,
    asyncHandler(firstRunTokenHandler(authRouteDeps)),
  );

  app.use('/v1', authMiddleware, agentContextMiddleware);

  app.use(
    '/v1',
    createOpenAIRoutes({
      store,
      routerService,
      quotaService,
      auditLogger,
      circuitBreaker,
      contextTrimmer,
    }),
  );

  app.use(
    '/v1',
    createAnthropicRoutes({
      store,
      routerService,
      quotaService,
      auditLogger,
      contextTrimmer,
    }),
  );

  app.use(
    '/api/dashboard',
    authMiddleware,
    createDashboardRoutes({
      store,
      quotaService,
      catalogSync,
      auditLogger,
      routerService,
    }),
  );

  app.use(
    '/api/settings',
    authMiddleware,
    requireAdminRole,
    createSettingsRoutes({
      store,
      validatorService,
      auditLogger,
    }),
  );

  app.use(
    '/api/diagnostics',
    authMiddleware,
    createDiagnosticsRoutes({
      store,
      diagnosticsService,
      conformanceService,
    }),
  );

  if (env.mcpEnabled) {
    app.use('/mcp', authMiddleware, agentContextMiddleware, createMcpRoutes(mcpDispatcher));
  }

  app.use(['/api', '/v1', '/mcp'], (req: Request, res: Response) => {
    res.status(404).json({
      error: {
        message: `Route not found: ${req.method} ${req.originalUrl || req.url}`,
        type: 'not_found_error',
        code: 404,
      },
    });
  });

  app.use(errorHandlerMiddleware);

  return {
    app,
    store,
    auditLogger,
    validatorService,
    quotaService,
    circuitBreaker,
    promptAnalyzer,
    routerService,
    catalogSync,
    contextTrimmer,
    conformanceService,
    diagnosticsService,
    responseCache,
    mcpDispatcher,
    accessPeers,
  };
}
