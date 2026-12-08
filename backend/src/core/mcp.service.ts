import { QuotaService } from './quota.service';
import { RouterService } from './router.service';
import { ICacheyStore } from '../storage/cachey.interface';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'list_models',
    description:
      'List active free-tier gateway models with provider readiness, privacy policy, and quota snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        providerId: { type: 'string', description: 'Optional provider ID filter' },
        requirePrivacy: { type: 'boolean', description: 'Only include non-training/local routes' },
      },
    },
  },
  {
    name: 'route_preview',
    description:
      'Preview prompt severity classification and ordered failover candidates without calling any upstream LLM.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Prompt text to classify and route-preview' },
        profile: {
          type: 'string',
          description:
            'Routing selector ("auto" analyzes prompt severity & picks the optimal strategy automatically, or optional "chain:<name>" / catalog model ID)',
        },
        requirePrivacy: { type: 'boolean' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'ask_model',
    description:
      'Execute a prompt through REAP gateway intelligent routing with automatic multi-provider failover.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'User message prompt' },
        model: { type: 'string', description: 'Profile or model ID (default: auto)' },
        system: { type: 'string', description: 'Optional system instruction' },
        temperature: { type: 'number' },
        max_tokens: { type: 'number' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'compare_models',
    description:
      'Compare 2 to 4 target models or profiles side-by-side in parallel on the exact same prompt.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Prompt to send to all compared models' },
        models: {
          type: 'array',
          items: { type: 'string' },
          minItems: 2,
          maxItems: 4,
          description: '2 to 4 model IDs or profiles to compare in parallel',
        },
        system: { type: 'string' },
        temperature: { type: 'number' },
        max_tokens: { type: 'number' },
      },
      required: ['prompt', 'models'],
    },
  },
];

function extractAssistantText(data: Record<string, unknown> | undefined): string {
  if (!data) return '';
  const choices = data.choices as
    | Array<{ message?: { content?: string | null; tool_calls?: unknown[] } }>
    | undefined;
  const msg = choices?.[0]?.message;
  if (typeof msg?.content === 'string') return msg.content;
  if (msg?.tool_calls) return JSON.stringify(msg.tool_calls);
  return '';
}

export class McpToolDispatcher {
  constructor(
    private store: ICacheyStore,
    private routerService: RouterService,
    private quotaService: QuotaService,
  ) {}

