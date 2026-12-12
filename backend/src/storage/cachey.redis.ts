import Redis from 'ioredis';
import {
  AuditLogEntry,
  CatalogModelConfig,
  CircuitState,
  ConformanceEvidence,
  GatewayAlert,
  GatewaySettings,
  ProviderConfig,
  ProviderId,
  RouteHealthState,
  RoutingCombo,
  ScopedAgentKey,
  StoredApiKey,
} from '../config/freeTierCatalog';
import {
  AuditLogFilter,
  AuditLogPage,
  CachedGatewayResponse,
  DailyStats,
  ICacheyStore,
  LiveHeaderSnapshot,
  MasterCatalogSnapshot,
  QuotaCounters,
} from './cachey.interface';

const KEYS = {
  PROVIDERS: 'cachey:config:providers',
  API_KEYS: 'cachey:config:apikeys',
  MODELS: 'cachey:config:models',
  SETTINGS: 'cachey:config:settings',
  COMBOS: 'cachey:config:combos',
  AGENT_KEYS: 'cachey:config:agentkeys',
  MASTER_MODELS: 'cachey:master:models',
  MASTER_SYNCED_AT: 'cachey:master:syncedAt',
  CONFORMANCE: 'cachey:master:conformance',
  QUARANTINE_PREFIX: 'cachey:quarantine:',
  CIRCUIT_HEALTH_PREFIX: 'cachey:circuit:',
  CIRCUIT_PROBE_PREFIX: 'cachey:circuit:probe:',
  FAIL_COUNT_PREFIX: 'cachey:failcount:',
  LIVE_HEADERS_PREFIX: 'cachey:headers:',
  RR_PREFIX: 'cachey:rr:',
  INFLIGHT_PREFIX: 'cachey:inflight:key:',
  STICKY_PREFIX: 'cachey:sticky:',
  AGENT_USAGE_PREFIX: 'cachey:agent:usage:',
  RESP_CACHE_PREFIX: 'cachey:resp_cache:',
  ALERTS: 'cachey:alerts',
  LOGS_INDEX: 'cachey:logs:index',
  LOGS_DATA: 'cachey:logs:data',
  DAILY_STATS_PREFIX: 'cachey:stats:daily:',
};

/**
 * Atomic Lua script to check & reserve RPM, RPD, TPM, TPD (and optional monthly limits) in Redis.
 */
export const RESERVE_QUOTA_LUA = `
local rpmKey = KEYS[1]
local rpdKey = KEYS[2]
local tpmKey = KEYS[3]
local tpdKey = KEYS[4]
local rpmoKey = KEYS[5]
local tpmoKey = KEYS[6]

local rpmLimit = tonumber(ARGV[1])
local rpdLimit = tonumber(ARGV[2])
local tpmLimit = tonumber(ARGV[3])
local tpdLimit = tonumber(ARGV[4])
local estTokens = tonumber(ARGV[5])
local rpmTtl = tonumber(ARGV[6])
local rpdTtl = tonumber(ARGV[7])
local rpmoLimit = tonumber(ARGV[8] or '-1')
local tpmoLimit = tonumber(ARGV[9] or '-1')
local monthTtl = tonumber(ARGV[10] or '2764800')

local rpmUsed = tonumber(redis.call('GET', rpmKey) or '0')
local rpdUsed = tonumber(redis.call('GET', rpdKey) or '0')
local tpmUsed = tonumber(redis.call('GET', tpmKey) or '0')
local tpdUsed = tonumber(redis.call('GET', tpdKey) or '0')
local rpmoUsed = tonumber(redis.call('GET', rpmoKey) or '0')
local tpmoUsed = tonumber(redis.call('GET', tpmoKey) or '0')

if rpmLimit > 0 and rpmUsed + 1 > rpmLimit then
  return {0, 'RPM_LIMIT_EXCEEDED', rpmUsed, rpdUsed, tpmUsed, tpdUsed, rpmoUsed, tpmoUsed}
end
if rpdLimit > 0 and rpdUsed + 1 > rpdLimit then
  return {0, 'RPD_LIMIT_EXCEEDED', rpmUsed, rpdUsed, tpmUsed, tpdUsed, rpmoUsed, tpmoUsed}
end
if rpmoLimit > 0 and rpmoUsed + 1 > rpmoLimit then
  return {0, 'RPMO_LIMIT_EXCEEDED', rpmUsed, rpdUsed, tpmUsed, tpdUsed, rpmoUsed, tpmoUsed}
end
if tpmLimit > 0 and tpmUsed + estTokens > tpmLimit then
  return {0, 'TPM_LIMIT_EXCEEDED', rpmUsed, rpdUsed, tpmUsed, tpdUsed, rpmoUsed, tpmoUsed}
end
if tpdLimit > 0 and tpdUsed + estTokens > tpdLimit then
  return {0, 'TPD_LIMIT_EXCEEDED', rpmUsed, rpdUsed, tpmUsed, tpdUsed, rpmoUsed, tpmoUsed}
end
if tpmoLimit > 0 and tpmoUsed + estTokens > tpmoLimit then
  return {0, 'TPMO_LIMIT_EXCEEDED', rpmUsed, rpdUsed, tpmUsed, tpdUsed, rpmoUsed, tpmoUsed}
end

rpmUsed = redis.call('INCR', rpmKey)
if redis.call('TTL', rpmKey) < 0 then redis.call('EXPIRE', rpmKey, rpmTtl) end

rpdUsed = redis.call('INCR', rpdKey)
if redis.call('TTL', rpdKey) < 0 then redis.call('EXPIRE', rpdKey, rpdTtl) end

rpmoUsed = redis.call('INCR', rpmoKey)
if redis.call('TTL', rpmoKey) < 0 then redis.call('EXPIRE', rpmoKey, monthTtl) end

if estTokens > 0 then
  tpmUsed = redis.call('INCRBY', tpmKey, estTokens)
  if redis.call('TTL', tpmKey) < 0 then redis.call('EXPIRE', tpmKey, rpmTtl) end
  tpdUsed = redis.call('INCRBY', tpdKey, estTokens)
  if redis.call('TTL', tpdKey) < 0 then redis.call('EXPIRE', tpdKey, rpdTtl) end
  tpmoUsed = redis.call('INCRBY', tpmoKey, estTokens)
  if redis.call('TTL', tpmoKey) < 0 then redis.call('EXPIRE', tpmoKey, monthTtl) end
end

return {1, 'OK', rpmUsed, rpdUsed, tpmUsed, tpdUsed, rpmoUsed, tpmoUsed}
`;

