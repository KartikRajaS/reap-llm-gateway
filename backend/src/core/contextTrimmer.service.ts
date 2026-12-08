import { ContextSavings, GatewaySettings } from '../config/freeTierCatalog';
import { OpenAIMessage } from '../providers/provider.interface';

const ANSI_ESCAPE_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]/g;
const ERROR_LINE_RE =
  /(error:|exception:|traceback|typeerror:|referenceerror:|syntaxerror:|fatal:|failed|\bat\s+.+:\d+:\d+)/i;

export interface TrimResult {
  messages: OpenAIMessage[];
  trimmedMessages: number;
  bytesSaved: number;
  estimatedTokensSaved: number;
}

function collapseProgressCarriageReturns(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) return line;
      const parts = line.split('\r').filter(Boolean);
      return parts.length > 0 ? parts[parts.length - 1] : '';
    })
    .join('\n');
}

function collapseConsecutiveDuplicates(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let prev = '';
  let repeatCount = 0;

  for (const line of lines) {
    if (line === prev && line.trim().length > 0) {
      repeatCount += 1;
      continue;
    }
    if (repeatCount > 0) {
      out.push(`... [repeated ${repeatCount}x omitted] ...`);
      repeatCount = 0;
    }
    out.push(line);
    prev = line;
  }
  if (repeatCount > 0) {
    out.push(`... [repeated ${repeatCount}x omitted] ...`);
  }
  return out.join('\n');
}

function compactLargeTextPreservingErrors(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const lines = text.split('\n');
  const preservedErrorIndices = new Set<number>();
  lines.forEach((l, idx) => {
    if (ERROR_LINE_RE.test(l)) {
      for (let k = Math.max(0, idx - 1); k <= Math.min(lines.length - 1, idx + 3); k++) {
        preservedErrorIndices.add(k);
      }
    }
  });

  const headBudget = Math.floor(maxBytes * 0.35);
  const tailBudget = Math.floor(maxBytes * 0.45);
  const headLines: string[] = [];
  const tailLines: string[] = [];
  const errorTraceLines: string[] = [];

  let usedHead = 0;
  let headStop = 0;
  for (let i = 0; i < lines.length; i++) {
    const b = Buffer.byteLength(lines[i] + '\n', 'utf8');
    if (usedHead + b > headBudget) break;
    headLines.push(lines[i]);
    usedHead += b;
    headStop = i + 1;
  }

  let usedTail = 0;
  let tailStart = lines.length;
  for (let i = lines.length - 1; i >= headStop; i--) {
    const b = Buffer.byteLength(lines[i] + '\n', 'utf8');
    if (usedTail + b > tailBudget) break;
    tailLines.unshift(lines[i]);
    usedTail += b;
    tailStart = i;
  }

  for (let i = headStop; i < tailStart; i++) {
    if (preservedErrorIndices.has(i)) {
      errorTraceLines.push(lines[i]);
    }
  }

  const omittedLines = Math.max(0, tailStart - headStop - errorTraceLines.length);
  const sections: string[] = [];
  if (headLines.length > 0) sections.push(headLines.join('\n'));
  if (omittedLines > 0) {
    sections.push(`\n... [${omittedLines} lines compacted by REAP Context Saver] ...`);
  }
  if (errorTraceLines.length > 0) {
    sections.push(errorTraceLines.join('\n'));
  }
  if (tailLines.length > 0) sections.push(tailLines.join('\n'));

  return sections.join('\n');
}

/**
 * Fail-open opt-in tool-output trimmer stripping ANSI codes, progress redraws,
 * consecutive duplicates, and compacting oversized tool payloads while preserving error traces verbatim.
 */
export class ContextTrimmerService {
  trimMessages(
    messages: OpenAIMessage[],
    config?: Partial<GatewaySettings['contextSaver']>,
  ): TrimResult {
    try {
      if (!config?.enabled || !Array.isArray(messages)) {
        return { messages, trimmedMessages: 0, bytesSaved: 0, estimatedTokensSaved: 0 };
      }

      const maxBytes = config.maxToolMessageBytes ?? 16384;
      const stripAnsi = config.stripAnsi ?? true;
      const collapseRepeats = config.collapseRepeats ?? true;

      let trimmedMessages = 0;
      let bytesSaved = 0;

      const nextMessages = messages.map((msg) => {
        if (msg.role !== 'tool' || typeof msg.content !== 'string') {
          return msg;
        }
        const beforeBytes = Buffer.byteLength(msg.content, 'utf8');
        let text = msg.content;
        if (stripAnsi) text = text.replace(ANSI_ESCAPE_RE, '');
        text = collapseProgressCarriageReturns(text);
        if (collapseRepeats) text = collapseConsecutiveDuplicates(text);
        if (Buffer.byteLength(text, 'utf8') > maxBytes) {
          text = compactLargeTextPreservingErrors(text, maxBytes);
        }

        const afterBytes = Buffer.byteLength(text, 'utf8');
        if (afterBytes < beforeBytes) {
          trimmedMessages += 1;
          bytesSaved += beforeBytes - afterBytes;
          return { ...msg, content: text };
        }
        return msg;
      });

      return {
        messages: nextMessages,
        trimmedMessages,
        bytesSaved,
        estimatedTokensSaved: Math.floor(bytesSaved / 4),
      };
    } catch {
      // Strictly fail-open: never fail a request due to trimming edge case
      return { messages, trimmedMessages: 0, bytesSaved: 0, estimatedTokensSaved: 0 };
    }
  }

  toContextSavings(res: TrimResult): ContextSavings | null {
    if (res.bytesSaved <= 0) return null;
    return {
      trimmedMessages: res.trimmedMessages,
      bytesSaved: res.bytesSaved,
      estimatedTokensSaved: res.estimatedTokensSaved,
    };
  }
}
