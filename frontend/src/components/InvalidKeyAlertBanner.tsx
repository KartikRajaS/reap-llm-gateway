import React, { useState } from 'react';
import { AlertTriangle, EyeOff, KeyRound } from 'lucide-react';
import { GatewayAlert } from '../types';

interface Props {
  alerts: GatewayAlert[];
  onIgnoreKey: (keyId: string) => Promise<void>;
  onFixInSettings: (providerId: string, keyId?: string) => void;
}

export const InvalidKeyAlertBanner: React.FC<Props> = ({
  alerts,
  onIgnoreKey,
  onFixInSettings,
}) => {
  const [busyKeyId, setBusyKeyId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  if (alerts.length === 0) return null;

  const handleIgnore = async (keyId: string) => {
    setBusyKeyId(keyId);
    setErrorMsg(null);
    try {
      await onIgnoreKey(keyId);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to ignore key');
    } finally {
      setBusyKeyId(null);
    }
  };

  return (
    <div className="rounded-xl border border-rose-500/40 bg-rose-950/30 p-4 shadow-lg shadow-rose-950/20">
      <div className="flex items-center gap-2 text-rose-300 font-semibold text-sm mb-3">
        <AlertTriangle className="h-4 w-4 text-rose-400 shrink-0" />
        <span>
          {alerts.length} Provider API Key{alerts.length > 1 ? 's' : ''} Failed Validation
        </span>
      </div>
      {errorMsg && (
        <div className="mb-3 rounded-lg border border-rose-500/40 bg-rose-950/60 px-3 py-2 text-xs text-rose-200">
          {errorMsg}
        </div>
      )}
      <div className="space-y-2">
        {alerts.map((alert) => (
          <div
            key={alert.id}
            className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-lg border border-rose-500/20 bg-slate-950/70 px-3.5 py-2.5"
          >
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="inline-flex items-center rounded bg-rose-500/15 px-2 py-0.5 font-mono text-xs font-medium text-rose-300">
                  {alert.providerId}
                </span>
                {alert.keyAlias && (
                  <span className="text-sm font-medium text-slate-100">
                    {alert.keyAlias}
                  </span>
                )}
                {alert.maskedPreview && (
                  <span className="font-mono text-xs text-slate-400">
                    ({alert.maskedPreview})
                  </span>
                )}
              </div>
              <p className="mt-1 text-xs text-rose-200/80 break-all">{alert.message}</p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {alert.keyId && (
                <button
                  type="button"
                  disabled={busyKeyId === alert.keyId}
                  onClick={() => handleIgnore(alert.keyId!)}
                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-900 px-2.5 min-h-9 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50"
                >
                  <EyeOff className="h-3.5 w-3.5" />
                  {busyKeyId === alert.keyId ? 'Ignoring...' : 'Ignore'}
                </button>
              )}
              <button
                type="button"
                onClick={() => onFixInSettings(alert.providerId, alert.keyId)}
                className="inline-flex items-center gap-1.5 rounded-md bg-rose-600 px-2.5 min-h-9 py-1.5 text-xs font-medium text-white hover:bg-rose-500"
              >
                <KeyRound className="h-3.5 w-3.5" />
                Fix in Settings
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};
