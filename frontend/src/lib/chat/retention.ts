import { newId } from './ids';
import type { Attachment } from '../../types/chat';

export const SESSION_STORAGE_KEY = 'reap-chat-session';

/** Attachments are removed once they are older than 10 days. */
export const RETENTION_MS = 864_000_000;

export interface SessionStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Returns the browser-session id, creating and storing one on first use. */
export function getOrCreateSessionId(storage: SessionStorageLike): string {
  const existing = storage.getItem(SESSION_STORAGE_KEY);
  if (existing) return existing;
  const id = newId();
  storage.setItem(SESSION_STORAGE_KEY, id);
  return id;
}

/**
 * Attachments to delete: anything from another browser session, or older
 * than 10 days. An attachment exactly 10 days old is kept. Conversations
 * and messages are never selected here — only attachment records.
 */
export function selectAttachmentsToRemove(
  attachments: Attachment[],
  now: number,
  sessionId: string,
): Attachment[] {
  return attachments.filter(
    (a) => a.sessionId !== sessionId || now - a.createdAt > RETENTION_MS,
  );
}
