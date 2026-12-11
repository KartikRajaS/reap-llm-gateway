import React, { useEffect, useRef, useState } from 'react';
import { Paperclip, Send, Square, X } from 'lucide-react';
import {
  FILE_MIME_TYPES,
  IMAGE_MIME_TYPES,
  MAX_ATTACHMENTS_PER_MESSAGE,
  validateAttachment,
  validateMessageAttachments,
} from '../../lib/chat/attachments';
import type { ModelOption } from '../../types/chat';

interface Props {
  models: ModelOption[];
  selectedModelId: string;
  onSelectModel: (id: string) => void;
  value: string;
  onChange: (text: string) => void;
  onSend: () => void;
  onStop: () => void;
  sending: boolean;
  disabled?: boolean;
  pendingAttachments: File[];
  onAddAttachments: (files: File[]) => void;
  onRemoveAttachment: (index: number) => void;
}

const focusRing =
  'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400';

export function modelLabel(m: ModelOption): string {
  if (m.id === 'auto') return 'Automatic (free models)';
  const parts = [`${m.id} · ${m.provider}`];
  if (m.vision) parts.push('vision');
  if (m.trainsOnPrompts === true) parts.push('may train on prompts');
  return parts.join(' · ');
}

export const Composer: React.FC<Props> = ({
  models,
  selectedModelId,
  onSelectModel,
  value,
  onChange,
  onSend,
  onStop,
  sending,
  disabled,
  pendingAttachments,
  onAddAttachments,
  onRemoveAttachment,
}) => {
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [rejection, setRejection] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [previewUrls, setPreviewUrls] = useState<string[]>([]);
  const selected = models.find((m) => m.id === selectedModelId);

  const hasImages = pendingAttachments.some((f) =>
    (IMAGE_MIME_TYPES as readonly string[]).includes(f.type),
  );
  const visionModels = models.filter((m) => m.id !== 'auto' && m.vision);
  const visionBlocked = hasImages && models.length > 0 && !(selected?.vision ?? false);
  const visionMessage =
    visionModels.length > 0
      ? `The selected model cannot see images. Use a vision model instead: ${visionModels.map((m) => m.id).join(', ')}.`
      : 'No free vision model is available right now. Remove the image to send text only.';
  const canSend =
    !disabled &&
    !sending &&
    !visionBlocked &&
    (value.trim().length > 0 || pendingAttachments.length > 0);

  useEffect(() => {
    const urls = pendingAttachments.map((f) => URL.createObjectURL(f));
    setPreviewUrls(urls);
    return () => urls.forEach((u) => URL.revokeObjectURL(u));
  }, [pendingAttachments]);

  const addFiles = (incoming: File[]) => {
    if (incoming.length === 0) return;
    const accepted: File[] = [];
    const messages: string[] = [];
    for (const file of incoming) {
      const result = validateAttachment(file);
      if (result.ok) accepted.push(file);
      else messages.push(result.message);
    }
    const combined = [...pendingAttachments, ...accepted];
    if (!validateMessageAttachments(combined).ok) {
      messages.push(`A message can carry at most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments.`);
      onAddAttachments(combined.slice(0, MAX_ATTACHMENTS_PER_MESSAGE));
    } else {
      onAddAttachments(accepted);
    }
    setRejection(messages.length > 0 ? messages.join(' ') : null);
  };

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragActive(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length === 0) {
      setRejection('Folders cannot be attached. Attach individual files instead.');
      return;
    }
    addFiles(files);
  };

  const onPaste = (e: React.ClipboardEvent) => {
    const files = Array.from(e.clipboardData.files);
    if (files.length > 0) {
      e.preventDefault();
      addFiles(files);
    }
  };

  useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [value]);

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    if (canSend) onSend();
  };

  return (
    <form
      className={`space-y-2 border-t border-line pt-3 ${dragActive ? 'rounded-lg outline outline-2 outline-sky-400' : ''}`}
      onSubmit={(e) => {
        e.preventDefault();
        if (canSend) onSend();
      }}
      onDragOver={(e) => {
        e.preventDefault();
        setDragActive(true);
      }}
      onDragLeave={() => setDragActive(false)}
      onDrop={onDrop}
    >
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor="chat-model" className="text-xs font-medium text-ink-2">
          Model
        </label>
        <select
          id="chat-model"
          value={selectedModelId}
          onChange={(e) => onSelectModel(e.target.value)}
          disabled={models.length === 0}
          className={`min-h-10 max-w-full rounded-lg border border-slate-700 bg-slate-900 px-2 text-xs text-slate-100 ${focusRing}`}
        >
          {models.length === 0 ? (
            <option value="auto">No free models available</option>
          ) : (
            models.map((m) => (
              <option key={m.id} value={m.id}>
                {modelLabel(m)}
              </option>
            ))
          )}
        </select>
        {selected?.trainsOnPrompts === true && (
          <span className="rounded-full border border-amber-500/40 bg-amber-950/50 px-2 py-0.5 text-xs text-amber-200">
            {selected.id === 'auto' ? 'Some free models may train on prompts' : 'May train on prompts'}
          </span>
        )}
      </div>

      {pendingAttachments.length > 0 && (
        <ul className="flex flex-wrap gap-2" aria-label="Attached files">
          {pendingAttachments.map((file, i) => (
            <li key={`${file.name}-${i}`} className="relative">
              {previewUrls[i] && (IMAGE_MIME_TYPES as readonly string[]).includes(file.type) ? (
                <img
                  src={previewUrls[i]}
                  alt={file.name}
                  className="h-16 w-16 rounded-lg border border-line object-cover"
                />
              ) : (
                <span className="flex h-16 w-16 items-center justify-center rounded-lg border border-line bg-surface-1 px-1 text-center text-[10px] text-ink-2">
                  {file.name}
                </span>
              )}
              <button
                type="button"
                onClick={() => onRemoveAttachment(i)}
                aria-label={`Remove ${file.name}`}
                className={`absolute -right-1.5 -top-1.5 inline-flex h-6 w-6 items-center justify-center rounded-full border border-slate-600 bg-slate-900 text-slate-200 ${focusRing}`}
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}

      {rejection && (
        <p
          role="alert"
          className="flex items-start justify-between gap-2 rounded-lg border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-100"
        >
          <span>{rejection}</span>
          <button
            type="button"
            onClick={() => setRejection(null)}
            aria-label="Dismiss"
            className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${focusRing}`}
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </p>
      )}

      {visionBlocked && (
        <p role="alert" className="rounded-lg border border-amber-500/40 bg-amber-950/50 px-3 py-2 text-xs text-amber-100">
          {visionMessage}
        </p>
      )}

      <div className="flex items-end gap-2">
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          aria-label="Attach files or images"
          title="Attach files or images"
          className={`inline-flex min-h-10 items-center rounded-lg border border-slate-700 px-2.5 text-slate-200 hover:bg-slate-800 ${focusRing}`}
        >
          <Paperclip className="h-4 w-4" aria-hidden="true" />
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept={[...IMAGE_MIME_TYPES, ...FILE_MIME_TYPES, '.md', '.csv'].join(',')}
          multiple
          tabIndex={-1}
          className="sr-only"
          aria-label="Attach files or images"
          onChange={(e) => {
            addFiles(Array.from(e.target.files ?? []));
            e.target.value = '';
          }}
        />
        <div className="flex-1">
          <label htmlFor="chat-input" className="sr-only">
            Message
          </label>
          <textarea
            id="chat-input"
            ref={areaRef}
            rows={1}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            disabled={disabled}
            placeholder="Message the gateway. Enter to send, Shift+Enter for a new line."
            className={`block max-h-52 min-h-10 w-full resize-none rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-400 disabled:opacity-50 ${focusRing}`}
          />
        </div>
        {sending ? (
          <button
            type="button"
            onClick={onStop}
            className={`inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-slate-700 px-3 text-sm font-semibold text-slate-200 hover:bg-slate-800 ${focusRing}`}
          >
            <Square className="h-3.5 w-3.5" aria-hidden="true" />
            Stop
          </button>
        ) : (
          <button
            type="submit"
            disabled={!canSend}
            className={`inline-flex min-h-10 items-center gap-1.5 rounded-lg bg-sky-600 px-3 text-sm font-semibold text-white hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-50 ${focusRing}`}
          >
            <Send className="h-3.5 w-3.5" aria-hidden="true" />
            Send
          </button>
        )}
      </div>
    </form>
  );
};
