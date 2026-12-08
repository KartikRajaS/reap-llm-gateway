import { Request, Response, Router } from 'express';
import { JsonRpcRequest, MCP_TOOLS, McpToolDispatcher } from '../core/mcp.service';
import { asyncHandler } from './asyncHandler';

export function createMcpRoutes(dispatcher: McpToolDispatcher): Router {
  const router = Router();

  router.get('/', (_req: Request, res: Response) => {
    res.json({
      name: 'reap-llm-gateway',
      version: '2.0.0',
      transport: 'streamable-http',
      tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description })),
    });
  });

  router.post(
    '/',
    asyncHandler(async (req: Request, res: Response) => {
      const body = req.body;
      const requirePrivacy = Boolean(req.authContext?.requirePrivacy);

      if (Array.isArray(body)) {
        const responses = (
          await Promise.all(
            body.map((item) => dispatcher.handleJsonRpc(item as JsonRpcRequest, { requirePrivacy })),
          )
        ).filter((r) => r !== null);
        res.json(responses);
        return;
      }

      if (!body || typeof body !== 'object' || typeof body.method !== 'string') {
        res.status(400).json({
          jsonrpc: '2.0',
          id: body?.id ?? null,
          error: { code: -32600, message: 'Invalid JSON-RPC request' },
        });
        return;
      }

      const rpcResponse = await dispatcher.handleJsonRpc(body as JsonRpcRequest, { requirePrivacy });
      if (rpcResponse === null) {
        res.status(204).end();
        return;
      }
      res.json(rpcResponse);
    }),
  );

  return router;
}
