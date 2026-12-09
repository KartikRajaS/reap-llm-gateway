import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  FlaskConical,
  RefreshCw,
  Stethoscope,
  X,
  XCircle,
} from 'lucide-react';
import { api } from '../api/client';
import { ConformanceEvidence, DoctorCheckItem, DoctorReport } from '../types';

interface Props {
  open: boolean;
  onClose: () => void;
  onNavigateToSettings: (providerId?: string) => void;
  onProbesComplete?: () => Promise<void> | void;
}

const STATUS_STYLE: Record<DoctorCheckItem['status'], string> = {
  READY: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  DEGRADED: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
  ACTION_REQUIRED: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
  DISABLED: 'bg-slate-800 text-slate-400 border-slate-700',
};

export const DoctorDiagnosticsDrawer: React.FC<Props> = ({
  open,
  onClose,
  onNavigateToSettings,
  onProbesComplete,
}) => {
  const [report, setReport] = useState<DoctorReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeResults, setProbeResults] = useState<ConformanceEvidence[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadDoctor = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.getDoctorReport();
      setReport(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load diagnostics report');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) {
      void loadDoctor();
    }
  }, [open, loadDoctor]);

  const handleRunConformance = async () => {
    setProbing(true);
    setError(null);
    try {
      const res = await api.runConformance();
      setProbeResults(res.results);
      if (onProbesComplete) await onProbesComplete();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to run conformance probes');
    } finally {
      setProbing(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-slate-950/75 backdrop-blur-sm">
      <div className="h-full w-full max-w-2xl overflow-y-auto border-l border-slate-800 bg-slate-900 p-6 shadow-2xl">
        <div className="flex items-start justify-between gap-4 border-b border-slate-800 pb-4">
          <div className="flex items-center gap-2.5">
            <Stethoscope className="h-5 w-5 text-emerald-400" />
            <div>
              <h2 className="text-base font-semibold text-slate-100">
                Gateway Doctor & Conformance Diagnostics
              </h2>
              <p className="text-xs text-slate-400">
                Inspect provider readiness, 90-day key rotation notices, and active canary probes.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close diagnostics drawer"
            title="Close"
            className="rounded-lg border border-slate-700 p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span
              className={`inline-flex items-center gap-1 rounded-md border px-2.5 min-h-9 py-1 font-mono ${
                report?.redisHealthy
                  ? 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300'
                  : 'border-rose-500/30 bg-rose-500/15 text-rose-300'
              }`}
            >
              {report?.redisHealthy ? (
                <CheckCircle2 className="h-3.5 w-3.5" />
              ) : (
                <XCircle className="h-3.5 w-3.5" />
              )}
              Store {report?.redisHealthy ? 'Healthy' : 'Offline'}
            </span>
            <span className="rounded-md border border-slate-700 bg-slate-950 px-2.5 min-h-9 py-1 font-mono text-slate-300">
              Ready Models: {report?.readyRoutes ?? 0}
            </span>
            <span className="rounded-md border border-slate-700 bg-slate-950 px-2.5 min-h-9 py-1 font-mono text-slate-300">
              Free Guard: {report?.freeOnlyGuard ? 'ON' : 'OFF'}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={loading}
              onClick={loadDoctor}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
            <button
              type="button"
              disabled={probing}
              onClick={handleRunConformance}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 min-h-9 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              <FlaskConical className="h-3.5 w-3.5" />
              {probing ? 'Running Probes...' : 'Run Conformance Probes'}
            </button>
          </div>
        </div>

        {error && (
          <div className="mt-3 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {error}
          </div>
        )}

        {probeResults && (
          <div className="mt-4 rounded-xl border border-slate-800 bg-slate-950/70 p-3">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
              <Activity className="h-3.5 w-3.5 text-emerald-400" />
              Latest Canary Probe Run ({probeResults.length} target{probeResults.length === 1 ? '' : 's'})
            </div>
            {probeResults.length === 0 ? (
              <p className="mt-1 text-xs text-slate-400">
                No enabled providers with active credentials to probe.
              </p>
            ) : (
              <div className="mt-2 space-y-1.5">
                {probeResults.map((item) => (
                  <div
                    key={item.targetKey}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900/70 px-2.5 min-h-9 py-1.5 text-xs"
                  >
                    <span className="font-mono text-slate-200">{item.targetKey}</span>
                    <div className="flex flex-wrap items-center gap-1">
                      {Object.entries(item.features).map(([feat, res]) => (
                        <span
                          key={feat}
                          className={`rounded px-1.5 py-0.5 font-mono text-xs ${
                            res?.status === 'PASS'
                              ? 'bg-emerald-500/15 text-emerald-300'
                              : res?.status === 'UNSUPPORTED'
                                ? 'bg-amber-500/15 text-amber-300'
                                : res?.status === 'FAIL'
                                  ? 'bg-rose-500/15 text-rose-300'
                                  : 'bg-slate-800 text-slate-400'
                          }`}
                        >
                          {feat}:{res?.status}
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <div className="mt-5 space-y-3">
          {report?.checks.map((check) => (
            <div
              key={check.providerId}
              className="rounded-xl border border-slate-800 bg-slate-950/60 p-3.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-sm text-slate-100">
                    {check.providerName}
                  </span>
                  <span className="font-mono text-xs text-slate-500">
                    {check.providerId}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <span
                    className={`rounded border px-2 py-0.5 font-mono text-xs font-semibold ${STATUS_STYLE[check.status]}`}
                  >
                    {check.status}
                  </span>
                  {check.evidenceUrl && (
                    <a
                      href={check.evidenceUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="text-slate-400 hover:text-slate-200"
                      title="Provider documentation"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                  )}
                </div>
              </div>

              <p className="mt-1.5 text-xs text-slate-300">{check.summary}</p>
              {check.remediation && (
                <div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-amber-500/20 bg-amber-500/10 px-2.5 min-h-9 py-1.5 text-xs text-amber-200">
                  <span className="flex items-center gap-1.5">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                    {check.remediation}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onNavigateToSettings(check.providerId);
                    }}
                    className="shrink-0 rounded bg-amber-500/20 px-2 py-0.5 font-medium text-amber-100 hover:bg-amber-500/30"
                  >
                    Fix in Settings
                  </button>
                </div>
              )}

              {check.keyWarnings.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {check.keyWarnings.map((kw) => (
                    <span
                      key={kw.keyId}
                      className={`rounded border px-2 py-0.5 font-mono text-xs ${
                        kw.status === 'ACTIVE' && !kw.rotationRecommended
                          ? 'border-slate-700 bg-slate-900 text-slate-300'
                          : 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                      }`}
                    >
                      {kw.alias}: {kw.status} ({kw.ageDays}d
                      {kw.rotationRecommended ? ' • rotate!' : ''})
                    </span>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
