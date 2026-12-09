import crypto from 'crypto';
import { Request, Response, Router } from 'express';
import { AuditLogEntry } from '../config/freeTierCatalog';
import { AuditLoggerService } from '../core/auditLogger.service';
import { ContextTrimmerService } from '../core/contextTrimmer.service';
import { QuotaService } from '../core/quota.service';
import { RouterService } from '../core/router.service';
import {
  anthropicToCanonical,
  canonicalToAnthropicJson,
  canonicalToAnthropicSse,
  estimateAnthropicInputTokens,
} from '../protocols/anthropic.translator';
import { ICacheyStore } from '../storage/cachey.interface';
import { asyncHandler } from './asyncHandler';
import { applyReapResponseHeaders, formatRoutingProfile } from './openai.routes';

export function createAnthropicRoutes(deps: {
  store: ICacheyStore;
  routerService: RouterService;
  quotaService: QuotaService;
  auditLogger: AuditLoggerService;
  contextTrimmer: ContextTrimmerService;
}): Router {
  const router = Router();
  const { store, routerService, quotaService, auditLogger, contextTrimmer } = deps;

  router.post('/messages/count_tokens', (req: Request, res: Response) => {
    const body = (req.body || {}) as {
      system?: unknown;
      messages?: Array<{ role: string; content: unknown }>;
      tools?: unknown[];
    };
    const input_tokens = estimateAnthropicInputTokens(body);
    res.json({ input_tokens });
  });

  router.post(
    '/messages',
    asyncHandler(async (req: Request, res: Response) => {
      const startMs = Date.now();
      const auditId = crypto.randomUUID();
      const rawBody = (req.body || {}) as Record<string, unknown>;

      if (!Array.isArray(rawBody.messages) || rawBody.messages.length === 0) {
        res.status(400).json({
          type: 'error',
          error: { type: 'invalid_request_error', message: 'messages array is required' },
        });
        return;
      }

      const requestedModel = String(rawBody.model || 'auto');
      const canonical = anthropicToCanonical(rawBody);
      const settings = await store.getGatewaySettings();
      const trimResult = contextTrimmer.trimMessages(canonical.messages, settings?.contextSaver);
      canonical.messages = trimResult.messages;
      const contextSavings = contextTrimmer.toContextSavings(trimResult);

      const abortController = new AbortController();
      let clientDisconnected = false;
      const onClose = () => {
        if (!res.writableEnded) {
          clientDisconnected = true;
          abortController.abort();
        }
      };
      res.on('close', onClose);
      res.on('error', onClose);

    const bypassCache =
      req.headers['x-reap-cache'] === 'bypass' ||
      String(req.headers['cache-control'] || '').includes('no-cache') ||
      String(req.headers['cache-control'] || '').includes('no-store');
    const headerPrivacy = String(req.headers['x-reap-privacy'] || '').toLowerCase() === 'true';
    const headerSpread = String(req.headers['x-reap-spread'] || '').toLowerCase() === 'true';
    const explicitSticky = String(req.headers['x-reap-sticky'] || '').toLowerCase() === 'true';
    const stickySessionKey =
      explicitSticky && req.headers['x-session-id']
        ? String(req.headers['x-session-id'])
        : undefined;

    const routeResult = await routerService.routeChatCompletion({
      request: canonical,
      signal: abortController.signal,
      requirePrivacy: req.authContext?.requirePrivacy || headerPrivacy,
      spreadSession: headerSpread,
      sessionKey: stickySessionKey,
      bypassCache,
      protocol: 'anthropic_messages',
    });

    const agentCtx = req.agentContext || {
      agentId: 'claude-code',
      agentName: 'Anthropic Client',
      place: { ip: req.ip || '127.0.0.1', host: req.hostname || 'localhost' },
      timestamp: new Date().toISOString(),
      epochMs: Date.now(),
    };

    if (!routeResult.ok) {
      await auditLogger.recordRequestAudit({
        id: auditId,
        timestamp: agentCtx.timestamp,
        epochMs: agentCtx.epochMs,
        agentId: agentCtx.agentId,
        agentName: agentCtx.agentName,
        place: agentCtx.place,
        protocol: 'anthropic_messages',
        routingProfile: formatRoutingProfile(canonical.model, routeResult.analysis.selectedStrategy),
        requestedModel,
        providerId: 'none',
        modelId: 'none',
        keyId: 'none',
        apiKeyAlias: 'none',
        severity: routeResult.analysis.severity,
        priority: routeResult.analysis.priority,
        taskType: routeResult.analysis.taskType,
        weight: routeResult.analysis.weight,
        routingReason: routeResult.error,
        analysis: routeResult.analysis,
        prompt: canonical.messages,
        output: routeResult.error,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        latencyMs: Date.now() - startMs,
        contextSavings,
        statusCode: routeResult.statusCode,
        isStreaming: Boolean(canonical.stream),
        attempts: routeResult.attempts,
      } satisfies AuditLogEntry);

      res.status(routeResult.statusCode).json({
        type: 'error',
        error: {
          type: 'api_error',
          message: routeResult.error,
        },
      });
      return;
    }

    const {
      provider,
      model,
      keyId,
      keyAlias,
      analysis,
      routingReason,
      attempts,
      estimatedInputTokens,
      hedged = false,
      ttftMs,
      upstream,
    } = routeResult;

    if (!upstream.isStream || !upstream.stream) {
      const anthropicResp = canonicalToAnthropicJson(
        upstream.data || {},
        model.id,
        canonical.tools,
      );
      const cacheStatus = routeResult.cacheStatus || 'MISS';
      const inputTokens = anthropicResp.usage.input_tokens || estimatedInputTokens;
      const outputTokens = anthropicResp.usage.output_tokens;
      const totalTokens = inputTokens + outputTokens;

      if (cacheStatus === 'MISS' || cacheStatus === 'BYPASS') {
        await quotaService.recordActualUsage(provider, model.id, keyId, totalTokens, estimatedInputTokens);
      }

      await auditLogger.recordRequestAudit({
        id: auditId,
        timestamp: agentCtx.timestamp,
        epochMs: agentCtx.epochMs,
        agentId: agentCtx.agentId,
        agentName: agentCtx.agentName,
        place: agentCtx.place,
        protocol: 'anthropic_messages',
        routingProfile: formatRoutingProfile(canonical.model, routeResult.analysis.selectedStrategy),
        requestedModel,
        providerId: provider.id,
        modelId: model.id,
        keyId,
        apiKeyAlias: keyAlias,
        severity: analysis.severity,
        priority: analysis.priority,
        taskType: analysis.taskType,
        weight: analysis.weight,
        routingReason,
        analysis,
        prompt: canonical.messages,
        output: JSON.stringify(anthropicResp.content),
        inputTokens,
        outputTokens,
        totalTokens,
        latencyMs: Date.now() - startMs,
        ttftMs: ttftMs ?? Date.now() - startMs,
        hedged,
        cacheStatus,
        contextSavings,
        statusCode: 200,
        isStreaming: false,
        attempts,
      });

      applyReapResponseHeaders(res, {
        providerId: provider.id,
        modelId: model.id,
        keyAlias,
        severity: analysis.severity,
        profile: formatRoutingProfile(canonical.model, analysis.selectedStrategy),
        hops: attempts.length,
        hedged,
        cacheStatus,
        contextSavedBytes: trimResult.bytesSaved,
      });
      res.status(200).json(anthropicResp);
      return;
    }

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    applyReapResponseHeaders(res, {
      providerId: provider.id,
      modelId: model.id,
      keyAlias,
      severity: analysis.severity,
      profile: formatRoutingProfile(canonical.model, analysis.selectedStrategy),
      hops: attempts.length,
      hedged,
      cacheStatus: 'BYPASS',
      contextSavedBytes: trimResult.bytesSaved,
    });
    res.flushHeaders();

    let assembledOutput = '';
    let finalIn = estimatedInputTokens;
    let finalOut = 1;
    let streamErrored = false;
    let streamErrorMsg = 'Anthropic upstream stream interrupted post-commit';

    try {
      for await (const frame of canonicalToAnthropicSse(upstream.stream, {
        model: model.id,
        estimatedInputTokens,
        idleTimeoutMs: settings?.routing.upstreamTimeoutMs ?? 60000,
        signal: abortController.signal,
      })) {
        if (frame.error) {
          streamErrored = true;
          streamErrorMsg = 'Anthropic upstream SSE stream error';
        }
        if (res.writableEnded || res.destroyed) break;
        res.write(frame.sse);
        assembledOutput = frame.assembledOutput;
        if (frame.inputTokens !== undefined) finalIn = frame.inputTokens;
        if (frame.outputTokens !== undefined) finalOut = frame.outputTokens;
      }
    } catch (err) {
      streamErrored = true;
      const errMsg = err instanceof Error ? err.message : String(err);
      streamErrorMsg = errMsg;
      auditLogger.logSystem('warn', 'Anthropic streaming proxy interrupted post-commit', {
        auditId,
        providerId: provider.id,
        modelId: model.id,
        error: errMsg,
      });
    } finally {
      if (!res.writableEnded && !res.destroyed) res.end();
      const streamLatencyMs = Date.now() - startMs;
      await routerService.recordStreamLatency(provider, model.id, keyId, streamLatencyMs);
      if (streamErrored && !clientDisconnected) {
        await routerService.recordPostCommitStreamFailure({
          provider,
          modelId: model.id,
          keyId,
          error: streamErrorMsg,
          latencyMs: streamLatencyMs,
          sessionKey: stickySessionKey,
        });
      }
      const totalTokens = finalIn + finalOut;
      await quotaService.recordActualUsage(provider, model.id, keyId, totalTokens, estimatedInputTokens);
      await auditLogger.recordRequestAudit({
        id: auditId,
        timestamp: agentCtx.timestamp,
        epochMs: agentCtx.epochMs,
        agentId: agentCtx.agentId,
        agentName: agentCtx.agentName,
        place: agentCtx.place,
        protocol: 'anthropic_messages',
        routingProfile: formatRoutingProfile(canonical.model, routeResult.analysis.selectedStrategy),
        requestedModel,
        providerId: provider.id,
        modelId: model.id,
        keyId,
        apiKeyAlias: keyAlias,
        severity: analysis.severity,
        priority: analysis.priority,
        taskType: analysis.taskType,
        weight: analysis.weight,
        routingReason: streamErrored ? `${routingReason} [STREAM_INTERRUPTED]` : routingReason,
        analysis,
        prompt: canonical.messages,
        output: assembledOutput,
        inputTokens: finalIn,
        outputTokens: finalOut,
        totalTokens,
        latencyMs: Date.now() - startMs,
        ttftMs: ttftMs ?? Date.now() - startMs,
        hedged,
        cacheStatus: 'BYPASS',
        contextSavings,
        statusCode: streamErrored ? 502 : 200,
        isStreaming: true,
        attempts,
      });
    }
    }),
  );

  return router;
}
