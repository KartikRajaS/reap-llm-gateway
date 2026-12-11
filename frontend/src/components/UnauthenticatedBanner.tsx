import React from 'react';
import { ShieldAlert } from 'lucide-react';

/** Shown on every screen while the gateway accepts keyless local access (secure-by-default FR-007). */
export const UnauthenticatedBanner: React.FC = () => (
  <div
    role="alert"
    className="mb-6 flex items-center gap-2 rounded-xl border border-amber-500/50 bg-amber-950/60 px-4 py-3 text-sm font-medium text-amber-100"
  >
    <ShieldAlert className="h-4 w-4 shrink-0 text-amber-300" aria-hidden="true" />
    <span>Gateway is unauthenticated — local use only.</span>
  </div>
);
