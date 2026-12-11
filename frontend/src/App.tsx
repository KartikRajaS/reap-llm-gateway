import React, { useCallback, useEffect, useState } from 'react';
import { KeyRound, LayoutDashboard, Lock, LogOut, MessageSquare, Settings, ShieldCheck } from 'lucide-react';
import { api, AuthStatus, getStoredGatewayToken, setStoredGatewayToken } from './api/client';
import { UnauthenticatedBanner } from './components/UnauthenticatedBanner';
import { ChatPage } from './pages/ChatPage';
import { DashboardPage } from './pages/DashboardPage';
import { SettingsPage } from './pages/SettingsPage';

type Screen = 'dashboard' | 'settings' | 'chat';

function getScreenFromPathname(pathname: string): Screen {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  if (normalized === '/settings') return 'settings';
  if (normalized === '/chat') return 'chat';
  return 'dashboard';
}

export function App() {
  const [screen, setScreen] = useState<Screen>(() =>
    getScreenFromPathname(window.location.pathname),
  );
  const [highlightedProvider, setHighlightedProvider] = useState<string | null>(null);
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [tokenInput, setTokenInput] = useState('');
  const [hasStoredToken, setHasStoredToken] = useState<boolean>(() =>
    Boolean(getStoredGatewayToken()),
  );
  const [authStatus, setAuthStatus] = useState<AuthStatus>({ openAccess: false, firstRunAvailable: false });
  const [settingsEpoch, setSettingsEpoch] = useState(0);

  const refreshAuthStatus = useCallback(() => {
    api
      .getAuthStatus()
      .then(setAuthStatus)
      .catch(() => {
        // Status is advisory; keep the last known value.
      });
  }, []);

  useEffect(() => {
    refreshAuthStatus();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') refreshAuthStatus();
    }, 60_000);
    return () => window.clearInterval(timer);
  }, [refreshAuthStatus]);

  const handleFirstRunStored = (rawToken: string) => {
    setStoredGatewayToken(rawToken);
    setHasStoredToken(true);
    refreshAuthStatus();
    setSettingsEpoch((n) => n + 1);
  };

  useEffect(() => {
    const handlePopState = () => {
      setScreen(getScreenFromPathname(window.location.pathname));
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  useEffect(() => {
    if (!authModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setAuthModalOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [authModalOpen]);

  const navigateTo = useCallback((nextScreen: Screen) => {
    setScreen(nextScreen);
    const targetPath = nextScreen === 'settings' ? '/settings' : nextScreen === 'chat' ? '/chat' : '/';
    if (window.location.pathname !== targetPath) {
      window.history.pushState({ screen: nextScreen }, '', targetPath);
    }
  }, []);

  const handleNavigateToSettings = useCallback(
    (providerId?: string) => {
      setHighlightedProvider(providerId || null);
      navigateTo('settings');
    },
    [navigateTo],
  );

  const handleSaveToken = (e: React.FormEvent) => {
    e.preventDefault();
    setStoredGatewayToken(tokenInput);
    setHasStoredToken(Boolean(tokenInput.trim()));
    setAuthModalOpen(false);
    setTokenInput('');
    window.location.reload();
  };

  const handleClearToken = () => {
    setStoredGatewayToken('');
    setHasStoredToken(false);
    setTokenInput('');
    setAuthModalOpen(false);
    window.location.reload();
  };

  return (
    <div className="min-h-screen overflow-x-hidden bg-slate-950 text-slate-100">
      {/* Top Navigation Bar switching between Dashboard, Settings & Chat */}
      <header className="sticky top-0 z-40 border-b border-slate-800/80 bg-slate-950/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2 px-4 sm:px-6 py-3">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-sky-500 to-indigo-600 shadow-lg shadow-sky-950/40">
              <ShieldCheck className="h-5 w-5 text-white" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-sm font-bold tracking-tight text-white">
                  REAP LLM Gateway
                </span>
                <span className="rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-xs font-medium text-emerald-300">
                  /v1 OpenAI-Compat
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Routing · Enforcement · Analytics · Proxy
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <nav className="flex items-center gap-1.5 rounded-xl border border-slate-800 bg-slate-900 p-1">
              <button
                type="button"
                onClick={() => navigateTo('dashboard')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 min-h-10 py-1.5 text-sm font-semibold transition-colors ${
                  screen === 'dashboard'
                    ? 'bg-slate-800 text-ink-1 shadow'
                    : 'text-slate-400 hover:text-slate-100'
                }`}
              >
                <LayoutDashboard className="h-3.5 w-3.5" />
                Dashboard
              </button>
              <button
                type="button"
                onClick={() => {
                  setHighlightedProvider(null);
                  navigateTo('settings');
                }}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 min-h-10 py-1.5 text-sm font-semibold transition-colors ${
                  screen === 'settings'
                    ? 'bg-slate-800 text-ink-1 shadow'
                    : 'text-slate-400 hover:text-slate-100'
                }`}
              >
                <Settings className="h-3.5 w-3.5" />
                Settings
              </button>
              <button
                type="button"
                onClick={() => navigateTo('chat')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 min-h-10 py-1.5 text-sm font-semibold transition-colors ${
                  screen === 'chat'
                    ? 'bg-slate-800 text-ink-1 shadow'
                    : 'text-slate-400 hover:text-slate-100'
                }`}
              >
                <MessageSquare className="h-3.5 w-3.5" />
                Chat
              </button>
            </nav>

            {hasStoredToken && (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setAuthModalOpen(true)}
                  title="Change stored Gateway Bearer token"
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-900 px-2.5 min-h-9 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800 hover:text-slate-100"
                >
                  <KeyRound className="h-3.5 w-3.5 text-sky-400" />
                  <span className="hidden sm:inline">Token</span>
                </button>
                <button
                  type="button"
                  onClick={handleClearToken}
                  title="Clear stored Gateway Bearer token"
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-800 bg-slate-900 px-2.5 min-h-9 py-1.5 text-xs font-medium text-slate-300 hover:border-rose-500/40 hover:bg-rose-950/30 hover:text-rose-200"
                >
                  <LogOut className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">Sign Out</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-4 sm:px-6 py-6">
        {authStatus.openAccess && <UnauthenticatedBanner />}
        {screen === 'dashboard' ? (
          <DashboardPage
            onNavigateToSettings={handleNavigateToSettings}
            onAuthRequired={() => setAuthModalOpen(true)}
          />
        ) : screen === 'chat' ? (
          <ChatPage onAuthRequired={() => setAuthModalOpen(true)} />
        ) : (
          <SettingsPage
            key={settingsEpoch}
            highlightedProviderId={highlightedProvider}
            onAuthRequired={() => setAuthModalOpen(true)}
            firstRunAvailable={authStatus.firstRunAvailable}
            onFirstRunStored={handleFirstRunStored}
          />
        )}
      </main>

      {authModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
          <form
            onSubmit={handleSaveToken}
            className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-950 p-6 shadow-2xl space-y-4"
          >
            <div className="flex items-center gap-2 text-slate-100 font-semibold text-sm">
              <Lock className="h-4 w-4 text-sky-400" />
              Gateway Bearer API Key Required
            </div>
            <p className="text-xs text-slate-400">
              This gateway has <code className="font-mono text-slate-200">GATEWAY_API_KEYS</code> or scoped agent tokens enabled. Enter a valid Bearer token (admin role required for Settings) to access the console.
            </p>
            <p className="text-xs text-slate-400">
              No keys are configured yet? Either set <code className="font-mono text-slate-200">ALLOW_OPEN_ACCESS=true</code> and open the console from this machine to create an admin token, or paste an existing token here.
            </p>
            <input
              type="password"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="Enter Gateway Bearer Token"
              required
              className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-mono text-slate-100 focus:border-sky-500 focus:outline-none"
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                {hasStoredToken && (
                  <button
                    type="button"
                    onClick={handleClearToken}
                    className="rounded-lg border border-rose-500/30 bg-rose-950/30 px-3 py-2 text-xs font-medium text-rose-300 hover:bg-rose-900/40"
                  >
                    Clear Token
                  </button>
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setAuthModalOpen(false)}
                  className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-500"
                >
                  Unlock Console
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

export default App;
