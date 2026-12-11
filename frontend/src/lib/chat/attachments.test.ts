import { describe, expect, it } from 'vitest';
import {
  checkMessageBudget,
  CHARS_PER_TOKEN,
  DEFAULT_CONTEXT_WINDOW,
  encodedSize,
  extractFileText,
  formatFileBlock,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_MESSAGE_ENCODED_BYTES,
  MAX_SOURCE_BYTES,
  truncateToContext,
  validateAttachment,
  validateMessageAttachments,
} from './attachments';

const MB = 1024 * 1024;

describe('validateAttachment (images)', () => {
  it.each(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])('accepts %s', (type) => {
    expect(validateAttachment({ name: 'a', type, size: 1000 })).toEqual({ ok: true, kind: 'image' });
  });

  it('rejects other image types with attachment_rejected and lists the supported ones', () => {
    const r = validateAttachment({ name: 'a.bmp', type: 'image/bmp', size: 1000 });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe('attachment_rejected');
      expect(r.message).toMatch(/JPEG/);
      expect(r.message).toMatch(/PNG/);
    }
  });

  it('rejects a file over 10 MB and accepts exactly 10 MB', () => {
    expect(MAX_SOURCE_BYTES).toBe(10 * MB);
    const over = validateAttachment({ name: 'a.png', type: 'image/png', size: 10 * MB + 1 });
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.code).toBe('attachment_rejected');
    expect(validateAttachment({ name: 'a.png', type: 'image/png', size: 10 * MB }).ok).toBe(true);
  });

  it('rejects an empty file', () => {
    expect(validateAttachment({ name: 'a.png', type: 'image/png', size: 0 }).ok).toBe(false);
  });
});

describe('validateMessageAttachments', () => {
  const file = { name: 'a.png', type: 'image/png', size: 10 };
  it('accepts up to 4 and rejects 5', () => {
    expect(MAX_ATTACHMENTS_PER_MESSAGE).toBe(4);
    expect(validateMessageAttachments([file, file, file, file]).ok).toBe(true);
    const r = validateMessageAttachments([file, file, file, file, file]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('attachment_rejected');
  });
});

describe('message size budget', () => {
  it('encodedSize is the base64 length', () => {
    expect(encodedSize(0)).toBe(0);
    expect(encodedSize(1)).toBe(4);
    expect(encodedSize(3)).toBe(4);
    expect(encodedSize(4)).toBe(8);
    expect(encodedSize(300)).toBe(400);
  });

  it('checkMessageBudget passes at 13 MB and fails above with payload_too_large', () => {
    expect(MAX_MESSAGE_ENCODED_BYTES).toBe(13 * MB);
    expect(checkMessageBudget(13 * MB).ok).toBe(true);
    const r = checkMessageBudget(13 * MB + 1);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe('payload_too_large');
      expect(r.message).toMatch(/13 MB/);
    }
  });
});

describe('validateAttachment (files)', () => {
  it.each(['text/plain', 'text/markdown', 'text/csv', 'application/json', 'application/pdf'])('accepts %s', (type) => {
    expect(validateAttachment({ name: 'f', type, size: 100 })).toEqual({ ok: true, kind: 'file' });
  });

  it('accepts .md and .csv by extension when the browser reports no type', () => {
    expect(validateAttachment({ name: 'notes.md', type: '', size: 100 })).toEqual({ ok: true, kind: 'file' });
    expect(validateAttachment({ name: 'Sales.CSV', type: '', size: 100 })).toEqual({ ok: true, kind: 'file' });
  });

  it('rejects .docx and .xlsx and lists the supported file types', () => {
    for (const [name, type] of [
      ['a.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      ['a.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
    ]) {
      const r = validateAttachment({ name, type, size: 100 });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.code).toBe('attachment_rejected');
        expect(r.message).toMatch(/TXT, MD, CSV, JSON, PDF/);
      }
    }
  });

  it('rejects an unknown extension when the type is empty', () => {
    expect(validateAttachment({ name: 'a.xyz', type: '', size: 100 }).ok).toBe(false);
  });
});

describe('formatFileBlock', () => {
  it('wraps text with the file name', () => {
    expect(formatFileBlock('sales.csv', 'a,b\n1,2')).toBe('--- file: sales.csv ---\na,b\n1,2\n--- end file ---');
  });
});

describe('extractFileText', () => {
  it('reads a text file', async () => {
    const r = await extractFileText(new File(['hello world'], 'a.txt', { type: 'text/plain' }));
    expect(r).toEqual({ ok: true, text: 'hello world' });
  });

  it('returns no_text_layer for empty or whitespace-only text', async () => {
    for (const body of [' ', '\n\n  \t']) {
      const r = await extractFileText(new File([body], 'a.txt', { type: 'text/plain' }));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.code).toBe('no_text_layer');
    }
  });
});

describe('truncateToContext', () => {
  it('leaves text that fits untouched', () => {
    expect(truncateToContext('short', 100, null)).toEqual({ text: 'short', droppedChars: 0, truncated: false });
  });

  it('cuts to the window (4 chars per token), marks the cut and reports dropped characters', () => {
    expect(CHARS_PER_TOKEN).toBe(4);
    const text = 'a'.repeat(100);
    const r = truncateToContext(text, 10, null); // 10 tokens -> 40 chars
    expect(r.truncated).toBe(true);
    expect(r.droppedChars).toBe(60);
    expect(r.text.startsWith('a'.repeat(40))).toBe(true);
    expect(r.text).toMatch(/60 characters omitted/);
  });

  it('falls back to the smallest listed window, then to the default, when the model window is null', () => {
    const text = 'a'.repeat(1000);
    expect(truncateToContext(text, null, 50).droppedChars).toBe(1000 - 50 * CHARS_PER_TOKEN);
    const fallback = truncateToContext('a'.repeat(DEFAULT_CONTEXT_WINDOW * CHARS_PER_TOKEN + 5), null, null);
    expect(fallback.droppedChars).toBe(5);
  });
});
