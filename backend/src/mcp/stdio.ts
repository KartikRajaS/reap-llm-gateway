import readline from 'readline';
import { env } from '../config/env';
import { createGatewayApp } from '../app';
import { JsonRpcRequest } from '../core/mcp.service';
import { hydrateOrSeedStore } from '../index';
import { RedisCacheyStore } from '../storage/cachey.redis';

async function main(): Promise<void> {
  // Route all gateway logger output to stderr so stdout carries pure JSON-RPC frames
  process.env.REAP_MCP_STDIO = '1';

  const store = new RedisCacheyStore(env.redisUrl);
  await store.connect();
  await hydrateOrSeedStore(store);

  const container = createGatewayApp(store);
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  let pendingQueue: Promise<void> = Promise.resolve();
  let closing = false;

  const shutdown = async (exitCode = 0) => {
    if (closing) return;
    closing = true;
    rl.close();
    await pendingQueue.catch(() => {});
    await store.disconnect().catch(() => {});
    process.exit(exitCode);
  };

  rl.on('line', (line) => {
    pendingQueue = pendingQueue.then(async () => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as JsonRpcRequest;
        const response = await container.mcpDispatcher.handleJsonRpc(msg);
        if (response !== null) {
          process.stdout.write(`${JSON.stringify(response)}\n`);
        }
      } catch (err) {
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32700,
              message: err instanceof Error ? err.message : 'Parse error',
            },
          })}\n`,
        );
      }
    });
  });

  rl.on('close', () => {
    void shutdown(0);
  });

  process.on('SIGINT', () => {
    void shutdown(0);
  });
  process.on('SIGTERM', () => {
    void shutdown(0);
  });
}

main().catch((err) => {
  process.stderr.write(`MCP stdio fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