  async handleJsonRpc(
    rpc: JsonRpcRequest,
    context?: { requirePrivacy?: boolean },
  ): Promise<JsonRpcResponse | null> {
    const id = rpc.id === undefined ? null : rpc.id;

    if (rpc.method === 'notifications/initialized') {
      return null;
    }

    if (rpc.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: {
            name: 'reap-llm-gateway',
            version: '2.0.0',
          },
        },
      };
    }

    if (rpc.method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (rpc.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: MCP_TOOLS },
      };
    }

    if (rpc.method === 'tools/call') {
      const params = rpc.params || {};
      const name = String(params.name || '');
      const args = (params.arguments as Record<string, unknown> | undefined) || {};
      try {
        const toolResult = await this.callTool(name, args, context);
        return { jsonrpc: '2.0', id, result: toolResult };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
          },
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32601,
        message: `Unsupported MCP method: ${rpc.method}`,
      },
    };
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    context?: { requirePrivacy?: boolean },
  ): Promise<{ content: Array<{ type: 'text'; text: string }>; structuredContent?: unknown; isError?: boolean }> {
    const enforcePrivacy = Boolean(context?.requirePrivacy || args.requirePrivacy);

    if (name === 'list_models') {
      const [providers, models, quotas] = await Promise.all([
        this.store.getProviders(),
        this.store.getModels(),
        this.quotaService.getQuotaMatrix(),
      ]);
      const providerMap = new Map((providers || []).map((p) => [p.id, p]));
      const filterProvider = typeof args.providerId === 'string' ? args.providerId : undefined;

      const filtered = (models || [])
        .filter((m) => {
          if (!m.enabled || m.deprecated) return false;
          if (filterProvider && m.providerId !== filterProvider) return false;
          const p = providerMap.get(m.providerId);
          if (!p || !p.enabled || p.deprecated) return false;
          if (enforcePrivacy && p.trainsOnPrompts !== false && p.authMode !== 'local') return false;
          return true;
        })
        .map((m) => {
          const p = providerMap.get(m.providerId);
          const quota = quotas.find((q) => q.providerId === m.providerId && q.modelId === m.id);
          return {
            id: `${m.providerId}/${m.id}`,
            modelId: m.id,
            providerId: m.providerId,
            tier: m.tier,
            weight: m.weight,
            trainsOnPrompts: p?.trainsOnPrompts ?? 'unknown',
            status: quota?.status ?? 'READY',
          };
        });

      return {
        content: [{ type: 'text', text: JSON.stringify(filtered, null, 2) }],
        structuredContent: { models: filtered },
      };
    }

    if (name === 'route_preview') {
      const prompt = String(args.prompt || '').trim();
      if (!prompt) throw new Error('prompt is required');
      const profile = typeof args.profile === 'string' ? args.profile : 'auto';
      const preview = await this.routerService.previewRoutes({
        prompt,
        profile,
        requirePrivacy: enforcePrivacy,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(preview, null, 2) }],
        structuredContent: preview,
      };
    }

    if (name === 'ask_model') {
      const prompt = String(args.prompt || '').trim();
      if (!prompt) throw new Error('prompt is required');
      const messages: Array<{ role: 'system' | 'user'; content: string }> = [];
      if (typeof args.system === 'string' && args.system.trim()) {
        messages.push({ role: 'system', content: args.system });
      }
      messages.push({ role: 'user', content: prompt });

      const startMs = Date.now();
      const res = await this.routerService.routeChatCompletion({
        request: {
          model: typeof args.model === 'string' && args.model.trim() ? args.model : 'auto',
          messages,
          temperature: typeof args.temperature === 'number' ? args.temperature : undefined,
          max_tokens: typeof args.max_tokens === 'number' ? args.max_tokens : undefined,
          stream: false,
        },
        requirePrivacy: enforcePrivacy,
        protocol: 'openai_chat',
      });
      const latencyMs = Date.now() - startMs;

      if (!res.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: res.error }],
          structuredContent: { ok: false, error: res.error, statusCode: res.statusCode },
        };
      }

      const output = extractAssistantText(res.upstream.data);
      const usage = res.upstream.data?.usage as
        | { total_tokens?: number }
        | undefined;
      const totalTokens = usage?.total_tokens ?? res.estimatedInputTokens;
      if (res.cacheStatus !== 'HIT' && res.cacheStatus !== 'COALESCED') {
        await this.quotaService.recordActualUsage(
          res.provider,
          res.model.id,
          res.keyId,
          totalTokens,
          res.estimatedInputTokens,
        );
      }

      return {
        content: [{ type: 'text', text: output }],
        structuredContent: {
          ok: true,
          providerId: res.provider.id,
          modelId: res.model.id,
          latencyMs,
          cacheStatus: res.cacheStatus || 'MISS',
          output,
        },
      };
    }

    if (name === 'compare_models') {
      const prompt = String(args.prompt || '').trim();
      if (!prompt) throw new Error('prompt is required');
      const models = Array.isArray(args.models)
        ? args.models.map((m) => String(m).trim()).filter(Boolean)
        : [];
      if (models.length < 2 || models.length > 4) {
        throw new Error('compare_models requires between 2 and 4 target models');
      }

      const messages: Array<{ role: 'system' | 'user'; content: string }> = [];
      if (typeof args.system === 'string' && args.system.trim()) {
        messages.push({ role: 'system', content: args.system });
      }
      messages.push({ role: 'user', content: prompt });

      const settled = await Promise.all(
        models.map(async (targetModel) => {
          const startMs = Date.now();
          const res = await this.routerService.routeChatCompletion({
            request: {
              model: targetModel,
              messages,
              temperature: typeof args.temperature === 'number' ? args.temperature : undefined,
              max_tokens: typeof args.max_tokens === 'number' ? args.max_tokens : undefined,
              stream: false,
            },
            requirePrivacy: enforcePrivacy,
            protocol: 'openai_chat',
          });
          const latencyMs = Date.now() - startMs;

          if (!res.ok) {
            return {
              model: targetModel,
              ok: false,
              providerId: 'none',
              modelId: targetModel,
              latencyMs,
              output: '',
              error: res.error,
            };
          }

          const output = extractAssistantText(res.upstream.data);
          const usage = res.upstream.data?.usage as { total_tokens?: number } | undefined;
          const totalTokens = usage?.total_tokens ?? res.estimatedInputTokens;
          if (res.cacheStatus !== 'HIT' && res.cacheStatus !== 'COALESCED') {
            await this.quotaService.recordActualUsage(
              res.provider,
              res.model.id,
              res.keyId,
              totalTokens,
              res.estimatedInputTokens,
            );
          }

          return {
            model: targetModel,
            ok: true,
            providerId: res.provider.id,
            modelId: res.model.id,
            latencyMs,
            output,
          };
        }),
      );

      const summary = settled
        .map((r) =>
          r.ok
            ? `### ${r.model} (${r.providerId}/${r.modelId}, ${r.latencyMs}ms)\n${r.output}`
            : `### ${r.model} (ERROR)\n${r.error}`,
        )
        .join('\n\n');

      return {
        content: [{ type: 'text', text: summary }],
        structuredContent: { results: settled },
      };
    }

    throw new Error(`Unknown MCP tool: ${name}`);
  }
}
