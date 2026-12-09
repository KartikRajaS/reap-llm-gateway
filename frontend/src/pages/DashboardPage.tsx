import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  RefreshCw,
  Server,
  ShieldAlert,
  X,
} from 'lucide-react';
import { api, ApiError } from '../api/client';
import { DoctorDiagnosticsDrawer } from '../components/DoctorDiagnosticsDrawer';
import { InvalidKeyAlertBanner } from '../components/InvalidKeyAlertBanner';
import { QuotaMatrixTable, QuotaView } from '../components/QuotaMatrixTable';
import { HealthStrip } from '../ui/HealthStrip';
import { Stat, StatCard } from '../ui/StatCard';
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
  const [loaded, setLoaded] = useState(false);
  const [tab, setTab] = useState<'quota' | 'audit'>('quota');
  const [quotaView, setQuotaView] = useState<QuotaView>({ mode: 'attention', status: 'all' });

  const loadAll = useCallback(async () => {
    try {
      const logsPromise = api.getLogs({
        page,
        pageSize: 20,
        agentId: filters.agentId,
        providerId: filters.providerId,
        severity: filters.severity,
        statusCode: filters.statusCode ? Number(filters.statusCode) : undefined,
        search: filters.search,
      });
      // Logs can be very large; never let them block summary/quota rendering.
      logsPromise.then(setLogPage).catch(() => undefined);
      const [s, q, a] = await Promise.all([api.getSummary(), api.getQuotas(), api.getAlerts()]);
      setSummary(s);
      setQuotas(q.quotas);
      setAlerts(a.alerts);
      setErrorMsg(null);
      setLoaded(true);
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
              className="rounded-md border border-rose-500/40 bg-rose-900/40 px-2.5 min-h-9 py-1 font-medium text-rose-100 hover:bg-rose-900/60"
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

      <HealthStrip
        quotas={quotas}
        loaded={loaded}
        onDiagnostics={() => setDoctorOpen(true)}
        onShow={(mode, status) => {
          setQuotaView({ mode, status: status ?? 'all' });
          setTab('quota');
        }}
      />

      {/* Policy & sync row */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`rounded-md border px-2 py-1 text-xs font-semibold ${
              summary?.freeOnlyGuard !== false
                ? 'border-ok/30 bg-ok/10 text-ok'
                : 'border-warn/30 bg-warn/10 text-warn'
            }`}
          >
            {summary?.freeOnlyGuard !== false ? 'Free-only guard on' : 'Free-only guard off'}
          </span>
          <span className="rounded-md border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-300">
            {summary?.privacyRoutesActive ?? 0} private zero-train routes
          </span>
          {typeof summary?.cacheHitsToday === 'number' && summary.cacheHitsToday > 0 && (
            <span className="rounded-md border border-purple-500/30 bg-purple-500/15 px-2 py-1 text-xs text-purple-300">
              Cache hits {summary.cacheHitsToday} ({Math.round((summary.cacheHitRate || 0) * 100)}%)
            </span>
          )}
        </div>
        <div className="flex items-center gap-3 text-ink-2">
          <span>
            {summary?.lastDailySyncAt
              ? `Synced ${new Date(summary.lastDailySyncAt).toLocaleString()}`
              : loaded ? 'Not synced yet' : 'Loading…'}
          </span>
          <button
            type="button"
            disabled={syncing}
            onClick={handleSyncNow}
            className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-slate-700 px-3 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
            {syncing ? 'Syncing…' : 'Sync models'}
          </button>
        </div>
      </div>

      {/* KPI groups: Capacity · Usage · Reliability */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <StatCard
          title="Capacity"
          icon={<Server className="h-4 w-4 text-ok" />}
          footer={`${summary?.privacyRoutesActive ?? 0} private zero-train routes`}
        >
          <Stat value={summary?.workingFreeModelsToday ?? '…'} label="free models working" />
          <Stat
            value={summary?.activeProviders ?? '…'}
            sub={`/ ${summary?.totalConfiguredProviders ?? '…'}`}
            label="providers active"
          />
        </StatCard>
        <StatCard
          title="Usage today"
          icon={<Activity className="h-4 w-4 text-info" />}
          footer={`${Math.round((summary?.contextBytesSavedToday || 0) / 1024)} KB context saved (~${(summary?.contextTokensSavedToday || 0).toLocaleString()} tokens)`}
        >
          <Stat value={summary?.totalTokensToday?.toLocaleString() ?? '0'} label="tokens" />
          <Stat value={summary?.totalRequestsToday?.toLocaleString() ?? '0'} label="requests" />
        </StatCard>
        <StatCard
          title="Reliability"
          tone={(summary?.activeQuarantinesCount ?? 0) > 0 ? 'warn' : 'default'}
          icon={<ShieldAlert className="h-4 w-4 text-warn" />}
          footer={
            <button type="button" className="text-info hover:underline" onClick={() => { setQuotaView({ mode: 'attention', status: 'all' }); setTab('quota'); }}>
              See what needs attention →
            </button>
          }
        >
          <Stat value={summary?.failoverEventsToday ?? 0} label="failovers" />
          <Stat value={summary?.activeQuarantinesCount ?? 0} label="active quarantines" />
        </StatCard>
      </div>

      {/* Quota / Audit tabs */}
      <div role="tablist" className="flex gap-1 border-b border-line">
        {([
          ['quota', `Quota${quotas.length ? ` · ${quotas.length}` : ''}`],
          ['audit', `Audit log${logPage.total ? ` · ${logPage.total.toLocaleString()}` : ''}`],
        ] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={tab === id}
            onClick={() => setTab(id)}
            className={`min-h-11 border-b-2 px-4 text-sm font-semibold ${
              tab === id ? 'border-info text-ink-1' : 'border-transparent text-ink-2 hover:text-ink-1'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {tab === 'quota' ? (
        <QuotaMatrixTable quotas={quotas} loading={!loaded} view={quotaView} onViewChange={setQuotaView} />
      ) : (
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
      )}

      <DoctorDiagnosticsDrawer
        open={doctorOpen}
        onClose={() => setDoctorOpen(false)}
        onNavigateToSettings={onNavigateToSettings}
        onProbesComplete={loadAll}
      />
    </div>
  );
};
