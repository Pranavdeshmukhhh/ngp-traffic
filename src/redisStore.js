'use strict';

const QUOTA_CONSUME_LUA = `
local cost = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local expireAt = tonumber(ARGV[3])
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
if limit >= 0 and (current + cost) > limit then
  return {0, current, math.max(0, limit - current)}
end
local nextVal = redis.call('INCRBY', KEYS[1], cost)
redis.call('EXPIREAT', KEYS[1], expireAt)
local remaining = limit >= 0 and math.max(0, limit - nextVal) or -1
return {1, nextVal, remaining}
`.trim();

const RATE_LIMIT_LUA = `
local windowMs = tonumber(ARGV[1])
local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if count == 1 or ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], windowMs)
  ttl = windowMs
end
return {count, ttl}
`.trim();

const LEADER_LOCK_LUA = `
local instanceId = ARGV[1]
local ttlMs = tonumber(ARGV[2])
local current = redis.call('GET', KEYS[1])
if current == instanceId then
  redis.call('PEXPIRE', KEYS[1], ttlMs)
  return 1
end
local ok = redis.call('SET', KEYS[1], instanceId, 'NX', 'PX', ttlMs)
if ok then
  return 1
end
return 0
`.trim();

const LEADER_RELEASE_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`.trim();

/**
 * Redact password credentials from a Redis connection string for safe logging.
 * @param {string} rawUrl
 * @returns {string}
 */
function redactRedisUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password) {
      parsed.password = '****';
    }
    if (parsed.username) {
      parsed.username = '****';
    }
    return parsed.toString();
  } catch (_) {
    return '[REDACTED_REDIS_URL]';
  }
}

/**
 * Compute UNIX epoch seconds for the next UTC midnight rollover.
 * @param {Date} [now]
 * @returns {number}
 */
function nextUtcMidnightEpochSec(now = new Date()) {
  return Math.floor(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0) / 1000
  );
}

/**
 * @typedef {{
 *   consumeQuota: (key: string, cost: number, limit: number, expireAtEpochSec: number) => Promise<{ allowed: 0 | 1, used: number, remaining: number }>,
 *   consumeRateLimit: (key: string, windowMs: number) => Promise<{ count: number, ttlMs: number }>,
 *   acquireOrRenewLeaderLock: (cityId: string, instanceId: string, ttlMs: number) => Promise<boolean>,
 *   releaseLeaderLock: (cityId: string, instanceId: string) => Promise<boolean>,
 *   createPubSubClients: () => { pubClient: import('ioredis').Redis, subClient: import('ioredis').Redis },
 *   getRaw: (key: string) => Promise<string | null>,
 *   ttl: (key: string) => Promise<number>,
 *   deleteKeys: (keys: string[]) => Promise<number>,
 *   waitUntilReady: (timeoutMs?: number) => Promise<void>,
 *   ping: () => Promise<boolean>,
 *   disconnect: () => Promise<void>
 * }} RedisStore
 */

/**
 * Safely close one ioredis client with quit + timeout fallback to disconnect.
 * Clears its timeout handle and forces `disconnect(false)` so retry timers never
 * keep the Node.js event loop alive.
 * @param {import('ioredis').Redis} client
 * @returns {Promise<void>}
 */
async function closeRedisClient(client) {
  if (client.status === 'end') return;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  try {
    if (client.status === 'ready') {
      await Promise.race([
        client.quit(),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(undefined), 1500);
          timer.unref();
        })
      ]);
    }
  } catch (_) {
    // Ignore errors during shutdown and force socket close below if needed.
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
    try {
      const currentStatus = /** @type {string} */ (client.status);
      if (currentStatus !== 'end') {
        client.disconnect(false);
      }
    } catch (_) {
      // ignore cleanup error
    }
  }
}

/**
 * Attach structured error logging to an ioredis client so transient drops never crash Node.
 * @param {import('ioredis').Redis} client
 * @param {string} safeUrl
 * @param {string} role
 */
function attachErrorLogger(client, safeUrl, role) {
  client.on('error', (err) => {
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      JSON.stringify({
        level: 'error',
        component: 'RedisStore',
        role,
        url: safeUrl,
        error: message
      })
    );
  });
}

/**
 * Create an ioredis-backed store exposing atomic Lua scripts for daily quota,
 * rate limiting, leader election, and Socket.IO pub/sub adapters.
 * Lazily imports ioredis so local deployments with REDIS_URL unset open zero sockets.
 * @param {string} redisUrl
 * @param {{ connectTimeoutMs?: number, commandTimeoutMs?: number }} [options]
 * @returns {RedisStore}
 */
function createRedisStore(redisUrl, options = {}) {
  const { Redis } = require('ioredis');
  const safeUrl = redactRedisUrl(redisUrl);
  const connectTimeout = Number(options.connectTimeoutMs) > 0 ? Number(options.connectTimeoutMs) : 3000;
  const commandTimeout = Number(options.commandTimeoutMs) > 0 ? Number(options.commandTimeoutMs) : 2000;

  /** @type {import('ioredis').RedisOptions} */
  const baseOptions = {
    connectTimeout,
    commandTimeout,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    retryStrategy: (times) => Math.min(times * 250, 5000)
  };

  const client = new Redis(redisUrl, baseOptions);
  attachErrorLogger(client, safeUrl, 'primary');

  /** @type {Set<import('ioredis').Redis>} */
  const managedClients = new Set([client]);

  return {
    async consumeQuota(key, cost, limit, expireAtEpochSec) {
      const res = /** @type {[number, number, number]} */ (
        await client.eval(QUOTA_CONSUME_LUA, 1, key, cost, limit, expireAtEpochSec)
      );
      return {
        allowed: Number(res[0]) === 1 ? 1 : 0,
        used: Number(res[1] ?? 0),
        remaining: Number(res[2] ?? 0)
      };
    },

    async consumeRateLimit(key, windowMs) {
      const res = /** @type {[number, number]} */ (
        await client.eval(RATE_LIMIT_LUA, 1, key, Math.max(1, Math.floor(windowMs)))
      );
      return {
        count: Number(res[0] ?? 1),
        ttlMs: Math.max(1, Number(res[1] ?? windowMs))
      };
    },

    async acquireOrRenewLeaderLock(cityId, instanceId, ttlMs) {
      const key = `ngp:poll:leader:${cityId}`;
      const res = await client.eval(LEADER_LOCK_LUA, 1, key, instanceId, Math.max(1000, Math.floor(ttlMs)));
      return Number(res) === 1;
    },

    async releaseLeaderLock(cityId, instanceId) {
      const key = `ngp:poll:leader:${cityId}`;
      const res = await client.eval(LEADER_RELEASE_LUA, 1, key, instanceId);
      return Number(res) === 1;
    },

    createPubSubClients() {
      const pubClient = client.duplicate({
        enableOfflineQueue: false,
        connectTimeout,
        maxRetriesPerRequest: 1
      });
      const subClient = client.duplicate({
        enableOfflineQueue: false,
        connectTimeout,
        maxRetriesPerRequest: 1
      });
      attachErrorLogger(pubClient, safeUrl, 'pubsub-pub');
      attachErrorLogger(subClient, safeUrl, 'pubsub-sub');
      managedClients.add(pubClient);
      managedClients.add(subClient);
      return { pubClient, subClient };
    },

    async getRaw(key) {
      return client.get(key);
    },

    async ttl(key) {
      return client.ttl(key);
    },

    async deleteKeys(keys) {
      if (!Array.isArray(keys) || keys.length === 0) return 0;
      return client.del(...keys);
    },

    async waitUntilReady(timeoutMs = connectTimeout) {
      if (client.status === 'ready') return;
      if (client.status === 'end') {
        throw new Error('Redis client is already closed');
      }
      const waitMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : connectTimeout;
      await new Promise((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          client.off('ready', onReady);
          client.off('end', onEnd);
        };
        const onReady = () => {
          cleanup();
          resolve(undefined);
        };
        const onEnd = () => {
          cleanup();
          reject(new Error('Redis connection closed before becoming ready'));
        };
        const timer = setTimeout(() => {
          cleanup();
          reject(new Error(`Redis connection timed out after ${waitMs}ms (status=${client.status})`));
        }, waitMs);
        timer.unref();
        client.once('ready', onReady);
        client.once('end', onEnd);
      });
    },

    async ping() {
      const pong = await client.ping();
      return pong === 'PONG';
    },

    async disconnect() {
      const clients = [...managedClients];
      managedClients.clear();
      await Promise.all(clients.map((c) => closeRedisClient(c)));
    }
  };
}

module.exports = {
  QUOTA_CONSUME_LUA,
  RATE_LIMIT_LUA,
  LEADER_LOCK_LUA,
  LEADER_RELEASE_LUA,
  redactRedisUrl,
  nextUtcMidnightEpochSec,
  createRedisStore
};