/**
 * Atomic Lua rollback for pre-output failures (floored cleanly at 0).
 */
export const REFUND_QUOTA_LUA = `
local est = tonumber(ARGV[1]) or 0
local function decrFloorZero(key, amount)
  if not key or key == '' then return 0 end
  local cur = tonumber(redis.call('GET', key) or '0')
  if cur <= 0 then return 0 end
  local nextVal = math.max(0, cur - amount)
  if redis.call('TTL', key) > 0 then
    redis.call('SET', key, nextVal, 'KEEPTTL')
  else
    redis.call('SET', key, nextVal)
  end
  return nextVal
end
local r1 = decrFloorZero(KEYS[1], 1)
local r2 = decrFloorZero(KEYS[2], 1)
local r3 = tonumber(redis.call('GET', KEYS[3]) or '0')
local r4 = tonumber(redis.call('GET', KEYS[4]) or '0')
local r5 = decrFloorZero(KEYS[5], 1)
local r6 = tonumber(redis.call('GET', KEYS[6]) or '0')
if est > 0 then
  r3 = decrFloorZero(KEYS[3], est)
  r4 = decrFloorZero(KEYS[4], est)
  r6 = decrFloorZero(KEYS[6], est)
end
return {r1, r2, r3, r4, r5, r6}
`;

/**
 * Atomic Lua reconciliation for actual token usage (floored cleanly at 0).
 */
export const RECORD_ACTUAL_TOKENS_LUA = `
local delta = tonumber(ARGV[1]) or 0
local tpmTtl = tonumber(ARGV[2]) or 65
local rpdTtl = tonumber(ARGV[3]) or 86400
local monthTtl = tonumber(ARGV[4]) or 2764800

local function adjustFloorZero(key, ttlSec)
  if not key or key == '' then return 0 end
  local cur = tonumber(redis.call('GET', key) or '0')
  if cur <= 0 and delta <= 0 then return 0 end
  local nextVal = math.max(0, cur + delta)
  local ttl = redis.call('TTL', key)
  if ttl > 0 then
    redis.call('SET', key, nextVal, 'KEEPTTL')
  else
    redis.call('SET', key, nextVal, 'EX', ttlSec)
  end
  return nextVal
end

local tpm = adjustFloorZero(KEYS[1], tpmTtl)
local tpd = adjustFloorZero(KEYS[2], rpdTtl)
local tpmo = adjustFloorZero(KEYS[3], monthTtl)
return {tpm, tpd, tpmo}
`;

/**
 * Atomic Half-Open single-winner probe lease Lua script.
 */
export const ACQUIRE_PROBE_LUA = `
local raw = redis.call('GET', KEYS[1])
if not raw then return {1, 0} end
local st = cjson.decode(raw)
local nowMs = tonumber(ARGV[1])
local probeTtl = tonumber(ARGV[2])
if st.state == 'CLOSED' then return {1, st.leaseGeneration or 0} end
if st.state == 'OPEN' then
  if (st.expiresAtEpochMs or 0) > nowMs then return {0, st.leaseGeneration or 0} end
  local lock = redis.call('SET', KEYS[2], '1', 'NX', 'EX', probeTtl)
  if not lock then return {0, st.leaseGeneration or 0} end
  st.state = 'HALF_OPEN'
  st.leaseGeneration = (st.leaseGeneration or 0) + 1
  st.halfOpenLeaseExpiresAt = nowMs + (probeTtl * 1000)
  local ttl = redis.call('TTL', KEYS[1])
  if ttl > 0 then
    redis.call('SET', KEYS[1], cjson.encode(st), 'KEEPTTL')
  else
    redis.call('SET', KEYS[1], cjson.encode(st), 'EX', 86400)
  end
  return {2, st.leaseGeneration}
end
if st.state == 'HALF_OPEN' then
  local leaseExp = tonumber(st.halfOpenLeaseExpiresAt or 0)
  if leaseExp > 0 and leaseExp <= nowMs then
    local lock = redis.call('SET', KEYS[2], '1', 'NX', 'EX', probeTtl)
    if not lock then return {0, st.leaseGeneration or 0} end
    st.leaseGeneration = (st.leaseGeneration or 0) + 1
    st.halfOpenLeaseExpiresAt = nowMs + (probeTtl * 1000)
    local ttl = redis.call('TTL', KEYS[1])
    if ttl > 0 then
      redis.call('SET', KEYS[1], cjson.encode(st), 'KEEPTTL')
    else
      redis.call('SET', KEYS[1], cjson.encode(st), 'EX', 86400)
    end
    return {2, st.leaseGeneration}
  end
end
return {0, st.leaseGeneration or 0}
`;

