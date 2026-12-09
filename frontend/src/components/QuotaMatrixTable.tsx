import React, { useEffect, useMemo, useState } from 'react';
import { Clock, Search } from 'lucide-react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { QuotaMetric, QuotaSnapshot } from '../types';
import { StatusPill } from '../ui/StatusPill';
import { Skeleton } from '../ui/Skeleton';
import { TIER_LABEL, needsAttention, STATUS_LABEL } from '../ui/status';
import type { QuotaFilter } from '../ui/HealthStrip';

export interface QuotaView {
  mode: QuotaFilter;
  status: string; // 'all' or a Status value
}

interface Props {
  quotas: QuotaSnapshot[];
  loading?: boolean;
  view: QuotaView;
  onViewChange: (v: QuotaView) => void;
}

/** Fraction of the tightest finite limit still available (1 = plenty, 0 = exhausted). */
function headroom(q: QuotaSnapshot): number {
  const fr = [q.rpm, q.rpd, q.tpm, q.tpd]
    .filter((m) => m.limit && m.limit > 0 && m.remaining !== null)
    .map((m) => (m.remaining as number) / (m.limit as number));
  return fr.length ? Math.min(...fr) : 1;
}

/** The limit that is tightest right now, for the compact narrow-screen meter. */
function tightest(q: QuotaSnapshot): { label: string; metric: QuotaMetric } {
  const all: Array<[string, QuotaMetric]> = [['RPM', q.rpm], ['RPD', q.rpd], ['TPM', q.tpm], ['TPD', q.tpd]];
  const fin = all.filter(([, m]) => m.limit && m.limit > 0 && m.remaining !== null);
  if (!fin.length) return { label: 'RPM', metric: q.rpm };
  fin.sort((a, b) => (a[1].remaining! / a[1].limit!) - (b[1].remaining! / b[1].limit!));
  return { label: fin[0][0], metric: fin[0][1] };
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

function humanizeReason(reason: string): string {
  return reason.replace(/\(resets ([0-9T:.\-]+Z?)\)/, (m, iso) => {
    const t = Date.parse(iso);
    if (Number.isNaN(t)) return m;
    const diff = Math.max(0, Math.floor((t - Date.now()) / 1000));
    const mins = Math.floor(diff / 60);
    return mins < 60 ? `(resets in ${mins}m)` : `(resets in ${Math.floor(mins / 60)}h ${mins % 60}m)`;
  });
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
      <div className="flex items-center justify-between text-xs font-mono mb-1">
        <span className="text-slate-400">{label}</span>
        <span className="text-slate-200">
          {limit === null ? (
            `${formatCompact(metric.used)} · no limit`
          ) : (
            <>
              <span className="text-emerald-300">{formatCompact(remaining)}</span>
              <span className="text-slate-500"> / {formatCompact(limit)}</span>
            </>
          )}
        </span>
      </div>
      {limit === null ? (
        <div className="h-1.5 w-full rounded-full border border-dashed border-slate-600" title="No limit" />
      ) : (
        <div className="h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
          <div className={`h-full ${barColor} transition-all`} style={{ width: `${pct}%` }} />
        </div>
      )}
      {limit !== null && (
        <div className="mt-0.5 flex items-center gap-1 text-xs font-mono text-slate-500">
          <Clock className="h-2.5 w-2.5" />
          <span>{formatCountdown(metric.resetAtEpochMs, nowMs)}</span>
        </div>
      )}
    </div>
  );
};


