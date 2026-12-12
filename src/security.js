'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { z } = require('zod');
const { nextUtcMidnightEpochSec } = require('./redisStore');

const ALLOWED_UPSTREAM_HOSTS = new Set([
  'api.tomtom.com',
  'api.open-meteo.com',
  'air-quality-api.open-meteo.com'
]);

const DEFAULT_UPSTREAM_TIMEOUT_MS = 8000;
const MAX_XFF_HEADER_LENGTH = 2048;

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  TOMTOM_API_KEY: z.string().optional().default('').transform((v) => v.trim()),
  ALLOWED_ORIGIN: z
    .string()
    .optional()
    .default('*')
    .transform((v) => v.trim() || '*'),
  DAILY_TOMTOM_NON_TILE_BUDGET: z.coerce.number().int().min(10).max(100_000).default(2000),
  DAILY_TOMTOM_TILE_BUDGET: z.coerce.number().int().min(50).max(500_000).default(45_000),
  TRUST_PROXY: z
    .union([z.number().int().min(0).max(5), z.string()])
    .optional()
    .default('0')
    .transform((val, ctx) => {
      if (typeof val === 'number') {
        if (!Number.isInteger(val) || val < 0 || val > 5) {
          ctx.addIssue({
            code: 'custom',
            message: 'TRUST_PROXY must be an integer between 0 and 5'
          });
          return z.NEVER;
        }
        return val;
      }
      const trimmed = val.trim();
      if (trimmed === '') return 0;
      if (!/^\d+$/.test(trimmed)) {
        ctx.addIssue({
          code: 'custom',
          message: 'TRUST_PROXY must be an integer hop count (0-5); booleans or strings are rejected'
        });
        return z.NEVER;
      }
      const hops = Number(trimmed);
      if (hops < 0 || hops > 5) {
        ctx.addIssue({
          code: 'custom',
          message: 'TRUST_PROXY must be between 0 and 5'
        });
        return z.NEVER;
      }
      return hops;
    }),
  ALLOW_KEYLESS_START: z.string().optional().default(''),
  REQUIRE_PERSISTENT_BUDGET: z.string().optional().default(''),
  COLLECTOR_TOKEN: z.string().optional().default('').transform((v) => v.trim()),
  METRICS_TOKEN: z.string().optional().default('').transform((v) => v.trim()),
  CITY: z.string().optional(),
  BUDGET_STATE_FILE: z.string().optional().default('').transform((v) => v.trim()),
  REDIS_URL: z
    .string()
    .optional()
    .default('')
    .transform((v) => v.trim())
    .refine((v) => {
      if (!v) return true;
      try {
        const parsed = new URL(v);
        return parsed.protocol === 'redis:' || parsed.protocol === 'rediss:';
      } catch (_) {
        return false;
      }
    }, 'REDIS_URL must be a valid redis:// or rediss:// URL'),
  FORECAST_SERVICE_URL: z
    .string()
    .optional()
    .default('')
    .transform((v) => v.trim().replace(/\/+$/, ''))
    .refine((v) => {
      if (!v) return true;
      try {
        const parsed = new URL(v);
        return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.host);
      } catch (_) {
        return false;
      }
    }, 'FORECAST_SERVICE_URL must be a valid http:// or https:// URL')
});