export const CONCURRENCY_SEMAPHORE_LUA = `
local cur = tonumber(redis.call('GET', KEYS[1]) or '0')
local lim = tonumber(ARGV[1])
local ttlSec = tonumber(ARGV[2])
if lim > 0 and cur >= lim then
  return {0, cur}
end
local nextVal = redis.call('INCR', KEYS[1])
redis.call('EXPIRE', KEYS[1], ttlSec)
return {1, nextVal}
`;

export const CONCURRENCY_RELEASE_LUA = `
local cur = tonumber(redis.call('GET', KEYS[1]) or '0')
if cur <= 1 then
  redis.call('DEL', KEYS[1])
  return 0
end
return redis.call('DECR', KEYS[1])
`;

// KEYS[1] = scoped agent key list (JSON array), KEYS[2] = gateway settings (JSON). ARGV[1] = JSON array with the new key.
export const CREATE_FIRST_ADMIN_KEY_LUA = `
local existing = redis.call('GET', KEYS[1])
if existing and #cjson.decode(existing) > 0 then
  return 'exists'
end
local settingsRaw = redis.call('GET', KEYS[2])
if settingsRaw then
  local settings = cjson.decode(settingsRaw)
  if settings.security and settings.security.gatewayApiKeys and #settings.security.gatewayApiKeys > 0 then
    return 'exists'
  end
end
redis.call('SET', KEYS[1], ARGV[1])
return 'created'
`;

const AGENT_BUDGET_LUA = `
local reqLimit = tonumber(ARGV[1])
local tokLimit = tonumber(ARGV[2])
local estTokens = tonumber(ARGV[3])
local ttlSec = tonumber(ARGV[4])
local reqUsed = tonumber(redis.call('HGET', KEYS[1], 'requests') or '0')
local tokUsed = tonumber(redis.call('HGET', KEYS[1], 'tokens') or '0')
if reqLimit > 0 and reqUsed + 1 > reqLimit then
  return {0, 'AGENT_DAILY_REQUEST_LIMIT', reqUsed, tokUsed}
end
if tokLimit > 0 and tokUsed + estTokens > tokLimit then
  return {0, 'AGENT_DAILY_TOKEN_LIMIT', reqUsed, tokUsed}
end
reqUsed = redis.call('HINCRBY', KEYS[1], 'requests', 1)
if estTokens > 0 then
  tokUsed = redis.call('HINCRBY', KEYS[1], 'tokens', estTokens)
end
if redis.call('TTL', KEYS[1]) < 0 then
  redis.call('EXPIRE', KEYS[1], ttlSec)
end
return {1, 'OK', reqUsed, tokUsed}
`;

function utcDateKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function utcMonthKey(): string {
  return new Date().toISOString().slice(0, 7);
}

function currentMinuteBucket(nowMs: number): { bucket: number; ttlSec: number; resetAtEpochMs: number } {
  const bucket = Math.floor(nowMs / 60000);
  const resetAtEpochMs = (bucket + 1) * 60000;
  const ttlSec = Math.max(1, Math.ceil((resetAtEpochMs - nowMs) / 1000));
  return { bucket, ttlSec, resetAtEpochMs };
}

const BATCH_CHUNK_SIZE = 500;
const LOG_SCAN_CHUNK_SIZE = 10;

export class RedisCacheyStore implements ICacheyStore {
  private redis: Redis;
  private healthy = false;
  private lastError: string | null = null;
  private lastErrorLoggedAt = 0;

  constructor(
    redisUrlOrClient: string | Redis,
    options?: { onError?: (err: Error) => void },
  ) {
    if (typeof redisUrlOrClient === 'string') {
      this.redis = new Redis(redisUrlOrClient, {
        lazyConnect: true,
        maxRetriesPerRequest: 3,
        retryStrategy: (times) => Math.min(times * 250, 3000),
      });
      this.redis.on('ready', () => {
        this.healthy = true;
        this.lastError = null;
      });
      this.redis.on('error', (err: unknown) => {
        this.healthy = false;
        const normalized = err instanceof Error ? err : new Error(String(err));
        this.lastError = normalized.message;
        if (options?.onError) {
          options.onError(normalized);
          return;
        }
        const now = Date.now();
        if (now - this.lastErrorLoggedAt >= 10000) {
          this.lastErrorLoggedAt = now;
          process.stderr.write(
            `${JSON.stringify({
              level: 50,
              time: now,
              service: 'reap-gateway',
              component: 'RedisCacheyStore',
              error: normalized.message,
              msg: 'Redis client error',
            })}\n`,
          );
        }
      });
      this.redis.on('close', () => {
        this.healthy = false;
      });
    } else {
      this.redis = redisUrlOrClient;
      this.healthy = true;
    }
  }

  getLastError(): string | null {
    return this.lastError;
  }

  private async batchedDel(keyList: string[]): Promise<number> {
    let deleted = 0;
    for (let i = 0; i < keyList.length; i += BATCH_CHUNK_SIZE) {
      const chunk = keyList.slice(i, i + BATCH_CHUNK_SIZE);
      if (chunk.length > 0) {
        deleted += await this.redis.del(...chunk);
      }
    }
    return deleted;
  }

  private async batchedMget(keyList: string[]): Promise<Array<string | null>> {
    const out: Array<string | null> = [];
    for (let i = 0; i < keyList.length; i += BATCH_CHUNK_SIZE) {
      const chunk = keyList.slice(i, i + BATCH_CHUNK_SIZE);
      if (chunk.length > 0) {
        const vals = await this.redis.mget(...chunk);
        out.push(...vals);
      }
    }
    return out;
  }

