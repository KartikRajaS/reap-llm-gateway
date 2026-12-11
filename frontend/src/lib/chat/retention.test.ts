import { describe, expect, it } from 'vitest';
import {
  RETENTION_MS,
  SESSION_STORAGE_KEY,
  getOrCreateSessionId,
  selectAttachmentsToRemove,
} from './retention';
import type { Attachment } from '../../types/chat';

function fakeStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    map,
  };
}

function att(partial: Partial<Attachment>): Attachment {
  return {
    id: 'a1',
    conversationId: 'c1',
    kind: 'image',
    name: 'photo.jpg',
    mimeType: 'image/jpeg',
    sourceBytes: 1024,
    blob: null,
    extractedText: null,
    createdAt: 0,
    sessionId: 'session-1',
    ...partial,
  };
}

describe('getOrCreateSessionId', () => {
  it('creates and stores an id when none exists', () => {
    const storage = fakeStorage();
    const id = getOrCreateSessionId(storage);
    expect(id).toBeTruthy();
    expect(storage.map.get(SESSION_STORAGE_KEY)).toBe(id);
  });

  it('reuses the stored id on later calls', () => {
    const storage = fakeStorage({ [SESSION_STORAGE_KEY]: 'existing-id' });
    expect(getOrCreateSessionId(storage)).toBe('existing-id');
    expect(getOrCreateSessionId(storage)).toBe('existing-id');
  });
});

describe('selectAttachmentsToRemove', () => {
  const now = 1_000_000_000_000;

  it('selects attachments from a different session', () => {
    const stale = att({ id: 'stale', sessionId: 'other-session', createdAt: now });
    const fresh = att({ id: 'fresh', sessionId: 'session-1', createdAt: now });
    expect(selectAttachmentsToRemove([stale, fresh], now, 'session-1')).toEqual([stale]);
  });

  it('selects attachments older than 10 days', () => {
    const old = att({ id: 'old', createdAt: now - RETENTION_MS - 1 });
    expect(selectAttachmentsToRemove([old], now, 'session-1')).toEqual([old]);
  });

  it('keeps an attachment exactly 10 days old', () => {
    const edge = att({ id: 'edge', createdAt: now - RETENTION_MS });
    expect(selectAttachmentsToRemove([edge], now, 'session-1')).toEqual([]);
  });

  it('keeps fresh attachments from the current session', () => {
    const fresh = att({ createdAt: now - 1000 });
    expect(selectAttachmentsToRemove([fresh], now, 'session-1')).toEqual([]);
  });

  it('returns an empty list when there are no attachments', () => {
    expect(selectAttachmentsToRemove([], now, 'session-1')).toEqual([]);
  });
});
