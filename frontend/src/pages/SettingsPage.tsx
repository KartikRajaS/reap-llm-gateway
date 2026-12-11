import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, BookOpen, Lock, RefreshCw, X } from 'lucide-react';
import { api, ApiError } from '../api/client';
import { FirstRunTokenCard } from '../components/FirstRunTokenCard';
import { AgentSetupModal } from '../components/AgentSetupModal';
import { CustomAndLocalProviderPanel } from '../components/CustomAndLocalProviderPanel';
import { ProviderKeyManager } from '../components/ProviderKeyManager';
import { RoutingConfigPanel } from '../components/RoutingConfigPanel';
import { ScopedAgentKeyPanel } from '../components/ScopedAgentKeyPanel';
import { SettingsPayload } from '../types';

interface Props {
  highlightedProviderId?: string | null;
  onAuthRequired: () => void;
  firstRunAvailable?: boolean;
  onFirstRunStored?: (rawToken: string) => void;
}

type SettingsTab = 'providers' | 'custom' | 'routing' | 'security';

export const SettingsPage: React.FC<Props> = ({
  highlightedProviderId,
  onAuthRequired,
  firstRunAvailable = false,
  onFirstRunStored,
}) => {
  const [data, setData] = useState<SettingsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<{ status?: number; message: string } | null>(null);
  const [setupModalOpen, setSetupModalOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<SettingsTab>('providers');

  useEffect(() => {
    if (highlightedProviderId) {
      setActiveTab('providers');
    }
  }, [highlightedProviderId]);

  const loadSettings = useCallback(async () => {
    setLoadError(null);
    try {
      const payload = await api.getSettings();
      setData(payload);
    } catch (err) {
      const status = err instanceof ApiError ? err.status : (err as { status?: number })?.status;
      const message = err instanceof Error ? err.message : 'Failed to load REAP Gateway settings';
      if (status === 401) {
        onAuthRequired();
      }
      setLoadError({ status, message });
    } finally {
      setLoading(false);
    }
  }, [onAuthRequired]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  if (!data) {
    if (loading) {
      return (
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-8 text-center text-sm text-slate-400">
          Loading REAP Gateway settings...
        </div>
      );
    }

    const isForbidden = loadError?.status === 403;
    const isUnauthorized = loadError?.status === 401;

    return (
      <div className="rounded-xl border border-rose-500/40 bg-rose-950/25 p-6 space-y-4">
        <div className="flex items-start gap-3">
          {isForbidden || isUnauthorized ? (
            <Lock className="h-5 w-5 text-rose-400 shrink-0 mt-0.5" />
          ) : (
            <AlertTriangle className="h-5 w-5 text-rose-400 shrink-0 mt-0.5" />
          )}
          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-rose-200">
              {isForbidden
                ? 'Admin Role Required to Access Settings (HTTP 403)'
                : isUnauthorized
                  ? 'Gateway Authentication Required (HTTP 401)'
                  : 'Unable to Load Gateway Settings'}
            </h2>
            <p className="text-xs text-rose-200/80">
              {isForbidden
                ? 'Your current Bearer token is scoped for agent inference only. Switch to an admin Gateway token to manage providers, API keys, and routing settings.'
                : loadError?.message || 'An unexpected error occurred while fetching settings.'}
            </p>
            {isForbidden && loadError?.message && (
              <p className="font-mono text-xs text-rose-300/80">{loadError.message}</p>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {(isForbidden || isUnauthorized) && (
            <button
              type="button"
              onClick={onAuthRequired}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-sky-500"
            >
              <Lock className="h-3.5 w-3.5" />
              Enter / Switch Token
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setLoading(true);
              void loadSettings();
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Retry
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-8">
      {firstRunAvailable && onFirstRunStored && (
        <FirstRunTokenCard onStored={onFirstRunStored} onAlreadyExists={onAuthRequired} />
      )}
      {loadError && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-500/40 bg-rose-950/30 px-4 py-3 text-xs text-rose-200">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
            <span className="break-words">Failed to refresh settings: {loadError.message}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void loadSettings()}
              className="rounded-md border border-rose-500/40 bg-rose-900/40 px-2.5 min-h-9 py-1 font-medium text-rose-100 hover:bg-rose-900/60"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={() => setLoadError(null)}
              className="rounded-md p-1 text-rose-300 hover:bg-rose-900/40"
              aria-label="Dismiss error"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-900/70 px-5 py-4">
        <div>
          <h1 className="text-base font-semibold text-slate-100">
            Providers, Models, Routing &amp; Security Configuration
          </h1>
          <p className="text-xs text-slate-400">
            All keys are encrypted via AES-256-GCM in Redis (`CacheyStore`). Last catalog sync:{' '}
            {data.lastSyncedAt ? new Date(data.lastSyncedAt).toLocaleString() : 'Never'}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setSetupModalOpen(true)}
          className="inline-flex items-center gap-2 rounded-lg bg-sky-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-sky-500 shrink-0"
        >
          <BookOpen className="h-4 w-4" />
          Coding Agent Setup Guide
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-slate-800 bg-slate-900/60 p-1.5">
        {(
          [
            { id: 'providers', label: `Providers & Keys (${data.providers.length})` },
            { id: 'custom', label: 'Custom & Local Runtimes' },
            { id: 'routing', label: `Routing & Models (${data.models.length})` },
            { id: 'security', label: 'Tokens & Backup' },
          ] as { id: SettingsTab; label: string }[]
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActiveTab(tab.id)}
            className={`rounded-lg px-3.5 py-2 text-sm font-semibold transition-colors ${
              activeTab === tab.id
                ? 'bg-slate-800 text-ink-1 shadow'
                : 'text-slate-400 hover:bg-slate-800/70 hover:text-slate-100'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {activeTab === 'custom' && (
        <CustomAndLocalProviderPanel
          keys={data.keys}
          onRefresh={loadSettings}
        />
      )}

      {activeTab === 'providers' && (
        <ProviderKeyManager
          providers={data.providers}
          keys={data.keys}
          highlightedProviderId={highlightedProviderId}
          onRefresh={loadSettings}
        />
      )}

      {activeTab === 'routing' && (
        <RoutingConfigPanel
          models={data.models}
          settings={data.settings}
          providers={data.providers}
          combos={data.combos || []}
          onRefresh={loadSettings}
        />
      )}

      {activeTab === 'security' && (
        <ScopedAgentKeyPanel onRefreshSettings={loadSettings} />
      )}

      <AgentSetupModal
        open={setupModalOpen}
        onClose={() => setSetupModalOpen(false)}
        gatewayTokenHint={data.settings.security.gatewayApiKeys[0]}
      />
    </div>
  );
};
