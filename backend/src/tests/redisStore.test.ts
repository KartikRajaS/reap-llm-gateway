import fs from 'fs';
import path from 'path';
import type Redis from 'ioredis';
import { beforeEach, describe, expect, it } from 'vitest';
import { getNextDailyResetEpochMs } from '../core/quota.service';
import {
  ACQUIRE_PROBE_LUA,
  CONCURRENCY_RELEASE_LUA,
  CONCURRENCY_SEMAPHORE_LUA,
  REFUND_QUOTA_LUA,
  RedisCacheyStore,
  RESERVE_QUOTA_LUA,
} from '../storage/cachey.redis';

/**
 * Deterministic in-process Redis Lua + SCAN runtime so REFUND_QUOTA_LUA, ACQUIRE_PROBE_LUA,
 * CONCURRENCY_SEMAPHORE_LUA, RESERVE_QUOTA_LUA, and SCAN semantics are executed cleanly offline.
 */
class MiniRedisLuaRuntime {
  private kv = new Map<string, { val: string; expAt: number | null }>();
  private hashes = new Map<string, { map: Map<string, string>; expAt: number | null }>();
  public readonly commandsExecuted: string[] = [];

  private pruneIfExpired(key: string) {
    const kEntry = this.kv.get(key);
    if (kEntry && kEntry.expAt !== null && kEntry.expAt <= Date.now()) {
      this.kv.delete(key);
    }
    const hEntry = this.hashes.get(key);
    if (hEntry && hEntry.expAt !== null && hEntry.expAt <= Date.now()) {
      this.hashes.delete(key);
    }
  }

  private call(cmd: string, ...args: unknown[]): unknown {
    const upper = cmd.toUpperCase();
    this.commandsExecuted.push(upper);
    const key = String(args[0] ?? '');
    this.pruneIfExpired(key);

    if (upper === 'GET') {
      return this.kv.get(key)?.val ?? null;
    }
    if (upper === 'SET') {
      const value = String(args[1] ?? '');
      const opts = args.slice(2).map((o) => String(o).toUpperCase());
      const existing = this.kv.get(key);
      if (opts.includes('NX') && existing) return null;
      let expAt: number | null = null;
      if (opts.includes('KEEPTTL') && existing) {
        expAt = existing.expAt;
      } else {
        const exIdx = opts.indexOf('EX');
        if (exIdx !== -1 && args[2 + exIdx + 1] !== undefined) {
          expAt = Date.now() + Number(args[2 + exIdx + 1]) * 1000;
        }
      }
      this.kv.set(key, { val: value, expAt });
      return 'OK';
    }
    if (upper === 'DEL') {
      let deleted = 0;
      for (const k of args.map(String)) {
        if (this.kv.delete(k)) deleted += 1;
        if (this.hashes.delete(k)) deleted += 1;
      }
      return deleted;
    }
    if (upper === 'TTL') {
      const entry = this.kv.get(key) || this.hashes.get(key);
      if (!entry) return -2;
      if (entry.expAt === null) return -1;
      return Math.max(0, Math.ceil((entry.expAt - Date.now()) / 1000));
    }
    if (upper === 'EXPIRE') {
      const sec = Number(args[1]);
      const kEntry = this.kv.get(key);
      if (kEntry) {
        kEntry.expAt = Date.now() + sec * 1000;
        return 1;
      }
      const hEntry = this.hashes.get(key);
      if (hEntry) {
        hEntry.expAt = Date.now() + sec * 1000;
        return 1;
      }
      return 0;
    }
    if (upper === 'INCR') return this.call('INCRBY', key, 1);
    if (upper === 'DECR') return this.call('INCRBY', key, -1);
    if (upper === 'INCRBY') {
      const existing = this.kv.get(key);
      const next = (existing ? Number(existing.val) : 0) + Number(args[1]);
      this.kv.set(key, { val: String(next), expAt: existing?.expAt ?? null });
      return next;
    }
    if (upper === 'HGET') {
      return this.hashes.get(key)?.map.get(String(args[1])) ?? null;
    }
    if (upper === 'HINCRBY') {
      let h = this.hashes.get(key);
      if (!h) {
        h = { map: new Map(), expAt: null };
        this.hashes.set(key, h);
      }
      const field = String(args[1]);
      const next = Number(h.map.get(field) || '0') + Number(args[2]);
      h.map.set(field, String(next));
      return next;
    }
    throw new Error(`Unsupported redis.call command in test runtime: ${cmd}`);
  }

