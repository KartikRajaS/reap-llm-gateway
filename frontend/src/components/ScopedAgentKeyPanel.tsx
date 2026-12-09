import React, { useCallback, useEffect, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  KeyRound,
  Plus,
  Shield,
  Trash2,
  Upload,
} from 'lucide-react';
import { api } from '../api/client';
import { ScopedAgentKey } from '../types';

type SafeScopedKey = Omit<ScopedAgentKey, 'tokenHash'>;

export const ScopedAgentKeyPanel: React.FC<{ onRefreshSettings: () => Promise<void> }> = ({
  onRefreshSettings,
}) => {
  const [agentKeys, setAgentKeys] = useState<SafeScopedKey[]>([]);
  const [label, setLabel] = useState('');
  const [role, setRole] = useState<'agent' | 'admin'>('agent');
  const [dailyRequestLimit, setDailyRequestLimit] = useState<string>('200');
  const [dailyTokenLimit, setDailyTokenLimit] = useState<string>('200000');
  const [requirePrivacy, setRequirePrivacy] = useState(false);
  const [mintedToken, setMintedToken] = useState<string | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);

  const [restoreJson, setRestoreJson] = useState('');
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadKeys = useCallback(async () => {
    setErrorMsg(null);
    try {
      const res = await api.getAgentKeys();
      setAgentKeys(res.keys);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load scoped agent keys');
    }
  }, []);

  useEffect(() => {
    void loadKeys();
  }, [loadKeys]);

  const handleMintKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setStatusMsg(null);
    setBusy(true);
    try {
      const reqCap = dailyRequestLimit.trim() ? Number(dailyRequestLimit.trim()) : null;
      const tokCap = dailyTokenLimit.trim() ? Number(dailyTokenLimit.trim()) : null;
      const res = await api.createAgentKey({
        label: label.trim(),
        role,
        dailyRequestLimit: reqCap && Number.isFinite(reqCap) && reqCap > 0 ? Math.floor(reqCap) : null,
        dailyTokenLimit: tokCap && Number.isFinite(tokCap) && tokCap > 0 ? Math.floor(tokCap) : null,
        requirePrivacy,
      });
      setMintedToken(res.rawToken);
      setLabel('');
      await loadKeys();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to mint scoped agent token');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteKey = async (keyId: string) => {
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      await api.deleteAgentKey(keyId);
      setStatusMsg('Revoked scoped agent token.');
      await loadKeys();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to revoke scoped token');
    }
  };

  const handleCopyMinted = async () => {
    if (!mintedToken) return;
    setErrorMsg(null);
    try {
      await navigator.clipboard.writeText(mintedToken);
      setCopiedToken(true);
      setTimeout(() => setCopiedToken(false), 1800);
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? `Clipboard copy failed: ${err.message}`
          : 'Clipboard copy failed — copy the token manually.',
      );
    }
  };

  const handleDownloadBackup = async () => {
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const snapshot = await api.getBackup();
      const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `reap-config-backup-${new Date().toISOString().slice(0, 10)}.json`;
      anchor.click();
      URL.revokeObjectURL(url);
      setStatusMsg('Exported non-secret configuration backup (upstream API keys excluded).');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to export backup');
    }
  };

  const handleRestoreBackup = async () => {
    setErrorMsg(null);
    setStatusMsg(null);
    setBusy(true);
    try {
      const parsed = JSON.parse(restoreJson) as Record<string, unknown>;
      const res = await api.restoreBackup(parsed);
      setStatusMsg(
        `Restored configuration (${res.providersCount} providers, ${res.modelsCount} models, ${res.combosCount} combos). Existing secrets preserved.`,
      );
      setRestoreJson('');
      await onRefreshSettings();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to restore configuration backup');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      {mintedToken && (
        <div className="rounded-xl border border-emerald-500/40 bg-emerald-950/40 p-4 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-emerald-300">
              Scoped Token Minted (displayed ONCE — copy now):
            </span>
            <button
              type="button"
              onClick={() => setMintedToken(null)}
              className="text-xs text-slate-400 hover:text-slate-200"
            >
              Dismiss
            </button>
          </div>
          <div className="flex items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-slate-950 px-3 py-2 font-mono text-xs text-emerald-200">
            <span className="break-all">{mintedToken}</span>
            <button
              type="button"
              onClick={handleCopyMinted}
              className="inline-flex shrink-0 items-center gap-1 rounded bg-emerald-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-emerald-500"
            >
              {copiedToken ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copiedToken ? 'Copied' : 'Copy'}
            </button>
          </div>
        </div>
      )}

      {(statusMsg || errorMsg) && (
        <div
          className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-2.5 text-xs ${
            errorMsg
              ? 'border-rose-500/30 bg-rose-500/10 text-rose-300'
              : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
          }`}
        >
          <span>{errorMsg || statusMsg}</span>
          {errorMsg && (
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => void loadKeys()}
                className="rounded border border-rose-500/40 bg-rose-900/40 px-2 py-0.5 text-xs font-medium text-rose-100 hover:bg-rose-900/60"
              >
                Retry
              </button>
              <button
                type="button"
                onClick={() => setErrorMsg(null)}
                className="rounded border border-rose-500/30 px-2 py-0.5 text-xs text-rose-200 hover:bg-rose-900/40"
              >
                Dismiss
              </button>
            </div>
          )}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-4">
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
            <KeyRound className="h-4 w-4 text-purple-400" />
            Scoped Agent Keys &amp; Daily Budgets
          </div>
          <p className="text-xs text-slate-400">
            Issue hashed agent tokens (`tokenHash` stored only) with RBAC roles and per-agent daily request/token caps.
          </p>

          <form onSubmit={handleMintKey} className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
            <input
              type="text"
              required
              placeholder="Agent Label (e.g. ci-reviewer)"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-slate-100 placeholder:text-slate-500"
            />
            <select
              value={role}
              onChange={(e) => setRole(e.target.value as 'agent' | 'admin')}
              className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 min-h-9 py-1.5 text-slate-200"
            >
              <option value="agent">Role: agent (Inference &amp; MCP only)</option>
              <option value="admin">Role: admin (Full settings access)</option>
            </select>
            <input
              type="number"
              min={1}
              placeholder="Daily req cap (blank = unlimited)"
              value={dailyRequestLimit}
              onChange={(e) => setDailyRequestLimit(e.target.value)}
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-slate-100 placeholder:text-slate-500"
            />
            <input
              type="number"
              min={1}
              placeholder="Daily token cap (blank = unlimited)"
              value={dailyTokenLimit}
              onChange={(e) => setDailyTokenLimit(e.target.value)}
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-slate-100 placeholder:text-slate-500"
            />
            <label className="sm:col-span-2 flex items-center gap-2 text-slate-300">
              <input
                type="checkbox"
                checked={requirePrivacy}
                onChange={(e) => setRequirePrivacy(e.target.checked)}
                className="rounded border-slate-700 bg-slate-950"
              />
              Enforce Zero-Train / Privacy Guard (`requirePrivacy`) on all requests from this key
            </label>
            <div className="sm:col-span-2">
              <button
                type="submit"
                disabled={busy}
                className="inline-flex items-center gap-1.5 rounded-lg bg-purple-600 px-3 min-h-9 py-1.5 text-xs font-medium text-white hover:bg-purple-500 disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5" />
                Mint Scoped Token
              </button>
            </div>
          </form>

          <div className="space-y-2 pt-2">
            {agentKeys.length === 0 ? (
              <p className="text-xs text-slate-500">No scoped agent keys minted yet.</p>
            ) : (
              agentKeys.map((k) => (
                <div
                  key={k.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2 text-xs"
                >
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-slate-100">{k.label}</span>
                      <span className="font-mono text-xs text-slate-400">{k.maskedPreview}</span>
                      <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-xs text-sky-300">
                        {k.role}
                      </span>
                      {k.requirePrivacy && (
                        <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-xs text-emerald-300">
                          privacy-locked
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 font-mono text-xs text-slate-500">
                      Req/d: {k.dailyRequestLimit ?? '∞'} · Tok/d: {k.dailyTokenLimit ?? '∞'}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleDeleteKey(k.id)}
                    className="rounded border border-rose-500/30 bg-rose-500/10 p-1.5 text-rose-300 hover:bg-rose-500/20"
                    title="Revoke scoped token"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
              <Shield className="h-4 w-4 text-emerald-400" />
              Non-Secret Config Backup &amp; Restore
            </div>
            <button
              type="button"
              onClick={handleDownloadBackup}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
            >
              <Download className="h-3.5 w-3.5 text-emerald-400" />
              Export Backup JSON
            </button>
          </div>
          <p className="text-xs text-slate-400">
            Exports providers, catalog overrides, combos, and policies cleanly without encrypted API keys or admin tokens. Restores validate SSRF rules on every URL.
          </p>
          <textarea
            rows={6}
            placeholder="Paste exported REAP backup JSON here to restore providers/models/combos/settings..."
            value={restoreJson}
            onChange={(e) => setRestoreJson(e.target.value)}
            className="w-full rounded-lg border border-slate-700 bg-slate-950 p-3 font-mono text-xs text-slate-200 placeholder:text-slate-600"
          />
          <button
            type="button"
            disabled={busy || !restoreJson.trim()}
            onClick={handleRestoreBackup}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 min-h-9 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            <Upload className="h-3.5 w-3.5" />
            Restore Config Snapshot
          </button>
        </div>
      </div>
    </div>
  );
};
