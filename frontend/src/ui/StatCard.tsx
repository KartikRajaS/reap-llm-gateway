import React from 'react';

export const StatCard: React.FC<{
  title: string;
  tone?: 'default' | 'warn';
  icon?: React.ReactNode;
  footer?: React.ReactNode;
  children: React.ReactNode;
}> = ({ title, tone = 'default', icon, footer, children }) => (
  <section
    className={`rounded-xl border bg-surface-1 p-5 ${
      tone === 'warn' ? 'border-warn/40' : 'border-line'
    }`}
  >
    <div className="flex items-center justify-between">
      <h2 className={`text-sm font-semibold ${tone === 'warn' ? 'text-warn' : 'text-slate-300'}`}>
        {title}
      </h2>
      {icon}
    </div>
    <div className="mt-3 flex flex-wrap gap-x-8 gap-y-3">{children}</div>
    {footer && <div className="mt-3 text-xs text-ink-2">{footer}</div>}
  </section>
);

export const Stat: React.FC<{ value: React.ReactNode; label: string; sub?: string }> = ({
  value,
  label,
  sub,
}) => (
  <div>
    <div className="font-mono text-3xl font-semibold text-ink-1">
      {value}
      {sub && <span className="text-base font-normal text-ink-2"> {sub}</span>}
    </div>
    <div className="text-xs text-ink-2">{label}</div>
  </div>
);
