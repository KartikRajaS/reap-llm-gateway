import React, { useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Play, Search, X } from 'lucide-react';
import { api } from '../api/client';
import { AuditLogEntry, ReplayResponse } from '../types';

interface Props {
  logs: AuditLogEntry[];
  total: number;
  page: number;
  pageSize: number;
  filters: {
    agentId: string;
    providerId: string;
    severity: string;
    statusCode: string;
    search: string;
  };
  onFiltersChange: (next: {
    agentId: string;
    providerId: string;
    severity: string;
    statusCode: string;
    search: string;
  }) => void;
  onPageChange: (page: number) => void;
}

const SEVERITY_CLASS: Record<string, string> = {
  CRITICAL: 'bg-purple-500/15 text-purple-300 border-purple-500/30',
  HIGH: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
  MEDIUM: 'bg-teal-500/15 text-teal-300 border-teal-500/30',
  LOW: 'bg-slate-700/40 text-slate-300 border-slate-600/40',
};

export const RequestLogsPanel: React.FC<Props> = ({
  logs,
  total,
  page,
  pageSize,
  filters,
  onFiltersChange,
  onPageChange,
}) => {
  const [selected, setSelected] = useState<AuditLogEntry | null>(null);
  const [replayModel, setReplayModel] = useState('');
  const [replaying, setReplaying] = useState(false);
  const [replayResult, setReplayResult] = useState<ReplayResponse | null>(null);
  const [replayError, setReplayError] = useState<string | null>(null);
  const openedId = useRef<string | null>(null);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  const handleOpenSelected = (entry: AuditLogEntry) => {
    setSelected(entry);
    setReplayModel('');
    setReplayResult(null);
    setReplayError(null);
    // List rows carry no prompt or output; load the full entry for the drawer.
    openedId.current = entry.id;
    api
      .getLogById(entry.id)
      .then((res) => {
        if (openedId.current === entry.id) {
          setSelected((cur) => (cur?.id === entry.id ? res.entry : cur));
        }
      })
      .catch((err) => {
        if (openedId.current === entry.id) {
          setReplayError(err instanceof Error ? err.message : 'Failed to load request details');
        }
      });
  };

  const handleReplay = async () => {
    if (!selected) return;
    setReplaying(true);
    setReplayError(null);
    try {
      const res = await api.replayLog(selected.id, {
        model: replayModel.trim() || undefined,
      });
      setReplayResult(res);
    } catch (err) {
      setReplayError(err instanceof Error ? err.message : 'Replay failed');
    } finally {
      setReplaying(false);
    }
  };

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/70">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 border-b border-slate-800 px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-100">Audit Log Explorer</h2>
          <p className="text-xs text-slate-400">
            Click any request row to inspect full prompt, output, tokens, agent origin &amp; failover trace
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="h-3.5 w-3.5 text-slate-500 absolute left-2.5 top-2.5" />
            <input
              type="text"
              value={filters.search}
              onChange={(e) => onFiltersChange({ ...filters, search: e.target.value })}
              placeholder="Search prompt, output, model..."
              className="rounded-lg border border-slate-700 bg-slate-950 pl-8 pr-3 min-h-9 py-1.5 text-xs text-slate-100 placeholder-slate-400 focus:border-sky-500 focus:outline-none"
            />
          </div>
          <input
            type="text"
            value={filters.agentId}
            onChange={(e) => onFiltersChange({ ...filters, agentId: e.target.value })}
            placeholder="Agent ID..."
            className="w-28 rounded-lg border border-slate-700 bg-slate-950 px-2.5 min-h-9 py-1.5 text-xs text-slate-100 placeholder-slate-400 focus:border-sky-500 focus:outline-none"
          />
          <select
            value={filters.severity}
            onChange={(e) => onFiltersChange({ ...filters, severity: e.target.value })}
            className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 min-h-9 py-1.5 text-xs text-slate-200 focus:border-sky-500 focus:outline-none"
          >
            <option value="">All Severities</option>
            <option value="CRITICAL">CRITICAL</option>
            <option value="HIGH">HIGH</option>
            <option value="MEDIUM">MEDIUM</option>
            <option value="LOW">LOW</option>
          </select>
          <input
            type="text"
            value={filters.statusCode}
            onChange={(e) => onFiltersChange({ ...filters, statusCode: e.target.value })}
            placeholder="HTTP Status"
            className="w-24 rounded-lg border border-slate-700 bg-slate-950 px-2.5 min-h-9 py-1.5 text-xs text-slate-100 placeholder-slate-400 focus:border-sky-500 focus:outline-none"
          />
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-slate-800/80 text-xs uppercase tracking-wider text-slate-400 bg-slate-950/50">
              <th className="px-4 py-2.5">Time</th>
              <th className="px-3 py-2.5">Agent / Place</th>
              <th className="px-3 py-2.5">Routed Model</th>
              <th className="px-3 py-2.5">Severity</th>
              <th className="px-3 py-2.5">Tokens (In/Out)</th>
              <th className="px-3 py-2.5">Latency</th>
              <th className="px-3 py-2.5">Status</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/60 text-xs">
            {logs.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-slate-400">
                  No logged requests yet. Point VS Code Copilot, Cline, or Continue.dev to <code className="font-mono text-sky-400">http://localhost:4000/v1</code>.
                </td>
              </tr>
            ) : (
              logs.map((item) => (
                <tr
                  key={item.id}
                  onClick={() => handleOpenSelected(item)}
                  className="cursor-pointer hover:bg-slate-800/40 transition-colors"
                >
                  <td className="px-4 py-2.5 font-mono text-xs text-slate-400 whitespace-nowrap">
                    {new Date(item.timestamp).toLocaleTimeString()}
                  </td>
                  <td className="px-3 py-2.5">
                    <div className="font-medium text-slate-200">{item.agentName}</div>
                    <div className="font-mono text-xs text-slate-500">
                      {item.place.ip}
                      {item.place.workspacePath ? ` · ${item.place.workspacePath}` : ''}
                    </div>
                  </td>
                  <td className="px-3 py-2.5">
                    <div className="font-mono text-slate-100">{item.modelId}</div>
                    <div className="text-xs text-slate-400">
                      {item.providerId} · {item.apiKeyAlias}
                    </div>
                  </td>
                  <td className="px-3 py-2.5 whitespace-nowrap">
                    <span
                      className={`inline-flex rounded border px-1.5 py-0.5 font-mono text-xs font-semibold ${SEVERITY_CLASS[item.severity] || ''}`}
                    >
                      {item.severity} ({item.weight})
                    </span>
                    {item.analysis?.selectedStrategy && (
                      <div className="mt-0.5 font-mono text-xs text-slate-400">
                        auto → {item.analysis.selectedStrategy}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2.5 font-mono text-slate-300 whitespace-nowrap">
                    {item.inputTokens} / {item.outputTokens}
                    <span className="text-slate-500"> ({item.totalTokens})</span>
                  </td>
                  <td className="px-3 py-2.5 font-mono text-slate-300 whitespace-nowrap">
                    <div>{item.latencyMs}ms</div>
                    <div className="flex flex-wrap items-center gap-1 mt-0.5">
                      {item.ttftMs != null && (
                        <span className="text-xs text-sky-400">TTFT {item.ttftMs}ms</span>
                      )}
                      {item.hedged && (
                        <span className="rounded bg-purple-500/15 px-1 py-0.5 text-xs text-purple-300 border border-purple-500/30">
                          HEDGED
                        </span>
                      )}
                      {item.attempts.length > 1 && (
                        <span className="rounded bg-amber-500/15 px-1 py-0.5 text-xs text-amber-300">
                          {item.attempts.length} hops
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="px-3 py-2.5 whitespace-nowrap">
                    <span
                      className={`inline-flex rounded px-2 py-0.5 font-mono text-xs font-semibold ${
                        item.statusCode >= 200 && item.statusCode < 300
                          ? 'bg-emerald-500/15 text-emerald-300'
                          : 'bg-rose-500/15 text-rose-300'
                      }`}
                    >
                      {item.statusCode}
                    </span>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <div className="flex items-center justify-between border-t border-slate-800 px-4 py-2.5 text-xs text-slate-400">
        <span>
          Showing page {page} of {totalPages} ({total} total)
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => onPageChange(page - 1)}
            aria-label="Previous page"
            title="Previous page"
            className="rounded border border-slate-700 bg-slate-950 p-1 text-slate-300 hover:bg-slate-800 disabled:opacity-40"
          >
            <ChevronLeft className="h-4 w-4" />
          </button>
          <button
            type="button"
            disabled={page >= totalPages}
            onClick={() => onPageChange(page + 1)}
            aria-label="Next page"
            title="Next page"
            className="rounded border border-slate-700 bg-slate-950 p-1 text-slate-300 hover:bg-slate-800 disabled:opacity-40"
          >
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
      </div>

      {selected && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-sm">
          <div className="h-full w-full max-w-2xl overflow-y-auto border-l border-slate-800 bg-slate-950 p-6 shadow-2xl">
            <div className="flex items-start justify-between border-b border-slate-800 pb-4">
              <div>
                <h3 className="text-base font-semibold text-slate-100">
                  Request Telemetry &amp; Audit Trace
                </h3>
                <p className="mt-0.5 font-mono text-xs text-slate-400">{selected.id}</p>
              </div>
              <button
                type="button"
                onClick={() => setSelected(null)}
                aria-label="Close telemetry trace"
                title="Close telemetry trace"
                className="rounded-lg border border-slate-800 bg-slate-900 p-1.5 text-slate-400 hover:text-slate-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="mt-4 grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs">
              <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-3">
                <div className="text-slate-400">Agent &amp; Place</div>
                <div className="mt-1 font-medium text-slate-100">{selected.agentName}</div>
                <div className="font-mono text-xs text-slate-400">
                  {selected.place.ip} · {selected.place.host}
                </div>
                {selected.place.workspacePath && (
                  <div className="font-mono text-xs text-sky-400 truncate">
                    {selected.place.workspacePath}
                  </div>
                )}
              </div>
              <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-3">
                <div className="text-slate-400">Route Selected</div>
                <div className="mt-1 font-mono font-medium text-slate-100">
                  {selected.modelId}
                </div>
                <div className="text-xs text-slate-400">
                  {selected.providerId} ({selected.apiKeyAlias})
                </div>
                <div className="text-xs text-slate-500">
                  {selected.isStreaming ? 'SSE Stream' : 'JSON'} · {selected.latencyMs}ms
                  {selected.ttftMs != null ? ` · TTFT ${selected.ttftMs}ms` : ''}
                  {selected.hedged ? ' · HEDGED' : ''}
                </div>
                {selected.statusCode >= 400 && selected.routingReason && (
                  <div className="mt-1 text-xs text-rose-300 break-words">
                    {selected.routingReason}
                  </div>
                )}
              </div>
              <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-3">
                <div className="text-slate-400">Token Usage</div>
                <div className="mt-1 font-mono text-slate-100">
                  In: {selected.inputTokens} · Out: {selected.outputTokens}
                </div>
                <div className="font-mono text-xs text-emerald-400">
                  Total: {selected.totalTokens} tokens
                </div>
                <div className="text-xs text-slate-500">
                  {new Date(selected.timestamp).toLocaleString()}
                </div>
              </div>
            </div>

            <div className="mt-5">
              <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2">
                Severity Analysis JSON
              </h4>
              <pre className="rounded-lg border border-slate-800 bg-slate-900 p-3 font-mono text-xs text-sky-300 overflow-x-auto">
                {JSON.stringify(selected.analysis, null, 2)}
              </pre>
            </div>

            <div className="mt-5">
              <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2">
                Failover &amp; Roaming Attempts ({selected.attempts.length})
              </h4>
              <div className="space-y-2">
                {selected.attempts.map((a) => (
                  <div
                    key={`${a.hop}-${a.keyId}-${a.modelId}`}
                    className="rounded-lg border border-slate-800 bg-slate-900/70 p-2.5 text-xs"
                  >
                    <div className="flex items-center justify-between font-mono">
                      <span className="text-slate-200">
                        Hop #{a.hop}: {a.providerId}/{a.modelId} ({a.keyAlias})
                      </span>
                      <span
                        className={
                          a.success ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'
                        }
                      >
                        HTTP {a.statusCode} · {a.latencyMs}ms
                      </span>
                    </div>
                    {a.actionTaken && (
                      <div className="mt-1 font-mono text-xs text-amber-300">
                        Action: {a.actionTaken}
                      </div>
                    )}
                    {a.error && (
                      <div className="mt-1 text-xs text-rose-300/90 break-all">{a.error}</div>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <div className="mt-5">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900/70 p-3">
                <div>
                  <h4 className="text-xs font-semibold text-slate-200">Replay Prompt Comparison</h4>
                  <p className="text-xs text-slate-400">
                    Re-run this logged request through REAP router &amp; compare provider latency/output.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    placeholder="Override profile/model (optional)"
                    value={replayModel}
                    onChange={(e) => setReplayModel(e.target.value)}
                    className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 min-h-9 py-1 text-xs text-slate-200 placeholder:text-slate-500"
                  />
                  <button
                    type="button"
                    disabled={replaying || selected.auditBodyMode === 'metadata_only' || !selected.prompt}
                    onClick={handleReplay}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 min-h-9 py-1.5 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
                  >
                    <Play className="h-3 w-3" />
                    {replaying ? 'Replaying...' : 'Replay'}
                  </button>
                </div>
              </div>
              {selected.auditBodyMode === 'metadata_only' && (
                <p className="mt-1.5 text-xs text-amber-300">
                  Replay unavailable for `metadata_only` privacy entries (prompt body stripped).
                </p>
              )}
              {replayError && (
                <div className="mt-2 rounded-lg border border-rose-500/30 bg-rose-500/10 p-2.5 text-xs text-rose-300">
                  {replayError}
                </div>
              )}
              {replayResult && (
                <div className="mt-3 rounded-lg border border-sky-500/30 bg-sky-950/20 p-3 space-y-2 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-xs">
                    <span className="text-slate-300">
                      Original: {replayResult.originalProviderId}/{replayResult.originalModelId} ({replayResult.originalLatencyMs}ms)
                    </span>
                    <span className="text-emerald-300 font-semibold">
                      Replay: {replayResult.replayedProviderId}/{replayResult.replayedModelId} ({replayResult.replayedLatencyMs}ms · HTTP {replayResult.statusCode})
                    </span>
                  </div>
                  <pre className="max-h-48 overflow-y-auto rounded border border-slate-800 bg-slate-950 p-2.5 font-mono text-xs text-sky-200 whitespace-pre-wrap break-words">
                    {replayResult.output || replayResult.error || '(empty)'}
                  </pre>
                </div>
              )}
            </div>

            <div className="mt-5">
              <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2">
                Prompt Payload
              </h4>
              <pre className="max-h-64 overflow-y-auto rounded-lg border border-slate-800 bg-slate-900 p-3 font-mono text-xs text-slate-200 whitespace-pre-wrap break-words">
                {JSON.stringify(selected.prompt, null, 2)}
              </pre>
            </div>

            <div className="mt-5">
              <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2">
                Assistant Output
              </h4>
              <pre className="max-h-72 overflow-y-auto rounded-lg border border-slate-800 bg-slate-900 p-3 font-mono text-xs text-emerald-200 whitespace-pre-wrap break-words">
                {selected.output || '(empty)'}
              </pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