  private globToRegex(pattern: string): RegExp {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`);
  }

  async ping(): Promise<string> {
    return 'PONG';
  }
  async get(k: string): Promise<string | null> {
    return this.call('GET', k) as string | null;
  }
  async set(k: string, v: string, ...args: unknown[]): Promise<unknown> {
    return this.call('SET', k, v, ...args);
  }
  async del(...keys: string[]): Promise<number> {
    return this.call('DEL', ...keys) as number;
  }
  async ttl(k: string): Promise<number> {
    return this.call('TTL', k) as number;
  }
  async mget(...keys: string[]): Promise<Array<string | null>> {
    return keys.map((k) => this.call('GET', k) as string | null);
  }
  async scan(cursor: string, _matchKw: string, pattern: string, _countKw: string, count = 200) {
    this.commandsExecuted.push('SCAN');
    const regex = this.globToRegex(pattern);
    for (const k of Array.from(this.kv.keys())) this.pruneIfExpired(k);
    const all = Array.from(this.kv.keys()).filter((k) => regex.test(k)).sort();
    const start = Number(cursor) || 0;
    const batch = all.slice(start, start + Number(count || 200));
    const nextCursor = start + batch.length < all.length ? String(start + batch.length) : '0';
    return [nextCursor, batch] as [string, string[]];
  }
  async keys(): Promise<string[]> {
    throw new Error('KEYS is strictly prohibited by Constitution Principle III');
  }
  multi() {
    const ops: Array<() => unknown> = [];
    const chain = {
      set: (k: string, v: string) => {
        ops.push(() => this.call('SET', k, v));
        return chain;
      },
      incrby: (k: string, delta: number) => {
        ops.push(() => this.call('INCRBY', k, delta));
        return chain;
      },
      expire: (k: string, sec: number) => {
        ops.push(() => this.call('EXPIRE', k, sec));
        return chain;
      },
      exec: async () => ops.map((fn) => [null, fn()]),
    };
    return chain;
  }

  /** Minimal faithful evaluator for our Redis Lua scripts */
  async eval(script: string, numKeys: number, ...rest: string[]): Promise<unknown> {
    const KEYS = rest.slice(0, numKeys);
    const ARGV = rest.slice(numKeys);
    return this.runLua(script, KEYS, ARGV);
  }

  private runLua(script: string, KEYS: string[], ARGV: string[]): unknown {
    const lines = script
      .split('\n')
      .map((l) => l.replace(/--.*$/, '').trim())
      .filter(Boolean);

    type Scope = Record<string, unknown>;
    const rootScope: Scope = {
      KEYS: [undefined, ...KEYS],
      ARGV: [undefined, ...ARGV],
      tonumber: (v: unknown) => {
        if (v === null || v === undefined || v === false) return NaN;
        const n = Number(v);
        return Number.isNaN(n) ? NaN : n;
      },
      cjson: {
        encode: (v: unknown) => JSON.stringify(v),
        decode: (v: string) => JSON.parse(v),
      },
      math: {
        max: (...xs: number[]) => Math.max(...xs),
      },
      redis: {
        call: (cmd: string, ...args: unknown[]) => this.call(cmd, ...args),
      },
    };
    rootScope.__scope = rootScope;

    const lookup = (scope: Scope, name: string): unknown => {
      if (name === '__scope') return scope;
      if (name in scope) return scope[name];
      if (name in rootScope) return rootScope[name];
      return undefined;
    };

    const evalExpr = (rawExpr: string, scope: Scope): unknown => {
      const expr = rawExpr.trim();
      if (expr.startsWith('{') && expr.endsWith('}')) {
        return splitTopLevel(expr.slice(1, -1), ',').map((p) => evalExpr(p, scope));
      }
      const jsExpr = expr
        .replace(/'([^']*)'/g, (_, s: string) => JSON.stringify(s))
        .replace(/\band\b/g, '&&')
        .replace(/\bor\b/g, '||')
        .replace(/\bnot\s+/g, '!')
        .replace(/~=/g, '!==')
        .replace(/([^=!<>])=([^=])/g, '$1===$2');

      // Use Function evaluator with scope proxy resolving locals dynamically
      const fn = new Function(
        '__scope',
        '__lookup',
        `with (__scope) { return (${jsExpr}); }`,
      );
      const proxy = new Proxy(scope, {
        has: () => true,
        get: (target, prop) => {
          if (prop === Symbol.unscopables) return undefined;
          const k = String(prop);
          return lookup(target, k);
        },
      });
      return fn(proxy, lookup);
    };

    function splitTopLevel(str: string, sep: string): string[] {
      const parts: string[] = [];
      let depth = 0;
      let inStr = false;
      let cur = '';
      for (let i = 0; i < str.length; i++) {
        const ch = str[i];
        if (ch === "'" && str[i - 1] !== '\\') inStr = !inStr;
        if (!inStr) {
          if (ch === '(' || ch === '{' || ch === '[') depth += 1;
          if (ch === ')' || ch === '}' || ch === ']') depth -= 1;
          if (depth === 0 && ch === sep) {
            parts.push(cur.trim());
            cur = '';
            continue;
          }
        }
        cur += ch;
      }
      if (cur.trim()) parts.push(cur.trim());
      return parts;
    }

    interface ReturnSignal {
      __return: true;
      value: unknown;
    }

    const execBlock = (idx: number, scope: Scope, stopWords: string[]): [number, ReturnSignal | null, string] => {
      while (idx < lines.length) {
        const line = lines[idx];
        if (stopWords.some((sw) => line === sw || line.startsWith(`${sw} `))) {
          return [idx, null, line];
        }
        if (line.startsWith('local function ')) {
          const m = line.match(/^local function\s+(\w+)\(([^)]*)\)$/)!;
          const fnName = m[1];
          const params = splitTopLevel(m[2], ',');
          // Collect body until matching 'end'
          let depth = 1;
          let j = idx + 1;
          while (j < lines.length && depth > 0) {
            if ((/^if\b/.test(lines[j]) && !/\bend$/.test(lines[j])) || /^local function\b/.test(lines[j])) depth += 1;
            if (lines[j] === 'end') depth -= 1;
            j += 1;
          }
          const fnStart = idx + 1;
          const bodyEnd = j - 1;
          scope[fnName] = (...callArgs: unknown[]) => {
            const fnScope: Scope = { ...scope };
            params.forEach((p, pi) => {
              fnScope[p] = callArgs[pi];
            });
            const [, ret] = execRange(fnStart, bodyEnd, fnScope);
            return ret ? ret.value : undefined;
          };
          idx = j;
          continue;
        }
        if (line.startsWith('return ')) {
          return [idx + 1, { __return: true, value: evalExpr(line.slice(7), scope) }, ''];
        }
        // Single-line if ... then ... end
        const inlineIf = line.match(/^if\s+(.+?)\s+then\s+(?!$)(.+)\s+end$/);
        if (inlineIf) {
          if (evalExpr(inlineIf[1], scope)) {
            const inner = inlineIf[2].trim();
            if (inner.startsWith('return ')) {
              return [idx + 1, { __return: true, value: evalExpr(inner.slice(7), scope) }, ''];
            }
            const eqIdx = inner.indexOf('=');
            if (eqIdx !== -1) {
              const lhs = inner.slice(0, eqIdx).trim();
              const rhs = inner.slice(eqIdx + 1).trim();
              if (lhs.includes('.')) {
                const [obj, prop] = lhs.split('.');
                (lookup(scope, obj) as Record<string, unknown>)[prop] = evalExpr(rhs, scope);
              } else {
                scope[lhs] = evalExpr(rhs, scope);
              }
            } else {
              evalExpr(inner, scope);
            }
          }
          idx += 1;
          continue;
        }
        if (line.startsWith('if ') && line.endsWith(' then')) {
          const cond = line.slice(3, -5).trim();
          const thenTrue = Boolean(evalExpr(cond, scope));
          const childScope = { ...scope };
          if (thenTrue) {
            const [nextIdx, ret, stopLine] = execBlock(idx + 1, childScope, ['else', 'end']);
            Object.assign(scope, childScope);
            if (ret) return [nextIdx, ret, ''];
            if (stopLine === 'else') {
              idx = skipToMatchingEnd(nextIdx + 1);
            } else {
              idx = nextIdx + 1;
            }
          } else {
            const elseOrEnd = skipToElseOrEnd(idx + 1);
            if (lines[elseOrEnd] === 'else') {
              const [nextIdx, ret] = execBlock(elseOrEnd + 1, childScope, ['end']);
              Object.assign(scope, childScope);
              if (ret) return [nextIdx, ret, ''];
              idx = nextIdx + 1;
            } else {
              idx = elseOrEnd + 1;
            }
          }
          continue;
        }
        if (line.startsWith('local ')) {
          const restLine = line.slice(6);
          const eq = restLine.indexOf('=');
          const varName = restLine.slice(0, eq).trim();
          const expr = restLine.slice(eq + 1).trim();
          scope[varName] = evalExpr(expr, scope);
          idx += 1;
          continue;
        }
        const assignEq = findSingleAssignEq(line);
        if (assignEq !== -1) {
          const lhs = line.slice(0, assignEq).trim();
          const rhs = line.slice(assignEq + 1).trim();
          const val = evalExpr(rhs, scope);
          if (lhs.includes('.')) {
            const [obj, prop] = lhs.split('.');
            (lookup(scope, obj) as Record<string, unknown>)[prop] = val;
          } else {
            scope[lhs] = val;
          }
          idx += 1;
          continue;
        }
        evalExpr(line, scope);
        idx += 1;
      }
      return [idx, null, ''];
    };

    const execRange = (start: number, end: number, scope: Scope): [number, ReturnSignal | null] => {
      const savedLines = lines.slice();
      lines.splice(end);
      const [nextIdx, ret] = execBlock(start, scope, []);
      lines.length = 0;
      lines.push(...savedLines);
      return [nextIdx, ret];
    };

    const skipToElseOrEnd = (i: number): number => {
      let depth = 0;
      while (i < lines.length) {
        const l = lines[i];
        if (/^if\b/.test(l) && l.endsWith(' then')) depth += 1;
        else if (depth === 0 && (l === 'else' || l === 'end')) return i;
        else if (l === 'end') depth -= 1;
        i += 1;
      }
      return i;
    };

    const skipToMatchingEnd = (i: number): number => {
      let depth = 1;
      while (i < lines.length && depth > 0) {
        const l = lines[i];
        if (/^if\b/.test(l) && l.endsWith(' then')) depth += 1;
        else if (l === 'end') depth -= 1;
        i += 1;
      }
      return i;
    };

    const findSingleAssignEq = (line: string): number => {
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '=' && line[i - 1] !== '=' && line[i - 1] !== '~' && line[i - 1] !== '<' && line[i - 1] !== '>' && line[i + 1] !== '=') {
          return i;
        }
      }
      return -1;
    };

    const [, result] = execBlock(0, rootScope, []);
    return result?.value;
  }
}

describe('RedisCacheyStore - Lua Scripts, Circuit TTL Floor & Zero KEYS SCAN Parity (US2 / CON1)', () => {
  let runtime: MiniRedisLuaRuntime;
  let store: RedisCacheyStore;

  beforeEach(() => {
    runtime = new MiniRedisLuaRuntime();
    store = new RedisCacheyStore(runtime as unknown as Redis);
  });

  it('executes RESERVE_QUOTA_LUA and REFUND_QUOTA_LUA cleanly without leaking negative values or quota', async () => {
    expect(RESERVE_QUOTA_LUA).toContain('INCR');
    expect(REFUND_QUOTA_LUA).toContain('decrFloorZero');

    const resetMs = getNextDailyResetEpochMs('UTC');
    const reserved = await store.reserveRequestQuota({
      scopeKey: 'groq:k1:openai/gpt-oss-120b',
      rpmLimit: 2,
      rpdLimit: 5,
      tpmLimit: 1000,
      tpdLimit: 5000,
      estimatedTokens: 250,
      rpdResetAtEpochMs: resetMs,
      tpdResetAtEpochMs: resetMs,
    });
    expect(reserved.allowed).toBe(true);
    expect(reserved.counters.rpmUsed).toBe(1);
    expect(reserved.counters.rpdUsed).toBe(1);
    expect(reserved.counters.tpmUsed).toBe(250);

    await store.refundRequestQuota({
      scopeKey: 'groq:k1:openai/gpt-oss-120b',
      estimatedTokens: 250,
      rpdResetAtEpochMs: resetMs,
      tpdResetAtEpochMs: resetMs,
    });
    // Refunding twice floors cleanly at 0 rather than going negative
    await store.refundRequestQuota({
      scopeKey: 'groq:k1:openai/gpt-oss-120b',
      estimatedTokens: 250,
      rpdResetAtEpochMs: resetMs,
      tpdResetAtEpochMs: resetMs,
    });

    const after = await store.getQuotaCounters('groq:k1:openai/gpt-oss-120b', resetMs, resetMs);
    expect(after.rpmUsed).toBe(0);
    expect(after.rpdUsed).toBe(0);
    expect(after.tpmUsed).toBe(0);
    expect(after.tpdUsed).toBe(0);
  });

  it('executes ACQUIRE_PROBE_LUA with 86400s TTL floor and single-winner probe lease', async () => {
    expect(ACQUIRE_PROBE_LUA).toContain('HALF_OPEN');
    const expiredAt = Date.now() - 1000;
    await store.saveRouteHealth({
      key: 'model:groq:gpt-oss',
      state: 'OPEN',
      leaseGeneration: 2,
      consecutiveFailures: 1,
      ewmaLatencyMs: 200,
      ewmaTtftMs: 100,
      successes: 5,
      failures: 1,
      expiresAtEpochMs: expiredAt,
      halfOpenLeaseExpiresAt: null,
    });

    // Ensure Redis key received >= 86400s TTL on initial save (I5)
    const ttl = await runtime.ttl('cachey:circuit:model:groq:gpt-oss');
    expect(ttl).toBeGreaterThanOrEqual(86395);

    const results = await Promise.all(
      Array.from({ length: 6 }, () => store.acquireHalfOpenProbe('model:groq:gpt-oss')),
    );
    expect(results.filter((r) => r.permit === 'PROBE')).toHaveLength(1);
    expect(results.filter((r) => r.permit === 'BLOCKED')).toHaveLength(5);
    expect(results.find((r) => r.permit === 'PROBE')?.leaseGeneration).toBe(3);

    const afterTtl = await runtime.ttl('cachey:circuit:model:groq:gpt-oss');
    expect(afterTtl).toBeGreaterThanOrEqual(86395);
  });

  it('executes CONCURRENCY_SEMAPHORE_LUA and uses SCAN (never KEYS)', async () => {
    expect(CONCURRENCY_SEMAPHORE_LUA).toContain('INCR');
    expect(CONCURRENCY_RELEASE_LUA).toContain('DECR');

    const s1 = await store.acquireConcurrencySlot('k1', 2);
    const s2 = await store.acquireConcurrencySlot('k1', 2);
    const s3 = await store.acquireConcurrencySlot('k1', 2);
    expect(s1.acquired).toBe(true);
    expect(s2.acquired).toBe(true);
    expect(s3.acquired).toBe(false);
    expect(await store.getKeyInFlightCount('k1')).toBe(2);

    await store.releaseConcurrencySlot('k1');
    expect(await store.getKeyInFlightCount('k1')).toBe(1);
    await store.releaseConcurrencySlot('k1');
    expect(await store.getKeyInFlightCount('k1')).toBe(0);

    // Check cursor SCAN works across saveRouteHealth + resetDailyQuotasForPrefix with zero KEYS calls
    await store.saveRouteHealth({
      key: 'model:groq:test-scan',
      state: 'CLOSED',
      leaseGeneration: 0,
      consecutiveFailures: 0,
      ewmaLatencyMs: 100,
      ewmaTtftMs: 50,
      successes: 1,
      failures: 0,
      expiresAtEpochMs: Date.now() + 86400000,
      halfOpenLeaseExpiresAt: null,
    });
    const healthList = await store.getAllRouteHealth();
    expect(healthList.some((h) => h.key === 'model:groq:test-scan')).toBe(true);
    expect(runtime.commandsExecuted).toContain('SCAN');
    expect(runtime.commandsExecuted).not.toContain('KEYS');

    const redisSrc = fs.readFileSync(
      path.resolve(__dirname, '../storage/cachey.redis.ts'),
      'utf8',
    );
    expect(redisSrc).not.toMatch(/\.keys\s*\(/);
  });
});
