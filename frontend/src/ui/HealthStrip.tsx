import React, { useMemo } from 'react';
import { QuotaSnapshot } from '../types';
import { needsAttention } from './status';

export type QuotaFilter = 'attention' | 'all';

interface Props {
  quotas: QuotaSnapshot[];
  loaded: boolean;
  onShow: (filter: QuotaFilter, status?: string) => void;
  onDiagnostics: () => void;
}

export const HealthStrip: React.FC<Props> = ({ quotas, loaded, onShow, onDiagnostics }) => {
  const h = useMemo(() => {
    const byProvider = new Map<string, QuotaSnapshot[]>();
    quotas.forEach((q) => byProvider.set(q.providerId, [...(byProvider.get(q.providerId) ?? []), q]));
    let healthy = 0;
    let cooling = 0;
    let recovering = 0;
    let blocked = 0;
    quotas.forEach((q) => {
      if (q.status === 'COOLDOWN') cooling++;
      if (q.status === 'HALF_OPEN') recovering++;
      if (q.status === 'INVALID' || q.status === 'QUARANTINED') blocked++;
    });
    byProvider.forEach((rows) => {
      if (!rows.some((r) => needsAttention(r.status))) healthy++;
    });
    return { providers: byProvider.size, healthy, cooling, recovering, blocked };
  }, [quotas]);

  const degraded = h.providers - h.healthy;
  const dot = !loaded ? 'bg-slate-600' : degraded === 0 ? 'bg-ok' : 'bg-warn';
  const headline = !loaded
    ? 'Checking gateway health…'
    : degraded === 0
      ? 'All providers healthy'
      : `Degraded: ${degraded} of ${h.providers} providers need attention`;

  const link = 'text-sm text-info hover:underline min-h-9 inline-flex items-center';

  return (
    <section
      aria-label="Gateway health"
      className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-xl border border-line bg-surface-1 px-5 py-3"
    >
      <div className="flex items-center gap-2.5">
        <span className={`h-2.5 w-2.5 rounded-full ${dot}`} aria-hidden="true" />
        <span className="text-base font-semibold text-ink-1">{headline}</span>
      </div>
      {loaded && (
        <>
          <button type="button" className={link} onClick={() => onShow('all')}>
            {h.healthy} of {h.providers} providers fully healthy
          </button>
          {h.cooling > 0 && (
            <button type="button" className={link} onClick={() => onShow('all', 'COOLDOWN')}>
              {h.cooling} routes cooling down
            </button>
          )}
          {h.recovering > 0 && (
            <button type="button" className={link} onClick={() => onShow('all', 'HALF_OPEN')}>
              {h.recovering} recovering
            </button>
          )}
          {h.blocked > 0 && (
            <button type="button" className={link} onClick={() => onShow('attention')}>
              {h.blocked} blocked
            </button>
          )}
        </>
      )}
      <button type="button" className={`${link} ml-auto`} onClick={onDiagnostics}>
        Run diagnostics →
      </button>
    </section>
  );
};
