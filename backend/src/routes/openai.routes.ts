import crypto from 'crypto';
import { Request, Response, Router } from 'express';
import { z } from 'zod';
import { AuditLogEntry } from '../config/freeTierCatalog';
import { AuditLoggerService } from '../core/auditLogger.service';
import { CircuitBreakerService } from '../core/circuitBreaker.service';
import { ContextTrimmerService } from '../core/contextTrimmer.service';
import { extractTextContent } from '../core/promptAnalyzer.service';
import { QuotaService } from '../core/quota.service';
import { RouterService } from '../core/router.service';
import { ThinkTagFilter, ToolCallRescuer, readStreamChunkWithIdleTimeout } from '../core/stream.service';
import {
  canonicalToResponsesJson,
  canonicalToResponsesSse,
  responsesToCanonical,
} from '../protocols/responses.translator';
import { ChatCompletionRequest, EmbeddingsRequest } from '../providers/provider.interface';
import { ICacheyStore } from '../storage/cachey.interface';
import { asyncHandler } from './asyncHandler';

export function formatRoutingProfile(requestedModel: string, selectedStrategy?: string): string {
  const lower = requestedModel.trim().toLowerCase();
  if ((lower === '' || lower === 'auto' || lower.startsWith('auto:')) && selectedStrategy) {
    return `auto -> ${selectedStrategy}`;
  }
  return requestedModel || 'auto';
}

export function applyReapResponseHeaders(
  res: Response,
  meta: {
    providerId: string;
    modelId: string;
    keyAlias: string;
    severity: string;
    profile: string;
    hops: number;
    hedged: boolean;
    cacheStatus: 'HIT' | 'COALESCED' | 'MISS' | 'BYPASS';
    contextSavedBytes?: number;
  },
): void {
  res.setHeader('X-REAP-Provider', meta.providerId);
  res.setHeader('X-REAP-Model', meta.modelId);
  res.setHeader('X-REAP-Key-Alias', meta.keyAlias);
  res.setHeader('X-REAP-Severity', meta.severity);
  res.setHeader('X-REAP-Profile', meta.profile);
  res.setHeader('X-REAP-Hops', String(Math.max(1, meta.hops)));
  res.setHeader('X-REAP-Hedged', String(meta.hedged));
  res.setHeader('X-REAP-Cache', meta.cacheStatus);
  res.setHeader('X-REAP-Context-Saved-Bytes', String(meta.contextSavedBytes ?? 0));
}

const ChatCompletionBodySchema = z
  .object({
    model: z.string().optional().default('auto'),
    messages: z
      .array(
        z.object({
          role: z.enum(['system', 'developer', 'user', 'assistant', 'tool']),
          content: z.union([z.string(), z.array(z.record(z.unknown())), z.null()]).optional().default(''),
        }).passthrough(),
      )
      .min(1),
    stream: z.boolean().optional().default(false),
    temperature: z.number().optional(),
    max_tokens: z.number().optional(),
    tools: z.array(z.unknown()).optional(),
    tool_choice: z.unknown().optional(),
  })
  .passthrough();