  private async batchedHmget(hashKey: string, fields: string[]): Promise<Array<string | null>> {
    const out: Array<string | null> = [];
    for (let i = 0; i < fields.length; i += BATCH_CHUNK_SIZE) {
      const chunk = fields.slice(i, i + BATCH_CHUNK_SIZE);
      if (chunk.length > 0) {
        const vals = await this.redis.hmget(hashKey, ...chunk);
        out.push(...vals);
      }
    }
    return out;
  }

  /**
   * Non-blocking cursor-based key discovery using SCAN (COUNT 200). Zero KEYS commands permitted.
   */
  async scanKeys(pattern: string): Promise<string[]> {
    const found: string[] = [];
    let cursor = '0';
    do {
      const [nextCursor, batch] = await this.redis.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
      cursor = nextCursor;
      if (Array.isArray(batch) && batch.length > 0) {
        found.push(...batch);
      }
    } while (cursor !== '0');
    return found;
  }

  async connect(): Promise<void> {
    if (this.redis.status === 'ready') {
      this.healthy = true;
      return;
    }
    if (typeof (this.redis as { connect?: () => Promise<void> }).connect === 'function') {
      await this.redis.connect();
    }
    await this.redis.ping();
    this.healthy = true;
  }

  async disconnect(): Promise<void> {
    this.healthy = false;
    const client = this.redis as { quit?: () => Promise<unknown>; disconnect?: () => void };
    if (typeof client.quit === 'function') {
      try {
        await client.quit();
      } catch {
        if (typeof client.disconnect === 'function') {
          client.disconnect();
        }
      }
    } else if (typeof client.disconnect === 'function') {
      client.disconnect();
    }
  }

  async ping(): Promise<boolean> {
    try {
      const pong = await this.redis.ping();
      this.healthy = pong === 'PONG';
      return this.healthy;
    } catch {
      this.healthy = false;
      return false;
    }
  }

  isHealthy(): boolean {
    return this.healthy;
  }

  async getProviders(): Promise<ProviderConfig[] | null> {
    const raw = await this.redis.get(KEYS.PROVIDERS);
    return raw ? (JSON.parse(raw) as ProviderConfig[]) : null;
  }

  async saveProviders(providers: ProviderConfig[]): Promise<void> {
    await this.redis.set(KEYS.PROVIDERS, JSON.stringify(providers));
  }

  async getApiKeys(): Promise<StoredApiKey[]> {
    const raw = await this.redis.get(KEYS.API_KEYS);
    return raw ? (JSON.parse(raw) as StoredApiKey[]) : [];
  }

  async saveApiKeys(keys: StoredApiKey[]): Promise<void> {
    await this.redis.set(KEYS.API_KEYS, JSON.stringify(keys));
  }

  async getModels(): Promise<CatalogModelConfig[] | null> {
    const raw = await this.redis.get(KEYS.MODELS);
    return raw ? (JSON.parse(raw) as CatalogModelConfig[]) : null;
  }

  async saveModels(models: CatalogModelConfig[]): Promise<void> {
    await this.redis.set(KEYS.MODELS, JSON.stringify(models));
  }

  async getGatewaySettings(): Promise<GatewaySettings | null> {
    const raw = await this.redis.get(KEYS.SETTINGS);
    return raw ? (JSON.parse(raw) as GatewaySettings) : null;
  }

  async saveGatewaySettings(settings: GatewaySettings): Promise<void> {
    await this.redis.set(KEYS.SETTINGS, JSON.stringify(settings));
  }

  async getMasterCatalog(): Promise<MasterCatalogSnapshot | null> {
    const [modelsRaw, syncedAt] = await Promise.all([
      this.redis.get(KEYS.MASTER_MODELS),
      this.redis.get(KEYS.MASTER_SYNCED_AT),
    ]);
    if (!modelsRaw || !syncedAt) return null;
    return {
      models: JSON.parse(modelsRaw) as CatalogModelConfig[],
      syncedAt,
    };
  }

  async saveMasterCatalog(snapshot: MasterCatalogSnapshot): Promise<void> {
    await this.redis
      .multi()
      .set(KEYS.MASTER_MODELS, JSON.stringify(snapshot.models))
      .set(KEYS.MASTER_SYNCED_AT, snapshot.syncedAt)
      .exec();
  }

  private quotaRedisKeys(scopeKey: string, nowMs: number, dayBucket: string) {
    const { bucket, ttlSec, resetAtEpochMs } = currentMinuteBucket(nowMs);
    const monthBucket = utcMonthKey();
    return {
      rpmKey: `cachey:quota:rpm:${scopeKey}:${bucket}`,
      rpdKey: `cachey:quota:rpd:${scopeKey}:${dayBucket}`,
      tpmKey: `cachey:quota:tpm:${scopeKey}:${bucket}`,
      tpdKey: `cachey:quota:tpd:${scopeKey}:${dayBucket}`,
      rpmoKey: `cachey:quota:rpmo:${scopeKey}:${monthBucket}`,
      tpmoKey: `cachey:quota:tpmo:${scopeKey}:${monthBucket}`,
      rpmTtlSec: ttlSec + 5,
      rpmResetAtEpochMs: resetAtEpochMs,
    };
  }