/**
 * Parse and fail-closed validate environment configuration.
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 */
function loadConfig(env = process.env) {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration: ${msg}`);
  }

  const data = parsed.data;
  if (data.NODE_ENV === 'production') {
    if (data.ALLOWED_ORIGIN === '*') {
      throw new Error(
        'Fail-closed config error: ALLOWED_ORIGIN must be explicitly set (not "*") in production'
      );
    }
    if (!data.TOMTOM_API_KEY && data.ALLOW_KEYLESS_START !== 'true') {
      throw new Error(
        'Fail-closed config error: TOMTOM_API_KEY is required in production (or set ALLOW_KEYLESS_START=true)'
      );
    }
  }

  const allowedOrigins =
    data.ALLOWED_ORIGIN === '*'
      ? '*'
      : data.ALLOWED_ORIGIN.split(',')
          .map((s) => s.trim())
          .filter(Boolean);

  if (Array.isArray(allowedOrigins) && allowedOrigins.length === 0) {
    throw new Error('Fail-closed config error: ALLOWED_ORIGIN resolved to an empty list');
  }

  return {
    nodeEnv: data.NODE_ENV,
    port: data.PORT,
    tomtomApiKey: data.TOMTOM_API_KEY,
    allowedOriginRaw: data.ALLOWED_ORIGIN,
    allowedOrigins,
    dailyTomTomNonTileBudget: data.DAILY_TOMTOM_NON_TILE_BUDGET,
    dailyTomTomTileBudget: data.DAILY_TOMTOM_TILE_BUDGET,
    trustProxy: data.TRUST_PROXY,
    requirePersistentBudget:
      data.REQUIRE_PERSISTENT_BUDGET === 'true' || data.REQUIRE_PERSISTENT_BUDGET === '1',
    collectorToken: data.COLLECTOR_TOKEN,
    metricsToken: data.METRICS_TOKEN,
    city: data.CITY,
    budgetStateFile: data.BUDGET_STATE_FILE,
    redisUrl: data.REDIS_URL,
    forecastServiceUrl: data.FORECAST_SERVICE_URL
  };
}

const tileParamsSchema = z
  .object({
    z: z.coerce.number().int().min(0).max(19),
    x: z.coerce.number().int().min(0),
    y: z.coerce.number().int().min(0)
  })
  .strict()
  .refine(({ z: zoom, x, y }) => x < Math.pow(2, zoom) && y < Math.pow(2, zoom), {
    message: 'Tile coordinates out of bounds for zoom level'
  });

const cityIdParamSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9-]+$/);

const stateQuerySchema = z
  .object({
    city: cityIdParamSchema.optional(),
    collector: z.enum(['1', 'true']).optional()
  })
  .strict();

const tileQuerySchema = z
  .object({
    theme: z.enum(['light', 'dark']).optional(),
    v: z.string().max(32).optional(),
    city: cityIdParamSchema.optional()
  })
  .strict();

const searchQuerySchema = z
  .object({
    q: z.string().trim().min(2).max(100),
    city: cityIdParamSchema.optional()
  })
  .strict();

const forecastQuerySchema = z
  .object({
    horizon: z.coerce
      .number()
      .int()
      .refine((v) => v === 5 || v === 10 || v === 15, {
        message: 'horizon must be 5, 10, or 15'
      })
      .optional()
      .default(15),
    city: cityIdParamSchema.optional()
  })
  .strict();

/**
 * Build a strict coordinate-bounds Zod schema from a city's routing bbox.
 * @param {{ south: number, west: number, north: number, east: number }} bbox
 */
function createRouteQuerySchema(bbox) {
  return z
    .object({
      fromLat: z.coerce.number().min(bbox.south).max(bbox.north),
      fromLng: z.coerce.number().min(bbox.west).max(bbox.east),
      toLat: z.coerce.number().min(bbox.south).max(bbox.north),
      toLng: z.coerce.number().min(bbox.west).max(bbox.east),
      city: cityIdParamSchema.optional()
    })
    .strict();
}

/**
 * Redact API keys and query credentials from logs or error messages.
 * @param {unknown} input
 * @param {string} [extraSecret]
 */
function redactSecrets(input, extraSecret = '') {
  let out = String(input ?? '').replace(/(key|api_key|apikey|token)=([^&\s"']+)/gi, '$1=[REDACTED]');
  if (extraSecret && extraSecret.length >= 4) {
    out = out.replaceAll(extraSecret, '[REDACTED]');
  }
  return out;
}

/**
 * SSRF-guarded fetch wrapper restricted to HTTPS and allow-listed upstream hosts.
 * @param {string} urlString
 * @param {RequestInit & { timeoutMs?: number }} [options]
 * @param {typeof fetch} [fetchImpl]
 */
async function safeFetch(urlString, options = {}, fetchImpl = globalThis.fetch) {
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new Error('Invalid upstream URL');
  }

  if (parsed.protocol !== 'https:' || !ALLOWED_UPSTREAM_HOSTS.has(parsed.hostname)) {
    throw new Error(`Disallowed upstream host: ${parsed.hostname}`);
  }

  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_UPSTREAM_TIMEOUT_MS;
  const fetchOptions = { ...options };
  delete fetchOptions.timeoutMs;
  if (!fetchOptions.signal) {
    fetchOptions.signal = AbortSignal.timeout(timeoutMs);
  }

  return fetchImpl(parsed.toString(), fetchOptions);
}

/**
 * Normalize an IP address string (unwrapping ::ffff: IPv4-mapped IPv6 addresses).
 * Returns '' if the value is not a valid IPv4 or IPv6 literal.
 * @param {unknown} raw
 */
function normalizeIp(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return '';

  const lower = trimmed.toLowerCase();
  if (lower.startsWith('::ffff:')) {
    const v4 = trimmed.slice(7);
    if (net.isIPv4(v4)) return v4;
  }

  return net.isIP(trimmed) !== 0 ? lower : '';
}

/**
 * Return true if `rawIp` is a loopback or RFC1918/ULA private network address.
 * Used to restrict unauthenticated collector heartbeats when `COLLECTOR_TOKEN` is unset.
 * @param {unknown} rawIp
 */
function isPrivateOrLoopbackIp(rawIp) {
  const ip = normalizeIp(rawIp);
  if (!ip) return false;
  if (ip === '::1' || ip.startsWith('127.')) return true;
  if (ip.startsWith('10.') || ip.startsWith('192.168.')) return true;
  if (ip.startsWith('172.')) {
    const secondOctet = Number(ip.split('.')[1]);
    if (Number.isInteger(secondOctet) && secondOctet >= 16 && secondOctet <= 31) {
      return true;
    }
  }
  if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')) {
    return true;
  }
  return false;
}

/**
 * Resolve the true client IP from socket peer address and X-Forwarded-For using
 * an explicit trusted-proxy hop count (0 = ignore forwarding headers).
 * Walks right-to-left so spoofed leftmost X-Forwarded-For values are ignored, and
 * fails closed to the socket peer IP if X-Forwarded-For exceeds MAX_XFF_HEADER_LENGTH.
 * @param {{ remoteAddress?: unknown, xForwardedFor?: unknown, trustProxyHops?: number }} input
 */
function resolveClientIp({ remoteAddress, xForwardedFor, trustProxyHops = 0 }) {
  const peer = normalizeIp(remoteAddress) || 'unknown';
  const hops =
    Number.isInteger(trustProxyHops) && trustProxyHops > 0 ? Math.min(5, trustProxyHops) : 0;

  if (hops === 0 || !xForwardedFor) {
    return peer;
  }

  const rawHeader = Array.isArray(xForwardedFor) ? xForwardedFor.join(',') : String(xForwardedFor);
  if (rawHeader.length > MAX_XFF_HEADER_LENGTH) {
    return peer;
  }

  const xffTokens = rawHeader
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .slice(-32);

  if (xffTokens.length === 0) {
    return peer;
  }

  const chain = [...xffTokens, peer];
  const idx = Math.max(0, chain.length - 1 - hops);
  const candidate = normalizeIp(chain[idx]);
  return candidate || peer;
}

/**
 * Resolve normalized client IP address from an Express request.
 * @param {import('express').Request} req
 * @param {number} [trustProxyHops]
 */
function getClientIp(req, trustProxyHops = 0) {
  return resolveClientIp({
    remoteAddress: req.socket?.remoteAddress || req.ip,
    xForwardedFor: req.headers?.['x-forwarded-for'],
    trustProxyHops
  });
}

/**
 * Apply shared rate-limit headers and emit 429 when `count > max`.
 * @param {{ count: number, retrySec: number, max: number, name: string, res: import('express').Response, next: import('express').NextFunction }} opts
 */
function applyRateLimitOutcome({ count, retrySec, max, name, res, next }) {
  res.setHeader('X-RateLimit-Limit', String(max));
  res.setHeader('X-RateLimit-Remaining', String(Math.max(0, max - count)));

  if (count > max) {
    res.setHeader('Retry-After', String(retrySec));
    return res.status(429).json({
      error: `Rate limit exceeded for ${name}`,
      retryAfterSec: retrySec
    });
  }

  return next();
}

/**
 * Fixed-window per-IP rate limiter middleware with optional distributed Redis store
 * and bounded in-memory fallback.
 * @param {{
 *   windowMs: number,
 *   max: number,
 *   name?: string,
 *   getTrustProxy?: () => number,
 *   redisStore?: import('./redisStore').RedisStore | null,
 *   getRedisStore?: () => import('./redisStore').RedisStore | null
 * }} options
 */
function createRateLimiter({
  windowMs,
  max,
  name = 'api',
  getTrustProxy = () => 0,
  redisStore = null,
  getRedisStore
}) {
  /** @type {Map<string, { count: number, resetAt: number }>} */
  const buckets = new Map();
  const maxTrackedIps = 5000;
  const resolveStore =
    typeof getRedisStore === 'function' ? getRedisStore : () => redisStore;

  /**
   * @param {string} ip
   * @param {import('express').Response} res
   * @param {import('express').NextFunction} next
   */
  function runLocalLimit(ip, res, next) {
    const now = Date.now();
    let bucket = buckets.get(ip);

    if (!bucket || bucket.resetAt <= now) {
      if (!bucket && buckets.size >= maxTrackedIps) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) buckets.delete(oldestKey);
      }
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(ip, bucket);
    }

    bucket.count += 1;
    const retrySec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
    return applyRateLimitOutcome({
      count: bucket.count,
      retrySec,
      max,
      name,
      res,
      next
    });
  }

  /**
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   * @param {import('express').NextFunction} next
   */
  function middleware(req, res, next) {
    const ip = getClientIp(req, getTrustProxy());
    const activeStore = resolveStore();
    if (!activeStore) {
      return runLocalLimit(ip, res, next);
    }

    activeStore
      .consumeRateLimit(`ngp:rl:${name}:${ip}`, windowMs)
      .then(({ count, ttlMs }) => {
        const retrySec = Math.max(1, Math.ceil(ttlMs / 1000));
        return applyRateLimitOutcome({ count, retrySec, max, name, res, next });
      })
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(
          JSON.stringify({
            level: 'warn',
            component: 'RateLimiter',
            event: 'redis_rate_limit_fallback',
            bucket: name,
            error: message
          })
        );
        return runLocalLimit(ip, res, next);
      });
    return undefined;
  }

  middleware.reset = () => buckets.clear();
  return middleware;
}

/**
 * Per-IP concurrent Socket.IO connection limiter using resolved proxy-aware IP.
 * @param {{ maxPerIp: number, getTrustProxy?: () => number }} options
 */
function createSocketIpLimiter({ maxPerIp, getTrustProxy = () => 0 }) {
  /** @type {Map<string, number>} */
  const countsByIp = new Map();

  /**
   * @param {import('socket.io').Socket} socket
   * @param {(err?: Error) => void} next
   */
  function middleware(socket, next) {
    const ip = resolveClientIp({
      remoteAddress: socket.handshake?.address,
      xForwardedFor: socket.handshake?.headers?.['x-forwarded-for'],
      trustProxyHops: getTrustProxy()
    });
    const count = countsByIp.get(ip) || 0;
    if (count >= maxPerIp) {
      return next(new Error('Too many concurrent connections from this IP'));
    }
    countsByIp.set(ip, count + 1);
    socket.once('disconnect', () => {
      const nextCount = (countsByIp.get(ip) || 1) - 1;
      if (nextCount <= 0) countsByIp.delete(ip);
      else countsByIp.set(ip, nextCount);
    });
    return next();
  }

  middleware.reset = () => countsByIp.clear();
  /** @param {string} ip */
  middleware.getCount = (ip) => countsByIp.get(ip) || 0;
  return middleware;
}

/**
 * Global daily upstream call budget tracker (UTC day rollover).
 * Supports atomic distributed Redis quotas via Lua (`redisStore`) as well as
 * atomic local JSON persistence (`stateFilePath`) for single-instance deployments.
 */
class UpstreamBudget {
  /**
   * @param {{
   *   tomtomNonTileLimit: number,
   *   tomtomTileLimit: number,
   *   stateFilePath?: string | null,
   *   redisStore?: import('./redisStore').RedisStore | null,
   *   keyPrefix?: string,
   *   requirePersistent?: boolean,
   *   nowProvider?: () => Date
   * }} limits
   */
  constructor({
    tomtomNonTileLimit,
    tomtomTileLimit,
    stateFilePath = null,
    redisStore = null,
    keyPrefix = 'ngp:budget',
    requirePersistent = false,
    nowProvider = () => new Date()
  }) {
    this.tomtomNonTileLimit = tomtomNonTileLimit;
    this.tomtomTileLimit = tomtomTileLimit;
    this.redisStore = redisStore || null;
    this.keyPrefix =
      typeof keyPrefix === 'string' && keyPrefix.trim() ? keyPrefix.trim() : 'ngp:budget';
    this.stateFilePath =
      !this.redisStore && typeof stateFilePath === 'string' && stateFilePath.trim()
        ? stateFilePath.trim()
        : null;
    this.requirePersistent = Boolean(requirePersistent);
    this._now = typeof nowProvider === 'function' ? nowProvider : () => new Date();
    this.day = this._now().toISOString().slice(0, 10);
    this.counts = {
      tomtomNonTile: 0,
      tomtomTile: 0,
      openMeteo: 0
    };
    this.persistenceDegraded = false;
    /** @type {string | null} */
    this.lastPersistenceError = null;

    if (this.requirePersistent && !this.stateFilePath && !this.redisStore) {
      this.persistenceDegraded = true;
      this.lastPersistenceError =
        'REQUIRE_PERSISTENT_BUDGET=true requires REDIS_URL or BUDGET_STATE_FILE';
      throw new Error(this.lastPersistenceError);
    }

    if (!this.redisStore) {
      this._loadFromDisk();
      if (this.requirePersistent) {
        this._persist();
      }
    }
  }

  /**
   * @param {string} event
   * @param {unknown} err
   */
  _logPersistenceError(event, err) {
    const message = err instanceof Error ? err.message : String(err);
    this.persistenceDegraded = true;
    this.lastPersistenceError = message;
    console.error(
      JSON.stringify({
        level: 'error',
        component: 'UpstreamBudget',
        event,
        backend: this.redisStore ? 'redis' : 'file',
        path: this.stateFilePath,
        error: message
      })
    );
  }

  _loadFromDisk() {
    if (!this.stateFilePath) return;
    try {
      if (!fs.existsSync(this.stateFilePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.stateFilePath, 'utf8'));
      if (
        !raw ||
        typeof raw !== 'object' ||
        Array.isArray(raw) ||
        typeof raw.day !== 'string' ||
        !raw.counts ||
        typeof raw.counts !== 'object' ||
        Array.isArray(raw.counts)
      ) {
        throw new Error('Corrupt budget state file schema');
      }
      if (raw.day !== this.day) return;
      for (const key of /** @type {const} */ (['tomtomNonTile', 'tomtomTile', 'openMeteo'])) {
        const val = Number(raw.counts[key]);
        if (!Number.isInteger(val) || val < 0) {
          throw new Error(`Invalid persisted counter "${key}"`);
        }
        this.counts[key] = val;
      }
      this.persistenceDegraded = false;
      this.lastPersistenceError = null;
    } catch (err) {
      this._logPersistenceError('budget_load_failed', err);
      if (this.requirePersistent) {
        throw err;
      }
    }
  }

  _persist() {
    if (this.redisStore || !this.stateFilePath) return;
    const tmpPath = `${this.stateFilePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.stateFilePath), { recursive: true });
      const payload = JSON.stringify({
        day: this.day,
        counts: { ...this.counts },
        updatedAt: this._now().toISOString()
      });
      fs.writeFileSync(tmpPath, payload, 'utf8');
      fs.renameSync(tmpPath, this.stateFilePath);
      this.persistenceDegraded = false;
      this.lastPersistenceError = null;
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch (_) {
        // ignore cleanup error
      }
      this._logPersistenceError('budget_persist_failed', err);
      if (this.requirePersistent) {
        throw err;
      }
    }
  }

  _rolloverIfNeeded(now = this._now()) {
    const today = now.toISOString().slice(0, 10);
    if (today !== this.day) {
      this.day = today;
      this.counts = { tomtomNonTile: 0, tomtomTile: 0, openMeteo: 0 };
      if (!this.redisStore) {
        this._persist();
      }
    }
  }

  /**
   * @param {'tomtomNonTile' | 'tomtomTile' | 'openMeteo'} kind
   * @returns {number}
   */
  _limitForKind(kind) {
    if (kind === 'tomtomNonTile') return this.tomtomNonTileLimit;
    if (kind === 'tomtomTile') return this.tomtomTileLimit;
    return -1;
  }

  /**
   * @param {'tomtomNonTile' | 'tomtomTile' | 'openMeteo'} kind
   * @param {number} [amount]
   * @returns {{ allowed: 0 | 1, used: number, remaining: number }}
   */
  _tryConsumeLocalDetailed(kind, amount = 1) {
    this._rolloverIfNeeded();
    const limit = this._limitForKind(kind);
    const current = this.counts[kind];
    if (limit >= 0 && current + amount > limit) {
      return {
        allowed: 0,
        used: current,
        remaining: Math.max(0, limit - current)
      };
    }
    this.counts[kind] = current + amount;
    this._persist();
    const used = this.counts[kind];
    return {
      allowed: 1,
      used,
      remaining: limit >= 0 ? Math.max(0, limit - used) : -1
    };
  }

  /**
   * Attempt to reserve `amount` upstream calls and return full quota telemetry.
   * Uses an atomic Lua script when backed by Redis, failing closed if
   * `requirePersistent` is true and Redis is unreachable.
   * @param {'tomtomNonTile' | 'tomtomTile' | 'openMeteo'} kind
   * @param {number} [amount]
   * @returns {Promise<{ allowed: 0 | 1, used: number, remaining: number }>}
   */
  async tryConsumeDetailed(kind, amount = 1) {
    if (!this.redisStore) {
      return this._tryConsumeLocalDetailed(kind, amount);
    }

    const now = this._now();
    this._rolloverIfNeeded(now);
    const limit = this._limitForKind(kind);
    const key = `${this.keyPrefix}:${this.day}:${kind}`;
    const expireAt = nextUtcMidnightEpochSec(now);
    try {
      const outcome = await this.redisStore.consumeQuota(key, amount, limit, expireAt);
      this.counts[kind] = outcome.used;
      this.persistenceDegraded = false;
      this.lastPersistenceError = null;
      return outcome;
    } catch (err) {
      this._logPersistenceError('redis_quota_consume_failed', err);
      if (this.requirePersistent) {
        return { allowed: 0, used: this.counts[kind], remaining: 0 };
      }
      return this._tryConsumeLocalDetailed(kind, amount);
    }
  }

  /**
   * Attempt to reserve `amount` upstream calls for a bucket.
   * Returns synchronously in local mode or a Promise when backed by Redis.
   * @param {'tomtomNonTile' | 'tomtomTile' | 'openMeteo'} kind
   * @param {number} [amount]
   * @returns {boolean | Promise<boolean>}
   */
  tryConsume(kind, amount = 1) {
    if (!this.redisStore) {
      return this._tryConsumeLocalDetailed(kind, amount).allowed === 1;
    }
    return this.tryConsumeDetailed(kind, amount).then((outcome) => outcome.allowed === 1);
  }

  /**
   * @param {{ persist?: boolean }} [opts]
   */
  reset({ persist = true } = {}) {
    this.day = this._now().toISOString().slice(0, 10);
    this.counts = { tomtomNonTile: 0, tomtomTile: 0, openMeteo: 0 };
    this.persistenceDegraded = false;
    this.lastPersistenceError = null;
    if (persist) {
      this._persist();
    }
  }

  snapshot() {
    this._rolloverIfNeeded();
    return {
      day: this.day,
      ...this.counts,
      persistenceDegraded: this.persistenceDegraded,
      limits: {
        tomtomNonTile: this.tomtomNonTileLimit,
        tomtomTile: this.tomtomTileLimit
      }
    };
  }
}

