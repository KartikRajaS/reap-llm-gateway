import React, { useEffect, useState } from 'react';
import { AlertTriangle, Cpu, GitBranch, Lock, Plus, Shield, Sliders, Trash2, X } from 'lucide-react';
import { api, setStoredGatewayToken } from '../api/client';
import {
  AuditBodyMode,
  CatalogModelConfig,
  GatewaySettings,
  ProviderConfig,
  RoutingCombo,
  SeverityTier,
} from '../types';

interface Props {
  models: CatalogModelConfig[];
  settings: GatewaySettings;
  providers?: ProviderConfig[];
  combos?: RoutingCombo[];
  onRefresh: () => Promise<void>;
}

type SubTab = 'profiles' | 'privacy' | 'combos';

export const RoutingConfigPanel: React.FC<Props> = ({
  models,
  settings,
  combos = [],
  onRefresh,
}) => {
  const [subTab, setSubTab] = useState<SubTab>('profiles');
  const [hybridEnabled, setHybridEnabled] = useState(settings.analyzer.hybridClassifierEnabled);
  const [classifierTimeoutMs, setClassifierTimeoutMs] = useState(settings.analyzer.classifierTimeoutMs);
  const [maxFailoverHops, setMaxFailoverHops] = useState(settings.routing.maxFailoverHops);
  const [allowTierSpill, setAllowTierSpill] = useState(settings.routing.allowTierSpill);
  const [hedgingEnabled, setHedgingEnabled] = useState(settings.routing.hedgingEnabled);
  const [waitOnCooldown, setWaitOnCooldown] = useState(settings.routing.waitOnCooldown);
  const [maxCooldownWaitMs, setMaxCooldownWaitMs] = useState(settings.routing.maxCooldownWaitMs);
  const [maxRetiredSkips, setMaxRetiredSkips] = useState(settings.routing.maxRetiredSkips);
  const [maxGlobalConcurrency, setMaxGlobalConcurrency] = useState(settings.routing.maxGlobalConcurrency);
  const [maxConcurrentPerKey, setMaxConcurrentPerKey] = useState(settings.routing.maxConcurrentPerKey);
  const [preferredClassifiers, setPreferredClassifiers] = useState(
    settings.analyzer.preferredClassifierModels.join(', '),
  );

  // Privacy, Spend Guard & Context Saver
  const [freeOnlyGuard, setFreeOnlyGuard] = useState(settings.routing.freeOnlyGuard);
  const [keylessOptIn, setKeylessOptIn] = useState(settings.routing.keylessOptIn);
  const [contextSaverEnabled, setContextSaverEnabled] = useState(settings.contextSaver.enabled);
  const [stripAnsi, setStripAnsi] = useState(settings.contextSaver.stripAnsi);
  const [collapseRepeats, setCollapseRepeats] = useState(settings.contextSaver.collapseRepeats);
  const [maxToolBytes, setMaxToolBytes] = useState(settings.contextSaver.maxToolMessageBytes);
  const [responseCacheEnabled, setResponseCacheEnabled] = useState(settings.responseCache.enabled);
  const [responseCacheTtlSec, setResponseCacheTtlSec] = useState(settings.responseCache.ttlSec);

  // Security
  const [gatewayKeysText, setGatewayKeysText] = useState(settings.security.gatewayApiKeys.join(', '));
  const [redactSecrets, setRedactSecrets] = useState(settings.security.redactSecretsInLogs);
  const [auditBodyMode, setAuditBodyMode] = useState<AuditBodyMode>(settings.security.auditBodyMode);
  const [webhookUrl, setWebhookUrl] = useState(settings.security.webhookUrl || '');
  const [logRetentionMax, setLogRetentionMax] = useState(settings.security.logRetentionMax);

  // Combos state
  const [localCombos, setLocalCombos] = useState<RoutingCombo[]>(combos);
  const [newComboName, setNewComboName] = useState('');
  const [newComboLegs, setNewComboLegs] = useState('groq/openai/gpt-oss-120b, nvidia_nim/deepseek-ai/deepseek-r1');
  const [newComboPrivacy, setNewComboPrivacy] = useState(false);
  const [newComboFallbackAuto, setNewComboFallbackAuto] = useState(false);

  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [modelFilter, setModelFilter] = useState<string>('');

  useEffect(() => {
    setHybridEnabled(settings.analyzer.hybridClassifierEnabled);
    setClassifierTimeoutMs(settings.analyzer.classifierTimeoutMs);
    setMaxFailoverHops(settings.routing.maxFailoverHops);
    setAllowTierSpill(settings.routing.allowTierSpill);
    setHedgingEnabled(settings.routing.hedgingEnabled);
    setWaitOnCooldown(settings.routing.waitOnCooldown);
    setMaxCooldownWaitMs(settings.routing.maxCooldownWaitMs);
    setMaxRetiredSkips(settings.routing.maxRetiredSkips);
    setMaxGlobalConcurrency(settings.routing.maxGlobalConcurrency);
    setMaxConcurrentPerKey(settings.routing.maxConcurrentPerKey);
    setPreferredClassifiers(settings.analyzer.preferredClassifierModels.join(', '));

    setFreeOnlyGuard(settings.routing.freeOnlyGuard);
    setKeylessOptIn(settings.routing.keylessOptIn);
    setContextSaverEnabled(settings.contextSaver.enabled);
    setStripAnsi(settings.contextSaver.stripAnsi);
    setCollapseRepeats(settings.contextSaver.collapseRepeats);
    setMaxToolBytes(settings.contextSaver.maxToolMessageBytes);
    setResponseCacheEnabled(settings.responseCache.enabled);
    setResponseCacheTtlSec(settings.responseCache.ttlSec);

    setGatewayKeysText(settings.security.gatewayApiKeys.join(', '));
    setRedactSecrets(settings.security.redactSecretsInLogs);
    setAuditBodyMode(settings.security.auditBodyMode);
    setWebhookUrl(settings.security.webhookUrl || '');
    setLogRetentionMax(settings.security.logRetentionMax);
  }, [settings]);

  useEffect(() => {
    setLocalCombos(combos);
  }, [combos]);

  const handleModelUpdate = async (
    providerId: string,
    modelId: string,
    patch: Partial<CatalogModelConfig>,
  ) => {
    setStatusMsg(null);
    setErrorMsg(null);
    try {
      await api.updateModel(providerId, modelId, patch);
      setStatusMsg(`Updated model ${providerId}/${modelId}.`);
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : `Failed to update model ${modelId}`);
    }
  };

  const saveAnalyzerAndRouting = async () => {
    setStatusMsg(null);
    setErrorMsg(null);
    try {
      await api.updateAnalyzer({
        hybridClassifierEnabled: hybridEnabled,
        classifierTimeoutMs,
        maxFailoverHops,
        allowTierSpill,
        hedgingEnabled,
        waitOnCooldown,
        maxCooldownWaitMs,
        maxRetiredSkips,
        maxGlobalConcurrency,
        maxConcurrentPerKey,
        freeOnlyGuard,
        keylessOptIn,
        contextSaver: {
          enabled: contextSaverEnabled,
          stripAnsi,
          collapseRepeats,
          maxToolMessageBytes: maxToolBytes,
        },
        responseCache: {
          enabled: responseCacheEnabled,
          ttlSec: responseCacheTtlSec,
        },
        preferredClassifierModels: preferredClassifiers
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      });
      setStatusMsg('Routing, hedging, Context Saver & privacy policy saved.');
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save routing settings');
    }
  };

  const saveSecurity = async () => {
    setStatusMsg(null);
    setErrorMsg(null);
    try {
      const parsedKeys = gatewayKeysText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      await api.updateSecurity({
        gatewayApiKeys: parsedKeys,
        redactSecretsInLogs: redactSecrets,
        logRetentionMax,
        auditBodyMode,
        webhookUrl: webhookUrl.trim() ? webhookUrl.trim() : null,
      });
      if (parsedKeys.length > 0) {
        setStoredGatewayToken(parsedKeys[0]);
      }
      setStatusMsg('Gateway security settings saved.');
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save security settings');
    }
  };

  const handleAddCombo = async () => {
    setStatusMsg(null);
    setErrorMsg(null);
    const legs = newComboLegs
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((pair) => {
        const slashIdx = pair.indexOf('/');
        if (slashIdx === -1) return { providerId: pair, modelId: 'auto' };
        return { providerId: pair.slice(0, slashIdx), modelId: pair.slice(slashIdx + 1) };
      });
    if (!newComboName.trim() || legs.length === 0) {
      setErrorMsg('Provide combo name ([a-z0-9_-]{2,40}) and at least 1 provider/model leg.');
      return;
    }
    const nextCombos: RoutingCombo[] = [
      ...localCombos.filter((c) => c.name !== newComboName.trim()),
      {
        name: newComboName.trim(),
        legs,
        requirePrivacy: newComboPrivacy,
        fallbackToAuto: newComboFallbackAuto,
      },
    ];
    try {
      const res = await api.saveChains(nextCombos);
      setLocalCombos(res.combos);
      setNewComboName('');
      setStatusMsg(`Saved chain:${newComboName.trim()}.`);
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to save combo');
    }
  };

  const handleDeleteCombo = async (name: string) => {
    try {
      await api.deleteChain(name);
      setLocalCombos((prev) => prev.filter((c) => c.name !== name));
      setStatusMsg(`Deleted chain:${name}.`);
      await onRefresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to delete combo');
    }
  };

  const filteredModels = models.filter((m) => {
    const q = modelFilter.trim().toLowerCase();
    if (!q) return true;
    return `${m.providerId} ${m.id} ${m.displayName}`.toLowerCase().includes(q);
  });

  return (
    <div className="space-y-6">
      {/* Sub-Tabs within Routing Settings */}
      <div className="flex flex-wrap gap-2 border-b border-slate-800 pb-3">
        <button
          type="button"
          onClick={() => setSubTab('profiles')}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3 min-h-9 py-1.5 text-xs font-medium ${
            subTab === 'profiles'
              ? 'bg-sky-600 text-white'
              : 'border border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800'
          }`}
        >
          <Cpu className="h-3.5 w-3.5" />
          Routing Profiles &amp; Hedging
        </button>
        <button
          type="button"
          onClick={() => setSubTab('privacy')}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3 min-h-9 py-1.5 text-xs font-medium ${
            subTab === 'privacy'
              ? 'bg-sky-600 text-white'
              : 'border border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800'
          }`}
        >
          <Lock className="h-3.5 w-3.5" />
          Context Saver &amp; Privacy Policy
        </button>
        <button
          type="button"
          onClick={() => setSubTab('combos')}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3 min-h-9 py-1.5 text-xs font-medium ${
            subTab === 'combos'
              ? 'bg-sky-600 text-white'
              : 'border border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800'
          }`}
        >
          <GitBranch className="h-3.5 w-3.5" />
          Named Combos (chain:*)
        </button>
      </div>

      {subTab === 'profiles' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-4">
            <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
              <Cpu className="h-4 w-4 text-purple-400" />
              Analyzer, Hedging &amp; Failover Policy
            </h3>

            <label className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/60 p-3 cursor-pointer">
              <div>
                <div className="text-xs font-medium text-slate-100">Auto Decision-Maker LLM (Hybrid)</div>
                <div className="text-xs text-slate-400">Uses cheapest local/LOW-tier high-availability model to route `auto` by severity; falls back to deterministic heuristics.</div>
              </div>
              <input type="checkbox" checked={hybridEnabled} onChange={(e) => setHybridEnabled(e.target.checked)} className="h-4 w-4 accent-sky-500" />
            </label>

            <label className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/60 p-3 cursor-pointer">
              <div>
                <div className="text-xs font-medium text-slate-100">Adaptive Latency Hedging</div>
                <div className="text-xs text-slate-400">Races secondary providers when slow primary exceeds 3x EWMA latency.</div>
              </div>
              <input type="checkbox" checked={hedgingEnabled} onChange={(e) => setHedgingEnabled(e.target.checked)} className="h-4 w-4 accent-sky-500" />
            </label>

            <label className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/60 p-3 cursor-pointer">
              <div>
                <div className="text-xs font-medium text-slate-100">Wait on Short Cooldowns &amp; Spill Tiers</div>
                <div className="text-xs text-slate-400">Bounded wait before 503 when routes cool down within maxCooldownWaitMs.</div>
              </div>
              <div className="flex items-center gap-3">
                <input type="checkbox" title="Wait on cooldown" checked={waitOnCooldown} onChange={(e) => setWaitOnCooldown(e.target.checked)} className="h-4 w-4 accent-sky-500" />
                <input type="checkbox" title="Allow tier spill" checked={allowTierSpill} onChange={(e) => setAllowTierSpill(e.target.checked)} className="h-4 w-4 accent-emerald-500" />
              </div>
            </label>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <div>
                <label className="block text-xs text-slate-400 mb-1">Classifier Timeout (ms)</label>
                <input type="number" value={classifierTimeoutMs} onChange={(e) => setClassifierTimeoutMs(Number(e.target.value))} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-xs font-mono text-slate-100" />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Max Failover Hops</label>
                <input type="number" min={1} max={20} value={maxFailoverHops} onChange={(e) => setMaxFailoverHops(Number(e.target.value))} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-xs font-mono text-slate-100" />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Max Retired Skips</label>
                <input type="number" min={1} max={30} value={maxRetiredSkips} onChange={(e) => setMaxRetiredSkips(Number(e.target.value))} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-xs font-mono text-slate-100" />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Cooldown Wait Cap (ms)</label>
                <input type="number" min={0} max={60000} value={maxCooldownWaitMs} onChange={(e) => setMaxCooldownWaitMs(Number(e.target.value))} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-xs font-mono text-slate-100" />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Global Concurrency</label>
                <input type="number" min={1} max={256} value={maxGlobalConcurrency} onChange={(e) => setMaxGlobalConcurrency(Number(e.target.value))} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-xs font-mono text-slate-100" />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Per-Key Concurrency</label>
                <input type="number" min={1} max={32} value={maxConcurrentPerKey} onChange={(e) => setMaxConcurrentPerKey(Number(e.target.value))} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-xs font-mono text-slate-100" />
              </div>
            </div>

            <div>
              <label className="block text-xs text-slate-400 mb-1">Preferred Classifier Models (comma-separated)</label>
              <input type="text" value={preferredClassifiers} onChange={(e) => setPreferredClassifiers(e.target.value)} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-xs font-mono text-slate-100" />
            </div>

            <button type="button" onClick={saveAnalyzerAndRouting} className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-500">
              Save Routing &amp; Hedging Policy
            </button>
          </div>

          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-4">
            <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
              <Shield className="h-4 w-4 text-emerald-400" />
              Gateway Security, Audit Mode &amp; Alerts
            </h3>

            <div>
              <label className="block text-xs text-slate-400 mb-1">Gateway Bearer API Keys (comma-separated)</label>
              <input type="text" value={gatewayKeysText} onChange={(e) => setGatewayKeysText(e.target.value)} placeholder="reap-dev-token-1, reap-ci-token-2" className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs font-mono text-slate-100" />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-slate-400 mb-1">Audit Body Privacy Mode</label>
                <select value={auditBodyMode} onChange={(e) => setAuditBodyMode(e.target.value as AuditBodyMode)} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-xs font-mono text-slate-100">
                  <option value="redacted">redacted (scrub secrets)</option>
                  <option value="metadata_only">metadata_only (zero-body)</option>
                  <option value="full">full (local debug)</option>
                </select>
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Max Log Retention</label>
                <input type="number" min={100} max={50000} value={logRetentionMax} onChange={(e) => setLogRetentionMax(Number(e.target.value))} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-xs font-mono text-slate-100" />
              </div>
            </div>

            <div>
              <label className="block text-xs text-slate-400 mb-1">Outage Webhook URL (SSRF-validated HTTPS, secret-free)</label>
              <input type="url" value={webhookUrl} onChange={(e) => setWebhookUrl(e.target.value)} placeholder="https://hooks.example.com/services/..." className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-xs font-mono text-slate-100" />
            </div>

            <label className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/60 p-3 cursor-pointer">
              <div>
                <div className="text-xs font-medium text-slate-100">Redact Secrets in Audit Logs</div>
                <div className="text-xs text-slate-400">Scrubs API keys, Bearer tokens, and private keys cleanly.</div>
              </div>
              <input type="checkbox" checked={redactSecrets} onChange={(e) => setRedactSecrets(e.target.checked)} className="h-4 w-4 accent-emerald-500" />
            </label>

            <button type="button" onClick={saveSecurity} className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500">
              Save Security Settings
            </button>
          </div>
        </div>
      )}

      {subTab === 'privacy' && (
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-4">
          <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
            <Lock className="h-4 w-4 text-emerald-400" />
            Spend Guard, Context Saver &amp; Bounded Response Cache
          </h3>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <label className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/60 p-3 cursor-pointer">
              <div>
                <div className="text-xs font-medium text-slate-100">Free-Only Spend Guard (Recommended)</div>
                <div className="text-xs text-slate-400">Blocks paid or unverified routes globally.</div>
              </div>
              <input type="checkbox" checked={freeOnlyGuard} onChange={(e) => setFreeOnlyGuard(e.target.checked)} className="h-4 w-4 accent-emerald-500" />
            </label>

            <label className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/60 p-3 cursor-pointer">
              <div>
                <div className="text-xs font-medium text-slate-100">Allow Opt-In Keyless Public Relays</div>
                <div className="text-xs text-slate-400">Disabled by default; enable only if you explicitly accept third-party relay policies.</div>
              </div>
              <input type="checkbox" checked={keylessOptIn} onChange={(e) => setKeylessOptIn(e.target.checked)} className="h-4 w-4 accent-amber-500" />
            </label>

            <label className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/60 p-3 cursor-pointer">
              <div>
                <div className="text-xs font-medium text-slate-100">Enable Fail-Open Context Saver</div>
                <div className="text-xs text-slate-400">Trims ANSI codes, progress redraws &amp; duplicates from oversized tool logs while preserving traces.</div>
              </div>
              <input type="checkbox" checked={contextSaverEnabled} onChange={(e) => setContextSaverEnabled(e.target.checked)} className="h-4 w-4 accent-sky-500" />
            </label>

            <label className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/60 p-3 cursor-pointer">
              <div>
                <div className="text-xs font-medium text-slate-100">Response Cache &amp; Single-Flight Coalescing</div>
                <div className="text-xs text-slate-400">Opt-in bounded cache (`0..3600s`) for idempotent non-streaming prompts.</div>
              </div>
              <input type="checkbox" checked={responseCacheEnabled} onChange={(e) => setResponseCacheEnabled(e.target.checked)} className="h-4 w-4 accent-sky-500" />
            </label>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div>
              <label className="block text-xs text-slate-400 mb-1">Max Tool Bytes</label>
              <input type="number" min={1024} max={131072} value={maxToolBytes} onChange={(e) => setMaxToolBytes(Number(e.target.value))} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-xs font-mono text-slate-100" />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Cache TTL (sec)</label>
              <input type="number" min={0} max={3600} value={responseCacheTtlSec} onChange={(e) => setResponseCacheTtlSec(Number(e.target.value))} className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-xs font-mono text-slate-100" />
            </div>
            <label className="flex items-center gap-2 text-xs text-slate-200 pt-5">
              <input type="checkbox" checked={stripAnsi} onChange={(e) => setStripAnsi(e.target.checked)} className="h-4 w-4 accent-sky-500" />
              Strip ANSI
            </label>
            <label className="flex items-center gap-2 text-xs text-slate-200 pt-5">
              <input type="checkbox" checked={collapseRepeats} onChange={(e) => setCollapseRepeats(e.target.checked)} className="h-4 w-4 accent-sky-500" />
              Collapse Repeats
            </label>
          </div>

          <button type="button" onClick={saveAnalyzerAndRouting} className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-500">
            Save Privacy, Context &amp; Cache Policy
          </button>
        </div>
      )}

      {subTab === 'combos' && (
        <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-4">
          <h3 className="text-sm font-semibold text-slate-100 flex items-center gap-2">
            <GitBranch className="h-4 w-4 text-sky-400" />
            Named Combos (`chain:&lt;name&gt;`)
          </h3>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <input type="text" placeholder="combo name (e.g. coding-primary)" value={newComboName} onChange={(e) => setNewComboName(e.target.value)} className="rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-xs font-mono text-slate-100" />
            <input type="text" placeholder="provider/model legs comma-separated" value={newComboLegs} onChange={(e) => setNewComboLegs(e.target.value)} className="md:col-span-2 rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-xs font-mono text-slate-100" />
          </div>
          <div className="flex flex-wrap items-center gap-4 text-xs text-slate-300">
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={newComboPrivacy} onChange={(e) => setNewComboPrivacy(e.target.checked)} className="h-4 w-4 accent-emerald-500" />
              Enforce Zero-Train Privacy on all legs
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={newComboFallbackAuto} onChange={(e) => setNewComboFallbackAuto(e.target.checked)} className="h-4 w-4 accent-sky-500" />
              Fallback to Auto if all combo legs fail
            </label>
            <button type="button" onClick={handleAddCombo} className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 min-h-9 py-1.5 text-xs font-semibold text-white hover:bg-sky-500">
              <Plus className="h-3.5 w-3.5" />
              Save Named Combo
            </button>
          </div>

          <div className="space-y-2">
            {localCombos.map((c) => (
              <div key={c.name} className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 text-xs">
                <div>
                  <span className="font-mono font-semibold text-sky-300">chain:{c.name}</span>{' '}
                  {c.requirePrivacy && (
                    <span className="ml-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-xs text-emerald-300">
                      private-verified
                    </span>
                  )}
                  <div className="font-mono text-xs text-slate-400 mt-0.5">
                    {c.legs.map((l) => `${l.providerId}/${l.modelId}`).join(' -> ')}
                    {c.fallbackToAuto ? ' -> auto' : ''}
                  </div>
                </div>
                <button type="button" onClick={() => handleDeleteCombo(c.name)} className="text-rose-400 hover:text-rose-300 p-1">
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {statusMsg && (
        <div className="rounded-lg border border-sky-500/30 bg-sky-950/30 px-4 py-2 text-xs text-sky-300 font-mono">
          {statusMsg}
        </div>
      )}
      {errorMsg && (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-rose-500/30 bg-rose-950/30 px-4 py-2 text-xs text-rose-300 font-mono">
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

      {/* Models Weights & Quota Overrides */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-800 px-4 py-3">
          <div className="flex items-center gap-2">
            <Sliders className="h-4 w-4 text-sky-400" />
            <div>
              <h3 className="text-sm font-semibold text-slate-100">
                Free-Tier Models, Routing Weights &amp; Quota Overrides
              </h3>
              <p className="text-xs text-slate-400">
                Adjust model weight (1–10), severity tier, or override baseline RPM/RPD/TPM limits
              </p>
            </div>
          </div>
          <input
            type="text"
            value={modelFilter}
            onChange={(e) => setModelFilter(e.target.value)}
            placeholder="Filter models..."
            className="rounded-lg border border-slate-700 bg-slate-950 px-3 min-h-9 py-1.5 text-xs text-slate-100 placeholder-slate-400"
          />
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-800 text-xs uppercase tracking-wider text-slate-400 bg-slate-950/50">
                <th className="px-4 py-2.5">Model / Provider</th>
                <th className="px-3 py-2.5">Enabled</th>
                <th className="px-3 py-2.5">Tier</th>
                <th className="px-3 py-2.5">Weight (1–10)</th>
                <th className="px-3 py-2.5">RPM</th>
                <th className="px-3 py-2.5">RPD</th>
                <th className="px-3 py-2.5">TPM</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {filteredModels.map((m) => (
                <tr key={`${m.providerId}:${m.id}`} className="hover:bg-slate-800/30">
                  <td className="px-4 py-2.5">
                    <div className="font-mono font-medium text-slate-100">{m.id}</div>
                    <div className="text-xs text-slate-400">
                      {m.providerId} {m.isClassifier ? '· Classifier' : ''}
                    </div>
                  </td>
                  <td className="px-3 py-2.5">
                    <input
                      type="checkbox"
                      checked={m.enabled}
                      onChange={(e) =>
                        void handleModelUpdate(m.providerId, m.id, { enabled: e.target.checked })
                      }
                      className="h-4 w-4 accent-emerald-500"
                    />
                  </td>
                  <td className="px-3 py-2.5">
                    <select
                      value={m.tier}
                      onChange={(e) =>
                        void handleModelUpdate(m.providerId, m.id, {
                          tier: e.target.value as SeverityTier,
                        })
                      }
                      className="rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-xs text-slate-200"
                    >
                      <option value="CRITICAL">CRITICAL</option>
                      <option value="HIGH">HIGH</option>
                      <option value="MEDIUM">MEDIUM</option>
                      <option value="LOW">LOW</option>
                    </select>
                  </td>
                  <td className="px-3 py-2.5">
                    <div className="flex items-center gap-2">
                      <input
                        type="range"
                        min={1}
                        max={10}
                        value={m.weight}
                        onChange={(e) =>
                          void handleModelUpdate(m.providerId, m.id, {
                            weight: Number(e.target.value),
                          })
                        }
                        className="w-24 accent-sky-500"
                      />
                      <span className="font-mono text-slate-200 w-5">{m.weight}</span>
                    </div>
                  </td>
                  <td className="px-3 py-2.5">
                    <input
                      key={`rpm-${m.providerId}-${m.id}-${m.limits.rpm ?? 'null'}`}
                      type="number"
                      defaultValue={m.limits.rpm ?? ''}
                      placeholder="∞"
                      onBlur={(e) => {
                        const raw = e.target.value.trim();
                        const val = raw === '' ? null : Number(raw);
                        if (val !== null && (!Number.isFinite(val) || val < 0)) {
                          setErrorMsg(`Invalid RPM limit for ${m.id}`);
                          return;
                        }
                        if (val !== m.limits.rpm) {
                          void handleModelUpdate(m.providerId, m.id, {
                            limits: { ...m.limits, rpm: val },
                          });
                        }
                      }}
                      className="w-16 rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-xs text-slate-200"
                    />
                  </td>
                  <td className="px-3 py-2.5">
                    <input
                      key={`rpd-${m.providerId}-${m.id}-${m.limits.rpd ?? 'null'}`}
                      type="number"
                      defaultValue={m.limits.rpd ?? ''}
                      placeholder="∞"
                      onBlur={(e) => {
                        const raw = e.target.value.trim();
                        const val = raw === '' ? null : Number(raw);
                        if (val !== null && (!Number.isFinite(val) || val < 0)) {
                          setErrorMsg(`Invalid RPD limit for ${m.id}`);
                          return;
                        }
                        if (val !== m.limits.rpd) {
                          void handleModelUpdate(m.providerId, m.id, {
                            limits: { ...m.limits, rpd: val },
                          });
                        }
                      }}
                      className="w-20 rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-xs text-slate-200"
                    />
                  </td>
                  <td className="px-3 py-2.5">
                    <input
                      key={`tpm-${m.providerId}-${m.id}-${m.limits.tpm ?? 'null'}`}
                      type="number"
                      defaultValue={m.limits.tpm ?? ''}
                      placeholder="∞"
                      onBlur={(e) => {
                        const raw = e.target.value.trim();
                        const val = raw === '' ? null : Number(raw);
                        if (val !== null && (!Number.isFinite(val) || val < 0)) {
                          setErrorMsg(`Invalid TPM limit for ${m.id}`);
                          return;
                        }
                        if (val !== m.limits.tpm) {
                          void handleModelUpdate(m.providerId, m.id, {
                            limits: { ...m.limits, tpm: val },
                          });
                        }
                      }}
                      className="w-24 rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-xs text-slate-200"
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