  async reserveRequestQuota(params: {
    scopeKey: string;
    rpmLimit: number | null;
    rpdLimit: number | null;
    tpmLimit: number | null;
    tpdLimit: number | null;
    rpmoLimit?: number | null;
    tpmoLimit?: number | null;
    estimatedTokens: number;
    rpdResetAtEpochMs: number;
    tpdResetAtEpochMs: number;
  }): Promise<{ allowed: boolean; reason?: string; counters: QuotaCounters }> {
    const nowMs = Date.now();
    const dayBucket = new Date(params.rpdResetAtEpochMs).toISOString().slice(0, 10);
    const rk = this.quotaRedisKeys(params.scopeKey, nowMs, dayBucket);
    const rpdTtl = Math.max(60, Math.ceil((params.rpdResetAtEpochMs - nowMs) / 1000) + 60);

    const res = (await this.redis.eval(
      RESERVE_QUOTA_LUA,
      6,
      rk.rpmKey,
      rk.rpdKey,
      rk.tpmKey,
      rk.tpdKey,
      rk.rpmoKey,
      rk.tpmoKey,
      String(params.rpmLimit ?? -1),
      String(params.rpdLimit ?? -1),
      String(params.tpmLimit ?? -1),
      String(params.tpdLimit ?? -1),
      String(Math.max(0, Math.round(params.estimatedTokens))),
      String(rk.rpmTtlSec),
      String(rpdTtl),
      String(params.rpmoLimit ?? -1),
      String(params.tpmoLimit ?? -1),
      String(32 * 24 * 3600),
    )) as [number, string, number, number, number, number, number?, number?];

    const allowed = res[0] === 1;
    const reason = res[1] === 'OK' ? undefined : res[1];
    return {
      allowed,
      reason,
      counters: {
        rpmUsed: Number(res[2] || 0),
        rpdUsed: Number(res[3] || 0),
        tpmUsed: Number(res[4] || 0),
        tpdUsed: Number(res[5] || 0),
        rpmoUsed: Number(res[6] || 0),
        tpmoUsed: Number(res[7] || 0),
        rpmResetAtEpochMs: rk.rpmResetAtEpochMs,
        rpdResetAtEpochMs: params.rpdResetAtEpochMs,
        tpmResetAtEpochMs: rk.rpmResetAtEpochMs,
        tpdResetAtEpochMs: params.tpdResetAtEpochMs,
      },
    };
  }

  async refundRequestQuota(params: {
    scopeKey: string;
    estimatedTokens: number;
    rpdResetAtEpochMs: number;
    tpdResetAtEpochMs: number;
  }): Promise<void> {
    const nowMs = Date.now();
    const dayBucket = new Date(params.rpdResetAtEpochMs).toISOString().slice(0, 10);
    const rk = this.quotaRedisKeys(params.scopeKey, nowMs, dayBucket);
    await this.redis.eval(
      REFUND_QUOTA_LUA,
      6,
      rk.rpmKey,
      rk.rpdKey,
      rk.tpmKey,
      rk.tpdKey,
      rk.rpmoKey,
      rk.tpmoKey,
      String(Math.max(0, Math.round(params.estimatedTokens))),
    );
  }

  async recordActualTokenUsage(params: {
    scopeKey: string;
    deltaTokens: number;
    rpdResetAtEpochMs: number;
    tpdResetAtEpochMs: number;
  }): Promise<void> {
    if (params.deltaTokens === 0) return;
    const nowMs = Date.now();
    const dayBucket = new Date(params.rpdResetAtEpochMs).toISOString().slice(0, 10);
    const rk = this.quotaRedisKeys(params.scopeKey, nowMs, dayBucket);
    const rpdTtl = Math.max(60, Math.ceil((params.rpdResetAtEpochMs - nowMs) / 1000) + 60);
    const delta = Math.round(params.deltaTokens);

    await this.redis.eval(
      RECORD_ACTUAL_TOKENS_LUA,
      3,
      rk.tpmKey,
      rk.tpdKey,
      rk.tpmoKey,
      String(delta),
      String(rk.rpmTtlSec),
      String(rpdTtl),
      String(32 * 24 * 3600),
    );
  }

  async getQuotaCounters(
    scopeKey: string,
    rpdResetAtEpochMs: number,
    tpdResetAtEpochMs: number,
  ): Promise<QuotaCounters> {
    const nowMs = Date.now();
    const dayBucket = new Date(rpdResetAtEpochMs).toISOString().slice(0, 10);
    const rk = this.quotaRedisKeys(scopeKey, nowMs, dayBucket);

    const [rpm, rpd, tpm, tpd, rpmo, tpmo] = await this.redis.mget(
      rk.rpmKey,
      rk.rpdKey,
      rk.tpmKey,
      rk.tpdKey,
      rk.rpmoKey,
      rk.tpmoKey,
    );

    return {
      rpmUsed: Math.max(0, Number(rpm || 0)),
      rpdUsed: Math.max(0, Number(rpd || 0)),
      tpmUsed: Math.max(0, Number(tpm || 0)),
      tpdUsed: Math.max(0, Number(tpd || 0)),
      rpmoUsed: Math.max(0, Number(rpmo || 0)),
      tpmoUsed: Math.max(0, Number(tpmo || 0)),
      rpmResetAtEpochMs: rk.rpmResetAtEpochMs,
      rpdResetAtEpochMs,
      tpmResetAtEpochMs: rk.rpmResetAtEpochMs,
      tpdResetAtEpochMs,
    };
  }

  async resetDailyQuotasForPrefix(scopeKeys: string[]): Promise<void> {
    if (scopeKeys.length === 0) return;
    const keysToDelete: string[] = [];
    for (const scope of scopeKeys) {
      const [rpdKeys, tpdKeys] = await Promise.all([
        this.scanKeys(`cachey:quota:rpd:${scope}:*`),
        this.scanKeys(`cachey:quota:tpd:${scope}:*`),
      ]);
      keysToDelete.push(...rpdKeys, ...tpdKeys);
    }
    if (keysToDelete.length > 0) {
      await this.batchedDel(keysToDelete);
    }
  }

