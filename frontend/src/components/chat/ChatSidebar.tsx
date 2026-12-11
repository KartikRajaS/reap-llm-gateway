import React, { useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { ConfirmDialog } from '../../ui/ConfirmDialog';
import type { Conversation } from '../../types/chat';

interface Props {
  conversations: Conversation[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
  onDelete: (id: string) => void;
}

const focusRing =
  'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-400';

export const ChatSidebar: React.FC<Props> = ({ conversations, activeId, onSelect, onNew, onDelete }) => {
  const [pendingDelete, setPendingDelete] = useState<Conversation | null>(null);

  return (
    <aside aria-label="Conversations" className="flex w-full shrink-0 flex-col gap-3 md:w-64">
      <button
        type="button"
        onClick={onNew}
        className={`inline-flex min-h-10 items-center justify-center gap-2 rounded-lg bg-sky-600 px-3 text-sm font-semibold text-white hover:bg-sky-500 ${focusRing}`}
      >
        <Plus className="h-4 w-4" aria-hidden="true" />
        New chat
      </button>

      {conversations.length === 0 ? (
        <p className="px-1 text-xs text-ink-2">No conversations yet.</p>
      ) : (
        <nav aria-label="Conversation list" className="max-h-48 overflow-y-auto md:max-h-[60vh]">
          <ul className="space-y-1">
            {conversations.map((c) => (
              <li key={c.id} className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => onSelect(c.id)}
                  aria-current={c.id === activeId ? 'page' : undefined}
                  title={c.title}
                  className={`min-h-10 flex-1 truncate rounded-lg px-3 text-left text-sm ${focusRing} ${
                    c.id === activeId
                      ? 'bg-slate-800 text-ink-1'
                      : 'text-slate-400 hover:bg-slate-900 hover:text-slate-100'
                  }`}
                >
                  {c.title}
                </button>
                <button
                  type="button"
                  onClick={() => setPendingDelete(c)}
                  aria-label={`Delete conversation ${c.title}`}
                  className={`inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-900 hover:text-rose-300 ${focusRing}`}
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        </nav>
      )}

      <ConfirmDialog
        open={pendingDelete !== null}
        title="Delete this conversation?"
        body="Its messages and any attached photos or files are removed from this browser. This cannot be undone."
        confirmLabel="Delete"
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => {
          if (pendingDelete) onDelete(pendingDelete.id);
          setPendingDelete(null);
        }}
      />
    </aside>
  );
};
