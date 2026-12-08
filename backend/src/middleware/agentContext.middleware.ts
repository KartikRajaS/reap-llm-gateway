import { NextFunction, Request, Response } from 'express';

export interface AgentContext {
  agentId: string;
  agentName: string;
  place: {
    ip: string;
    host: string;
    origin?: string;
    workspacePath?: string;
  };
  timestamp: string;
  epochMs: number;
}

declare global {
  namespace Express {
    interface Request {
      agentContext?: AgentContext;
    }
  }
}

function inferAgentFromUserAgent(ua: string): { id: string; name: string } {
  const lower = ua.toLowerCase();
  if (lower.includes('copilot')) return { id: 'vscode-copilot', name: 'VS Code Copilot' };
  if (lower.includes('cline')) return { id: 'cline', name: 'Cline' };
  if (lower.includes('roo')) return { id: 'roo-code', name: 'Roo Code' };
  if (lower.includes('continue')) return { id: 'continue-dev', name: 'Continue.dev' };
  if (lower.includes('cursor')) return { id: 'cursor', name: 'Cursor' };
  if (lower.includes('claude')) return { id: 'claude-code', name: 'Claude Code' };
  if (lower.includes('openai')) return { id: 'openai-sdk', name: 'OpenAI SDK Client' };
  if (lower.includes('curl')) return { id: 'curl', name: 'cURL CLI' };
  return { id: ua.slice(0, 40) || 'unknown-agent', name: ua.slice(0, 60) || 'Unknown Agent' };
}

export function agentContextMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction,
): void {
  const headerAgentId =
    typeof req.headers['x-agent-id'] === 'string' ? req.headers['x-agent-id'].trim() : '';
  const headerAgentName =
    typeof req.headers['x-agent-name'] === 'string' ? req.headers['x-agent-name'].trim() : '';
  const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '';

  const inferred = inferAgentFromUserAgent(ua);
  const agentId = headerAgentId || inferred.id;
  const agentName = headerAgentName || headerAgentId || inferred.name;

  const forwarded = req.headers['x-forwarded-for'];
  const forwardedIp = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  const ip =
    typeof forwardedIp === 'string' && forwardedIp.trim().length > 0
      ? forwardedIp.split(',')[0].trim()
      : req.ip || req.socket.remoteAddress || '127.0.0.1';

  const workspacePath =
    typeof req.headers['x-workspace-path'] === 'string'
      ? req.headers['x-workspace-path']
      : undefined;

  const origin =
    typeof req.headers.origin === 'string' ? req.headers.origin : undefined;

  const now = new Date();
  req.agentContext = {
    agentId,
    agentName,
    place: {
      ip,
      host: req.hostname || 'localhost',
      origin,
      workspacePath,
    },
    timestamp: now.toISOString(),
    epochMs: now.getTime(),
  };

  next();
}
