import { describe, expect, it } from 'vitest';
import { RedisCacheyStore } from '../storage/cachey.redis';

function makeStore(count: number) {
  const ids = Array.from({ length: count }, (_, i) => `log-${i}`); // newest first
  const hmgetSizes: number[] = [];
  const fakeRedis = {
    zcard: async () => ids.length,
    zrevrange: async (_key: string, start: number, stop: number) =>
      ids.slice(start, stop === -1 ? undefined : stop + 1),
    hmget: async (_key: string, ...fields: string[]) => {
      hmgetSizes.push(fields.length);
      return fields.map((id) =>
        JSON.stringify({
          id,
          agentId: Number(id.slice(4)) % 2 === 0 ? 'even' : 'odd',
          agentName: 'a',
          providerId: 'groq',
          modelId: 'm',
          statusCode: 200,
          prompt: [],
          output: '',
        }),
      );
    },
  };
  const store = Object.create(RedisCacheyStore.prototype) as RedisCacheyStore;
  (store as unknown as { redis: unknown }).redis = fakeRedis;
  return { store, hmgetSizes };
}

describe('queryAuditLogs memory bounds', () => {
  it('reads only the requested page when no filter is set', async () => {
    const { store, hmgetSizes } = makeStore(992);
    const page = await store.queryAuditLogs({ page: 2, pageSize: 20 });
    expect(page.total).toBe(992);
    expect(page.items.map((i) => i.id)).toEqual(
      Array.from({ length: 20 }, (_, i) => `log-${20 + i}`),
    );
    expect(hmgetSizes.reduce((a, b) => a + b, 0)).toBe(20);
  });

  it('scans filtered logs in small batches and still reports the total', async () => {
    const { store, hmgetSizes } = makeStore(100);
    const page = await store.queryAuditLogs({ agentId: 'odd', page: 2, pageSize: 10 });
    expect(page.total).toBe(50);
    expect(page.items[0].id).toBe('log-21');
    expect(page.items).toHaveLength(10);
    expect(Math.max(...hmgetSizes)).toBeLessThanOrEqual(10);
  });

  it('returns an empty page past the end', async () => {
    const { store } = makeStore(5);
    const page = await store.queryAuditLogs({ page: 9, pageSize: 20 });
    expect(page).toMatchObject({ items: [], total: 5, page: 9 });
  });
});
