import { OpenAIMessage } from '../providers/provider.interface';

export interface CanonicalChatRequest {
  model: string;
  messages: OpenAIMessage[];
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  stream?: boolean;
  tools?: unknown[];
  tool_choice?: unknown;
  reasoning_effort?: 'low' | 'medium' | 'high';
  stop?: string | string[];
  [key: string]: unknown;
}

export type CanonicalStreamEvent =
  | { type: 'reasoning_delta'; text: string }
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call_delta'; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { type: 'usage'; inputTokens: number; outputTokens: number; totalTokens: number }
  | { type: 'done'; finishReason: string }
  | { type: 'error'; message: string };

export interface CanonicalEmbeddingRequest {
  model: string;
  input: string | string[];
  encoding_format?: 'float' | 'base64';
  dimensions?: number;
}
