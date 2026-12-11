import type { ModelOption, TrainsOnPrompts } from '../../types/chat';

/** One row of GET /v1/models, with the fields the Chat screen reads (contracts C3). */
export interface ModelRow {
  id: string;
  owned_by?: string;
  capabilities?: { vision?: boolean } | null;
  trains_on_prompts?: TrainsOnPrompts | null;
  free_verified?: boolean;
  context_window?: number | null;
}

export const AUTO_MODEL_ID = 'auto';

/**
 * Builds the selector list: only free-verified catalog rows, preceded by an automatic option.
 * Virtual profile rows carry no `free_verified` field and are dropped.
 */
export function toModelOptions(rows: ModelRow[]): ModelOption[] {
  const options: ModelOption[] = rows
    .filter((r) => r.free_verified === true)
    .map((r) => ({
      id: r.id,
      provider: r.owned_by ?? 'unknown',
      vision: r.capabilities?.vision === true,
      trainsOnPrompts: r.trains_on_prompts ?? 'unknown',
      freeVerified: true,
      contextWindow: typeof r.context_window === 'number' ? r.context_window : null,
    }));
  if (options.length === 0) return [];
  const auto: ModelOption = {
    id: AUTO_MODEL_ID,
    provider: 'reap-gateway',
    vision: options.some((o) => o.vision),
    trainsOnPrompts: options.some((o) => o.trainsOnPrompts === true) ? true : 'unknown',
    freeVerified: true,
    contextWindow: null,
  };
  return [auto, ...options];
}
