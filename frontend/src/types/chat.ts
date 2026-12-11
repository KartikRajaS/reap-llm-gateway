/**
 * Chat console data model (specs/004-chat-console/data-model.md).
 * All of these live in the browser only; the gateway stores none of them.
 */

export interface Conversation {
  id: string;
  /** 1–80 characters. Defaults to the first 40 characters of the first user message. */
  title: string;
  createdAt: number;
  updatedAt: number;
  /** Selected model, or null for automatic routing. */
  modelId: string | null;
}

export type MessageRole = 'user' | 'assistant';
export type MessageStatus = 'complete' | 'streaming' | 'incomplete' | 'failed';

export interface AnsweredBy {
  provider: string;
  model: string;
  hops: number;
}

export interface Message {
  id: string;
  conversationId: string;
  role: MessageRole;
  /** May be empty only when an attachment is present. */
  text: string;
  /** 0–4 images or files. */
  attachmentIds: string[];
  /** Assistant messages only; from the X-REAP-* response headers. */
  answeredBy: AnsweredBy | null;
  status: MessageStatus;
  /** Gateway or console error code when status is 'failed' or 'incomplete'. */
  errorCode: string | null;
  /** User-readable text that goes with errorCode (the gateway's message, unchanged). */
  errorMessage: string | null;
  createdAt: number;
}

export type AttachmentKind = 'image' | 'file';

export interface Attachment {
  id: string;
  conversationId: string;
  kind: AttachmentKind;
  /** Original file name, at most 120 characters. */
  name: string;
  mimeType: string;
  /** Size of the file the user picked. At most 10,485,760 (10 MB). */
  sourceBytes: number;
  /** Downscaled image data. Null for files. */
  blob: Blob | null;
  /** Text for files only. Null for images. */
  extractedText: string | null;
  /** Starts the 10-day clock. */
  createdAt: number;
  /** Browser session that created it. */
  sessionId: string;
}

export type TrainsOnPrompts = boolean | 'unknown';

/** A free-tier model shown in the selector, built from GET /v1/models. */
export interface ModelOption {
  id: string;
  provider: string;
  vision: boolean;
  trainsOnPrompts: TrainsOnPrompts;
  freeVerified: boolean;
  contextWindow: number | null;
}

export type StorageState = 'ok' | 'full' | 'unavailable';

/** Console-side error codes (contracts C4). */
export type ChatErrorCode =
  | 'attachment_rejected'
  | 'payload_too_large'
  | 'no_text_layer'
  | 'no_vision_model'
  | 'storage_unavailable'
  | 'unauthorized';
