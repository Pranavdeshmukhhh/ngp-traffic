'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const express = require('express');

const { createRedisStore, nextUtcMidnightEpochSec, redactRedisUrl } = require('../src/redisStore');
const { UpstreamBudget, createRateLimiter } = require('../src/security');
const { createPollingManager } = require('../src/polling');
const { getCity, getDefaultCityId, listCities } = require('../src/cityRegistry');

const REDIS_URL = (process.env.REDIS_URL || '').trim();

/**
 * Create a lightweight in-memory mock RedisStore for unit verification when
 * REDIS_URL is not configured locally.
 * @param {{ throwOnQuota?: boolean, throwOnRateLimit?: boolean }} [opts]
 * @returns {import('../src/redisStore').RedisStore}
 */
function createMockRedisStore({ throwOnQuota = false, throwOnRateLimit = false } = {}) {
  /** @type {Map<string, number>} */
  const counters = new Map();
  /** @type {Map<string, { instanceId: string, expiresAtMs: number }>} */
  const locks = new Map();

  return {
    async consumeQuota(key, cost, limit) {
      if (throwOnQuota) {
        throw new Error('Mock Redis connection refused');
      }
      const current = counters.get(key) || 0;
      if (limit >= 0 && current + cost > limit) {
        return { allowed: 0, used: current, remaining: Math.max(0, limit - current) };
      }
      const nextVal = current + cost;
      counters.set(key, nextVal);
      return {
        allowed: 1,
        used: nextVal,
        remaining: limit >= 0 ? Math.max(0, limit - nextVal) : -1
      };
    },
    async consumeRateLimit(key, windowMs) {
      if (throwOnRateLimit) {
        throw new Error('Mock Redis timeout');
      }
      const count = (counters.get(key) || 0) + 1;
      counters.set(key, count);
      return { count, ttlMs: windowMs };
    },
    async acquireOrRenewLeaderLock(cityId, instanceId, ttlMs) {
      const now = Date.now();
      const existing = locks.get(cityId);
      if (existing && existing.expiresAtMs > now && existing.instanceId !== instanceId) {
        return false;
      }
      locks.set(cityId, { instanceId, expiresAtMs: now + ttlMs });
      return true;
    },
    async releaseLeaderLock(cityId, instanceId) {
      const existing = locks.get(cityId);
      if (existing && existing.instanceId === instanceId) {
        locks.delete(cityId);
        return true;
      }
      return false;
    },
    createPubSubClients() {
      throw new Error('Not needed in mock store');
    },
    async getRaw(key) {
      return counters.has(key) ? String(counters.get(key)) : null;
    },
    async ttl() {
      return 3600;
    },
    async deleteKeys(keys) {
      let deleted = 0;
      for (const k of keys) {
        if (counters.delete(k)) deleted += 1;
      }
      return deleted;
    },
    async waitUntilReady() {},
    async ping() {
      return true;
    },
    async disconnect() {}
  };
}

test('redactRedisUrl masks username and password credentials', () => {
  const safe = redactRedisUrl('rediss://alice:s3cr3tPass@redis.example.com:6380/0');
  assert.equal(safe.includes('s3cr3tPass'), false);
  assert.equal(safe.includes('alice'), false);
  assert.equal(safe.includes('redis.example.com:6380'), true);
});

test('UpstreamBudget with unreachable Redis + requirePersistent fails closed and flags persistenceDegraded', async () => {
  const brokenRedis = createMockRedisStore({ throwOnQuota: true });
  const budget = new UpstreamBudget({
    tomtomNonTileLimit: 100,
    tomtomTileLimit: 500,
    redisStore: brokenRedis,
    requirePersistent: true
  });

  const allowed = await budget.tryConsume('tomtomNonTile', 1);
  assert.equal(allowed, false);
  assert.equal(budget.persistenceDegraded, true);
  assert.equal(budget.snapshot().persistenceDegraded, true);
});

