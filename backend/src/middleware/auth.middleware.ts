import { NextFunction, Request, Response } from 'express';
import { ICacheyStore } from '../storage/cachey.interface';
import { constantTimeVerifyToken } from '../storage/crypto';
import {
  AccessPolicy,
  defaultClientAddress,
  isLocalCaller,
  ResolvedPeers,
} from './clientAddress';

export interface AuthContext {
  authenticated: boolean;
  subject: string;
  keyId?: string;
  roles: string[];
  tokenLabel?: string;
  requirePrivacy?: boolean;
}

export type ExternalAuthHook = (req: Request) => Promise<AuthContext | null>;

declare global {
  namespace Express {
    interface Request {
      authContext?: AuthContext;
    }
  }
}

function estimateInboundTokens(body: unknown): number {
  if (!body || typeof body !== 'object') return 0;
  const serialized = JSON.stringify(body);
  return Math.max(1, Math.ceil(serialized.length / 4));
}

const MCP_BUDGETED_TOOLS = new Set(['ask_model', 'compare_models']);

function isMcpInferenceRpcItem(item: unknown): boolean {
  if (!item || typeof item !== 'object') return false;
  const obj = item as { method?: unknown; params?: { name?: unknown } };
  if (obj.method !== 'tools/call') return false;
  return typeof obj.params?.name === 'string' && MCP_BUDGETED_TOOLS.has(obj.params.name);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const CHAT_COMPLETION_ROLES = new Set(['system', 'developer', 'user', 'assistant', 'tool']);
const ANTHROPIC_MESSAGE_ROLES = new Set(['system', 'developer', 'user', 'assistant']);

function isBudgetedInferenceRequest(req: Request): boolean {
  if (req.method.toUpperCase() !== 'POST') return false;

  if (req.baseUrl === '/v1') {
    const subPath = (req.path || '/').replace(/\/+$/, '') || '/';
    const body = req.body as Record<string, unknown> | undefined;
    if (!isPlainObject(body)) return false;

    if (subPath === '/chat/completions') {
      if (body.model !== undefined && typeof body.model !== 'string') return false;
      if (body.stream !== undefined && typeof body.stream !== 'boolean') return false;
      if (
        body.temperature !== undefined &&
        (typeof body.temperature !== 'number' || !Number.isFinite(body.temperature))
      ) {
        return false;
      }
      if (
        body.max_tokens !== undefined &&
        (typeof body.max_tokens !== 'number' || !Number.isFinite(body.max_tokens))
      ) {
        return false;
      }
      if (body.tools !== undefined && !Array.isArray(body.tools)) return false;
      if (!Array.isArray(body.messages) || body.messages.length === 0) return false;
      return body.messages.every((m) => {
        if (!isPlainObject(m)) return false;
        if (typeof m.role !== 'string' || !CHAT_COMPLETION_ROLES.has(m.role)) return false;
        if (m.content === undefined || m.content === null || typeof m.content === 'string') {
          return true;
        }
        return Array.isArray(m.content) && m.content.every(isPlainObject);
      });
    }

    if (subPath === '/messages') {
      if (!Array.isArray(body.messages) || body.messages.length === 0) return false;
      return body.messages.every(
        (m) =>
          isPlainObject(m) &&
          typeof m.role === 'string' &&
          ANTHROPIC_MESSAGE_ROLES.has(m.role),
      );
    }

    if (subPath === '/embeddings') {
      return (
        (typeof body.input === 'string' && body.input.trim().length > 0) ||
        (Array.isArray(body.input) &&
          body.input.length > 0 &&
          body.input.every((item) => typeof item === 'string' && item.trim().length > 0))
      );
    }

    if (subPath === '/responses') {
      return (
        (typeof body.input === 'string' && body.input.trim().length > 0) ||
        (Array.isArray(body.input) && body.input.length > 0)
      );
    }

    return false;
  }

  if (req.baseUrl === '/mcp') {
    if (Array.isArray(req.body)) {
      return req.body.some(isMcpInferenceRpcItem);
    }
    return isMcpInferenceRpcItem(req.body);
  }

  return false;
}

/**
 * Constant-time Gateway Bearer Auth + ScopedAgentKey RBAC & daily budget enforcement.
 * Prohibits raw ?token= query-string authentication so secrets never leak in URL logs.
 */
export interface AuthMiddlewareOptions {
  policy: AccessPolicy;
  peers: ResolvedPeers;
  /** Called on refusals so they can be audited. Receives the error code only, never a token. */
  onRefusal?: (code: string, req: Request) => void;
}

export function clientAddressFor(req: Request, policy: AccessPolicy): string {
  return policy.resolveClientAddress ? policy.resolveClientAddress(req) : defaultClientAddress(req);
}

export function createAuthMiddleware(
  store: ICacheyStore,
  externalHook?: ExternalAuthHook,
  options?: AuthMiddlewareOptions,
) {
  const policy = options?.policy;
  const peers = options?.peers;
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (req.authContext) {
        next();
        return;
      }

      if (typeof req.query.token === 'string' && req.query.token.trim().length > 0) {
        res.status(401).json({
          error: {
            message:
              'Unauthorized: URL query tokens (?token=) are prohibited; pass Authorization Bearer or x-api-key headers',
            type: 'authentication_error',
            code: 'query_token_forbidden',
          },
        });
        return;
      }

      if (externalHook) {
        const hookCtx = await externalHook(req);
        if (hookCtx) {
          req.authContext = hookCtx;
          next();
          return;
        }
      }

      const [settings, scopedKeys] = await Promise.all([
        store.getGatewaySettings(),
        store.getScopedAgentKeys(),
      ]);

      const configuredKeys = settings?.security.gatewayApiKeys || [];
      const activeScoped = scopedKeys.filter((k) => k.enabled);

      // Any scoped key entry, enabled or not, counts as a key (same rule as first-run and status).
      if (configuredKeys.length === 0 && scopedKeys.length === 0) {
        const local =
          policy && peers
            ? policy.allowOpenAccess &&
              isLocalCaller(clientAddressFor(req, policy), policy, peers.localPeers)
            : false;
        if (!local) {
          options?.onRefusal?.('open_access_disabled', req);
          res.status(401).json({
            error: {
              message:
                'Unauthorized: no gateway keys are configured and open access is not allowed for this caller. Set ALLOW_OPEN_ACCESS=true and use the console from this machine to create an admin token.',
              type: 'authentication_error',
              code: 'open_access_disabled',
            },
          });
          return;
        }
        req.authContext = {
          authenticated: true,
          subject: 'local-open-access',
          roles: ['admin', 'agent'],
          requirePrivacy: false,
        };
        next();
        return;
      }

      const authHeader = req.headers.authorization || '';
      const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
      const bearerToken = bearerMatch ? bearerMatch[1].trim() : '';
      const headerKey =
        typeof req.headers['x-api-key'] === 'string'
          ? req.headers['x-api-key'].trim()
          : '';
      const candidate = bearerToken || headerKey;

      if (!candidate) {
        res.status(401).json({
          error: {
            message: 'Unauthorized: missing Gateway Bearer API key',
            type: 'authentication_error',
            code: 'missing_gateway_key',
          },
        });
        return;
      }

      // Constant-time scan over legacy gateway keys (do not short-circuit index leak)
      let matchedLegacyIdx = -1;
      for (let i = 0; i < configuredKeys.length; i++) {
        if (constantTimeVerifyToken(candidate, configuredKeys[i], { isHashed: false })) {
          matchedLegacyIdx = i;
        }
      }

      if (matchedLegacyIdx !== -1) {
        req.authContext = {
          authenticated: true,
          subject: `gateway-key-${matchedLegacyIdx + 1}`,
          roles: ['admin', 'agent'],
          tokenLabel: `gw-key-${matchedLegacyIdx + 1}`,
          requirePrivacy: false,
        };
        next();
        return;
      }

      // Constant-time scan over hashed ScopedAgentKeys
      let matchedScoped = null as (typeof scopedKeys)[number] | null;
      for (const k of scopedKeys) {
        if (constantTimeVerifyToken(candidate, k.tokenHash, { isHashed: true })) {
          matchedScoped = k;
        }
      }

      if (!matchedScoped || !matchedScoped.enabled) {
        res.status(401).json({
          error: {
            message: 'Unauthorized: invalid or revoked Gateway API key',
            type: 'authentication_error',
            code: 'invalid_gateway_key',
          },
        });
        return;
      }

      // Enforce per-agent daily request / token budget strictly on valid POST inference & MCP inference calls
      if (
        isBudgetedInferenceRequest(req) &&
        (matchedScoped.dailyRequestLimit !== null || matchedScoped.dailyTokenLimit !== null)
      ) {
        const estTokens = estimateInboundTokens(req.body);
        const budget = await store.checkAndConsumeAgentBudget({
          keyId: matchedScoped.id,
          dailyRequestLimit: matchedScoped.dailyRequestLimit,
          dailyTokenLimit: matchedScoped.dailyTokenLimit,
          estimatedTokens: estTokens,
        });
        if (!budget.allowed) {
          res.status(429).json({
            error: {
              message: `Scoped agent key '${matchedScoped.label}' exceeded daily budget (${budget.reason})`,
              type: 'rate_limit_error',
              code: 'agent_budget_exceeded',
              details: {
                reason: budget.reason,
                requestsUsed: budget.requestsUsed,
                tokensUsed: budget.tokensUsed,
              },
            },
          });
          return;
        }
      }

      req.authContext = {
        authenticated: true,
        subject: matchedScoped.id,
        keyId: matchedScoped.id,
        // Admin scoped keys can also call inference routes (secure-by-default FR-011).
        roles: matchedScoped.role === 'admin' ? ['admin', 'agent'] : [matchedScoped.role],
        tokenLabel: matchedScoped.label,
        requirePrivacy: matchedScoped.requirePrivacy,
      };
      next();
    } catch (err) {
      next(err);
    }
  };
}

/**
 * Blocks `'agent'`-only tokens from admin mutation routes (e.g. /api/settings/*).
 */
export function requireAdminRole(req: Request, res: Response, next: NextFunction): void {
  const roles = req.authContext?.roles || [];
  if (!roles.includes('admin')) {
    res.status(403).json({
      error: {
        message: 'Forbidden: admin role required for gateway settings administration',
        type: 'permission_error',
        code: 'admin_role_required',
      },
    });
    return;
  }
  next();
}
