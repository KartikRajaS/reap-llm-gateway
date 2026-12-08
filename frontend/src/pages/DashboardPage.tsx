import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Cpu,
  Layers,
  RefreshCw,
  Server,
  ShieldAlert,
  Stethoscope,
  X,
  Zap,
} from 'lucide-react';
import { api, ApiError } from '../api/client';
import { DoctorDiagnosticsDrawer } from '../components/DoctorDiagnosticsDrawer';
import { InvalidKeyAlertBanner } from '../components/InvalidKeyAlertBanner';
import { QuotaMatrixTable } from '../components/QuotaMatrixTable';
import { RequestLogsPanel } from '../components/RequestLogsPanel';
import {
  AuditLogPage,
  DashboardSummary,
  GatewayAlert,
  QuotaSnapshot,
} from '../types';

interface Props {
  onNavigateToSettings: (providerId?: string) => void;
  onAuthRequired: () => void;
}

export const DashboardPage: React.FC<Props> = ({
  onNavigateToSettings,
  onAuthRequired,
}) => {
  const [summary, setSummary] = useState<DashboardSummary | null>(null);
  const [quotas, setQuotas] = useState<QuotaSnapshot[]>([]);
  const [alerts, setAlerts] = useState<GatewayAlert[]>([]);
  const [logPage, setLogPage] = useState<AuditLogPage>({
    items: [],
    total: 0,
    page: 1,
    pageSize: 20,
  });
  const [page, setPage] = useState(1);
  const [filters, setFilters] = useState({
    agentId: '',
    providerId: '',
    severity: '',
    statusCode: '',
    search: '',
  });
  const [syncing, setSyncing] = useState(false);
  const [doctorOpen, setDoctorOpen] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [s, q, a, l] = await Promise.all([
        api.getSummary(),
        api.getQuotas(),
        api.getAlerts(),
        api.getLogs({
          page,
          pageSize: 20,
          agentId: filters.agentId,
          providerId: filters.providerId,
          severity: filters.severity,
          statusCode: filters.statusCode ? Number(filters.statusCode) : undefined,
          search: filters.search,
        }),
      ]);
      setSummary(s);
      setQuotas(q.quotas);
      setAlerts(a.alerts);
      setLogPage(l);
      setErrorMsg(null);
    } catch (err) {
      const status = err instanceof ApiError ? err.status : (err as { status?: number })?.status;
      if (status === 401) {
        onAuthRequired();
        setErrorMsg('Authentication required to load dashboard telemetry.');
      } else {
        setErrorMsg(err instanceof Error ? err.message : 'Failed to load dashboard telemetry');
      }
    }
  }, [page, filters, onAuthRequired]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Header-authenticated SSE updates + 5s polling fallback
  useEffect(() => {
    const unsubscribe = api.subscribeDashboardEvents(
      () => {
        void loadAll();
      },
      (err) => {
        if (err.status === 401) {
          onAuthRequired();
          setErrorMsg('Authentication required for live dashboard stream.');
        } else {
          setErrorMsg(`Live telemetry stream issue (${err.status || 'network'}): ${err.message}`);
        }
      },
    );

    const interval = setInterval(() => {
      void loadAll();
    }, 5000);

    return () => {
      unsubscribe();
      clearInterval(interval);
    };
  }, [loadAll, onAuthRequired]);

  const handleSyncNow = async () => {
    setSyncing(true);
    setErrorMsg(null);
    try {
      await api.triggerSync();
      await loadAll();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthRequired();
      }
      setErrorMsg(err instanceof Error ? err.message : 'Failed to sync free-model catalog');
    } finally {
      setSyncing(false);
    }
  };

  const handleIgnoreKey = async (keyId: string) => {
    setErrorMsg(null);
    try {
      await api.ignoreKey(keyId);
      await loadAll();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onAuthRequired();
      }
      setErrorMsg(err instanceof Error ? err.message : 'Failed to ignore provider key');
      throw err;
    }
  };

  return (
    <div className="space-y-6">
      {errorMsg && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-500/40 bg-rose-950/30 px-4 py-3 text-xs text-rose-200">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
            <span className="break-words">{errorMsg}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void loadAll()}
              className="rounded-md border border-rose-500/40 bg-rose-900/40 px-2.5 py-1 font-medium text-rose-100 hover:bg-rose-900/60"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={() => setErrorMsg(null)}
              className="rounded-md p-1 text-rose-300 hover:bg-rose-900/40"
              aria-label="Dismiss error"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      <InvalidKeyAlertBanner
        alerts={alerts}
        onIgnoreKey={handleIgnoreKey}
        onFixInSettings={(providerId) => onNavigateToSettings(providerId)}
      />

      {/* Policy & Savings Strip (T050) */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-900/50 px-4 py-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`rounded-md border px-2 py-0.5 font-mono text-[11px] font-semibold ${
              summary?.freeOnlyGuard !== false
                ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
            }`}
          >
            {summary?.freeOnlyGuard !== false ? 'FREE-ONLY GUARD ON' : 'FREE-ONLY GUARD OFF'}
          </span>
          <span className="rounded-md border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 font-mono text-[11px] text-sky-300">
            Private Zero-Train Routes: {summary?.privacyRoutesActive ?? 0}
          </span>
          <span className="rounded-md border border-slate-700 bg-slate-950 px-2 py-0.5 font-mono text-[11px] text-slate-300">
            Context Saved Today: {Math.round((summary?.contextBytesSavedToday || 0) / 1024)} KB (~{summary?.contextTokensSavedToday || 0} tokens)
          </span>
          {typeof summary?.cacheHitsToday === 'number' && summary.cacheHitsToday > 0 && (
            <span className="rounded-md border border-purple-500/30 bg-purple-500/15 px-2 py-0.5 font-mono text-[11px] text-purple-300">
              Cache Hits: {summary.cacheHitsToday} ({Math.round((summary.cacheHitRate || 0) * 100)}%)
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => setDoctorOpen(true)}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-800"
        >
          <Stethoscope className="h-3.5 w-3.5 text-emerald-400" />
          Doctor & Conformance
        </button>
      </div>

      {/* KPI Summary Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-3">
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Active Providers</span>
            <Server className="h-4 w-4 text-emerald-400" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-slate-100">
            {summary?.activeProviders ?? '—'}
            <span className="text-xs font-normal text-slate-500">
              {' '}
              / {summary?.totalConfiguredProviders ?? '—'}
            </span>
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Working Free Models</span>
            <Cpu className="h-4 w-4 text-sky-400" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-slate-100">
            {summary?.workingFreeModelsToday ?? '—'}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Requests Today</span>
            <Activity className="h-4 w-4 text-purple-400" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-slate-100">
            {summary?.totalRequestsToday?.toLocaleString() ?? '0'}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Tokens Used Today</span>
            <Zap className="h-4 w-4 text-amber-400" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-slate-100">
            {summary?.totalTokensToday?.toLocaleString() ?? '0'}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Failovers / Quarantines</span>
            <ShieldAlert className="h-4 w-4 text-rose-400" />
          </div>
          <div className="mt-2 font-mono text-2xl font-bold text-slate-100">
            {summary?.failoverEventsToday ?? 0}
            <span className="text-xs font-normal text-slate-500">
              {' '}
              / {summary?.activeQuarantinesCount ?? 0} active
            </span>
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 flex flex-col justify-between">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span>Daily Master Sync</span>
            <Layers className="h-4 w-4 text-teal-400" />
          </div>
          <div className="mt-1 font-mono text-[11px] text-slate-300 truncate">
            {summary?.lastDailySyncAt
              ? new Date(summary.lastDailySyncAt).toLocaleString()
              : 'Not synced'}
          </div>
          <button
            type="button"
            disabled={syncing}
            onClick={handleSyncNow}
            className="mt-2 inline-flex items-center justify-center gap-1.5 rounded-lg bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-700 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
            {syncing ? 'Syncing...' : 'Sync Models Now'}
          </button>
        </div>
      </div>

      <QuotaMatrixTable quotas={quotas} />

      <RequestLogsPanel
        logs={logPage.items}
        total={logPage.total}
        page={logPage.page}
        pageSize={logPage.pageSize}
        filters={filters}
        onFiltersChange={(next) => {
          setPage(1);
          setFilters(next);
        }}
        onPageChange={setPage}
      />

      <DoctorDiagnosticsDrawer
        open={doctorOpen}
        onClose={() => setDoctorOpen(false)}
        onNavigateToSettings={onNavigateToSettings}
        onProbesComplete={loadAll}
      />
    </div>
  );
};