test('Distributed rate limiter enforces atomic limit across requests and falls back cleanly on Redis error', async () => {
  const mockStore = createMockRedisStore();
  let useBroken = false;
  const app = express();
  const limiter = createRateLimiter({
    windowMs: 60_000,
    max: 3,
    name: 'redis-test',
    getRedisStore: () => (useBroken ? createMockRedisStore({ throwOnRateLimit: true }) : mockStore)
  });
  app.get('/ping', limiter, (_req, res) => res.json({ ok: true }));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const statuses = [];
    for (let i = 0; i < 4; i += 1) {
      const r = await fetch(`${baseUrl}/ping`);
      statuses.push(r.status);
    }
    assert.deepEqual(statuses, [200, 200, 200, 429]);

    // When Redis throws, limiter falls back cleanly to local window instead of crashing or allowing infinite traffic
    useBroken = true;
    const fallbackStatuses = [];
    for (let i = 0; i < 4; i += 1) {
      const r = await fetch(`${baseUrl}/ping`);
      fallbackStatuses.push(r.status);
    }
    assert.deepEqual(fallbackStatuses, [200, 200, 200, 429]);
  } finally {
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Polling leader lock ensures only one replica polls upstream per city', async () => {
  const sharedStore = createMockRedisStore();
  const defaultCityId = getDefaultCityId();
  const defaultCity = getCity(defaultCityId);
  assert.ok(defaultCity);

  let upstreamCalls = 0;
  /** @type {typeof fetch} */
  const mockFetch = async (url) => {
    upstreamCalls += 1;
    const u = String(url);
    if (u.includes('open-meteo.com')) {
      return new Response(
        JSON.stringify({ current: { temperature_2m: 28, precipitation: 0, weather_code: 0 } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    return new Response(JSON.stringify({ incidents: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };

  const budgetA = new UpstreamBudget({ tomtomNonTileLimit: 500, tomtomTileLimit: 500 });
  const budgetB = new UpstreamBudget({ tomtomNonTileLimit: 500, tomtomTileLimit: 500 });
  const mgrA = createPollingManager({
    defaultCityId,
    defaultCity,
    listCities,
    getActiveConfig: () => ({ tomtomApiKey: '', dailyTomTomNonTileBudget: 500, requirePersistentBudget: false }),
    getFetchImpl: () => mockFetch,
    getUpstreamBudget: () => budgetA,
    getRedisStore: () => sharedStore,
    instanceId: 'replica-a',
    leaderLockTtlMs: 30_000
  });
  const mgrB = createPollingManager({
    defaultCityId,
    defaultCity,
    listCities,
    getActiveConfig: () => ({ tomtomApiKey: '', dailyTomTomNonTileBudget: 500, requirePersistentBudget: false }),
    getFetchImpl: () => mockFetch,
    getUpstreamBudget: () => budgetB,
    getRedisStore: () => sharedStore,
    instanceId: 'replica-b',
    leaderLockTtlMs: 30_000
  });

  await mgrA.refreshCityState(defaultCityId, { forceWeather: true });
  const callsAfterLeader = upstreamCalls;
  assert.equal(callsAfterLeader, 1);

  // Follower replica B skips upstream weather poll while replica A holds the lock
  await mgrB.refreshCityState(defaultCityId, { forceWeather: true });
  assert.equal(upstreamCalls, callsAfterLeader);

  await mgrA.releaseLeaderLocks();
  await mgrB.refreshCityState(defaultCityId, { forceWeather: true });
  assert.equal(upstreamCalls, callsAfterLeader + 1);
  await mgrB.releaseLeaderLocks();
});

test('createRedisStore waitUntilReady rejects cleanly and disconnect leaves zero hanging handles on unreachable host', async () => {
  const unreachable = createRedisStore('redis://127.0.0.1:1', {
    connectTimeoutMs: 150,
    commandTimeoutMs: 150
  });
  try {
    await assert.rejects(() => unreachable.waitUntilReady(150), /timed out|closed/i);
  } finally {
    await unreachable.disconnect();
  }
});

test(
  'Live Redis concurrency: 50 concurrent tryConsume calls across 2 UpstreamBudget instances cap strictly at 10',
  {
    skip: REDIS_URL
      ? false
      : 'REDIS_URL not set; skipping live Redis concurrency test (runs in CI with redis:7-alpine)'
  },
  async (t) => {
    const storeA = createRedisStore(REDIS_URL);
    const storeB = createRedisStore(REDIS_URL);
    const runId = crypto.randomBytes(6).toString('hex');
    const keyPrefix = `ngp:test:budget:${runId}`;
    const nowMs = Date.now();
    const secToCurrentUtcMidnight =
      nextUtcMidnightEpochSec(new Date(nowMs)) - Math.floor(nowMs / 1000);
    const fixedNowDate = new Date(secToCurrentUtcMidnight < 10 ? nowMs + 60_000 : nowMs);
    const fixedNow = () => fixedNowDate;
    const budgetKey = `${keyPrefix}:${fixedNowDate.toISOString().slice(0, 10)}:tomtomNonTile`;
    const rlKey = `ngp:test:rl:${runId}`;
    const leaderCity = `testcity-${runId}`;

    t.after(async () => {
      try {
        await storeA.deleteKeys([budgetKey, rlKey, `ngp:poll:leader:${leaderCity}`]);
      } catch (_) {
        // Ignore cleanup errors when Redis never became writable so disconnect always runs.
      } finally {
        await Promise.allSettled([storeA.disconnect(), storeB.disconnect()]);
      }
    });

    await Promise.all([storeA.waitUntilReady(), storeB.waitUntilReady()]);

    const pong = await storeA.ping();
    assert.equal(pong, true);

    const budgetA = new UpstreamBudget({
      tomtomNonTileLimit: 10,
      tomtomTileLimit: 100,
      redisStore: storeA,
      keyPrefix,
      requirePersistent: true,
      nowProvider: fixedNow
    });
    const budgetB = new UpstreamBudget({
      tomtomNonTileLimit: 10,
      tomtomTileLimit: 100,
      redisStore: storeB,
      keyPrefix,
      requirePersistent: true,
      nowProvider: fixedNow
    });

    const batch = [];
    for (let i = 0; i < 25; i += 1) {
      batch.push(budgetA.tryConsume('tomtomNonTile', 1));
      batch.push(budgetB.tryConsume('tomtomNonTile', 1));
    }
    const outcomes = await Promise.all(batch);
    const allowedCount = outcomes.filter((ok) => ok === true).length;
    const deniedCount = outcomes.filter((ok) => ok === false).length;

    assert.equal(allowedCount, 10);
    assert.equal(deniedCount, 40);
    assert.equal(await storeA.getRaw(budgetKey), '10');

    const ttlSec = await storeA.ttl(budgetKey);
    const expectedMaxTtl = secToCurrentUtcMidnight < 10 ? 86460 : 86400;
    assert.ok(
      ttlSec > 0 && ttlSec <= expectedMaxTtl,
      `Unexpected TTL ${ttlSec} vs next UTC midnight ${nextUtcMidnightEpochSec(fixedNow())}`
    );

    // Atomic rate-limit check across two connections
    const rlChecks = await Promise.all([
      storeA.consumeRateLimit(rlKey, 30_000),
      storeB.consumeRateLimit(rlKey, 30_000),
      storeA.consumeRateLimit(rlKey, 30_000)
    ]);
    assert.deepEqual(
      rlChecks.map((r) => r.count).sort((a, b) => a - b),
      [1, 2, 3]
    );

    // Distributed leader lock exclusion across two connections
    assert.equal(await storeA.acquireOrRenewLeaderLock(leaderCity, 'pod-a', 15_000), true);
    assert.equal(await storeB.acquireOrRenewLeaderLock(leaderCity, 'pod-b', 15_000), false);
    assert.equal(await storeA.releaseLeaderLock(leaderCity, 'pod-a'), true);
    assert.equal(await storeB.acquireOrRenewLeaderLock(leaderCity, 'pod-b', 15_000), true);
  }
);