/**
 * Bounded circular latency tracker reporting p95 response times.
 */
class LatencyTracker {
  /**
   * @param {number} [capacity]
   */
  constructor(capacity = 500) {
    this.capacity = Math.max(10, capacity);
    /** @type {number[]} */
    this.samples = [];
  }

  /**
   * @param {number} ms
   */
  record(ms) {
    if (!Number.isFinite(ms) || ms < 0) return;
    if (this.samples.length >= this.capacity) {
      this.samples.shift();
    }
    this.samples.push(ms);
  }

  p95Ms() {
    if (this.samples.length === 0) return 0;
    const sorted = [...this.samples].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
    return Math.round(sorted[idx] * 10) / 10;
  }

  reset() {
    this.samples = [];
  }
}

/**
 * Constant-time verification of a `Bearer <token>` Authorization header.
 * Returns false whenever expectedToken is empty or the header format does not match.
 * @param {unknown} authHeader
 * @param {unknown} expectedToken
 */
function isValidBearerToken(authHeader, expectedToken) {
  if (typeof expectedToken !== 'string' || expectedToken.length === 0) return false;
  if (typeof authHeader !== 'string') return false;
  const prefix = 'Bearer ';
  if (!authHeader.startsWith(prefix)) return false;
  const presented = authHeader.slice(prefix.length).trim();
  if (!presented) return false;
  const presentedDigest = crypto.createHash('sha256').update(presented).digest();
  const expectedDigest = crypto.createHash('sha256').update(expectedToken).digest();
  return crypto.timingSafeEqual(presentedDigest, expectedDigest);
}

module.exports = {
  ALLOWED_UPSTREAM_HOSTS,
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  MAX_XFF_HEADER_LENGTH,
  loadConfig,
  isValidBearerToken,
  cityIdParamSchema,
  stateQuerySchema,
  tileParamsSchema,
  tileQuerySchema,
  searchQuerySchema,
  forecastQuerySchema,
  createRouteQuerySchema,
  redactSecrets,
  safeFetch,
  normalizeIp,
  isPrivateOrLoopbackIp,
  resolveClientIp,
  getClientIp,
  createRateLimiter,
  createSocketIpLimiter,
  UpstreamBudget,
  LatencyTracker
};