export function createOpenAIRoutes(deps: {
  store: ICacheyStore;
  routerService: RouterService;
  quotaService: QuotaService;
  auditLogger: AuditLoggerService;
  circuitBreaker?: CircuitBreakerService;
  contextTrimmer?: ContextTrimmerService;
}): Router {
  const router = Router();
  const { store, routerService, quotaService, auditLogger } = deps;
  const contextTrimmer = deps.contextTrimmer ?? new ContextTrimmerService();

  router.get(
    '/models',
    asyncHandler(async (req: Request, res: Response) => {
      const [providers, models, keys, combos, quarantines] = await Promise.all([
        store.getProviders(),
        store.getModels(),
        store.getApiKeys(),
        store.getRoutingCombos(),
        store.getAllQuarantines(),
      ]);
      const quarantinedModelKeys = new Set(
        quarantines.filter((q) => q.status === 'QUARANTINED').map((q) => q.key),
      );
      const readyOnly = req.query.ready === 'true';
      const providerMap = new Map((providers || []).map((p) => [p.id, p]));

      const nowEpoch = Math.floor(Date.now() / 1000);
      const virtualProfiles = [
        'auto',
        ...combos.map((c) => `chain:${c.name}`),
      ].map((id) => ({
        id,
        object: 'model',
        created: nowEpoch,
        owned_by: 'reap-gateway',
      }));

      const catalogRows: Array<Record<string, unknown>> = [];
      for (const m of models || []) {
        const p = providerMap.get(m.providerId);
        if (!m.enabled || m.deprecated || !p || !p.enabled || p.deprecated) continue;
        if (quarantinedModelKeys.has(`model:${m.providerId}:${m.id}`)) continue;
        if (readyOnly) {
          if (p.requiresApiKey) {
            const hasActiveKey = keys.some(
              (k) => k.providerId === p.id && !k.ignored && k.status === 'ACTIVE',
            );
            if (!hasActiveKey) continue;
          }
          if (deps.circuitBreaker) {
            const activeKeys = p.requiresApiKey
              ? keys.filter((k) => k.providerId === p.id && !k.ignored && k.status === 'ACTIVE')
              : [{ id: QuotaService.resolveKeyIdForProvider(p) }];
            const anyUnblocked = await Promise.all(
              activeKeys.map((k) => deps.circuitBreaker!.isBlocked(p.id, m.id, k.id)),
            );
            if (anyUnblocked.every(Boolean)) continue;
          }
        }
        catalogRows.push({
          id: m.id,
          object: 'model',
          created: nowEpoch,
          owned_by: m.providerId,
          tier: m.tier,
          weight: m.weight,
          capabilities: m.capabilities,
          trains_on_prompts: p.trainsOnPrompts,
          cost_tier: m.costTier ?? null,
          free_verified: m.isFreeVerified === true,
          context_window: m.contextWindow ?? null,
        });
      }

      res.json({ object: 'list', data: [...virtualProfiles, ...catalogRows] });
    }),
  );

  router.post(
    '/embeddings',
    asyncHandler(async (req: Request, res: Response) => {
      const startMs = Date.now();
      const auditId = crypto.randomUUID();
      const body = (req.body || {}) as Partial<EmbeddingsRequest>;
      if (
        !(
          (typeof body.input === 'string' && body.input.trim().length > 0) ||
          (Array.isArray(body.input) &&
            body.input.length > 0 &&
            body.input.every((item) => typeof item === 'string' && item.trim().length > 0))
        )
      ) {
        res.status(400).json({
          error: {
            message: 'input must be a non-empty string or array of non-empty strings',
            type: 'invalid_request_error',
          },
        });
        return;
      }

      const abortController = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) abortController.abort();
      };
      res.on('close', onClose);
      res.on('error', onClose);

      const agentCtx = req.agentContext || {
        agentId: 'unknown-agent',
        agentName: 'Embeddings Client',
        place: { ip: req.ip || '127.0.0.1', host: req.hostname || 'localhost' },
        timestamp: new Date().toISOString(),
        epochMs: Date.now(),
      };
      const requestedModel = body.model || 'auto';
      const baseAnalysis = {
        severity: 'LOW' as const,
        priority: 2,
        taskType: 'embeddings',
        weight: 2,
        reason: `Embeddings request (${requestedModel})`,
        stage: 'heuristic' as const,
        heuristicScore: 2,
      };

      const result = await routerService.routeEmbeddings({
        request: {
          model: requestedModel,
          input: body.input,
          encoding_format: body.encoding_format,
          dimensions: body.dimensions,
        },
        signal: abortController.signal,
        requirePrivacy: req.authContext?.requirePrivacy,
      });

      if (!result.ok) {
        await auditLogger.recordRequestAudit({
          id: auditId,
          timestamp: agentCtx.timestamp,
          epochMs: agentCtx.epochMs,
          agentId: agentCtx.agentId,
          agentName: agentCtx.agentName,
          place: agentCtx.place,
          protocol: 'openai_embeddings',
          routingProfile: requestedModel,
          requestedModel,
          providerId: 'none',
          modelId: 'none',
          keyId: 'none',
          apiKeyAlias: 'none',
          severity: baseAnalysis.severity,
          priority: baseAnalysis.priority,
          taskType: baseAnalysis.taskType,
          weight: baseAnalysis.weight,
          routingReason: result.error,
          analysis: baseAnalysis,
          prompt: body.input,
          output: result.error,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          latencyMs: Date.now() - startMs,
          statusCode: result.statusCode,
          isStreaming: false,
          attempts: result.attempts || [],
        });
        res.status(result.statusCode).json({ error: { message: result.error, type: 'reap_routing_error' } });
        return;
      }

      const usage = result.upstream.data?.usage as
        | { prompt_tokens?: number; total_tokens?: number }
        | undefined;
      const inputTokens = usage?.prompt_tokens ?? result.estimatedInputTokens;
      const totalTokens = usage?.total_tokens ?? inputTokens;

      await auditLogger.recordRequestAudit({
        id: auditId,
        timestamp: agentCtx.timestamp,
        epochMs: agentCtx.epochMs,
        agentId: agentCtx.agentId,
        agentName: agentCtx.agentName,
        place: agentCtx.place,
        protocol: 'openai_embeddings',
        routingProfile: requestedModel,
        requestedModel,
        providerId: result.provider.id,
        modelId: result.model.id,
        keyId: result.keyId,
        apiKeyAlias: result.keyAlias,
        severity: baseAnalysis.severity,
        priority: baseAnalysis.priority,
        taskType: baseAnalysis.taskType,
        weight: baseAnalysis.weight,
        routingReason: `Embeddings -> ${result.provider.id}/${result.model.id} (key=${result.keyAlias})`,
        analysis: baseAnalysis,
        prompt: body.input,
        output: `embeddings:${Array.isArray(result.upstream.data?.data) ? result.upstream.data!.data.length : 1}`,
        inputTokens,
        outputTokens: 0,
        totalTokens,
        latencyMs: Date.now() - startMs,
        statusCode: 200,
        isStreaming: false,
        attempts: result.attempts,
      });

      applyReapResponseHeaders(res, {
        providerId: result.provider.id,
        modelId: result.model.id,
        keyAlias: result.keyAlias,
        severity: 'LOW',
        profile: 'embeddings',
        hops: result.attempts.length || 1,
        hedged: false,
        cacheStatus: 'MISS',
      });
      res.status(200).json(result.upstream.data);
    }),
  );

  router.post(
    '/responses',
    asyncHandler(async (req: Request, res: Response) => {
      const startMs = Date.now();
      const auditId = crypto.randomUUID();
      const rawBody = (req.body || {}) as Record<string, unknown>;
      if (
        !(
          (typeof rawBody.input === 'string' && rawBody.input.trim().length > 0) ||
          (Array.isArray(rawBody.input) && rawBody.input.length > 0)
        )
      ) {
        res.status(400).json({
          error: {
            message: 'input must be a non-empty string or non-empty array',
            type: 'invalid_request_error',
          },
        });
        return;
      }

      const canonical = responsesToCanonical(rawBody);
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
      protocol: 'openai_responses',
    });

    const agentCtx = req.agentContext || {
      agentId: 'codex-cli',
      agentName: 'Responses Client',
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
        protocol: 'openai_responses',
        routingProfile: formatRoutingProfile(canonical.model, routeResult.analysis.selectedStrategy),
        requestedModel: String(rawBody.model || 'auto'),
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
      });
      res.status(routeResult.statusCode).json({ error: { message: routeResult.error, type: 'reap_routing_error' } });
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
      const cacheStatus = routeResult.cacheStatus || 'MISS';
      const respJson = canonicalToResponsesJson(upstream.data || {}, model.id, canonical.tools);
      const totalTokens = respJson.usage.total_tokens || estimatedInputTokens;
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
        protocol: 'openai_responses',
        routingProfile: formatRoutingProfile(canonical.model, routeResult.analysis.selectedStrategy),
        requestedModel: String(rawBody.model || 'auto'),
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
        output: respJson.output_text,
        inputTokens: respJson.usage.input_tokens || estimatedInputTokens,
        outputTokens: respJson.usage.output_tokens,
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
      res.status(200).json(respJson);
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
    let streamErrorMsg = 'Responses upstream stream interrupted post-commit';

    try {
      for await (const frame of canonicalToResponsesSse(upstream.stream, {
        model: model.id,
        estimatedInputTokens,
        idleTimeoutMs: settings?.routing.upstreamTimeoutMs ?? 60000,
        signal: abortController.signal,
      })) {
        if (frame.error) {
          streamErrored = true;
          streamErrorMsg = 'Responses upstream SSE stream error';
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
      auditLogger.logSystem('warn', 'Responses streaming proxy interrupted post-commit', {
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
        protocol: 'openai_responses',
        routingProfile: formatRoutingProfile(canonical.model, routeResult.analysis.selectedStrategy),
        requestedModel: String(rawBody.model || 'auto'),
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

  router.post(
    '/chat/completions',
    asyncHandler(async (req: Request, res: Response) => {
      const startMs = Date.now();
      const auditId = crypto.randomUUID();
      const parsed = ChatCompletionBodySchema.safeParse(req.body);

      if (!parsed.success) {
        res.status(400).json({
          error: {
            message: `Invalid chat completion payload: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
            type: 'invalid_request_error',
            code: 'invalid_payload',
          },
        });
        return;
      }

      const rawChatRequest = parsed.data as unknown as ChatCompletionRequest;
      const requestedProfile = rawChatRequest.model || 'auto';
      const settings = await store.getGatewaySettings();
      const trimResult = contextTrimmer.trimMessages(rawChatRequest.messages, settings?.contextSaver);
      const chatRequest: ChatCompletionRequest = {
        ...rawChatRequest,
        messages: trimResult.messages,
      };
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
      request: chatRequest,
      signal: abortController.signal,
      requirePrivacy: req.authContext?.requirePrivacy || headerPrivacy,
      spreadSession: headerSpread,
      sessionKey: stickySessionKey,
      bypassCache,
      protocol: 'openai_chat',
    });

    const agentCtx = req.agentContext || {
      agentId: 'unknown-agent',
      agentName: 'Unknown Agent',
      place: { ip: req.ip || '127.0.0.1', host: req.hostname || 'localhost' },
      timestamp: new Date().toISOString(),
      epochMs: Date.now(),
    };

    if (!routeResult.ok) {
      const latencyMs = Date.now() - startMs;
      const failLog: AuditLogEntry = {
        id: auditId,
        timestamp: agentCtx.timestamp,
        epochMs: agentCtx.epochMs,
        agentId: agentCtx.agentId,
        agentName: agentCtx.agentName,
        place: agentCtx.place,
        protocol: 'openai_chat',
        routingProfile: formatRoutingProfile(requestedProfile, routeResult.analysis.selectedStrategy),
        requestedModel: requestedProfile,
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
        prompt: chatRequest.messages,
        output: routeResult.error,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        latencyMs,
        ttftMs: null,
        hedged: false,
        cacheStatus: 'BYPASS',
        contextSavings,
        statusCode: routeResult.statusCode,
        isStreaming: Boolean(chatRequest.stream),
        attempts: routeResult.attempts,
      };
      await auditLogger.recordRequestAudit(failLog);

      res.status(routeResult.statusCode).json({
        error: {
          message: routeResult.error,
          type: 'reap_routing_error',
          code: routeResult.statusCode,
          attempts: routeResult.attempts,
          providerErrors: routeResult.providerErrors,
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
      const data = upstream.data || {};
      const choices = data.choices as
        | Array<{
            finish_reason?: string;
            message?: { content?: string | null; reasoning_content?: string; tool_calls?: unknown[] };
          }>
        | undefined;

      const assistantMsg = choices?.[0]?.message;
      if (assistantMsg && typeof assistantMsg.content === 'string') {
        const tf = new ThinkTagFilter();
        const f1 = tf.push(assistantMsg.content);
        const f2 = tf.flush();
        if (f1.reasoning + f2.reasoning && !assistantMsg.reasoning_content) {
          assistantMsg.reasoning_content = f1.reasoning + f2.reasoning;
        }
        assistantMsg.content = f1.content + f2.content;
        if (
          !assistantMsg.tool_calls &&
          Array.isArray(chatRequest.tools) &&
          chatRequest.tools.length > 0
        ) {
          const rescued = new ToolCallRescuer().rescueFromMessage(
            assistantMsg.content,
            chatRequest.tools,
          );
          if (rescued.toolCalls) {
            assistantMsg.tool_calls = rescued.toolCalls;
            assistantMsg.content = rescued.cleanedContent || null;
            if (choices?.[0]) choices[0].finish_reason = 'tool_calls';
          }
        }
      }

      const usage = data.usage as
        | { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
        | undefined;

      const outputText =
        assistantMsg?.content ||
        (assistantMsg?.tool_calls ? JSON.stringify(assistantMsg.tool_calls) : '');

      const inputTokens = usage?.prompt_tokens ?? estimatedInputTokens;
      const outputTokens =
        usage?.completion_tokens ?? Math.max(1, Math.ceil(outputText.length / 4));
      const totalTokens = usage?.total_tokens ?? inputTokens + outputTokens;
      const cacheStatus = routeResult.cacheStatus || 'MISS';

      if (cacheStatus === 'MISS' || cacheStatus === 'BYPASS') {
        await quotaService.recordActualUsage(
          provider,
          model.id,
          keyId,
          totalTokens,
          estimatedInputTokens,
        );
      }

      const latencyMs = Date.now() - startMs;
      await auditLogger.recordRequestAudit({
        id: auditId,
        timestamp: agentCtx.timestamp,
        epochMs: agentCtx.epochMs,
        agentId: agentCtx.agentId,
        agentName: agentCtx.agentName,
        place: agentCtx.place,
        protocol: 'openai_chat',
        routingProfile: formatRoutingProfile(requestedProfile, routeResult.analysis.selectedStrategy),
        requestedModel: requestedProfile,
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
        prompt: chatRequest.messages,
        output: outputText,
        inputTokens,
        outputTokens,
        totalTokens,
        latencyMs,
        ttftMs: ttftMs ?? latencyMs,
        hedged,
        cacheStatus,
        contextSavings,
        statusCode: upstream.statusCode,
        isStreaming: false,
        attempts,
      });

      applyReapResponseHeaders(res, {
        providerId: provider.id,
        modelId: model.id,
        keyAlias,
        severity: analysis.severity,
        profile: formatRoutingProfile(requestedProfile, analysis.selectedStrategy),
        hops: attempts.length,
        hedged,
        cacheStatus,
        contextSavedBytes: trimResult.bytesSaved,
      });
      res.status(upstream.statusCode).json(data);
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
      profile: formatRoutingProfile(requestedProfile, analysis.selectedStrategy),
      hops: attempts.length,
      hedged,
      cacheStatus: 'BYPASS',
      contextSavedBytes: trimResult.bytesSaved,
    });
    res.flushHeaders();

    const reader = upstream.stream.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';
    let assembledOutput = '';
    let assembledReasoning = '';
    let visibleContentChars = 0;
    let streamInputTokens: number | null = null;
    let streamOutputTokens: number | null = null;
    let streamTotalTokens: number | null = null;
    let streamErrored = false;
    let sawDone = false;
    let streamErrorMsg = 'Chat upstream stream interrupted post-commit';

    const parseSseText = (chunkText: string) => {
      sseBuffer += chunkText;
      const lines = sseBuffer.split('\n');
      sseBuffer = lines.pop() || '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        if (payload === '[DONE]') {
          sawDone = true;
          continue;
        }
        try {
          const obj = JSON.parse(payload) as {
            error?: { message?: string } | string;
            choices?: Array<{
              delta?: {
                content?: string;
                reasoning_content?: string;
                reasoning?: string;
                tool_calls?: unknown[];
              };
            }>;
            usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
          };
          if (obj.error) {
            streamErrored = true;
            streamErrorMsg =
              typeof obj.error === 'string'
                ? obj.error
                : obj.error.message || 'Upstream SSE error event';
          }
          const delta = obj.choices?.[0]?.delta;
          if (typeof delta?.content === 'string') {
            assembledOutput += delta.content;
            visibleContentChars += delta.content.trim().length;
          } else if (delta?.tool_calls) {
            assembledOutput += extractTextContent(JSON.stringify(delta.tool_calls));
            visibleContentChars += 1;
          }
          const rDelta =
            typeof delta?.reasoning_content === 'string'
              ? delta.reasoning_content
              : typeof delta?.reasoning === 'string'
                ? delta.reasoning
                : '';
          if (rDelta) {
            assembledReasoning += rDelta;
          }
          if (obj.usage) {
            if (typeof obj.usage.prompt_tokens === 'number') {
              streamInputTokens = obj.usage.prompt_tokens;
            }
            if (typeof obj.usage.completion_tokens === 'number') {
              streamOutputTokens = obj.usage.completion_tokens;
            }
            if (typeof obj.usage.total_tokens === 'number') {
              streamTotalTokens = obj.usage.total_tokens;
            }
          }
        } catch {
          // Ignore partial or non-JSON SSE lines
        }
      }
    };

    const idleTimeoutMs = settings?.routing.upstreamTimeoutMs ?? 60000;
    const chunkIdleCapMs = Math.min(idleTimeoutMs, 25_000);
    const maxStreamDurationMs = Math.max(idleTimeoutMs * 3, 180_000);
    const reasoningStallMs = Math.min(Math.max(idleTimeoutMs, 45_000), 60_000);
    const streamStartMs = Date.now();
    try {
      while (true) {
        if (sawDone) break;
        if (abortController.signal.aborted || res.writableEnded || res.destroyed) {
          if (abortController.signal.aborted && !sawDone) {
            streamErrored = true;
            streamErrorMsg = 'Upstream chat stream aborted or timed out';
          }
          break;
        }
        const elapsedStreamMs = Date.now() - streamStartMs;
        if (elapsedStreamMs >= maxStreamDurationMs) {
          throw new Error(`Upstream chat stream exceeded max duration (${maxStreamDurationMs}ms)`);
        }
        if (
          visibleContentChars === 0 &&
          assembledReasoning.length > 0 &&
          elapsedStreamMs >= reasoningStallMs
        ) {
          throw new Error(
            `Upstream emitted reasoning-only output for >${Math.round(reasoningStallMs / 1000)}s without visible content or tool calls`,
          );
        }
        const chunkTimeoutMs = Math.max(
          1000,
          Math.min(chunkIdleCapMs, maxStreamDurationMs - elapsedStreamMs),
        );
        const { done, value } = await readStreamChunkWithIdleTimeout(reader, {
          idleTimeoutMs: chunkTimeoutMs,
          signal: abortController.signal,
        });
        if (done) {
          const tail = decoder.decode();
          if (tail || sseBuffer.trim()) {
            parseSseText(`${tail}\n`);
          }
          break;
        }
        if (value) {
          if (res.writableEnded || res.destroyed) break;
          res.write(value);
          parseSseText(decoder.decode(value, { stream: true }));
        }
      }
    } catch (err) {
      if (!sawDone) {
        streamErrored = true;
        const errMsg = err instanceof Error ? err.message : String(err);
        streamErrorMsg = errMsg;
        auditLogger.logSystem('warn', 'Streaming proxy interrupted post-commit', {
          auditId,
          providerId: provider.id,
          modelId: model.id,
          error: errMsg,
        });
        if (!res.writableEnded && !res.destroyed) {
          res.write(
            `data: ${JSON.stringify({ error: { message: `Stream interrupted: ${errMsg}`, type: 'stream_interrupted' } })}\n\ndata: [DONE]\n\n`,
          );
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
      const latencyMs = Date.now() - startMs;
      await routerService.recordStreamLatency(provider, model.id, keyId, latencyMs);
      const stalledClientAbort =
        clientDisconnected && visibleContentChars === 0 && latencyMs >= 20_000;
      if ((streamErrored && !clientDisconnected) || stalledClientAbort) {
        await routerService.recordPostCommitStreamFailure({
          provider,
          modelId: model.id,
          keyId,
          error: stalledClientAbort
            ? `Client aborted stalled reasoning-only stream after ${latencyMs}ms`
            : streamErrorMsg,
          statusCode:
            stalledClientAbort || /timeout|exceeded|reasoning-only/i.test(streamErrorMsg)
              ? 504
              : 502,
          latencyMs,
          sessionKey: stickySessionKey,
        });
      }

      const loggedOutput =
        assembledOutput || (assembledReasoning ? `[reasoning]\n${assembledReasoning}` : '');
      const inputTokens = streamInputTokens ?? estimatedInputTokens;
      const outputTokens =
        streamOutputTokens ?? Math.max(1, Math.ceil(loggedOutput.length / 4));
      const totalTokens = streamTotalTokens ?? inputTokens + outputTokens;

      await quotaService.recordActualUsage(
        provider,
        model.id,
        keyId,
        totalTokens,
        estimatedInputTokens,
      );

      await auditLogger.recordRequestAudit({
        id: auditId,
        timestamp: agentCtx.timestamp,
        epochMs: agentCtx.epochMs,
        agentId: agentCtx.agentId,
        agentName: agentCtx.agentName,
        place: agentCtx.place,
        protocol: 'openai_chat',
        routingProfile: formatRoutingProfile(requestedProfile, routeResult.analysis.selectedStrategy),
        requestedModel: requestedProfile,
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
        prompt: chatRequest.messages,
        output: loggedOutput,
        inputTokens,
        outputTokens,
        totalTokens,
        latencyMs,
        ttftMs: ttftMs ?? latencyMs,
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
