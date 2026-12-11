import React, { useEffect, useRef, useState } from 'react';
import { Copy, KeyRound } from 'lucide-react';
import { api, ApiError } from '../api/client';

interface Props {
  /** Called after the operator confirms they stored the token. The token is then saved as the console token. */
  onStored: (rawToken: string) => void;
  /** Called on 409: an admin key already exists, so the operator signs in with it instead. */
  onAlreadyExists: () => void;
}

/** Card offering to create the first admin token (secure-by-default US5). Rendered only when first-run is available. */
export const FirstRunTokenCard: React.FC<Props> = ({ onStored, onAlreadyExists }) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rawToken, setRawToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.createFirstRunToken();
      setRawToken(res.rawToken);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'first_run_closed') {
        setError('An admin key already exists. Sign in with it.');
        onAlreadyExists();
      } else {
        setError(err instanceof Error ? err.message : 'Could not create the admin token.');
      }
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!rawToken) return;
    await navigator.clipboard.writeText(rawToken);
    setCopied(true);
  };

  return (
    <section className="rounded-xl border border-sky-500/30 bg-slate-900 p-5 space-y-3">
      <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
        <KeyRound className="h-4 w-4 text-sky-400" aria-hidden="true" />
        Create admin token
      </div>
      <p className="text-xs text-slate-300">
        This gateway has no keys yet. Create an admin token to lock the console down. The token is shown once.
      </p>
      {error && (
        <p role="status" className="text-xs text-rose-300">
          {error}
        </p>
      )}
      <button
        type="button"
        onClick={create}
        disabled={busy}
        className="min-h-10 rounded-lg bg-sky-600 px-4 text-sm font-semibold text-white hover:bg-sky-500 disabled:opacity-50"
      >
        {busy ? 'Creating…' : 'Create admin token'}
      </button>

      {rawToken && (
        <TokenDialog
          token={rawToken}
          copied={copied}
          onCopy={copy}
          onConfirm={() => {
            onStored(rawToken);
            setRawToken(null);
            setCopied(false);
          }}
        />
      )}
    </section>
  );
};

interface DialogProps {
  token: string;
  copied: boolean;
  onCopy: () => void;
  onConfirm: () => void;
}

/**
 * One-time token dialog. Escape acts like "Continue" only after "I have stored it" is ticked.
 * Before that it shows a hint, so an unsaved token is never discarded. Focus stays inside the dialog.
 */
const TokenDialog: React.FC<DialogProps> = ({ token, copied, onCopy, onConfirm }) => {
  const dialogRef = useRef<HTMLDivElement>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [hint, setHint] = useState<string | null>(null);

  useEffect(() => {
    dialogRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const trap = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (confirmed) {
          onConfirm();
        } else {
          setHint('Tick "I have stored it" first, then press Escape or Continue.');
        }
        return;
      }
      if (e.key !== 'Tab' || !dialogRef.current) return;
      const focusable = Array.from(dialogRef.current.querySelectorAll<HTMLElement>('button,input'));
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', trap);
    return () => window.removeEventListener('keydown', trap);
  }, [confirmed, onConfirm]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="first-run-token-title"
        className="w-full max-w-lg space-y-4 rounded-2xl border border-slate-800 bg-slate-950 p-6 shadow-2xl"
      >
        <h2 id="first-run-token-title" className="text-sm font-semibold text-slate-100">
          Your admin token
        </h2>
        <p className="text-xs font-semibold text-amber-200">
          This token will not be shown again. Store it now.
        </p>
        <div className="flex items-center gap-2">
          <input
            readOnly
            aria-label="Admin token"
            value={token}
            onFocus={(e) => e.currentTarget.select()}
            className="min-h-10 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 font-mono text-xs text-slate-100"
          />
          <button
            type="button"
            onClick={onCopy}
            className="inline-flex min-h-10 shrink-0 items-center gap-1 rounded-lg border border-slate-700 px-3 text-xs text-slate-200 hover:bg-slate-800"
          >
            <Copy className="h-3.5 w-3.5" aria-hidden="true" />
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
        <label className="flex items-center gap-2 text-xs text-slate-200">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(e) => {
              setConfirmed(e.target.checked);
              if (e.target.checked) setHint(null);
            }}
            className="h-4 w-4"
          />
          I have stored it
        </label>
        {hint && (
          <p role="status" className="text-xs text-amber-200">
            {hint}
          </p>
        )}
        <div className="flex justify-end">
          <button
            type="button"
            disabled={!confirmed}
            onClick={onConfirm}
            className="min-h-10 rounded-lg bg-sky-600 px-4 text-sm font-semibold text-white hover:bg-sky-500 disabled:opacity-40"
          >
            Continue to console
          </button>
        </div>
      </div>
    </div>
  );
};
