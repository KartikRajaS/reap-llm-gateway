import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, listChatModels } from '../api/client';
import { ChatSidebar } from '../components/chat/ChatSidebar';
import { Composer } from '../components/chat/Composer';
import { MessageList } from '../components/chat/MessageList';
import { RetentionNotice } from '../components/chat/RetentionNotice';
import { buildUserContent, streamChat, type ChatApiMessage } from '../lib/chat/chatClient';
import { buildApiHistory } from '../lib/chat/history';
import { getOrCreateSessionId, selectAttachmentsToRemove } from '../lib/chat/retention';
import {
  IMAGE_MIME_TYPES,
  checkMessageBudget,
  downscaleImage,
  encodedSize,
  extractFileText,
  blobToDataUrl,
  formatFileBlock,
  MAX_MESSAGE_ENCODED_BYTES,
  truncateToContext,
} from '../lib/chat/attachments';
import { newId } from '../lib/chat/ids';
import {
  deleteAttachments,
  deleteConversation,
  getAttachment,
  getStorageState,
  listAttachments,
  listConversations,
  listMessages,
  onStorageStateChange,
  putAttachment,
  putConversation,
  putMessage,
} from '../storage/chatStore';
import type { Attachment, Conversation, Message, ModelOption, StorageState } from '../types/chat';

export interface ChatPageProps {
  onAuthRequired: () => void;
}

const TITLE_LENGTH = 40;
const PERSIST_EVERY_MS = 400;
const SWEEP_INTERVAL_MS = 10 * 60 * 1000;

/** Browser-session id stamped on new attachments; falls back when storage is blocked. */
function currentSessionId(): string {
  try {
    return getOrCreateSessionId(sessionStorage);
  } catch {
    return 'no-session';
  }
}

/**
 * Prior turns that should go back to the model: complete answers and cut-off
 * answers that have text. File blocks are rebuilt from stored attachments so
 * retries send the same text the original turn sent.
 */
/** Encoded bytes still free for earlier images once the new message and prior text are counted. */
function historyImageBudget(
  messages: Message[],
  attachmentsById: Record<string, Attachment>,
  reservedBytes: number,
): number {
  let textBytes = 0;
  for (const m of messages) {
    textBytes += m.text.length;
    for (const id of m.attachmentIds) textBytes += attachmentsById[id]?.extractedText?.length ?? 0;
  }
  return Math.max(0, MAX_MESSAGE_ENCODED_BYTES - reservedBytes - textBytes);
}

