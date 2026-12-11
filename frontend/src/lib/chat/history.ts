import type { Attachment, Message } from '../../types/chat';
import { encodedSize } from './attachments';
import { formatFileBlock } from './attachments';
import { buildUserContent, type ChatApiMessage } from './chatClient';

export interface BuildHistoryOptions {
  /** Encoded bytes still free for earlier images (13 MB total minus the new message and history text). */
  imageBudgetBytes: number;
  /** False when the selected model cannot see images: earlier images are left out. */
  includeImages: boolean;
  toDataUrl: (blob: Blob) => Promise<string>;
}

export interface BuildHistoryResult {
  history: ChatApiMessage[];
  /** Earlier images left out because of the budget or a text-only model. */
  droppedImages: number;
}

/**
 * Turns stored messages into gateway messages. Images attached earlier in the
 * same conversation go back as image parts (spec US2/AC4). When they do not all
 * fit the size budget, the oldest are dropped first.
 */
export async function buildApiHistory(
  messages: Message[],
  attachmentsById: Record<string, Attachment>,
  options: BuildHistoryOptions,
): Promise<BuildHistoryResult> {
  // Newest-first pass decides which images fit.
  const keep = new Set<string>();
  let dropped = 0;
  let remaining = options.imageBudgetBytes;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m.role !== 'user') continue;
    for (const id of [...m.attachmentIds].reverse()) {
      const a = attachmentsById[id];
      if (!a || a.kind !== 'image' || !a.blob) continue; // swept or not an image
      const cost = encodedSize(a.blob.size);
      if (options.includeImages && cost <= remaining) {
        keep.add(id);
        remaining -= cost;
      } else {
        dropped += 1;
      }
    }
  }

  const history: ChatApiMessage[] = [];
  for (const m of messages) {
    if (m.role === 'user') {
      const blocks = m.attachmentIds
        .map((id) => attachmentsById[id])
        .filter((a) => a?.kind === 'file' && a.extractedText)
        .map((a) => formatFileBlock(a.name, a.extractedText as string));
      const text = [m.text, ...blocks].filter(Boolean).join('\n\n');
      const urls: string[] = [];
      for (const id of m.attachmentIds) {
        const a = attachmentsById[id];
        if (a && keep.has(id) && a.blob) urls.push(await options.toDataUrl(a.blob));
      }
      if (!text && urls.length === 0) continue;
      history.push({ role: 'user', content: buildUserContent(text, urls) });
    } else if (m.text && (m.status === 'complete' || m.status === 'incomplete')) {
      history.push({ role: 'assistant', content: m.text });
    }
  }
  return { history, droppedImages: dropped };
}
