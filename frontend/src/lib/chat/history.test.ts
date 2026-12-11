import { describe, expect, it } from 'vitest';
import type { Attachment, Message } from '../../types/chat';
import { buildApiHistory } from './history';

const MB = 1024 * 1024;

function img(id: string, bytes: number): Attachment {
  return {
    id, conversationId: 'c', kind: 'image', name: `${id}.jpg`, mimeType: 'image/jpeg', sourceBytes: bytes,
    blob: new Blob([new Uint8Array(bytes)]), extractedText: null, createdAt: 1, sessionId: 's',
  };
}
function file(id: string, text: string): Attachment {
  return {
    id, conversationId: 'c', kind: 'file', name: `${id}.txt`, mimeType: 'text/plain', sourceBytes: text.length,
    blob: null, extractedText: text, createdAt: 1, sessionId: 's',
  };
}
function user(id: string, text: string, attachmentIds: string[] = []): Message {
  return { id, conversationId: 'c', role: 'user', text, attachmentIds, answeredBy: null, status: 'complete', errorCode: null, errorMessage: null, createdAt: 1 };
}
function assistant(id: string, text: string): Message {
  return { ...user(id, text), role: 'assistant' };
}
const toDataUrl = async (b: Blob) => `data:image/jpeg;base64,${'A'.repeat(Math.ceil(b.size / 3) * 4)}`;

describe('buildApiHistory', () => {
  it('re-attaches an earlier image of the same conversation as an image_url part', async () => {
    const atts = { a1: img('a1', 300) };
    const r = await buildApiHistory([user('u1', 'what is this?', ['a1']), assistant('m1', 'a cat')], atts, {
      imageBudgetBytes: 13 * MB, includeImages: true, toDataUrl,
    });
    expect(r.droppedImages).toBe(0);
    const first = r.history[0];
    expect(Array.isArray(first.content)).toBe(true);
    expect((first.content as { type: string }[]).map((p) => p.type)).toEqual(['text', 'image_url']);
    expect(r.history[1]).toEqual({ role: 'assistant', content: 'a cat' });
  });

  it('keeps file blocks as text', async () => {
    const r = await buildApiHistory([user('u1', 'q', ['f1'])], { f1: file('f1', 'hello') }, {
      imageBudgetBytes: MB, includeImages: true, toDataUrl,
    });
    expect(r.history[0].content).toBe('q\n\n--- file: f1.txt ---\nhello\n--- end file ---');
  });

  it('drops oldest images first when over budget and reports the count', async () => {
    const atts = { a1: img('a1', 3 * MB), a2: img('a2', 3 * MB), a3: img('a3', 3 * MB) };
    const msgs = [user('u1', 'one', ['a1']), user('u2', 'two', ['a2']), user('u3', 'three', ['a3'])];
    const r = await buildApiHistory(msgs, atts, { imageBudgetBytes: 9 * MB, includeImages: true, toDataUrl });
    // each encodes to 4 MB; 9 MB budget keeps the two newest
    expect(r.droppedImages).toBe(1);
    expect(typeof r.history[0].content).toBe('string');
    expect(Array.isArray(r.history[1].content)).toBe(true);
    expect(Array.isArray(r.history[2].content)).toBe(true);
  });

  it('skips images that were swept (missing attachment or null blob)', async () => {
    const swept = { ...img('a1', 100), blob: null };
    const r = await buildApiHistory([user('u1', 'q', ['a1', 'gone'])], { a1: swept }, {
      imageBudgetBytes: MB, includeImages: true, toDataUrl,
    });
    expect(r.history[0].content).toBe('q');
    expect(r.droppedImages).toBe(0);
  });

  it('sends no images when the selected model cannot see them', async () => {
    const r = await buildApiHistory([user('u1', 'q', ['a1'])], { a1: img('a1', 100) }, {
      imageBudgetBytes: MB, includeImages: false, toDataUrl,
    });
    expect(r.history[0].content).toBe('q');
    expect(r.droppedImages).toBe(1);
  });

  it('omits failed or streaming assistant messages and empty user turns', async () => {
    const failed: Message = { ...assistant('m1', 'partial'), status: 'failed' };
    const r = await buildApiHistory([user('u1', 'q'), failed, user('u2', '')], {}, {
      imageBudgetBytes: MB, includeImages: true, toDataUrl,
    });
    expect(r.history).toEqual([{ role: 'user', content: 'q' }]);
  });
});
