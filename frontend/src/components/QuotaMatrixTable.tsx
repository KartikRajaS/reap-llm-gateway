import React, { useEffect, useMemo, useState } from 'react';
import { Clock, Search } from 'lucide-react';
import { QuotaMetric, QuotaSnapshot } from '../types';

interface Props {
  quotas: QuotaSnapshot[];
}

function formatCompact(n: number | null): string {
  if (n === null) return '∞';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatCountdown(resetAtEpochMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((resetAtEpochMs - nowMs) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ${diffSec % 60}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

const QuotaBar: React.FC<{ label: string; metric: QuotaMetric; nowMs: number }> = ({
  label,
  metric,
  nowMs,
}) => {
  const limit = metric.limit;
  const remaining = metric.remaining;
  const pct =
    limit && limit > 0 && remaining !== null
      ? Math.max(0, Math.min(100, Math.round((remaining / limit) * 100)))
      : 100;

  const barColor =
    limit === null
      ? 'bg-sky-500/70'
      : pct > 40
        ? 'bg-emerald-500'
        : pct > 15
          ? 'bg-amber-500'
          : 'bg-rose-500';

  return (
    <div className="min-w-[110px]">
      <div className="flex items-center justify-between text-[11px] font-mono mb-1">
        <span className="text-slate-400">{label}</span>
        <span className="text-slate-200">
          {limit === null ? (
            `${formatCompact(metric.used)} / ∞`
          ) : (
            <>
              <span className="text-emerald-300">{formatCompact(remaining)}</span>
              <span className="text-slate-500"> / {formatCompact(limit)}</span>
            </>
          )}
        </span>
      </div>
      <div className="h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
        <div className={`h-full ${barColor} transition-all`} style={{ width: `${pct}%` }} />
      </div>
      {limit !== null && (
        <div className="mt-0.5 flex items-center gap-1 text-[10px] font-mono text-slate-500">
          <Clock className="h-2.5 w-2.5" />
          <span>{formatCountdown(metric.resetAtEpochMs, nowMs)}</span>
        </div>
      )}
    </div>
  );
};

const STATUS_BADGE: Record<QuotaSnapshot['status'], string> = {
  ACTIVE: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  HALF_OPEN: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
  COOLDOWN: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
  QUARANTINED: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
  INVALID: 'bg-rose-500/20 text-rose-200 border-rose-500/40',
  IGNORED: 'bg-slate-700/40 text-slate-400 border-slate-600/40',
};

const TIER_BADGE: Record<QuotaSnapshot['tier'], string> = {
  CRITICAL: 'bg-purple-500/15 text-purple-300 border-purple-500/30',
  HIGH: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
  MEDIUM: 'bg-teal-500/15 text-teal-300 border-teal-500/30',
  LOW: 'bg-slate-700/40 text-slate-300 border-slate-600/40',
};

export const QuotaMatrixTable: React.FC<Props> = ({ quotas }) => {
  const [providerFilter, setProviderFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [search, setSearch] = useState<string>('');
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const providers = useMemo(
    () => Array.from(new Set(quotas.map((q) => q.providerId))).sort(),
    [quotas],
  );

  const filtered = useMemo(() => {
    const s = search.trim().toLowerCase();
    return quotas.filter((row) => {
      if (providerFilter !== 'all' && row.providerId !== providerFilter) return false;
      if (statusFilter !== 'all' && row.status !== statusFilter) return false;
      if (s) {
        const hay = `${row.providerId} ${row.providerName} ${row.modelId} ${row.keyAlias}`.toLowerCase();
        if (!hay.includes(s)) return false;
      }
      return true;
    });
  }, [quotas, providerFilter, statusFilter, search]);

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/70">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 border-b border-slate-800 px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-100">
            Live Provider & Model Quota Monitor
          </h2>
          <p className="text-xs text-slate-400">
            Remaining vs. total free-tier limits per key &amp; reset countdowns
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="h-3.5 w-3.5 text-slate-500 absolute left-2.5 top-2.5" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter model or key..."
              className="rounded-lg border border-slate-700 bg-slate-950 pl-8 pr-3 py-1.5 text-xs text-slate-100 placeholder-slate-500 focus:border-sky-500 focus:outline-none"
            />
          </div>
          <select
            value={providerFilter}
            onChange={(e) => setProviderFilter(e.target.value)}
            aria-label="Filter by provider"
            className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-200 focus:border-sky-500 focus:outline-none"
          >
            <option value="all">All Providers</option>
            {providers.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            aria-label="Filter by status"
            className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-200 focus:border-sky-500 focus:outline-none"
          >
            <option value="all">All Statuses</option>
            <option value="ACTIVE">ACTIVE</option>
            <option value="HALF_OPEN">HALF_OPEN</option>
            <option value="COOLDOWN">COOLDOWN</option>
            <option value="QUARANTINED">QUARANTINED</option>
            <option value="INVALID">INVALID</option>
            <option value="IGNORED">IGNORED</option>
          </select>
          {(search || providerFilter !== 'all' || statusFilter !== 'all') && (
            <button
              type="button"
              onClick={() => {
                setSearch('');
                setProviderFilter('all');
                setStatusFilter('all');
              }}
              className="rounded-lg border border-slate-700 bg-slate-800/80 px-2.5 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-700 hover:text-white"
            >
              Clear
            </button>
          )}
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-slate-800/80 text-[11px] uppercase tracking-wider text-slate-400 bg-slate-950/50">
              <th className="px-4 py-2.5">Provider / Model</th>
              <th className="px-3 py-2.5">Tier / Wt</th>
              <th className="px-3 py-2.5">Key Alias</th>
              <th className="px-3 py-2.5">Status</th>
              <th className="px-3 py-2.5">RPM</th>
              <th className="px-3 py-2.5">RPD</th>
              <th className="px-3 py-2.5">TPM</th>
              <th className="px-3 py-2.5">TPD</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800/60 text-xs">
            {filtered.length === 0 ? (
              <tr>
                <td colSpan={8} className="px-4 py-8 text-center text-slate-400">
                  No active provider/key routes match the filter. Add API keys in Settings to activate free-tier models.
                </td>
              </tr>
            ) : (
              filtered.map((row) => (
                <tr
                  key={`${row.providerId}:${row.modelId}:${row.keyId}`}
                  className="hover:bg-slate-800/30 transition-colors"
                >
                  <td className="px-4 py-3">
                    <div className="font-mono text-xs font-medium text-slate-100">
                      {row.modelId}
                    </div>
                    <div className="text-[11px] text-slate-400 flex items-center gap-1.5">
                      <span>{row.providerName}</span>
                      {row.poolId && row.poolId.includes(':shared') && (
                        <span className="rounded bg-slate-800 px-1 py-0.5 font-mono text-[9px] text-sky-300">
                          shared pool
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="px-3 py-3 whitespace-nowrap">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`inline-flex rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${TIER_BADGE[row.tier]}`}
                      >
                        {row.tier}
                      </span>
                      <span className="font-mono text-[11px] text-slate-400">
                        w:{row.weight}
                      </span>
                    </div>
                  </td>
                  <td className="px-3 py-3 font-mono text-slate-300 whitespace-nowrap">
                    {row.keyAlias}
                  </td>
                  <td className="px-3 py-3">
                    <div className="flex flex-wrap items-center gap-1">
                      <span
                        title={row.statusReason}
                        className={`inline-flex rounded border px-2 py-0.5 font-mono text-[10px] font-semibold ${STATUS_BADGE[row.status]}`}
                      >
                        {row.status}
                      </span>
                      {typeof row.inFlightCount === 'number' && row.inFlightCount > 0 && (
                        <span className="rounded bg-sky-500/15 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
                          {row.inFlightCount} active
                        </span>
                      )}
                    </div>
                    {row.ewmaTtftMs != null && (
                      <div className="mt-1 font-mono text-[10px] text-slate-400">
                        EWMA TTFT {Math.round(row.ewmaTtftMs)}ms
                      </div>
                    )}
                    {row.conformance && (
                      <div className="mt-1 flex flex-wrap items-center gap-1">
                        {(['chat', 'streaming', 'tools', 'json_schema'] as const).map((feat) => {
                          const f = row.conformance?.features?.[feat];
                          if (!f) return null;
                          const label = feat === 'streaming' ? 'stream' : feat === 'json_schema' ? 'json' : feat;
                          return (
                            <span
                              key={feat}
                              title={`${feat}: ${f.status} (${f.classification}, ${f.latencyMs}ms)`}
                              className={`rounded px-1 py-0.5 font-mono text-[9px] ${
                                f.status === 'PASS'
                                  ? 'bg-emerald-500/15 text-emerald-300'
                                  : f.status === 'UNSUPPORTED'
                                    ? 'bg-amber-500/15 text-amber-300'
                                    : f.status === 'FAIL'
                                      ? 'bg-rose-500/15 text-rose-300'
                                      : 'bg-slate-800 text-slate-400'
                              }`}
                            >
                              {label}:{f.status === 'PASS' ? '✓' : f.status === 'FAIL' ? '✗' : '~'}
                            </span>
                          );
                        })}
                        <span className="font-mono text-[9px] text-slate-500">
                          7d {row.conformance.rolling7d.passes}/{row.conformance.rolling7d.attempts}
                        </span>
                      </div>
                    )}
                    {row.statusReason && row.status !== 'ACTIVE' && (
                      <div className="mt-1 max-w-[180px] truncate text-[10px] text-slate-400" title={row.statusReason}>
                        {row.statusReason}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-3">
                    <QuotaBar label="RPM" metric={row.rpm} nowMs={nowMs} />
                  </td>
                  <td className="px-3 py-3">
                    <QuotaBar label="RPD" metric={row.rpd} nowMs={nowMs} />
                  </td>
                  <td className="px-3 py-3">
                    <QuotaBar label="TPM" metric={row.tpm} nowMs={nowMs} />
                  </td>
                  <td className="px-3 py-3">
                    <QuotaBar label="TPD" metric={row.tpd} nowMs={nowMs} />
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};
