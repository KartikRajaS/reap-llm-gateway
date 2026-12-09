import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { api } from '../api/client';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import {
  BazaarLinkAccountTier,
  ProviderConfig,
  RotationStrategy,
  SafeApiKey,
} from '../types';

interface Props {
  providers: ProviderConfig[];
  keys: SafeApiKey[];
  highlightedProviderId?: string | null;
  onRefresh: () => Promise<void>;
}

const KEY_STATUS_BADGE: Record<SafeApiKey['status'], string> = {
  ACTIVE: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  INVALID: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
  QUOTA_EXHAUSTED: 'bg-orange-500/15 text-orange-300 border-orange-500/30',
  IGNORED: 'bg-slate-700/40 text-slate-400 border-slate-600/40',
  UNVERIFIED: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
};

const KEY_STATUS_LABEL: Record<SafeApiKey['status'], string> = {
  ACTIVE: 'Healthy',
  INVALID: 'Invalid',
  QUOTA_EXHAUSTED: 'Quota used up',
  IGNORED: 'Ignored',
  UNVERIFIED: 'Not verified',
};

const ROTATION_HELP: Record<RotationStrategy, string> = {
  'round-robin': 'Take turns: each request uses the next key in order.',
  'highest-remaining-quota': 'Prefer the key with the most free quota left today.',
  'least-loaded': 'Prefer the key that is least busy and answering fastest.',
};

