import { Request, Response } from 'express';
import { AccessPolicy, isLocalCaller, ResolvedPeers } from '../middleware/clientAddress';
import { clientAddressFor } from '../middleware/auth.middleware';
import { AuditLoggerService } from '../core/auditLogger.service';
import { ICacheyStore } from '../storage/cachey.interface';
import { generateScopedAgentToken } from '../storage/crypto';
import { ScopedAgentKey } from '../config/freeTierCatalog';

export interface AuthRouteDeps {
  store: ICacheyStore;
  policy: AccessPolicy;
  peers: ResolvedPeers;
  auditLogger: AuditLoggerService;
}

function auditRefusal(deps: AuthRouteDeps, req: Request, code: string): void {
  deps.auditLogger.logSystem('warn', 'First-run token request refused', {
    code,
    method: req.method,
    path: req.path,
  });
}

/** Open access for this request: no keys configured, opt-in set, and the caller is local. */
export async function computeOpenAccess(req: Request, deps: AuthRouteDeps): Promise<boolean> {
  const [settings, scopedKeys] = await Promise.all([
    deps.store.getGatewaySettings(),
    deps.store.getScopedAgentKeys(),
  ]);
  // Any scoped key entry, enabled or not, counts as a key (same rule as the auth gate and first-run).
  const noKeys = (settings?.security.gatewayApiKeys.length || 0) === 0 && scopedKeys.length === 0;
  if (!noKeys || !deps.policy.allowOpenAccess) return false;
  return isLocalCaller(clientAddressFor(req, deps.policy), deps.policy, deps.peers.localPeers);
}

/** GET /api/auth/status. Public. Returns only what this caller may learn. */
export function authStatusHandler(deps: AuthRouteDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    const openAccess = await computeOpenAccess(req, deps);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ openAccess, firstRunAvailable: openAccess });
  };
}

/** POST /api/auth/first-run-token. Mounted behind the auth middleware. */
export function firstRunTokenHandler(deps: AuthRouteDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.authContext?.subject !== 'local-open-access') {
      auditRefusal(deps, req, 'first_run_requires_open_access');
      res.status(403).json({
        error: {
          message:
            'First-run token creation requires open local access; this caller is already authenticated.',
          type: 'authorization_error',
          code: 'first_run_requires_open_access',
        },
      });
      return;
    }

    const generated = generateScopedAgentToken();
    const entry: ScopedAgentKey = {
      id: generated.id,
      label: 'first-run-admin',
      tokenHash: generated.tokenHash,
      maskedPreview: generated.maskedPreview,
      role: 'admin',
      dailyRequestLimit: null,
      dailyTokenLimit: null,
      requirePrivacy: false,
      enabled: true,
      createdAt: new Date().toISOString(),
    };

    const result = await deps.store.createFirstAdminKeyIfNone(entry);
    if (result === 'exists') {
      auditRefusal(deps, req, 'first_run_closed');
      res.status(409).json({
        error: {
          message: 'An admin key already exists. Sign in with it.',
          type: 'conflict_error',
          code: 'first_run_closed',
        },
      });
      return;
    }

    deps.auditLogger.logSystem('info', 'First-run admin token created', {
      id: entry.id,
      label: entry.label,
    });
    const { tokenHash: _hash, ...safeKey } = entry;
    res.status(201).json({ rawToken: generated.rawToken, key: safeKey });
  };
}
