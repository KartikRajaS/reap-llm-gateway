/**
 * Attachment rules for the Chat console (spec FR-005/FR-006, contracts C4).
 * Pure validation/budget helpers plus browser image downscaling and file
 * text extraction. Nothing in this module logs file names or contents.
 */
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

export const MAX_ATTACHMENTS_PER_MESSAGE = 4;
export const MAX_SOURCE_BYTES = 10 * 1024 * 1024;
export const MAX_MESSAGE_ENCODED_BYTES = 13 * 1024 * 1024;
export const MAX_IMAGE_EDGE = 2048;
export const IMAGE_JPEG_QUALITY = 0.85;
export const CHARS_PER_TOKEN = 4;
/** Used when neither the selected model nor any listed free model reports a window. */
export const DEFAULT_CONTEXT_WINDOW = 8192;

export const IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const;

export const FILE_MIME_TYPES = [
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
  'application/pdf',
] as const;

/** Extensions accepted when the browser reports no MIME type for the file. */
const FILE_EXTENSION_FALLBACKS = ['.md', '.csv'] as const;

export interface AttachmentCandidate {
  name: string;
  type: string;
  size: number;
}

export type AttachmentKind = 'image' | 'file';

export interface AttachmentRejection {
  ok: false;
  code: 'attachment_rejected';
  message: string;
}

export type ValidateAttachmentResult = { ok: true; kind: AttachmentKind } | AttachmentRejection;

function rejected(message: string): AttachmentRejection {
  return { ok: false, code: 'attachment_rejected', message };
}

export function validateAttachment(file: AttachmentCandidate): ValidateAttachmentResult {
  if (file.size <= 0) {
    return rejected(`"${file.name}" is empty. Attach a file with content.`);
  }
  if (file.size > MAX_SOURCE_BYTES) {
    return rejected(`"${file.name}" is over the 10 MB limit per attachment.`);
  }
  if ((IMAGE_MIME_TYPES as readonly string[]).includes(file.type)) {
    return { ok: true, kind: 'image' };
  }
  if ((FILE_MIME_TYPES as readonly string[]).includes(file.type)) {
    return { ok: true, kind: 'file' };
  }
  const lowerName = file.name.toLowerCase();
  if (!file.type && FILE_EXTENSION_FALLBACKS.some((ext) => lowerName.endsWith(ext))) {
    return { ok: true, kind: 'file' };
  }
  return rejected(
    `Unsupported type for "${file.name}". Supported images: JPEG, PNG, WEBP, GIF. Supported files: TXT, MD, CSV, JSON, PDF.`,
  );
}

export function validateMessageAttachments(
  files: readonly AttachmentCandidate[],
): { ok: true } | AttachmentRejection {
  if (files.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    return rejected(`A message can carry at most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments.`);
  }
  return { ok: true };
}

/** Base64 expands 3 bytes to 4 characters. */
export function encodedSize(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

export function checkMessageBudget(
  totalEncoded: number,
): { ok: true } | { ok: false; code: 'payload_too_large'; message: string } {
  if (totalEncoded > MAX_MESSAGE_ENCODED_BYTES) {
    return {
      ok: false,
      code: 'payload_too_large',
      message: 'This message is over the 13 MB limit after encoding. Remove an attachment or use a smaller one.',
    };
  }
  return { ok: true };
}

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the image'));
    reader.readAsDataURL(blob);
  });
}

async function loadBitmap(file: File): Promise<ImageBitmap | HTMLImageElement> {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(file);
    } catch {
      // Fall through to the <img> path below.
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Downscales a photo so its long edge is at most 2048 px and re-encodes it as
 * JPEG (quality 0.85). GIFs contribute their first frame. Returns the stored
 * blob plus a data URL ready to send.
 */
export async function downscaleImage(file: File): Promise<{ blob: Blob; dataUrl: string }> {
  const source = await loadBitmap(file);
  const width = 'naturalWidth' in source ? source.naturalWidth : source.width;
  const height = 'naturalHeight' in source ? source.naturalHeight : source.height;
  const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(width, height, 1));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas is not available in this browser');
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  if ('close' in source && typeof source.close === 'function') source.close();

  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob((b) => resolve(b), 'image/jpeg', IMAGE_JPEG_QUALITY),
  );
  if (!blob) throw new Error('Could not encode the image');
  return { blob, dataUrl: await blobToDataUrl(blob) };
}

/** Wraps extracted file text so the model (and the user) can see where it came from. */
export function formatFileBlock(name: string, text: string): string {
  return `--- file: ${name} ---\n${text}\n--- end file ---`;
}

export type ExtractFileTextResult =
  | { ok: true; text: string }
  | { ok: false; code: 'no_text_layer'; message: string };

async function extractPdfText(file: File): Promise<string> {
  // Loaded lazily so the PDF library only downloads when a PDF is attached.
  const pdfjs = await import('pdfjs-dist');
  pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
  const data = new Uint8Array(await file.arrayBuffer());
  const pdf = await pdfjs.getDocument({ data }).promise;
  const pages: string[] = [];
  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
    const page = await pdf.getPage(pageNumber);
    const content = await page.getTextContent();
    const line = content.items.map((item) => ('str' in item ? item.str : '')).join(' ');
    pages.push(line);
  }
  return pages.join('\n');
}

/**
 * Extracts readable text from a validated file attachment. Text files are
 * read directly; PDFs go through pdfjs-dist (text layer only, no OCR).
 * Empty or whitespace-only results are rejected with `no_text_layer`.
 */
export async function extractFileText(file: File): Promise<ExtractFileTextResult> {
  const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
  const text = isPdf ? await extractPdfText(file) : await file.text();
  if (!text.trim()) {
    return { ok: false, code: 'no_text_layer', message: 'This file has no readable text.' };
  }
  return { ok: true, text };
}

export interface TruncationResult {
  text: string;
  droppedChars: number;
  truncated: boolean;
}

/**
 * Cuts file text to fit a context window (estimated at 4 chars per token).
 * A null model window falls back to the smallest listed free model's window,
 * then to a conservative default. The cut is marked in the returned text.
 */
export function truncateToContext(
  text: string,
  contextWindow: number | null,
  smallestWindow: number | null,
): TruncationResult {
  const effective = contextWindow ?? smallestWindow ?? DEFAULT_CONTEXT_WINDOW;
  const maxChars = effective * CHARS_PER_TOKEN;
  if (text.length <= maxChars) {
    return { text, droppedChars: 0, truncated: false };
  }
  const droppedChars = text.length - maxChars;
  const kept = text.slice(0, maxChars);
  return {
    text: `${kept}\n[... ${droppedChars} characters omitted ...]`,
    droppedChars,
    truncated: true,
  };
}