export const ProviderKeyManager: React.FC<Props> = ({
  providers,
  keys,
  highlightedProviderId,
  onRefresh,
}) => {
  const [newKeyProvider, setNewKeyProvider] = useState<string>(
    highlightedProviderId || providers[0]?.id || 'google_gemini',
  );
  const [newKeyAlias, setNewKeyAlias] = useState<string>('');
  const [newKeySecret, setNewKeySecret] = useState<string>('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editingKeyId, setEditingKeyId] = useState<string | null>(null);
  const [editSecret, setEditSecret] = useState<string>('');
  const [editAlias, setEditAlias] = useState<string>('');
  const [message, setMessage] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string>(
    highlightedProviderId || providers[0]?.id || '',
  );
  const [pendingDelete, setPendingDelete] = useState<SafeApiKey | null>(null);

  useEffect(() => {
    if (highlightedProviderId) {
      const target = providers.find((p) => p.id === highlightedProviderId && p.requiresApiKey);
      if (target) {
        setNewKeyProvider(target.id);
      }
      if (providers.some((p) => p.id === highlightedProviderId)) {
        setSelectedId(highlightedProviderId);
      }
    }
  }, [highlightedProviderId, providers]);

  const handleAddKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newKeyAlias.trim() || !newKeySecret.trim()) return;
    setBusyId('add');
    setMessage(null);
    setErrorMsg(null);
    try {
      const res = await api.createKey({
        providerId: newKeyProvider,
        alias: newKeyAlias.trim(),
        apiKey: newKeySecret.trim(),
      });
      setNewKeyAlias('');
      setNewKeySecret('');
      setMessage(`Key "${res.key.alias}" saved (${res.key.status}).`);
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to add key');
    } finally {
      setBusyId(null);
    }
  };

  const handleUpdateKey = async (keyId: string) => {
    setBusyId(keyId);
    setMessage(null);
    setErrorMsg(null);
    try {
      const res = await api.updateKey(keyId, {
        alias: editAlias.trim() || undefined,
        apiKey: editSecret.trim() || undefined,
      });
      setEditingKeyId(null);
      setEditSecret('');
      setMessage(`Updated "${res.key.alias}" -> ${res.key.status}`);
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update key');
    } finally {
      setBusyId(null);
    }
  };

  const handleUpdateBazaarLinkTier = async (
    key: SafeApiKey,
    accountTier: BazaarLinkAccountTier,
  ) => {
    setBusyId(key.id);
    setMessage(null);
    setErrorMsg(null);
    try {
      const res = await api.updateKey(key.id, { accountTier });
      setMessage(`Updated "${res.key.alias}" tier -> ${accountTier === 'free_with_credit' ? 'With Credit (20 RPM / 120 RPD)' : 'No Credit (10 RPM / 60 RPD)'}`);
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update BazaarLink tier');
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleProvider = async (p: ProviderConfig) => {
    setBusyId(`p:${p.id}`);
    setMessage(null);
    setErrorMsg(null);
    try {
      await api.updateProvider(p.id, { enabled: !p.enabled });
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : `Failed to update ${p.name}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleRotationChange = async (p: ProviderConfig, rotationStrategy: RotationStrategy) => {
    setBusyId(`r:${p.id}`);
    setMessage(null);
    setErrorMsg(null);
    try {
      await api.updateProvider(p.id, { rotationStrategy });
      setMessage(`Updated ${p.name} rotation strategy to ${rotationStrategy}.`);
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : `Failed to update rotation strategy for ${p.name}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleUpdateCloudflareAccount = async (p: ProviderConfig, accountId: string) => {
    if (accountId === (p.accountId || '')) return;
    setBusyId(`cf:${p.id}`);
    setMessage(null);
    setErrorMsg(null);
    try {
      await api.updateProvider(p.id, { accountId });
      setMessage(`Saved Cloudflare Account ID for ${p.name}.`);
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update Cloudflare Account ID');
    } finally {
      setBusyId(null);
    }
  };

  const handleUpdateOpenRouterRpd = async (p: ProviderConfig, rpd: number) => {
    setBusyId(`or:${p.id}`);
    setMessage(null);
    setErrorMsg(null);
    try {
      await api.updateProvider(p.id, {
        sharedLimits: {
          rpm: p.sharedLimits?.rpm ?? 20,
          rpd,
          tpm: p.sharedLimits?.tpm ?? null,
          tpd: p.sharedLimits?.tpd ?? null,
        },
      });
      setMessage(`Updated OpenRouter shared RPD limit to ${rpd}.`);
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update OpenRouter RPD limit');
    } finally {
      setBusyId(null);
    }
  };

  const handleUpdateOpenRouterKeyRpd = async (
    key: SafeApiKey,
    rawVal: string,
  ) => {
    setBusyId(key.id);
    setMessage(null);
    setErrorMsg(null);
    const rpdLimitOverride = rawVal === 'default' ? null : Number(rawVal);
    try {
      const res = await api.updateKey(key.id, { rpdLimitOverride });
      setMessage(
        rpdLimitOverride
          ? `Updated "${res.key.alias}" daily quota override -> ${rpdLimitOverride} RPD.`
          : `Reset "${res.key.alias}" daily quota to OpenRouter provider default.`,
      );
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update OpenRouter key RPD');
    } finally {
      setBusyId(null);
    }
  };

  const handleValidateKey = async (k: SafeApiKey) => {
    setBusyId(k.id);
    setMessage(null);
    setErrorMsg(null);
    try {
      const res = await api.validateKey(k.id);
      setMessage(`Validated "${res.key.alias}" -> ${res.key.status}.`);
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : `Failed to validate key "${k.alias}"`);
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleIgnoreKey = async (k: SafeApiKey) => {
    setBusyId(k.id);
    setMessage(null);
    setErrorMsg(null);
    try {
      if (k.ignored) {
        await api.unignoreKey(k.id);
        setMessage(`Re-enabled key "${k.alias}".`);
      } else {
        await api.ignoreKey(k.id);
        setMessage(`Ignored key "${k.alias}".`);
      }
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : `Failed to update ignore state for "${k.alias}"`);
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteKey = async (k: SafeApiKey) => {
    setBusyId(k.id);
    setMessage(null);
    setErrorMsg(null);
    try {
      await api.deleteKey(k.id);
      setMessage(`Deleted key "${k.alias}".`);
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : `Failed to delete key "${k.alias}"`);
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteCustomProvider = async (provider: ProviderConfig) => {
    setBusyId(`delprov:${provider.id}`);
    setMessage(null);
    setErrorMsg(null);
    try {
      await api.deleteCustomProvider(provider.id);
      setMessage(`Deleted custom provider "${provider.name}".`);
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : `Failed to delete custom provider "${provider.name}"`);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Add New API Key Form */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
        <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-sky-400" />
          Add provider API key
        </h3>
        <p className="mt-1 text-xs text-ink-2">Keys are encrypted at rest (AES-256-GCM) and validated when saved.</p>
        <form onSubmit={handleAddKey} className="mt-3 grid grid-cols-1 md:grid-cols-4 gap-3">
          <select
            value={newKeyProvider}
            onChange={(e) => setNewKeyProvider(e.target.value)}
            className="rounded-lg border border-slate-700 bg-slate-950 min-h-10 px-3 py-2 text-xs text-slate-100 focus:border-sky-500 focus:outline-none"
          >
            {providers
              .filter((p) => p.requiresApiKey)
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
          </select>
          <input
            type="text"
            value={newKeyAlias}
            onChange={(e) => setNewKeyAlias(e.target.value)}
            placeholder="Alias (e.g. gemini-personal-2)"
            required
            className="rounded-lg border border-slate-700 bg-slate-950 min-h-10 px-3 py-2 text-xs text-slate-100 placeholder-slate-400 focus:border-sky-500 focus:outline-none"
          />
          <input
            type="password"
            value={newKeySecret}
            onChange={(e) => setNewKeySecret(e.target.value)}
            placeholder="Paste API key..."
            required
            className="rounded-lg border border-slate-700 bg-slate-950 min-h-10 px-3 py-2 text-xs font-mono text-slate-100 placeholder-slate-400 focus:border-sky-500 focus:outline-none"
          />
          <button
            type="submit"
            disabled={busyId === 'add'}
            className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-50"
          >
            <Plus className="h-4 w-4" />
            {busyId === 'add' ? 'Validating…' : 'Save & validate key'}
          </button>
        </form>
        {message && (
          <p className="mt-2 text-xs text-sky-300 font-mono">{message}</p>
        )}
        {errorMsg && (
          <div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-rose-500/30 bg-rose-950/30 min-h-10 px-3 py-2 text-xs text-rose-300 font-mono">
            <span className="flex items-center gap-1.5 break-words">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
              {errorMsg}
            </span>
            <button
              type="button"
              onClick={() => setErrorMsg(null)}
              className="rounded p-0.5 text-rose-300 hover:bg-rose-900/40"
              aria-label="Dismiss error"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </div>

      {/* Providers List & Their Keys */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
        <nav aria-label="Providers" className="max-h-[70vh] overflow-auto rounded-xl border border-line bg-surface-1/70 p-1.5 lg:sticky lg:top-4 lg:self-start">
          {providers.map((p) => {
            const pk = keys.filter((k) => k.providerId === p.id);
            const bad = pk.filter((k) => k.status === 'INVALID' || k.status === 'QUOTA_EXHAUSTED').length;
            const dot = !p.enabled ? 'bg-slate-600' : bad > 0 ? 'bg-warn' : pk.length || !p.requiresApiKey ? 'bg-ok' : 'bg-slate-500';
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => setSelectedId(p.id)}
                aria-current={selectedId === p.id}
                className={`flex min-h-11 w-full items-center gap-2.5 rounded-lg px-3 text-left text-sm ${
                  selectedId === p.id ? 'bg-slate-800 text-ink-1' : 'text-slate-300 hover:bg-slate-800/50'
                }`}
              >
                <span className={`h-2 w-2 shrink-0 rounded-full ${dot}`} aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{p.name}</span>
                <span className="text-xs text-ink-2">
                  {!p.enabled ? 'off' : p.requiresApiKey ? `${pk.length} key${pk.length === 1 ? '' : 's'}` : 'no key'}
                </span>
              </button>
            );
          })}
        </nav>
        <div className="min-w-0 space-y-4">
        {providers.filter((p) => p.id === selectedId).map((provider) => {
          const providerKeys = keys.filter((k) => k.providerId === provider.id);
          const isHighlighted = highlightedProviderId === provider.id;

          return (
            <div
              key={provider.id}
              className={`rounded-xl border p-4 transition-colors ${
                isHighlighted
                  ? 'border-rose-500/60 bg-rose-950/15'
                  : 'border-slate-800 bg-slate-900/70'
              }`}
            >
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2.5">
                    <h4 className="text-sm font-semibold text-slate-100">{provider.name}</h4>
                    <span className="font-mono text-xs text-slate-400">
                      {provider.id}
                    </span>
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-xs text-slate-300">
                      Reset: {provider.resetTimezone}
                    </span>
                  </div>
                  <p className="mt-0.5 font-mono text-xs text-slate-500">{provider.baseUrl}</p>
                  {provider.notes && (
                    <p className="mt-1 text-xs text-slate-400">{provider.notes}</p>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {provider.deprecated && (
                    <span className="rounded border border-rose-500/30 bg-rose-500/15 px-2 py-0.5 font-mono text-xs font-semibold text-rose-300">
                      DEPRECATED
                    </span>
                  )}
                  {provider.authMode === 'keyless' && (
                    <span className="rounded border border-amber-500/30 bg-amber-500/15 px-2 py-0.5 font-mono text-xs font-semibold text-amber-300">
                      KEYLESS OPT-IN
                    </span>
                  )}
                  {provider.costTier === 'trial_credit' && (
                    <span className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 font-mono text-xs text-amber-300">
                      TRIAL CREDIT
                    </span>
                  )}
                  {provider.trainsOnPrompts === true && (
                    <span
                      title="Free tier prompts may be used for training upstream"
                      className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 font-mono text-xs text-amber-300"
                    >
                      TRAINS ON PROMPTS
                    </span>
                  )}
                  {provider.zeroDataRetention && (
                    <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-xs text-emerald-300">
                      ZERO-TRAIN / ZDR
                    </span>
                  )}
                  <select
                    value={provider.rotationStrategy}
                    disabled={busyId === `r:${provider.id}`}
                    onChange={(e) =>
                      handleRotationChange(provider, e.target.value as RotationStrategy)
                    }
                    className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 min-h-9 py-1.5 text-xs text-slate-200"
                    title={ROTATION_HELP[provider.rotationStrategy]}
                    aria-label="Key rotation strategy"
                  >
                    <option value="round-robin">Rotation: Take turns</option>
                    <option value="highest-remaining-quota">Rotation: Most quota left</option>
                    <option value="least-loaded">Rotation: Least busy &amp; fastest</option>
                  </select>

                  <button
                    type="button"
                    disabled={busyId === `p:${provider.id}`}
                    onClick={() => handleToggleProvider(provider)}
                    className={`rounded-lg px-3 min-h-9 py-1.5 text-xs font-semibold border transition-colors ${
                      provider.enabled
                        ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
                        : 'border-slate-700 bg-slate-950 text-slate-400 hover:bg-slate-800'
                    }`}
                  >
                    {provider.enabled ? 'Enabled' : 'Disabled'}
                  </button>
                </div>
              </div>

              <p className="mt-2 text-xs text-ink-2">
                Rotation: {ROTATION_HELP[provider.rotationStrategy]}
              </p>

              {/* Provider-specific quick fields */}
              {provider.id === 'cloudflare_ai' && (
                <div className="mt-3 flex items-center gap-2">
                  <label className="text-xs text-slate-400">Cloudflare Account ID:</label>
                  <input
                    key={`cf-acct-${provider.accountId || ''}`}
                    type="text"
                    defaultValue={provider.accountId || ''}
                    disabled={busyId === `cf:${provider.id}`}
                    onBlur={(e) => void handleUpdateCloudflareAccount(provider, e.target.value.trim())}
                    placeholder="Enter Cloudflare Account ID"
                    className="rounded border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs font-mono text-slate-200 w-72 disabled:opacity-50"
                  />
                </div>
              )}

              {provider.id === 'openrouter' && (
                <div className="mt-3 flex items-center gap-2">
                  <label className="text-xs text-slate-400">OpenRouter Shared RPD Limit:</label>
                  <select
                    value={provider.sharedLimits?.rpd ?? 50}
                    disabled={busyId === `or:${provider.id}`}
                    onChange={(e) => void handleUpdateOpenRouterRpd(provider, Number(e.target.value))}
                    className="rounded border border-slate-700 bg-slate-950 px-2.5 py-1 text-xs font-mono text-slate-200 disabled:opacity-50"
                  >
                    <option value={50}>50 RPD (Free default)</option>
                    <option value={1000}>1000 RPD ($10+ topped up)</option>
                    <option value={1400}>1400 RPD (High-tier)</option>
                  </select>
                </div>
              )}

              {/* Keys table */}
              {provider.requiresApiKey && (
                <div className="mt-3 space-y-2">
                  {providerKeys.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-slate-800 min-h-10 px-3 py-2 text-xs text-slate-500">
                      No API keys configured for {provider.name}.
                    </div>
                  ) : (
                    providerKeys.map((k) => (
                      <div
                        key={k.id}
                        className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2"
                      >
                        {editingKeyId === k.id ? (
                          <div className="flex flex-wrap items-center gap-2 w-full">
                            <input
                              type="text"
                              value={editAlias}
                              onChange={(e) => setEditAlias(e.target.value)}
                              placeholder="Alias"
                              className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-100"
                            />
                            <input
                              type="password"
                              value={editSecret}
                              onChange={(e) => setEditSecret(e.target.value)}
                              placeholder="New API key (optional)"
                              className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs font-mono text-slate-100 flex-1 min-w-[180px]"
                            />
                            <button
                              type="button"
                              onClick={() => handleUpdateKey(k.id)}
                              className="rounded bg-sky-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-sky-500"
                            >
                              Save &amp; Validate
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingKeyId(null)}
                              className="rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-300"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <>
                            <div className="min-w-0">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="text-xs font-semibold text-slate-100">
                                  {k.alias}
                                </span>
                                <span className="font-mono text-xs text-slate-400">
                                  {k.maskedPreview}
                                </span>
                                <span
                                  className={`inline-flex rounded border px-1.5 py-0.5 font-mono text-xs font-semibold ${KEY_STATUS_BADGE[k.status]}`}
                                >
                                  {KEY_STATUS_LABEL[k.status]}
                                </span>
                              </div>
                              {k.lastError && (k.status === 'INVALID' || k.status === 'QUOTA_EXHAUSTED') && (
                                <p
                                  className={`mt-1 text-xs break-all ${
                                    k.status === 'QUOTA_EXHAUSTED' ? 'text-orange-300' : 'text-rose-300'
                                  }`}
                                >
                                  {k.lastError}
                                </p>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                              {provider.id === 'openrouter' && (
                                <select
                                  value={k.rpdLimitOverride ?? 'default'}
                                  disabled={busyId === k.id}
                                  aria-label={`OpenRouter RPD override for ${k.alias}`}
                                  onChange={(e) =>
                                    void handleUpdateOpenRouterKeyRpd(k, e.target.value)
                                  }
                                  className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs font-mono text-slate-200 disabled:opacity-50"
                                >
                                  <option value="default">Provider RPD ({provider.sharedLimits?.rpd ?? 50})</option>
                                  <option value={50}>50 RPD (Free)</option>
                                  <option value={1000}>1000 RPD ($10+)</option>
                                  <option value={1400}>1400 RPD (High-tier)</option>
                                </select>
                              )}
                              {provider.id === 'bazaarlink' && (
                                <select
                                  value={k.accountTier ?? 'free_no_credit'}
                                  disabled={busyId === k.id}
                                  aria-label={`BazaarLink tier for ${k.alias}`}
                                  onChange={(e) =>
                                    void handleUpdateBazaarLinkTier(
                                      k,
                                      e.target.value as BazaarLinkAccountTier,
                                    )
                                  }
                                  className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs font-mono text-slate-200 disabled:opacity-50"
                                >
                                  <option value="free_no_credit">No Credit (10 RPM / 60 RPD)</option>
                                  <option value="free_with_credit">With Credit (20 RPM / 120 RPD)</option>
                                </select>
                              )}
                              <button
                                type="button"
                                disabled={busyId === k.id}
                                onClick={() => void handleValidateKey(k)}
                                className="inline-flex items-center gap-1 min-h-9 rounded border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800"
                              >
                                <RefreshCw className="h-3 w-3" />
                                Validate
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingKeyId(k.id);
                                  setEditAlias(k.alias);
                                  setEditSecret('');
                                }}
                                className="inline-flex items-center gap-1 min-h-9 rounded border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800"
                              >
                                Edit
                              </button>
                              <details className="relative">
                                <summary className="inline-flex min-h-9 cursor-pointer list-none items-center rounded border border-slate-700 bg-slate-900 px-2.5 text-xs text-slate-200 hover:bg-slate-800">
                                  More ▾
                                </summary>
                                <div className="absolute right-0 z-20 mt-1 w-44 rounded-lg border border-line bg-surface-1 p-1 shadow-xl">
                                  <button
                                    type="button"
                                    disabled={busyId === k.id}
                                    onClick={() => void handleToggleIgnoreKey(k)}
                                    className="flex min-h-9 w-full items-center gap-2 rounded px-2.5 text-left text-xs text-slate-200 hover:bg-slate-800"
                                  >
                                    {k.ignored ? <Eye className="h-3.5 w-3.5 text-emerald-400" /> : <EyeOff className="h-3.5 w-3.5 text-amber-400" />}
                                    {k.ignored ? 'Re-enable key' : 'Ignore key'}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busyId === k.id}
                                    onClick={() => setPendingDelete(k)}
                                    className="flex min-h-9 w-full items-center gap-2 rounded px-2.5 text-left text-xs text-rose-300 hover:bg-rose-950/40"
                                  >
                                    <Trash2 className="h-3.5 w-3.5" />
                                    Delete…
                                  </button>
                                </div>
                              </details>
                            </div>
                          </>
                        )}
                      </div>
                    ))
                  )}
                </div>
              )}

              {!provider.requiresApiKey && (
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-emerald-400">
                  <span className="inline-flex items-center gap-1.5">
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    {provider.authMode === 'local'
                      ? 'No API key required (local loopback endpoint).'
                      : 'No API key required (anonymous keyless endpoint).'}
                  </span>
                  {provider.custom && (
                    <button
                      type="button"
                      disabled={busyId === `delprov:${provider.id}`}
                      onClick={() => void handleDeleteCustomProvider(provider)}
                      className="rounded border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 text-xs text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
                    >
                      Delete Custom Provider
                    </button>
                  )}
                </div>
              )}
              {provider.requiresApiKey && provider.custom && (
                <div className="mt-2 flex justify-end">
                  <button
                    type="button"
                    disabled={busyId === `delprov:${provider.id}`}
                    onClick={() => void handleDeleteCustomProvider(provider)}
                    className="rounded border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 text-xs text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
                  >
                    Delete Custom Provider
                  </button>
                </div>
              )}
            </div>
          );
        })}
        </div>
      </div>

      <ConfirmDialog
        open={pendingDelete !== null}
        title="Delete this API key?"
        body={
          <>
            Key <b className="text-ink-1">{pendingDelete?.alias}</b> ({pendingDelete?.maskedPreview}) will be
            removed from the gateway. This can’t be undone — you’d need to paste the key again.
          </>
        }
        confirmLabel="Delete key"
        busy={pendingDelete !== null && busyId === pendingDelete.id}
        onCancel={() => setPendingDelete(null)}
        onConfirm={async () => {
          if (!pendingDelete) return;
          await handleDeleteKey(pendingDelete);
          setPendingDelete(null);
        }}
      />
    </div>
  );
};
