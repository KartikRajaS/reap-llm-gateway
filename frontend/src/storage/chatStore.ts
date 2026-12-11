import type { Attachment, Conversation, Message, StorageState } from '../types/chat';

/**
 * Browser storage for the Chat screen (data-model.md).
 * IndexedDB database `reap-chat`. If IndexedDB is unavailable the store falls back to in-memory
 * maps for the open page only. If a write hits the quota the store stops saving new records but
 * never deletes existing ones.
 */

const DB_NAME = 'reap-chat';
const DB_VERSION = 1;

type StoreName = 'conversations' | 'messages' | 'attachments';

let storageState: StorageState = 'ok';
const listeners = new Set<(state: StorageState) => void>();

export function getStorageState(): StorageState {
  return storageState;
}

export function onStorageStateChange(listener: (state: StorageState) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setStorageState(next: StorageState): void {
  if (storageState === next) return;
  storageState = next;
  listeners.forEach((l) => l(next));
}

// ---------- In-memory fallback ----------

const mem = {
  conversations: new Map<string, Conversation>(),
  messages: new Map<string, Message>(),
  attachments: new Map<string, Attachment>(),
};
let useMemory = false;

// ---------- IndexedDB helpers ----------

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('indexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      const conversations = db.createObjectStore('conversations', { keyPath: 'id' });
      conversations.createIndex('updatedAt', 'updatedAt');
      const messages = db.createObjectStore('messages', { keyPath: 'id' });
      messages.createIndex('conversationId', 'conversationId');
      const attachments = db.createObjectStore('attachments', { keyPath: 'id' });
      attachments.createIndex('conversationId', 'conversationId');
      attachments.createIndex('createdAt', 'createdAt');
      attachments.createIndex('sessionId', 'sessionId');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('indexedDB open failed'));
    req.onblocked = () => reject(new Error('indexedDB open blocked'));
  });
  return dbPromise;
}

/** Resolves the DB, or switches to the in-memory fallback and returns null. */
async function db(): Promise<IDBDatabase | null> {
  if (useMemory) return null;
  try {
    return await openDb();
  } catch {
    useMemory = true;
    setStorageState('unavailable');
    return null;
  }
}

function requestToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
  });
}

function isQuotaError(err: unknown): boolean {
  const e = err as { name?: string; code?: number } | null;
  return e?.name === 'QuotaExceededError' || e?.code === 22;
}

/**
 * Writes one record. Returns false (and records the 'full' state) if the write was skipped or
 * hit the quota. While the state is 'full', new writes are skipped.
 */
async function put<T extends { id: string }>(store: StoreName, value: T): Promise<boolean> {
  if (storageState === 'full') return false;
  const handle = await db();
  if (!handle) {
    (mem[store] as unknown as Map<string, T>).set(value.id, value);
    return true;
  }
  try {
    const tx = handle.transaction(store, 'readwrite');
    tx.objectStore(store).put(value);
    await txDone(tx);
    return true;
  } catch (err) {
    if (isQuotaError(err)) {
      setStorageState('full');
      return false;
    }
    throw err;
  }
}

async function getAll<T>(store: StoreName): Promise<T[]> {
  const handle = await db();
  if (!handle) return [...(mem[store] as unknown as Map<string, T>).values()];
  return requestToPromise(handle.transaction(store, 'readonly').objectStore(store).getAll() as IDBRequest<T[]>);
}

// ---------- Conversations ----------

/** Newest `updatedAt` first. */
export async function listConversations(): Promise<Conversation[]> {
  const all = await getAll<Conversation>('conversations');
  return all.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function putConversation(conversation: Conversation): Promise<boolean> {
  return put('conversations', conversation);
}

/** Removes the conversation, its messages and its attachments in one transaction. */
export async function deleteConversation(id: string): Promise<void> {
  const handle = await db();
  if (!handle) {
    mem.conversations.delete(id);
    for (const [k, m] of mem.messages) if (m.conversationId === id) mem.messages.delete(k);
    for (const [k, a] of mem.attachments) if (a.conversationId === id) mem.attachments.delete(k);
    return;
  }
  const tx = handle.transaction(['conversations', 'messages', 'attachments'], 'readwrite');
  tx.objectStore('conversations').delete(id);
  for (const name of ['messages', 'attachments'] as const) {
    const store = tx.objectStore(name);
    const cursorReq = store.index('conversationId').openKeyCursor(IDBKeyRange.only(id));
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (cursor) {
        store.delete(cursor.primaryKey);
        cursor.continue();
      }
    };
  }
  await txDone(tx);
  // Deleting frees space: allow writes again after a quota failure.
  if (storageState === 'full') setStorageState('ok');
}

// ---------- Messages ----------

export async function listMessages(conversationId: string): Promise<Message[]> {
  const handle = await db();
  let rows: Message[];
  if (!handle) {
    rows = [...mem.messages.values()].filter((m) => m.conversationId === conversationId);
  } else {
    const store = handle.transaction('messages', 'readonly').objectStore('messages');
    rows = await requestToPromise(store.index('conversationId').getAll(IDBKeyRange.only(conversationId)) as IDBRequest<Message[]>);
  }
  return rows.sort((a, b) => a.createdAt - b.createdAt);
}

export function putMessage(message: Message): Promise<boolean> {
  return put('messages', message);
}

// ---------- Attachments ----------

export function putAttachment(attachment: Attachment): Promise<boolean> {
  return put('attachments', attachment);
}

export async function getAttachment(id: string): Promise<Attachment | undefined> {
  const handle = await db();
  if (!handle) return mem.attachments.get(id);
  const row = await requestToPromise(
    handle.transaction('attachments', 'readonly').objectStore('attachments').get(id) as IDBRequest<Attachment | undefined>,
  );
  return row ?? undefined;
}

export function listAttachments(): Promise<Attachment[]> {
  return getAll<Attachment>('attachments');
}

export async function deleteAttachments(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const handle = await db();
  if (!handle) {
    ids.forEach((id) => mem.attachments.delete(id));
    return;
  }
  const tx = handle.transaction('attachments', 'readwrite');
  const store = tx.objectStore('attachments');
  ids.forEach((id) => store.delete(id));
  await txDone(tx);
  if (storageState === 'full') setStorageState('ok');
}
