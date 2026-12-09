import type { QuotaSnapshot, SeverityTier } from '../types';

export type Status = QuotaSnapshot['status'];

/** Single status → label/tone map shared by quota table, Doctor and Audit views. */
export const STATUS_LABEL: Record<Status, string> = {
  ACTIVE: 'Healthy',
  HALF_OPEN: 'Recovering',
  COOLDOWN: 'Cooling down',
  QUARANTINED: 'Quarantined',
  INVALID: 'Invalid key',
  IGNORED: 'Ignored',
};

export const STATUS_TONE: Record<Status, string> = {
  ACTIVE: 'border-ok/30 bg-ok/10 text-ok',
  HALF_OPEN: 'border-info/30 bg-info/10 text-info',
  COOLDOWN: 'border-warn/30 bg-warn/10 text-warn',
  QUARANTINED: 'border-bad/30 bg-bad/10 text-bad',
  INVALID: 'border-bad/40 bg-bad/15 text-bad',
  IGNORED: 'border-slate-600/40 bg-slate-700/40 text-ink-2',
};

/** Tier is a routing weight class, not a severity: neutral chips, never status colors. */
export const TIER_LABEL: Record<SeverityTier, string> = {
  LOW: 'Light',
  MEDIUM: 'Standard',
  HIGH: 'High',
  CRITICAL: 'Priority',
};

export const needsAttention = (s: Status): boolean => s !== 'ACTIVE' && s !== 'IGNORED';