  async saveLiveHeaders(
    scopeKey: string,
    snapshot: LiveHeaderSnapshot,
    ttlSeconds = 3600,
  ): Promise<void> {
    await this.redis.set(
      `${KEYS.LIVE_HEADERS_PREFIX}${scopeKey}`,
      JSON.stringify(snapshot),
      'EX',
      ttlSeconds,
    );
  }

  async getLiveHeaders(scopeKey: string): Promise<LiveHeaderSnapshot | null> {
    const raw = await this.redis.get(`${KEYS.LIVE_HEADERS_PREFIX}${scopeKey}`);
    return raw ? (JSON.parse(raw) as LiveHeaderSnapshot) : null;
  }

  async nextRoundRobinIndex(providerId: ProviderId, totalKeys: number): Promise<number> {
    if (totalKeys <= 1) return 0;
    const val = await this.redis.incr(`${KEYS.RR_PREFIX}${providerId}`);
    return (val - 1) % totalKeys;
  }

  async setQuarantine(state: CircuitState, ttlSeconds: number): Promise<void> {
    const ttl = Math.max(1, Math.ceil(ttlSeconds));
    await this.redis.set(
      `${KEYS.QUARANTINE_PREFIX}${state.key}`,
      JSON.stringify(state),
      'EX',
      ttl,
    );
  }

  async getQuarantine(key: string): Promise<CircuitState | null> {
    const raw = await this.redis.get(`${KEYS.QUARANTINE_PREFIX}${key}`);
    return raw ? (JSON.parse(raw) as CircuitState) : null;
  }

  async getAllQuarantines(): Promise<CircuitState[]> {
    const keys = await this.scanKeys(`${KEYS.QUARANTINE_PREFIX}*`);
    if (keys.length === 0) return [];
    const values = await this.batchedMget(keys);
    const result: CircuitState[] = [];
    for (const v of values) {
      if (v) result.push(JSON.parse(v) as CircuitState);
    }
    return result;
  }

  async clearQuarantine(key: string): Promise<void> {
    await this.redis.del(`${KEYS.QUARANTINE_PREFIX}${key}`);
  }

  async clearQuarantinesByReason(reasonPrefix: string): Promise<number> {
    const all = await this.getAllQuarantines();
    const toDelete = all
      .filter((item) => item.reason.startsWith(reasonPrefix))
      .map((item) => `${KEYS.QUARANTINE_PREFIX}${item.key}`);
    if (toDelete.length === 0) return 0;
    return this.batchedDel(toDelete);
  }

  async incrementFailureCount(key: string, ttlSeconds: number): Promise<number> {
    const fullKey = `${KEYS.FAIL_COUNT_PREFIX}${key}`;
    const count = await this.redis.incr(fullKey);
    await this.redis.expire(fullKey, Math.max(60, Math.ceil(ttlSeconds)));
    return count;
  }

  async resetFailureCount(key: string): Promise<void> {
    await this.redis.del(`${KEYS.FAIL_COUNT_PREFIX}${key}`);
  }

  async acquireHalfOpenProbe(
    scopeKey: string,
    nowMs = Date.now(),
    probeTtlSec = 30,
  ): Promise<{ permit: 'CLOSED' | 'BLOCKED' | 'PROBE'; leaseGeneration: number }> {
    const circuitKey = `${KEYS.CIRCUIT_HEALTH_PREFIX}${scopeKey}`;
    const probeKey = `${KEYS.CIRCUIT_PROBE_PREFIX}${scopeKey}`;
    const res = (await this.redis.eval(
      ACQUIRE_PROBE_LUA,
      2,
      circuitKey,
      probeKey,
      String(nowMs),
      String(Math.max(1, Math.ceil(probeTtlSec))),
    )) as [number, number];

    const code = Number(res[0] || 0);
    const leaseGeneration = Number(res[1] || 0);
    if (code === 2) return { permit: 'PROBE', leaseGeneration };
    if (code === 1) return { permit: 'CLOSED', leaseGeneration };
    return { permit: 'BLOCKED', leaseGeneration };
  }

  async saveRouteHealth(state: RouteHealthState, minTtlSec = 86400): Promise<void> {
    const nowMs = Date.now();
    const remainingSec = state.expiresAtEpochMs > nowMs
      ? Math.ceil((state.expiresAtEpochMs - nowMs) / 1000)
      : 0;
    const ttl = Math.max(86400, minTtlSec, remainingSec);
    const circuitKey = `${KEYS.CIRCUIT_HEALTH_PREFIX}${state.key}`;
    await this.redis.set(circuitKey, JSON.stringify(state), 'EX', ttl);
    if (state.state !== 'HALF_OPEN') {
      await this.redis.del(`${KEYS.CIRCUIT_PROBE_PREFIX}${state.key}`);
    }
  }

  async getRouteHealth(scopeKey: string): Promise<RouteHealthState | null> {
    const raw = await this.redis.get(`${KEYS.CIRCUIT_HEALTH_PREFIX}${scopeKey}`);
    return raw ? (JSON.parse(raw) as RouteHealthState) : null;
  }

  async getAllRouteHealth(): Promise<RouteHealthState[]> {
    const keys = (await this.scanKeys(`${KEYS.CIRCUIT_HEALTH_PREFIX}*`)).filter(
      (k) => !k.startsWith(KEYS.CIRCUIT_PROBE_PREFIX),
    );
    if (keys.length === 0) return [];
    const values = await this.batchedMget(keys);
    const result: RouteHealthState[] = [];
    for (const v of values) {
      if (v) result.push(JSON.parse(v) as RouteHealthState);
    }
    return result;
  }

