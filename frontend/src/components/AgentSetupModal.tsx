import React, { useEffect, useState } from 'react';
import { Check, Copy, Terminal, X } from 'lucide-react';

interface Props {
  open: boolean;
  onClose: () => void;
  gatewayTokenHint?: string;
}

const SNIPPETS: Array<{ id: string; label: string; endpoint: string; code: (token: string) => string }> = [
  {
    id: 'claude',
    label: 'Claude Code',
    endpoint: 'http://localhost:4000/v1/messages',
    code: (token) => `# ~/.zshrc or launch environment for Claude Code
export ANTHROPIC_BASE_URL="http://localhost:4000"
export ANTHROPIC_AUTH_TOKEN="${token}"
export ANTHROPIC_MODEL="auto"
export CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1
claude`,
  },
  {
    id: 'codex',
    label: 'Codex CLI',
    endpoint: 'http://localhost:4000/v1/responses',
    code: (token) => `# ~/.codex/config.toml
model = "auto"
model_provider = "reap"

[model_providers.reap]
name = "REAP Free Gateway"
base_url = "http://localhost:4000/v1"
wire_api = "responses"
env_key = "REAP_API_KEY"

# In shell: export REAP_API_KEY="${token}"`,
  },
  {
    id: 'cursor',
    label: 'Cursor IDE',
    endpoint: 'http://localhost:4000/v1/chat/completions',
    code: (token) => `// Cursor -> Settings -> Models -> OpenAI API Key & Override OpenAI Base URL
// OpenAI Base URL: http://localhost:4000/v1
// OpenAI API Key: ${token}
// Custom Model ID: auto (automatically selects fast/coding/smart/reasoning/long/vision by severity)`,
  },
  {
    id: 'cline',
    label: 'Cline / Roo Code',
    endpoint: 'http://localhost:4000/v1/chat/completions',
    code: (token) => `// Cline / Roo Code -> API Provider: "OpenAI Compatible"
{
  "apiProvider": "openai",
  "openAiBaseUrl": "http://localhost:4000/v1",
  "openAiApiKey": "${token}",
  "openAiModelId": "auto"
}`,
  },
  {
    id: 'continue',
    label: 'Continue.dev',
    endpoint: 'http://localhost:4000/v1/chat/completions',
    code: (token) => `# ~/.continue/config.yaml
models:
  - name: REAP Auto Router
    provider: openai
    model: auto
    apiBase: http://localhost:4000/v1
    apiKey: ${token}
    requestOptions:
      headers:
        X-Agent-Id: continue-dev`,
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    endpoint: 'http://localhost:4000/v1',
    code: (token) => `// ~/.config/opencode/opencode.json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "local-router": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "REAP LLM Gateway (Local Inference Router)",
      "options": {
        "baseURL": "http://localhost:4000/v1",
        "apiKey": "${token}"
      },
      "models": {
        "auto": { "name": "Auto Router" }
      }
    }
  },
  "model": "local-router/auto",
  "small_model": "local-router/auto"
}`,
  },
  {
    id: 'mcp-http',
    label: 'MCP HTTP',
    endpoint: 'http://localhost:4000/mcp',
    code: (token) => `// Streamable HTTP MCP Client Config (Cursor, Claude Desktop/Code, etc.)
// Tools: list_models, route_preview, ask_model, compare_models
{
  "mcpServers": {
    "reap-gateway": {
      "type": "http",
      "url": "http://localhost:4000/mcp",
      "headers": {
        "Authorization": "Bearer ${token}"
      }
    }
  }
}`,
  },
  {
    id: 'mcp-stdio',
    label: 'MCP Stdio',
    endpoint: 'npm run mcp (stdio JSON-RPC)',
    code: () => `// Local Stdio MCP Server Config (clean stdout JSON-RPC, logs routed to stderr)
{
  "mcpServers": {
    "reap-gateway-stdio": {
      "command": "npm",
      "args": ["--prefix", "/path/to/skranx-free-llm/backend", "run", "mcp"],
      "env": {
        "REDIS_URL": "redis://localhost:6379",
        "ENCRYPTION_KEY": "your-gateway-encryption-key"
      }
    }
  }
}`,
  },
];

export const AgentSetupModal: React.FC<Props> = ({
  open,
  onClose,
  gatewayTokenHint,
}) => {
  const [activeTab, setActiveTab] = useState('claude');
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const token = gatewayTokenHint || 'your-gateway-token';
  const current = SNIPPETS.find((s) => s.id === activeTab) || SNIPPETS[0];
  const text = current.code(token);

  const handleCopy = async () => {
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch (err) {
      setCopyError(
        err instanceof Error
          ? `Clipboard copy failed: ${err.message}`
          : 'Clipboard copy failed — copy the snippet manually.',
      );
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
      <div className="w-full max-w-2xl rounded-2xl border border-slate-800 bg-slate-950 shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
          <div className="flex items-center gap-2">
            <Terminal className="h-4 w-4 text-sky-400" />
            <h3 className="text-sm font-semibold text-slate-100">
              Coding Agent Setup Guide
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close setup guide"
            title="Close"
            className="rounded-lg border border-slate-800 bg-slate-900 p-1 text-slate-400 hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex items-center gap-2 border-b border-slate-800 bg-slate-900/50 px-5 py-2.5 overflow-x-auto">
          {SNIPPETS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`rounded-lg px-3 min-h-9 py-1.5 text-xs font-medium whitespace-nowrap transition-colors ${
                activeTab === tab.id
                  ? 'bg-sky-600 text-white'
                  : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="p-5">
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs text-slate-400">
              Endpoint: <code className="font-mono text-sky-300">{current.endpoint}</code> · Selector:{' '}
              <code className="font-mono text-emerald-300">auto</code>
            </span>
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 min-h-9 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
            >
              {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
              {copied ? 'Copied' : 'Copy Snippet'}
            </button>
          </div>
          {copyError && (
            <div className="mb-2 rounded-lg border border-rose-500/30 bg-rose-950/30 px-3 min-h-9 py-1.5 text-xs text-rose-300">
              {copyError}
            </div>
          )}
          <pre className="rounded-xl border border-slate-800 bg-slate-900 p-4 font-mono text-xs text-slate-200 overflow-x-auto leading-relaxed">
            {text}
          </pre>
        </div>
      </div>
    </div>
  );
};
