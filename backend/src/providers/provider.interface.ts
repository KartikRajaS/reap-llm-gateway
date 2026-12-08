import { ProviderConfig } from '../config/freeTierCatalog';

export interface OpenAIMessage {
  role: 'system' | 'developer' | 'user' | 'assistant' | 'tool';
  content: string | Array<{ type: string; text?: string; [key: string]: unknown }> | null;
  name?: string;
  tool_calls?: unknown[];
  tool_call_id?: string;
}

export interface ChatCompletionRequest {
  model: string;
  messages: OpenAIMessage[];
  temperature?: number;
  top_p?: number;
  max_tokens?: number;
  stream?: boolean;
  stream_options?: { include_usage?: boolean };
  tools?: unknown[];
  tool_choice?: unknown;
  reasoning_effort?: 'low' | 'medium' | 'high';
  stop?: string | string[];
  presence_penalty?: number;
  frequency_penalty?: number;
  provider?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface EmbeddingsRequest {
  model: string;
  input: string | string[];
  encoding_format?: 'float' | 'base64';
  dimensions?: number;
}

export interface RateLimitHeaders {
  rpmLimit?: number | null;
  rpmRemaining?: number | null;
  rpmResetSeconds?: number | null;
  tpmLimit?: number | null;
  tpmRemaining?: number | null;
  tpmResetSeconds?: number | null;
  rpdLimit?: number | null;
  rpdRemaining?: number | null;
  rpdResetSeconds?: number | null;
  retryAfterSeconds?: number | null;
}

export interface DiscoveredModel {
  id: string;
  displayName?: string;
  contextWindow?: number;
  pricing?: {
    prompt?: string | number;
    completion?: string | number;
  };
  raw?: unknown;
}

export interface ValidationResult {
  valid: boolean;
  statusCode?: number;
  error?: string;
}

export interface ProviderCallSuccess {
  ok: true;
  statusCode: number;
  rateLimits: RateLimitHeaders;
  isStream: boolean;
  latencyMs?: number;
  ttftMs?: number;
  data?: Record<string, unknown>;
  stream?: ReadableStream<Uint8Array>;
}

export interface ProviderCallFailure {
  ok: false;
  statusCode: number;
  error: string;
  rateLimits: RateLimitHeaders;
  isNetworkOrTimeout?: boolean;
  isEmbeddedError?: boolean;
}

export type ProviderCallResult = ProviderCallSuccess | ProviderCallFailure;

export interface IProviderAdapter {
  validateKey(provider: ProviderConfig, apiKey: string): Promise<ValidationResult>;
  listModels(provider: ProviderConfig, apiKey: string): Promise<DiscoveredModel[]>;
  chatCompletion(params: {
    provider: ProviderConfig;
    apiKey: string;
    modelId: string;
    request: ChatCompletionRequest;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<ProviderCallResult>;
  embeddings?(params: {
    provider: ProviderConfig;
    apiKey: string;
    modelId: string;
    request: EmbeddingsRequest;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<ProviderCallResult>;
}