  async acquireConcurrencySlot(
    keyId: string,
    limit: number,
    ttlSec = 120,
  ): Promise<{ acquired: boolean; count: number }> {
    const res = (await this.redis.eval(
      CONCURRENCY_SEMAPHORE_LUA,
      1,
      `${KEYS.INFLIGHT_PREFIX}${keyId}`,
      String(limit),
      String(Math.max(10, Math.ceil(ttlSec))),
    )) as [number, number];
    return {
      acquired: Number(res[0]) === 1,
      count: Number(res[1] || 0),
    };
  }

  async releaseConcurrencySlot(keyId: string): Promise<number> {
    const val = await this.redis.eval(CONCURRENCY_RELEASE_LUA, 1, `${KEYS.INFLIGHT_PREFIX}${keyId}`);
    return Math.max(0, Number(val || 0));
  }

  async getKeyInFlightCount(keyId: string): Promise<number> {
    const raw = await this.redis.get(`${KEYS.INFLIGHT_PREFIX}${keyId}`);
    return Math.max(0, Number(raw || 0));
  }

  async setStickyRoute(sessionHash: string, target: string, ttlSeconds: number): Promise<void> {
    if (ttlSeconds <= 0) return;
    await this.redis.set(`${KEYS.STICKY_PREFIX}${sessionHash}`, target, 'EX', Math.ceil(ttlSeconds));
  }

  async getStickyRoute(sessionHash: string): Promise<string | null> {
    return this.redis.get(`${KEYS.STICKY_PREFIX}${sessionHash}`);
  }

  async getRoutingCombos(): Promise<RoutingCombo[]> {
    const raw = await this.redis.get(KEYS.COMBOS);
    return raw ? (JSON.parse(raw) as RoutingCombo[]) : [];
  }

  async saveRoutingCombos(combos: RoutingCombo[]): Promise<void> {
    await this.redis.set(KEYS.COMBOS, JSON.stringify(combos));
  }

  async saveConformance(evidence: ConformanceEvidence): Promise<void> {
    await this.redis.hset(KEYS.CONFORMANCE, evidence.targetKey, JSON.stringify(evidence));
  }

  async getConformance(targetKey: string): Promise<ConformanceEvidence | null> {
    const raw = await this.redis.hget(KEYS.CONFORMANCE, targetKey);
    return raw ? (JSON.parse(raw) as ConformanceEvidence) : null;
  }

  async getAllConformance(): Promise<ConformanceEvidence[]> {
    const all = await this.redis.hgetall(KEYS.CONFORMANCE);
    return Object.values(all).map((raw) => JSON.parse(raw) as ConformanceEvidence);
  }

  async getScopedAgentKeys(): Promise<ScopedAgentKey[]> {
    const raw = await this.redis.get(KEYS.AGENT_KEYS);
    return raw ? (JSON.parse(raw) as ScopedAgentKey[]) : [];
  }

  async saveScopedAgentKeys(keys: ScopedAgentKey[]): Promise<void> {
    await this.redis.set(KEYS.AGENT_KEYS, JSON.stringify(keys));
  }

  async createFirstAdminKeyIfNone(entry: ScopedAgentKey): Promise<'created' | 'exists'> {
    const res = (await this.redis.eval(
      CREATE_FIRST_ADMIN_KEY_LUA,
      2,
      KEYS.AGENT_KEYS,
      KEYS.SETTINGS,
      JSON.stringify([entry]),
    )) as string;
    return res === 'created' ? 'created' : 'exists';
  }

  async checkAndConsumeAgentBudget(params: {
    keyId: string;
    dailyRequestLimit: number | null;
    dailyTokenLimit: number | null;
    estimatedTokens?: number;
  }): Promise<{ allowed: boolean; reason?: string; requestsUsed: number; tokensUsed: number }> {
    const key = `${KEYS.AGENT_USAGE_PREFIX}${params.keyId}:${utcDateKey()}`;
    const res = (await this.redis.eval(
      AGENT_BUDGET_LUA,
      1,
      key,
      String(params.dailyRequestLimit ?? -1),
      String(params.dailyTokenLimit ?? -1),
      String(Math.max(0, Math.round(params.estimatedTokens || 0))),
      String(48 * 3600),
    )) as [number, string, number, number];
    return {
      allowed: Number(res[0]) === 1,
      reason: res[1] === 'OK' ? undefined : res[1],
      requestsUsed: Number(res[2] || 0),
      tokensUsed: Number(res[3] || 0),
    };
  }

  async getCachedResponse(reqHash: string): Promise<CachedGatewayResponse | null> {
    const raw = await this.redis.get(`${KEYS.RESP_CACHE_PREFIX}${reqHash}`);
    return raw ? (JSON.parse(raw) as CachedGatewayResponse) : null;
  }

  async setCachedResponse(reqHash: string, value: CachedGatewayResponse, ttlSec: number): Promise<void> {
    if (ttlSec <= 0) return;
    await this.redis.set(
      `${KEYS.RESP_CACHE_PREFIX}${reqHash}`,
      JSON.stringify(value),
      'EX',
      Math.min(3600, Math.max(1, Math.ceil(ttlSec))),
    );
  }

  async upsertAlert(alert: GatewayAlert): Promise<void> {
    await this.redis.hset(KEYS.ALERTS, alert.id, JSON.stringify(alert));
  }

  async removeAlert(alertId: string): Promise<void> {
    await this.redis.hdel(KEYS.ALERTS, alertId);
  }

  async removeAlertsForKey(keyId: string): Promise<void> {
    const alerts = await this.getAlerts();
    const ids = alerts.filter((a) => a.keyId === keyId).map((a) => a.id);
    for (let i = 0; i < ids.length; i += BATCH_CHUNK_SIZE) {
      const chunk = ids.slice(i, i + BATCH_CHUNK_SIZE);
      if (chunk.length > 0) {
        await this.redis.hdel(KEYS.ALERTS, ...chunk);
      }
    }
  }

