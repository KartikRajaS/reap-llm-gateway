import { describe, expect, it } from 'vitest';
import { toModelOptions, type ModelRow } from './models';

const rows: ModelRow[] = [
  { id: 'auto', owned_by: 'reap-gateway' },
  { id: 'chain:fast', owned_by: 'reap-gateway' },
  {
    id: 'gemini-2.5-flash',
    owned_by: 'google_gemini',
    capabilities: { vision: true },
    trains_on_prompts: true,
    free_verified: true,
    context_window: 1_000_000,
  },
  {
    id: 'llama-text',
    owned_by: 'groq',
    capabilities: {},
    trains_on_prompts: false,
    free_verified: true,
    context_window: null,
  },
  { id: 'paid-model', owned_by: 'openrouter', free_verified: false },
];

describe('toModelOptions', () => {
  it('keeps only free-verified rows and prepends the automatic option', () => {
    const options = toModelOptions(rows);
    expect(options.map((o) => o.id)).toEqual(['auto', 'gemini-2.5-flash', 'llama-text']);
  });

  it('maps vision, training posture and context window', () => {
    const [, gemini, llama] = toModelOptions(rows);
    expect(gemini).toMatchObject({ vision: true, trainsOnPrompts: true, contextWindow: 1_000_000, provider: 'google_gemini' });
    expect(llama).toMatchObject({ vision: false, trainsOnPrompts: false, contextWindow: null });
  });

  it('marks the automatic option vision-capable only when a listed model is', () => {
    expect(toModelOptions(rows)[0].vision).toBe(true);
    expect(toModelOptions(rows.filter((r) => r.id !== 'gemini-2.5-flash'))[0].vision).toBe(false);
  });

  it('returns an empty list when no free-verified model exists', () => {
    expect(toModelOptions([{ id: 'paid-model', free_verified: false }])).toEqual([]);
  });

  it('treats a missing training flag as unknown', () => {
    const options = toModelOptions([{ id: 'x', owned_by: 'p', free_verified: true }]);
    expect(options[1].trainsOnPrompts).toBe('unknown');
  });
});