export const QuotaMatrixTable: React.FC<Props> = ({ quotas, loading = false, view, onViewChange }) => {
  const [providerFilter, setProviderFilter] = useState<string>('all');
  const [search, setSearch] = useState<string>('');
  const [sort, setSort] = useState<'headroom' | 'model'>('headroom');
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [compact, setCompact] = useState<boolean>(
    () => typeof window !== 'undefined' && window.innerWidth < 1024,
  );

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    const onResize = () => setCompact(window.innerWidth < 1024);
    window.addEventListener('resize', onResize);
    return () => {
      clearInterval(timer);
      window.removeEventListener('resize', onResize);
    };
  }, []);

  const providers = useMemo(
    () => Array.from(new Set(quotas.map((q) => q.providerId))).sort(),
    [quotas],
  );

  const attentionCount = useMemo(() => quotas.filter((q) => needsAttention(q.status)).length, [quotas]);

  const filtered = useMemo(() => {
    const s = search.trim().toLowerCase();
    return quotas.filter((row) => {
      if (view.mode === 'attention' && !needsAttention(row.status)) return false;
      if (providerFilter !== 'all' && row.providerId !== providerFilter) return false;
      if (view.status !== 'all' && row.status !== view.status) return false;
      if (s) {
        const hay = `${row.providerId} ${row.providerName} ${row.modelId} ${row.keyAlias}`.toLowerCase();
        if (!hay.includes(s)) return false;
      }
      return true;
    });
  }, [quotas, providerFilter, view, search]);

  const groups = useMemo(() => {
    const map = new Map<string, { id: string; name: string; rows: QuotaSnapshot[] }>();
    filtered.forEach((r) => {
      const g = map.get(r.providerId) ?? { id: r.providerId, name: r.providerName, rows: [] };
      g.rows.push(r);
      map.set(r.providerId, g);
    });
    const list = Array.from(map.values());
    list.forEach((g) =>
      g.rows.sort((a, b) =>
        sort === 'headroom' ? headroom(a) - headroom(b) : a.modelId.localeCompare(b.modelId),
      ),
    );
    // Providers with the most trouble first.
    list.sort(
      (a, b) =>
        b.rows.filter((r) => needsAttention(r.status)).length -
        a.rows.filter((r) => needsAttention(r.status)).length,
    );
    return list;
  }, [filtered, sort]);

  const isOpen = (g: { id: string; rows: QuotaSnapshot[] }) =>
    expanded[g.id] ?? g.rows.some((r) => needsAttention(r.status));
  const filtersActive = search || providerFilter !== 'all' || view.status !== 'all';
  const ctl =
    'h-9 rounded-lg border border-slate-700 bg-slate-950 px-2.5 text-xs text-slate-200 focus:border-sky-500 focus:outline-none';
  const chip = (on: boolean) =>
    `h-9 rounded-full border px-3.5 text-xs font-semibold ${
      on
        ? 'border-warn/50 bg-warn/10 text-warn'
        : 'border-slate-700 bg-transparent text-slate-300 hover:bg-slate-800'
    }`;

  return (
    <div className="rounded-xl border border-line bg-surface-1/70">
      <div className="flex flex-col gap-3 border-b border-line px-4 py-3 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <h2 className="text-base font-semibold text-slate-100">Live Provider &amp; Model Quota Monitor</h2>
          <p className="text-xs text-ink-2">Tightest limits first, grouped by provider · {filtered.length} of {quotas.length} routes</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className={chip(view.mode === 'attention')} onClick={() => onViewChange({ mode: 'attention', status: 'all' })}>
            Needs attention · {attentionCount}
          </button>
          <button type="button" className={chip(view.mode === 'all' && view.status === 'all')} onClick={() => onViewChange({ mode: 'all', status: 'all' })}>
            All routes · {quotas.length}
          </button>
          <div className="relative">
            <Search className="absolute left-2.5 top-3 h-3.5 w-3.5 text-slate-400" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Filter model or key..."
              aria-label="Filter model or key"
              className={`${ctl} pl-8 pr-3 placeholder-slate-400`}
            />
          </div>
          <select value={providerFilter} onChange={(e) => setProviderFilter(e.target.value)} aria-label="Filter by provider" className={ctl}>
            <option value="all">All Providers</option>
            {providers.map((p) => (
              <option key={p} value={p}>{p}</option>
            ))}
          </select>
          <select value={view.status} onChange={(e) => onViewChange({ mode: 'all', status: e.target.value })} aria-label="Filter by status" className={ctl}>
            <option value="all">All Statuses</option>
            {(['ACTIVE', 'HALF_OPEN', 'COOLDOWN', 'INVALID', 'IGNORED'] as const).map((s) => (
              <option key={s} value={s}>{STATUS_LABEL[s]}</option>
            ))}
          </select>
          <select value={sort} onChange={(e) => setSort(e.target.value as 'headroom' | 'model')} aria-label="Sort routes" className={ctl}>
            <option value="headroom">Least headroom</option>
            <option value="model">Model A–Z</option>
          </select>
          {filtersActive && (
            <button type="button" onClick={() => { setSearch(''); setProviderFilter('all'); onViewChange({ mode: view.mode, status: 'all' }); }} className={`${ctl} bg-slate-800/80 font-medium hover:bg-slate-700`}>
              Clear
            </button>
          )}
        </div>
      </div>

      <div className="relative max-h-[70vh] overflow-auto">
        <table className="w-full min-w-[760px] border-collapse text-left">
          <thead className="sticky top-0 z-10 bg-surface-0">
            <tr className="border-b border-line text-xs uppercase tracking-wider text-ink-2">
              <th className="sticky left-0 bg-surface-0 px-4 py-2.5">Model</th>
              <th className="px-3 py-2.5">Weight</th>
              <th className="px-3 py-2.5">Key</th>
              <th className="px-3 py-2.5">Status</th>
              {compact ? (
                <th className="px-3 py-2.5">Tightest limit</th>
              ) : (
                <>
                  <th className="px-3 py-2.5">RPM</th>
                  <th className="px-3 py-2.5">RPD</th>
                  <th className="px-3 py-2.5">TPM</th>
                  <th className="px-3 py-2.5">TPD</th>
                </>
              )}
            </tr>
          </thead>
          <tbody className="text-table">
            {loading && quotas.length === 0 ? (
              Array.from({ length: 5 }).map((_, i) => (
                <tr key={`sk-${i}`} aria-hidden="true">
                  <td colSpan={8} className="px-4 py-3"><Skeleton /></td>
                </tr>
              ))
            ) : groups.length === 0 ? (
              <tr>
                <td colSpan={8} className="px-4 py-10 text-center text-ink-2">
                  {quotas.length === 0
                    ? 'No active provider/key routes yet. Add API keys in Settings to activate free-tier models.'
                    : view.mode === 'attention' && !filtersActive
                      ? 'Nothing needs attention — every route is healthy.'
                      : 'No routes match these filters.'}
                  {view.mode === 'attention' && quotas.length > 0 && (
                    <button type="button" className="ml-2 text-info hover:underline" onClick={() => onViewChange({ mode: 'all', status: 'all' })}>Show all routes</button>
                  )}
                </td>
              </tr>
            ) : (
              groups.map((g) => {
                const open = isOpen(g);
                const bad = g.rows.filter((r) => needsAttention(r.status)).length;
                return (
                  <React.Fragment key={g.id}>
                    <tr className="border-b border-line bg-surface-2">
                      <td colSpan={8} className="p-0">
                        <button
                          type="button"
                          aria-expanded={open}
                          onClick={() => setExpanded((e) => ({ ...e, [g.id]: !open }))}
                          className="flex min-h-11 w-full items-center gap-2 px-4 text-left text-sm font-semibold text-slate-100 hover:bg-slate-800/40"
                        >
                          {open ? <ChevronDown className="h-4 w-4 text-ink-2" /> : <ChevronRight className="h-4 w-4 text-ink-2" />}
                          {g.name}
                          <span className="font-normal text-ink-2">· {g.rows.length} routes</span>
                          {bad > 0 ? (
                            <span className="font-normal text-warn">· {bad} need attention</span>
                          ) : (
                            <span className="font-normal text-ok">· healthy</span>
                          )}
                        </button>
                      </td>
                    </tr>
                    {open &&
                      g.rows.map((row) => {
                        const t = tightest(row);
                        return (
                          <tr key={`${row.providerId}:${row.modelId}:${row.keyId}`} className="border-b border-line/60 transition-colors hover:bg-slate-800/30">
                            <td className="sticky left-0 bg-surface-1 px-4 py-3">
                              <div className="font-mono text-xs font-medium text-slate-100">{row.modelId}</div>
                              {row.poolId && row.poolId.includes(':shared') && (
                                <span className="rounded bg-slate-800 px-1 py-0.5 font-mono text-xs text-sky-300">shared pool</span>
                              )}
                            </td>
                            <td className="whitespace-nowrap px-3 py-3">
                              <span className="inline-flex rounded border border-slate-600/60 px-1.5 py-0.5 text-xs font-medium text-slate-300">
                                {TIER_LABEL[row.tier]} · {row.weight}
                              </span>
                            </td>
                            <td className="whitespace-nowrap px-3 py-3 font-mono text-slate-300">{row.keyAlias}</td>
                            <td className="px-3 py-3">
                              <div className="flex flex-wrap items-center gap-1">
                                <StatusPill status={row.status} title={row.statusReason} />
                                {typeof row.inFlightCount === 'number' && row.inFlightCount > 0 && (
                                  <span className="rounded bg-sky-500/15 px-1.5 py-0.5 font-mono text-xs text-sky-300">{row.inFlightCount} active</span>
                                )}
                              </div>
                              {row.ewmaTtftMs != null && (
                                <div className="mt-1 font-mono text-xs text-slate-400">First token {Math.round(row.ewmaTtftMs)}ms</div>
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
                                        className={`rounded px-1 py-0.5 font-mono text-xs ${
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
                                  <span className="font-mono text-xs text-slate-400">7d {row.conformance.rolling7d.passes}/{row.conformance.rolling7d.attempts}</span>
                                </div>
                              )}
                              {row.statusReason && row.status !== 'ACTIVE' && (
                                <div className="mt-1 max-w-[260px] truncate text-xs text-slate-400" title={row.statusReason}>
                                  {humanizeReason(row.statusReason)}
                                </div>
                              )}
                            </td>
                            {compact ? (
                              <td className="px-3 py-3"><QuotaBar label={t.label} metric={t.metric} nowMs={nowMs} /></td>
                            ) : (
                              <>
                                <td className="px-3 py-3"><QuotaBar label="RPM" metric={row.rpm} nowMs={nowMs} /></td>
                                <td className="px-3 py-3"><QuotaBar label="RPD" metric={row.rpd} nowMs={nowMs} /></td>
                                <td className="px-3 py-3"><QuotaBar label="TPM" metric={row.tpm} nowMs={nowMs} /></td>
                                <td className="px-3 py-3"><QuotaBar label="TPD" metric={row.tpd} nowMs={nowMs} /></td>
                              </>
                            )}
                          </tr>
                        );
                      })}
                  </React.Fragment>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};
