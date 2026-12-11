import React, { useEffect, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import type { Attachment, Message } from '../../types/chat';

interface Props {
  messages: Message[];
  /** Resolved attachment records by id; a missing id renders as removed. */
  attachmentsById?: Record<string, Attachment>;
  /** Called with the id of the assistant message to retry. */
  onRetry: (assistantMessageId: string) => void;
  retryDisabled?: boolean;
}

const focusRing =
  'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400';

export const MessageList: React.FC<Props> = ({ messages, attachmentsById, onRetry, retryDisabled }) => {
  const endRef = useRef<HTMLDivElement>(null);
  const lastText = messages.length > 0 ? messages[messages.length - 1].text : '';

  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: 'end' });
  }, [messages.length, lastText]);

  if (messages.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center px-4 text-center text-sm text-ink-2">
        Ask anything. Answers come from free models routed by your gateway.
      </div>
    );
  }

  return (
    <div
      role="log"
      aria-label="Conversation"
      aria-live="polite"
      aria-relevant="additions text"
      className="flex-1 space-y-4 overflow-y-auto px-1 py-2"
    >
      {messages.map((m) => {
        const mine = m.role === 'user';
        return (
          <div key={m.id} className={`flex ${mine ? 'justify-end' : 'justify-start'}`}>
            <div
              className={`max-w-[85%] rounded-2xl border px-4 py-3 text-sm ${
                mine ? 'border-sky-500/30 bg-sky-600/20 text-ink-1' : 'border-line bg-surface-1 text-ink-1'
              }`}
            >
              <p className="sr-only">{mine ? 'You said' : 'Assistant said'}</p>
              {m.text && <p className="whitespace-pre-wrap break-words">{m.text}</p>}
              {m.attachmentIds.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-2">
                  {m.attachmentIds.map((id) => {
                    const att = attachmentsById?.[id];
                    if (!att) {
                      return (
                        <span key={id} className="text-xs italic text-ink-2">
                          attachment removed
                        </span>
                      );
                    }
                    if (att.kind === 'image' && att.blob) {
                      return <AttachmentThumb key={id} attachment={att} />;
                    }
                    return (
                      <span
                        key={id}
                        className="inline-flex items-center rounded-lg border border-line bg-surface-1 px-2 py-1 text-xs text-ink-1"
                      >
                        {att.name}
                      </span>
                    );
                  })}
                </div>
              )}
              {m.status === 'streaming' && !m.text && <p className="text-ink-2">Thinking…</p>}

              {!mine && m.answeredBy && (m.answeredBy.provider || m.answeredBy.model) && (
                <p className="mt-2 text-xs text-ink-2">
                  {[m.answeredBy.provider, m.answeredBy.model].filter(Boolean).join(' · ')}
                </p>
              )}

              {m.status === 'incomplete' && (
                <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-amber-300">
                  <span>Answer cut off</span>
                  {m.errorCode && <code className="font-mono text-amber-200">{m.errorCode}</code>}
                  <RetryButton onClick={() => onRetry(m.id)} disabled={retryDisabled} />
                </div>
              )}

              {m.status === 'failed' && (
                <div className="mt-2 space-y-1 text-xs text-rose-300" role="alert">
                  <p>
                    {m.errorMessage ?? 'The request failed.'}
                    {m.errorCode && <code className="ml-2 font-mono text-rose-200">{m.errorCode}</code>}
                  </p>
                  <RetryButton onClick={() => onRetry(m.id)} disabled={retryDisabled} />
                </div>
              )}
            </div>
          </div>
        );
      })}
      <div ref={endRef} />
    </div>
  );
};

const AttachmentThumb: React.FC<{ attachment: Attachment }> = ({ attachment }) => {
  const [url, setUrl] = useState<string | null>(null);
  const blob = attachment.blob;

  useEffect(() => {
    if (!blob) return;
    const objectUrl = URL.createObjectURL(blob);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [blob]);

  if (!url) return null;
  return (
    <img
      src={url}
      alt={attachment.name}
      className="h-24 w-24 rounded-lg border border-line object-cover"
    />
  );
};

const RetryButton: React.FC<{ onClick: () => void; disabled?: boolean }> = ({ onClick, disabled }) => (
  <button
    type="button"
    onClick={onClick}
    disabled={disabled}
    className={`inline-flex min-h-8 items-center gap-1 rounded-lg border border-slate-700 px-2.5 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50 ${focusRing}`}
  >
    <RotateCcw className="h-3 w-3" aria-hidden="true" />
    Retry
  </button>
);
