import React, { useState } from 'react';
import { AlertTriangle, Cpu, Plus, Radar, Server } from 'lucide-react';
import { api } from '../api/client';
import { LocalRuntimeDiscovery, SafeApiKey } from '../types';

interface Props {
  keys: SafeApiKey[];
  onRefresh: () => Promise<void>;
}

export const CustomAndLocalProviderPanel: React.FC<Props> = ({ keys, onRefresh }) => {
  const [slug, setSlug] = useState('');
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [authMode, setAuthMode] = useState<'api_key' | 'keyless' | 'local'>('api_key');
  const [costTier, setCostTier] = useState<'free_permanent' | 'free_keyless' | 'trial_credit' | 'local' | 'paid'>('free_permanent');
  const [trainsOnPrompts, setTrainsOnPrompts] = useState<'true' | 'false' | 'unknown'>('unknown');
  const [defaultModelId, setDefaultModelId] = useState('');
  const [creating, setCreating] = useState(false);

  const [discovering, setDiscovering] = useState(false);
  const [importingId, setImportingId] = useState<string | null>(null);
  const [runtimes, setRuntimes] = useState<LocalRuntimeDiscovery[] | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const staleKeys = keys.filter((k) => k.rotationRecommended);

  const handleCreateCustom = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setStatusMsg(null);
    const normalizedSlug = slug.trim().toLowerCase().replace(/^custom:/, '').replace(/[^a-z0-9._-]/g, '-');
    if (!normalizedSlug) {
      setErrorMsg('Provide a valid custom provider ID slug.');
      return;
    }
    setCreating(true);
    try {
      const trainsValue =
        trainsOnPrompts === 'true' ? true : trainsOnPrompts === 'false' ? false : 'unknown';
      const res = await api.createCustomProvider({
        id: `custom:${normalizedSlug}`,
        name: name.trim(),
        baseUrl: baseUrl.trim(),
        authMode,
        costTier,
        trainsOnPrompts: trainsValue,
        defaultModelId: defaultModelId.trim() || undefined,
      });
      setStatusMsg(`Added custom provider "${res.provider.name}" (${res.provider.id}).`);
      setSlug('');
      setName('');
      setBaseUrl('');
      setDefaultModelId('');
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to create custom provider');
    } finally {
      setCreating(false);
    }
  };

  const handleDiscoverLocal = async () => {
    setDiscovering(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await api.discoverLocalRuntimes();
      setRuntimes(res.runtimes);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to discover local runtimes');
    } finally {
      setDiscovering(false);
    }
  };

  const handleImportRuntime = async (rt: LocalRuntimeDiscovery) => {
    setImportingId(rt.providerId);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await api.importLocalRuntime({
        providerId: rt.providerId,
        baseUrl: rt.baseUrl,
        models: rt.models,
      });
      setStatusMsg(
        `Enabled ${res.provider.name} (${rt.baseUrl}) and imported ${res.importedCount} local model(s).`,
      );
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to import local runtime');
    } finally {
      setImportingId(null);
    }
  };

  return (
    <div className="space-y-4">
      {staleKeys.length > 0 && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-200">
          <div className="flex items-center gap-2 font-semibold text-amber-300">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            90-Day Key Rotation Reminder ({staleKeys.length} key{staleKeys.length === 1 ? '' : 's'})
          </div>
          <div className="mt-1.5 flex flex-wrap gap-2">
            {staleKeys.map((k) => (
              <span
                key={k.id}
                className="rounded border border-amber-500/30 bg-slate-950/70 px-2 py-0.5 font-mono text-xs"
              >
                {k.providerId} / {k.alias} ({k.ageDays ?? '90+'}d old)
              </span>
            ))}
          </div>
        </div>
      )}

      {(statusMsg || errorMsg) && (
        <div
          className={`rounded-xl border px-4 py-2.5 text-xs ${
            errorMsg
              ? 'border-rose-500/30 bg-rose-500/10 text-rose-300'
              : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
          }`}
        >
          {errorMsg || statusMsg}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <form
          onSubmit={handleCreateCustom}
          className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-3"
        >
          <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
            <Server className="h-4 w-4 text-sky-400" />
            Add Custom OpenAI-Compatible Provider (`custom:*`)
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <input
              type="text"
              required
              placeholder="Slug (e.g. my-proxy)"
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-xs text-slate-100 placeholder:text-slate-500"
            />
            <input
              type="text"
              required
              placeholder="Display Name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-xs text-slate-100 placeholder:text-slate-500"
            />
            <input
              type="url"
              required
              placeholder="https://api.example.com/v1"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              className="sm:col-span-2 rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-xs text-slate-100 placeholder:text-slate-500"
            />
            <select
              value={authMode}
              onChange={(e) => setAuthMode(e.target.value as 'api_key' | 'keyless' | 'local')}
              className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 min-h-9 py-1.5 text-xs text-slate-200"
            >
              <option value="api_key">Auth: API Key Required</option>
              <option value="keyless">Auth: Keyless Endpoint</option>
              <option value="local">Auth: Local Loopback</option>
            </select>
            <select
              value={costTier}
              onChange={(e) =>
                setCostTier(
                  e.target.value as
                    | 'free_permanent'
                    | 'free_keyless'
                    | 'trial_credit'
                    | 'local'
                    | 'paid',
                )
              }
              className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 min-h-9 py-1.5 text-xs text-slate-200"
            >
              <option value="free_permanent">Tier: Free Permanent</option>
              <option value="free_keyless">Tier: Free Keyless</option>
              <option value="trial_credit">Tier: Trial Credit</option>
              <option value="local">Tier: Local</option>
              <option value="paid">Tier: Paid (Blocked if Free Guard ON)</option>
            </select>
            <select
              value={trainsOnPrompts}
              onChange={(e) => setTrainsOnPrompts(e.target.value as 'true' | 'false' | 'unknown')}
              className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 min-h-9 py-1.5 text-xs text-slate-200"
            >
              <option value="unknown">Privacy: Unknown Retention</option>
              <option value="false">Privacy: Zero-Train / ZDR</option>
              <option value="true">Privacy: Trains on Prompts</option>
            </select>
            <input
              type="text"
              placeholder="Optional Default Model ID"
              value={defaultModelId}
              onChange={(e) => setDefaultModelId(e.target.value)}
              className="rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-xs text-slate-100 placeholder:text-slate-500"
            />
          </div>

          <button
            type="submit"
            disabled={creating}
            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 min-h-9 py-1.5 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            {creating ? 'Adding...' : 'Create Custom Provider'}
          </button>
        </form>

        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
              <Cpu className="h-4 w-4 text-emerald-400" />
              Local Runtime Auto-Discovery (Ollama / LM Studio / llama.cpp / Magnitude)
            </div>
            <button
              type="button"
              disabled={discovering}
              onClick={handleDiscoverLocal}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50"
            >
              <Radar className={`h-3.5 w-3.5 text-emerald-400 ${discovering ? 'animate-spin' : ''}`} />
              {discovering ? 'Probing Loopback...' : 'Discover Local Runtimes'}
            </button>
          </div>

          {!runtimes ? (
            <p className="text-xs text-slate-400">
              Probes literal loopback ports (11434 Ollama, 1234 LM Studio, 8080 llama.cpp, 10100 Magnitude) to import running local models with one click.
            </p>
          ) : (
            <div className="space-y-2">
              {runtimes.map((rt) => (
                <div
                  key={rt.providerId}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2 text-xs"
                >
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-slate-100">{rt.name}</span>
                      <span
                        className={`rounded px-1.5 py-0.5 font-mono text-xs ${
                          rt.reachable
                            ? 'bg-emerald-500/15 text-emerald-300'
                            : 'bg-slate-800 text-slate-400'
                        }`}
                      >
                        {rt.reachable
                          ? `ONLINE (${rt.models.length} ${rt.models.length === 1 ? 'model' : 'models'})`
                          : 'OFFLINE'}
                      </span>
                    </div>
                    <div className="font-mono text-xs text-slate-500">{rt.baseUrl}</div>
                  </div>
                  {rt.reachable && (
                    <button
                      type="button"
                      disabled={importingId === rt.providerId}
                      onClick={() => handleImportRuntime(rt)}
                      className="rounded-lg bg-emerald-600 px-2.5 min-h-9 py-1 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                    >
                      {importingId === rt.providerId ? 'Importing...' : 'Enable & Import'}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