  async getAlerts(): Promise<GatewayAlert[]> {
    const all = await this.redis.hgetall(KEYS.ALERTS);
    return Object.values(all)
      .map((raw) => JSON.parse(raw) as GatewayAlert)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async appendAuditLog(entry: AuditLogEntry, maxRetention: number): Promise<void> {
    const multi = this.redis.multi();
    multi.hset(KEYS.LOGS_DATA, entry.id, JSON.stringify(entry));
    multi.zadd(KEYS.LOGS_INDEX, entry.epochMs, entry.id);
    await multi.exec();

    const count = await this.redis.zcard(KEYS.LOGS_INDEX);
    if (count > maxRetention) {
      const excess = count - maxRetention;
      const oldIds = await this.redis.zrange(KEYS.LOGS_INDEX, 0, excess - 1);
      if (oldIds.length > 0) {
        for (let i = 0; i < oldIds.length; i += BATCH_CHUNK_SIZE) {
          const chunk = oldIds.slice(i, i + BATCH_CHUNK_SIZE);
          await this.redis
            .multi()
            .zrem(KEYS.LOGS_INDEX, ...chunk)
            .hdel(KEYS.LOGS_DATA, ...chunk)
            .exec();
        }
      }
    }
  }

  async queryAuditLogs(filter: AuditLogFilter): Promise<AuditLogPage> {
    const page = Math.max(1, filter.page || 1);
    const pageSize = Math.min(100, Math.max(1, filter.pageSize || 25));

    const start = (page - 1) * pageSize;
    const searchLower = filter.search?.trim().toLowerCase();
    const hasFilter = Boolean(
      filter.agentId ||
        filter.providerId ||
        filter.modelId ||
        filter.severity ||
        filter.statusCode ||
        searchLower,
    );

    // Entries hold full prompts (hundreds of KB each), so never load more than a small batch at once.
    const loadEntries = async (ids: string[]): Promise<AuditLogEntry[]> => {
      if (ids.length === 0) return [];
      const raws = await this.redis.hmget(KEYS.LOGS_DATA, ...ids);
      return raws.flatMap((raw) => (raw ? [JSON.parse(raw) as AuditLogEntry] : []));
    };

    if (!hasFilter) {
      const [total, ids] = await Promise.all([
        this.redis.zcard(KEYS.LOGS_INDEX),
        this.redis.zrevrange(KEYS.LOGS_INDEX, start, start + pageSize - 1),
      ]);
      const items: AuditLogEntry[] = [];
      for (let i = 0; i < ids.length; i += LOG_SCAN_CHUNK_SIZE) {
        items.push(...(await loadEntries(ids.slice(i, i + LOG_SCAN_CHUNK_SIZE))));
      }
      return { items, total, page, pageSize };
    }

    const matches = (item: AuditLogEntry): boolean => {
      if (filter.agentId && item.agentId !== filter.agentId) return false;
      if (filter.providerId && item.providerId !== filter.providerId) return false;
      if (filter.modelId && item.modelId !== filter.modelId) return false;
      if (filter.severity && item.severity !== filter.severity) return false;
      if (filter.statusCode && item.statusCode !== filter.statusCode) return false;
      if (searchLower) {
        const hay = `${item.agentId} ${item.agentName} ${item.providerId} ${item.modelId} ${item.output ?? ''} ${JSON.stringify(item.prompt)}`.toLowerCase();
        if (!hay.includes(searchLower)) return false;
      }
      return true;
    };

    const ids = await this.redis.zrevrange(KEYS.LOGS_INDEX, 0, 999);
    const items: AuditLogEntry[] = [];
    let total = 0;
    for (let i = 0; i < ids.length; i += LOG_SCAN_CHUNK_SIZE) {
      for (const entry of await loadEntries(ids.slice(i, i + LOG_SCAN_CHUNK_SIZE))) {
        if (!matches(entry)) continue;
        if (total >= start && items.length < pageSize) items.push(entry);
        total += 1;
      }
    }
    return { items, total, page, pageSize };
  }

  async getAuditLogById(id: string): Promise<AuditLogEntry | null> {
    const raw = await this.redis.hget(KEYS.LOGS_DATA, id);
    return raw ? (JSON.parse(raw) as AuditLogEntry) : null;
  }

  async incrementDailyMetric(
    metric:
      | 'requests'
      | 'tokens'
      | 'failovers'
      | 'quarantines'
      | 'contextBytesSaved'
      | 'contextTokensSaved'
      | 'cacheHits'
      | 'cacheReads',
    by = 1,
  ): Promise<void> {
    const key = `${KEYS.DAILY_STATS_PREFIX}${utcDateKey()}`;
    await this.redis.hincrby(key, metric, Math.round(by));
    await this.redis.expire(key, 60 * 60 * 48);
  }

  async getDailyStats(): Promise<DailyStats> {
    const key = `${KEYS.DAILY_STATS_PREFIX}${utcDateKey()}`;
    const data = await this.redis.hgetall(key);
    return {
      totalRequestsToday: Number(data.requests || 0),
      totalTokensToday: Number(data.tokens || 0),
      failoverEventsToday: Number(data.failovers || 0),
      quarantineEventsToday: Number(data.quarantines || 0),
      contextBytesSavedToday: Number(data.contextBytesSaved || 0),
      contextTokensSavedToday: Number(data.contextTokensSaved || 0),
      cacheHitsToday: Number(data.cacheHits || 0),
      cacheReadsToday: Number(data.cacheReads || 0),
    };
  }
}