export function ChatPage({ onAuthRequired }: ChatPageProps) {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [modelsNote, setModelsNote] = useState<string | null>(null);
  const [selectedModelId, setSelectedModelId] = useState('auto');
  const [draft, setDraft] = useState('');
  const [pendingAttachments, setPendingAttachments] = useState<File[]>([]);
  const [attachmentsById, setAttachmentsById] = useState<Record<string, Attachment>>({});
  const [sendError, setSendError] = useState<string | null>(null);
  const [sendNotice, setSendNotice] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [locked, setLocked] = useState(false);
  const [storageState, setStorageState] = useState<StorageState>(getStorageState());

  const abortRef = useRef<AbortController | null>(null);
  const activeIdRef = useRef<string | null>(null);
  activeIdRef.current = activeId;

  useEffect(() => onStorageStateChange(setStorageState), []);

  // Retention sweep: drop attachments from other sessions or older than 10
  // days. Runs on load and every 10 minutes; message text is never touched.
  useEffect(() => {
    const sweep = async () => {
      try {
        const stale = selectAttachmentsToRemove(
          await listAttachments(),
          Date.now(),
          currentSessionId(),
        );
        if (stale.length === 0) return;
        await deleteAttachments(stale.map((a) => a.id));
        const staleIds = new Set(stale.map((a) => a.id));
        setAttachmentsById((prev) =>
          Object.fromEntries(Object.entries(prev).filter(([id]) => !staleIds.has(id))),
        );
      } catch {
        // Storage unavailable: nothing to sweep.
      }
    };
    void sweep();
    const timer = setInterval(() => {
      void sweep();
    }, SWEEP_INTERVAL_MS);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    let cancelled = false;
    listConversations()
      .then((rows) => {
        if (!cancelled) setConversations(rows);
      })
      .catch(() => {});
    listChatModels()
      .then((rows) => {
        if (cancelled) return;
        setModels(rows);
        setModelsNote(rows.length === 0 ? 'No free models are ready. Add a provider key in Settings.' : null);
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) {
          setLocked(true);
          onAuthRequired();
        } else {
          setModelsNote('Could not load the model list. Automatic routing still works.');
        }
      });
    return () => {
      cancelled = true;
      abortRef.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refreshConversations = useCallback(async () => {
    setConversations(await listConversations());
  }, []);

  const loadAttachmentsFor = useCallback(async (msgs: Message[]) => {
    const ids = [...new Set(msgs.flatMap((m) => m.attachmentIds))];
    if (ids.length === 0) return;
    const found: Record<string, Attachment> = {};
    await Promise.all(
      ids.map(async (id) => {
        const att = await getAttachment(id);
        if (att) found[att.id] = att;
      }),
    );
    setAttachmentsById((prev) => ({ ...prev, ...found }));
  }, []);

  const openConversation = useCallback(
    async (id: string) => {
      abortRef.current?.abort();
      const conv = (await listConversations()).find((c) => c.id === id);
      const msgs = await listMessages(id);
      await loadAttachmentsFor(msgs);
      setActiveId(id);
      setMessages(msgs);
      setSelectedModelId(conv?.modelId ?? 'auto');
    },
    [loadAttachmentsFor],
  );

  const startNewChat = useCallback(() => {
    abortRef.current?.abort();
    setActiveId(null);
    setMessages([]);
    setSelectedModelId('auto');
  }, []);

  const handleDelete = useCallback(
    async (id: string) => {
      await deleteConversation(id);
      if (activeIdRef.current === id) {
        setActiveId(null);
        setMessages([]);
      }
      await refreshConversations();
    },
    [refreshConversations],
  );

  const handleSelectModel = useCallback(
    (id: string) => {
      setSelectedModelId(id);
      const convId = activeIdRef.current;
      if (!convId) return;
      const conv = conversations.find((c) => c.id === convId);
      if (conv) {
        void putConversation({ ...conv, modelId: id === 'auto' ? null : id });
      }
    },
    [conversations],
  );

  /**
   * Streams one assistant answer for `history` into a new assistant message of `conv`.
   * Returns the final status so the caller can restore the draft on failure.
   */
  const runAssistant = useCallback(
    async (conv: Conversation, history: ChatApiMessage[]) => {
      const assistant: Message = {
        id: newId(),
        conversationId: conv.id,
        role: 'assistant',
        text: '',
        attachmentIds: [],
        answeredBy: null,
        status: 'streaming',
        errorCode: null,
        errorMessage: null,
        createdAt: Date.now(),
      };
      setMessages((prev) => [...prev, assistant]);
      void putMessage(assistant);

      const controller = new AbortController();
      abortRef.current = controller;
      setSending(true);

      let text = '';
      let lastPersist = 0;
      const modelId = models.some((m) => m.id === selectedModelId) ? selectedModelId : 'auto';

      const result = await streamChat({
        messages: history,
        model: modelId,
        signal: controller.signal,
        onToken: (token) => {
          text += token;
          const snapshot = text;
          setMessages((prev) => prev.map((m) => (m.id === assistant.id ? { ...m, text: snapshot } : m)));
          const now = Date.now();
          if (now - lastPersist > PERSIST_EVERY_MS) {
            lastPersist = now;
            void putMessage({ ...assistant, text: snapshot });
          }
        },
      });

      const finished: Message = {
        ...assistant,
        text: result.text,
        status: result.status,
        answeredBy: result.answeredBy,
        errorCode: result.error?.code ?? null,
        errorMessage: result.error?.message ?? null,
      };
      setMessages((prev) => prev.map((m) => (m.id === assistant.id ? finished : m)));
      await putMessage(finished);
      await putConversation({ ...conv, updatedAt: Date.now() });
      await refreshConversations();
      if (abortRef.current === controller) abortRef.current = null;
      setSending(false);

      if (result.error?.code === 'unauthorized') {
        setLocked(true);
        onAuthRequired();
      }
      return result;
    },
    [models, selectedModelId, refreshConversations, onAuthRequired],
  );

  const handleSend = useCallback(async () => {
    const text = draft.trim();
    if ((!text && pendingAttachments.length === 0) || sending || locked) return;
    setSendError(null);
    setSendNotice(null);

    // Downscale images and check the encoded budget before storing anything.
    const imageFiles = pendingAttachments.filter((f) =>
      (IMAGE_MIME_TYPES as readonly string[]).includes(f.type),
    );
    const fileFiles = pendingAttachments.filter(
      (f) => !(IMAGE_MIME_TYPES as readonly string[]).includes(f.type),
    );
    const processed: { file: File; blob: Blob; dataUrl: string }[] = [];
    try {
      for (const file of imageFiles) {
        processed.push({ file, ...(await downscaleImage(file)) });
      }
    } catch {
      setSendError('Could not read one of the images. Try a different file.');
      return;
    }

    // Extract file text now so unreadable files fail before anything is stored.
    const selected = models.find((m) => m.id === selectedModelId);
    const windows = models.map((m) => m.contextWindow).filter((w): w is number => w != null);
    const smallestWindow = windows.length > 0 ? Math.min(...windows) : null;
    const processedFiles: { file: File; text: string }[] = [];
    const notices: string[] = [];
    for (const file of fileFiles) {
      const extracted = await extractFileText(file);
      if (!extracted.ok) {
        setSendError(`${file.name}: ${extracted.message}`);
        return;
      }
      const truncated = truncateToContext(
        extracted.text,
        selected?.contextWindow ?? null,
        smallestWindow,
      );
      if (truncated.truncated) {
        notices.push(
          `Part of ${file.name} was left out (${truncated.droppedChars} characters dropped) to fit the model context.`,
        );
      }
      processedFiles.push({ file, text: truncated.text });
    }

    const sentText = [text, ...processedFiles.map((p) => formatFileBlock(p.file.name, p.text))]
      .filter(Boolean)
      .join('\n\n');
    const textBytes = new TextEncoder().encode(sentText).length;
    const totalEncoded =
      textBytes + processed.reduce((sum, p) => sum + encodedSize(p.blob.size), 0);
    const budget = checkMessageBudget(totalEncoded);
    if (!budget.ok) {
      setSendError(budget.message);
      return;
    }
    if (notices.length > 0) setSendNotice(notices.join(' '));

    let conv = conversations.find((c) => c.id === activeIdRef.current) ?? null;
    if (!conv) {
      const now = Date.now();
      conv = {
        id: newId(),
        title:
          text.slice(0, TITLE_LENGTH) ||
          processed[0]?.file.name.slice(0, TITLE_LENGTH) ||
          processedFiles[0]?.file.name.slice(0, TITLE_LENGTH) ||
          'New chat',
        createdAt: now,
        updatedAt: now,
        modelId: selectedModelId === 'auto' ? null : selectedModelId,
      };
      setActiveId(conv.id);
      activeIdRef.current = conv.id;
    }
    await putConversation(conv);

    const sessionId = currentSessionId();
    const now = Date.now();
    const attachments: Attachment[] = [
      ...processed.map(
        (p): Attachment => ({
          id: newId(),
          conversationId: conv!.id,
          kind: 'image',
          name: p.file.name.slice(0, 120),
          mimeType: 'image/jpeg',
          sourceBytes: p.file.size,
          blob: p.blob,
          extractedText: null,
          createdAt: now,
          sessionId,
        }),
      ),
      ...processedFiles.map(
        (p): Attachment => ({
          id: newId(),
          conversationId: conv!.id,
          kind: 'file',
          name: p.file.name.slice(0, 120),
          mimeType: p.file.type,
          sourceBytes: p.file.size,
          blob: null,
          extractedText: p.text,
          createdAt: now,
          sessionId,
        }),
      ),
    ];
    for (const att of attachments) await putAttachment(att);
    if (attachments.length > 0) {
      setAttachmentsById((prev) => ({
        ...prev,
        ...Object.fromEntries(attachments.map((a) => [a.id, a])),
      }));
    }

    const userMessage: Message = {
      id: newId(),
      conversationId: conv.id,
      role: 'user',
      text,
      attachmentIds: attachments.map((a) => a.id),
      answeredBy: null,
      status: 'complete',
      errorCode: null,
      errorMessage: null,
      createdAt: Date.now(),
    };
    await putMessage(userMessage);
    setMessages((prev) => [...prev, userMessage]);
    setDraft('');
    setPendingAttachments([]);
    await refreshConversations();

    const selectedModel = models.find((m) => m.id === selectedModelId);
    const earlier = await buildApiHistory(messages, attachmentsById, {
      imageBudgetBytes: historyImageBudget(messages, attachmentsById, totalEncoded),
      includeImages: selectedModel ? selectedModel.vision : true,
      toDataUrl: blobToDataUrl,
    });
    if (earlier.droppedImages > 0) {
      notices.push(
        `${earlier.droppedImages} earlier image${earlier.droppedImages === 1 ? ' was' : 's were'} not sent with this message (size limit or the selected model cannot see images).`,
      );
      setSendNotice(notices.join(' '));
    }
    const history = [
      ...earlier.history,
      { role: 'user' as const, content: buildUserContent(sentText, processed.map((p) => p.dataUrl)) },
    ];
    const result = await runAssistant(conv, history);
    if (result.status === 'failed') {
      // Keep the draft so nothing the user typed is lost.
      setDraft((current) => (current.trim() ? current : text));
    }
  }, [
    draft,
    pendingAttachments,
    sending,
    locked,
    conversations,
    messages,
    attachmentsById,
    models,
    selectedModelId,
    runAssistant,
    refreshConversations,
  ]);

  const handleRetry = useCallback(
    async (assistantMessageId: string) => {
      if (sending || locked) return;
      const idx = messages.findIndex((m) => m.id === assistantMessageId);
      if (idx <= 0) return;
      let userIdx = idx - 1;
      while (userIdx >= 0 && messages[userIdx].role !== 'user') userIdx -= 1;
      if (userIdx < 0) return;
      const conv = conversations.find((c) => c.id === messages[idx].conversationId);
      if (!conv) return;
      const upTo = messages.slice(0, userIdx + 1);
      const selectedModel = models.find((m) => m.id === selectedModelId);
      const { history } = await buildApiHistory(upTo, attachmentsById, {
        imageBudgetBytes: historyImageBudget(upTo, attachmentsById, 0),
        includeImages: selectedModel ? selectedModel.vision : true,
        toDataUrl: blobToDataUrl,
      });
      await runAssistant(conv, history);
    },
    [messages, conversations, attachmentsById, models, selectedModelId, sending, locked, runAssistant],
  );

  return (
    <div className="flex flex-col gap-4 md:flex-row">
      <ChatSidebar
        conversations={conversations}
        activeId={activeId}
        onSelect={(id) => void openConversation(id)}
        onNew={startNewChat}
        onDelete={(id) => void handleDelete(id)}
      />

      <section
        aria-label="Chat"
        className="flex min-h-[60vh] min-w-0 flex-1 flex-col rounded-xl border border-line bg-surface-0 p-4 md:h-[calc(100vh-11rem)]"
      >
        {locked && (
          <p role="status" className="mb-3 rounded-lg border border-amber-500/40 bg-amber-950/50 px-3 py-2 text-xs text-amber-100">
            The gateway needs a token before Chat can send anything. Enter one to continue.
          </p>
        )}
        {storageState === 'full' && (
          <p role="status" className="mb-3 rounded-lg border border-amber-500/40 bg-amber-950/50 px-3 py-2 text-xs text-amber-100">
            Browser storage is full. New messages are not being saved. Delete a conversation to free space.
          </p>
        )}
        {storageState === 'unavailable' && (
          <p role="status" className="mb-3 rounded-lg border border-amber-500/40 bg-amber-950/50 px-3 py-2 text-xs text-amber-100">
            Browser storage is unavailable. Nothing will be saved after you close this page.
          </p>
        )}
        {modelsNote && <p className="mb-3 text-xs text-ink-2">{modelsNote}</p>}
        {sendError && (
          <p
            role="alert"
            className="mb-3 rounded-lg border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-100"
          >
            {sendError}
          </p>
        )}
        {sendNotice && (
          <p
            role="status"
            className="mb-3 rounded-lg border border-sky-500/40 bg-sky-950/50 px-3 py-2 text-xs text-sky-100"
          >
            {sendNotice}
          </p>
        )}

        {messages.some((m) => m.attachmentIds.length > 0) && <RetentionNotice />}

        <MessageList
          messages={messages}
          attachmentsById={attachmentsById}
          onRetry={(id) => void handleRetry(id)}
          retryDisabled={sending || locked}
        />

        <Composer
          models={models}
          selectedModelId={selectedModelId}
          onSelectModel={handleSelectModel}
          value={draft}
          onChange={setDraft}
          onSend={() => void handleSend()}
          onStop={() => abortRef.current?.abort()}
          sending={sending}
          disabled={locked}
          pendingAttachments={pendingAttachments}
          onAddAttachments={(files) => setPendingAttachments((prev) => [...prev, ...files])}
          onRemoveAttachment={(index) =>
            setPendingAttachments((prev) => prev.filter((_, i) => i !== index))
          }
        />
      </section>
    </div>
  );
}
