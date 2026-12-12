'use strict';

try {
  if (typeof process.loadEnvFile === 'function') {
    process.loadEnvFile();
  }
} catch (_) {
  // .env is optional; environment variables may be injected directly.
}

const http = require('node:http');
const path = require('node:path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { Server } = require('socket.io');
const { LruCache } = require('./src/lru');
const { MetricsRegistry, normalizeRoute } = require('./src/metrics');
const { createRedisStore } = require('./src/redisStore');
const { getCity, hasCity, listCities, getDefaultCityId } = require('./src/cityRegistry');
const {
  haversineMeters,
  pointToSegmentDistanceMeters,
  pointToLineStringDistanceMeters,
  normalizeIncidentGeometry,
  extractIncidentPoint,
  distanceToIncidentMeters
} = require('./src/geo');
const {
  LOW_CONFIDENCE_THRESHOLD,
  findNearestPoliceStation,
  describeWeatherCode,
  computeTrend,
  predictDeployments
} = require('./src/advisory');
const {
  STALE_GRACE_MS,
  UPSTREAM_TIMEOUT_MS,
  FEED_HEALTH_MIN_COMPLETENESS_PCT,
  COLLECTOR_HEARTBEAT_TTL_MS,
  computeStaleThresholdMs,
  computeFreshness,
  computeFeedHealthAndJunctions,
  createPollingManager
} = require('./src/polling');
const {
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
  getClientIp,
  isPrivateOrLoopbackIp,
  createRateLimiter,
  createSocketIpLimiter,
  UpstreamBudget,
  LatencyTracker
} = require('./src/security');

let activeConfig = loadConfig();
let fetchImpl = globalThis.fetch;
let getCityImpl = getCity;
let hasCityImpl = hasCity;

const PORT = activeConfig.port;
const defaultCityId = getDefaultCityId();
const defaultCity = /** @type {NonNullable<ReturnType<typeof getCity>>} */ (getCity(defaultCityId));
/** @type {Map<string, ReturnType<typeof createRouteQuerySchema>>} */
const routeSchemasByCity = new Map();
for (const city of listCities()) {
  if (city) {
    routeSchemasByCity.set(city.id, createRouteQuerySchema(city.routeBbox));
  }
}

const TILE_CACHE_TTL_MS = 120 * 1000;
const TILE_CACHE_MAX_ENTRIES = 500;
const BASEMAP_CACHE_TTL_MS = 10 * 60 * 1000;
const BASEMAP_CACHE_MAX_ENTRIES = 800;
const SEARCH_CACHE_TTL_MS = 5 * 60 * 1000;
const SEARCH_CACHE_MAX_ENTRIES = 300;
const MAX_SOCKETS_PER_IP = 8;

const getTomTomKey = () => activeConfig.tomtomApiKey;
/** @param {unknown} text */
const redactKey = (text) => redactSecrets(text, getTomTomKey());

/** @param {string} url */
async function fetchJson(url) {
  const res = await safeFetch(url, { timeoutMs: UPSTREAM_TIMEOUT_MS }, fetchImpl);
  if (!res.ok) {
    throw new Error(`Upstream HTTP ${res.status}`);
  }
  return res.json();
}

// ── Express & Socket.IO Setup ──
const app = express();
const server = http.createServer(app);
const latencyTracker = new LatencyTracker(500);
const prometheusMetrics = new MetricsRegistry();

const shouldInitRedis =
  Boolean(activeConfig.redisUrl) &&
  (activeConfig.nodeEnv !== 'test' || process.env.ENABLE_REDIS_IN_TEST === 'true');
/** @type {import('./src/redisStore').RedisStore | null} */
const redisStore = shouldInitRedis ? createRedisStore(activeConfig.redisUrl) : null;

const defaultBudgetStateFile =
  redisStore || activeConfig.nodeEnv === 'test'
    ? null
    : activeConfig.budgetStateFile || path.join(__dirname, 'data', 'runtime', 'upstream-budget.json');
const upstreamBudget = new UpstreamBudget({
  tomtomNonTileLimit: activeConfig.dailyTomTomNonTileBudget,
  tomtomTileLimit: activeConfig.dailyTomTomTileBudget,
  stateFilePath: defaultBudgetStateFile,
  redisStore,
  requirePersistent: activeConfig.requirePersistentBudget
});

class HttpError extends Error {
  /**
   * @param {number} statusCode
   * @param {string} message
   */
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

const helmetMiddleware = /** @type {any} */ (helmet);

app.disable('x-powered-by');
app.set('trust proxy', activeConfig.trustProxy > 0 ? activeConfig.trustProxy : false);
app.use(
  helmetMiddleware({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", 'https://unpkg.com'],
        styleSrc: ["'self'", 'https://unpkg.com', 'https://fonts.googleapis.com'],
        styleSrcAttr: ["'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'https://tile.openstreetmap.org'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        connectSrc: ["'self'", 'ws:', 'wss:'],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"]
      }
    },
    crossOriginEmbedderPolicy: false,
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' }
  })
);

/**
 * @param {string | undefined} origin
 * @param {(err: Error | null, allow?: boolean) => void} callback
 */
function resolveCorsOrigin(origin, callback) {
  if (!origin || activeConfig.allowedOrigins === '*') {
    return callback(null, true);
  }
  if (Array.isArray(activeConfig.allowedOrigins) && activeConfig.allowedOrigins.includes(origin)) {
    return callback(null, true);
  }
  return callback(new Error('Origin not allowed by CORS'));
}

app.use(cors({ origin: resolveCorsOrigin }));
app.use(express.json({ limit: '16kb' }));
app.use((/** @type {import('express').Request} */ req, /** @type {import('express').Response} */ res, /** @type {import('express').NextFunction} */ next) => {
  const start = performance.now();
  res.on('finish', () => {
    const durationMs = performance.now() - start;
    latencyTracker.record(durationMs);
    prometheusMetrics.observeHttpRequest(
      req.method,
      normalizeRoute(req),
      res.statusCode,
      durationMs / 1000
    );
  });
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

const io = new Server(server, {
  cors: { origin: resolveCorsOrigin, methods: ['GET'] }
});

if (redisStore) {
  const { createAdapter } = require('@socket.io/redis-adapter');
  const { pubClient, subClient } = redisStore.createPubSubClients();
  io.adapter(createAdapter(pubClient, subClient));
}

// ── Live State, Polling & Bounded LRU Caches ──
const tileCache = new LruCache({
  maxEntries: TILE_CACHE_MAX_ENTRIES,
  defaultTtlMs: TILE_CACHE_TTL_MS
});
const basemapTileCache = new LruCache({
  maxEntries: BASEMAP_CACHE_MAX_ENTRIES,
  defaultTtlMs: BASEMAP_CACHE_TTL_MS
});
const searchCache = new LruCache({
  maxEntries: SEARCH_CACHE_MAX_ENTRIES,
  defaultTtlMs: SEARCH_CACHE_TTL_MS
});

const polling = createPollingManager({
  defaultCityId,
  defaultCity,
  listCities,
  getActiveConfig: () => activeConfig,
  getFetchImpl: () => fetchImpl,
  getUpstreamBudget: () => upstreamBudget,
  getRedisStore: () => redisStore,
  onStateEmit: (_cityId, snapshot) => {
    io.emit('traffic:state', snapshot);
  },
  isSocketActive: () => io.engine.clientsCount > 0
});

const socketIpLimiter = createSocketIpLimiter({
  maxPerIp: MAX_SOCKETS_PER_IP,
  getTrustProxy: () => activeConfig.trustProxy
});
io.use(socketIpLimiter);

io.on('connection', (socket) => {
  socket.emit('traffic:state', polling.getCityStateSnapshot(defaultCityId));
  polling.triggerMissingOrExpiredRefreshes();
});

// ── Rate Limiters & Request Helpers ──
const getTrustProxy = () => activeConfig.trustProxy;
const getRedisStore = () => redisStore;
const healthLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 120,
  name: 'health',
  getTrustProxy,
  getRedisStore
});
const apiLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 120,
  name: 'api',
  getTrustProxy,
  getRedisStore
});
const basemapTileLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 600,
  name: 'basemap-tiles',
  getTrustProxy,
  getRedisStore
});
const trafficTileLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 600,
  name: 'traffic-tiles',
  getTrustProxy,
  getRedisStore
});
const searchLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 40,
  name: 'search',
  getTrustProxy,
  getRedisStore
});
const routeLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 20,
  name: 'route',
  getTrustProxy,
  getRedisStore
});

/**
 * Authorize background collector heartbeats via bearer token (`COLLECTOR_TOKEN`) or
 * internal loopback/private network IP when unset.
 * @param {import('express').Request} req
 */
function isAuthorizedCollectorRequest(req) {
  if (activeConfig.collectorToken) {
    if (isValidBearerToken(req.headers.authorization, activeConfig.collectorToken)) {
      return { ok: true, status: 200 };
    }
    return { ok: false, status: 401 };
  }
  const clientIp = getClientIp(req, activeConfig.trustProxy);
  if (isPrivateOrLoopbackIp(clientIp)) {
    return { ok: true, status: 200 };
  }
  return { ok: false, status: 403 };
}

/**
 * Resolve optional `?city=` query parameter via strict schema + allow-list.
 * @param {unknown} rawCity
 */
function resolveRequestedCityId(rawCity) {
  if (rawCity === undefined) return defaultCityId;
  if (typeof rawCity !== 'string') return null;
  if (!cityIdParamSchema.safeParse(rawCity).success) return null;
  return hasCityImpl(rawCity) ? rawCity : null;
}

// ── Probe Routes (/health/live, /health/ready, /metrics) ──
app.get('/health/live', healthLimiter, (_req, res) => {
  return res.status(200).json({ status: 'live' });
});

app.get('/health/ready', healthLimiter, (_req, res) => {
  /** @type {string[]} */
  const reasons = [];
  if (upstreamBudget.persistenceDegraded) {
    reasons.push('budget_persistence_degraded');
  }
  const defaultState = polling.getCityState(defaultCityId);
  if (!defaultState) {
    reasons.push('missing_default_city_state');
  } else if (
    Boolean(getTomTomKey()) &&
    polling.isPollingActive() &&
    defaultState.hasAttemptedRefresh
  ) {
    const snap = polling.getCityStateSnapshot(defaultCityId);
    if (snap.feedHealth.status === 'stale') {
      reasons.push('flow_feed_stale');
    }
  }
  if (reasons.length > 0) {
    return res.status(503).json({ status: 'not_ready', reasons });
  }
  return res.status(200).json({ status: 'ready' });
});

app.get('/metrics', healthLimiter, (req, res) => {
  if (activeConfig.metricsToken) {
    if (!isValidBearerToken(req.headers.authorization, activeConfig.metricsToken)) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return res.status(401).json({ error: 'Unauthorized' });
    }
  } else if (activeConfig.nodeEnv === 'production') {
    const clientIp = getClientIp(req, activeConfig.trustProxy);
    if (!isPrivateOrLoopbackIp(clientIp)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
  }

  const budgetSnap = upstreamBudget.snapshot();
  const quotaRemaining = {
    tomtomNonTile: Math.max(0, budgetSnap.limits.tomtomNonTile - budgetSnap.tomtomNonTile),
    tomtomTile: Math.max(0, budgetSnap.limits.tomtomTile - budgetSnap.tomtomTile)
  };
  /** @type {Record<string, number>} */
  const cityCompleteness = {};
  for (const city of listCities()) {
    if (!city) continue;
    const snap = polling.getCityStateSnapshot(city.id);
    cityCompleteness[city.id] = snap.feedHealth?.completenessPct ?? 0;
  }
  const tileStats = tileCache.stats();
  const baseStats = basemapTileCache.stats();
  const searchStats = searchCache.stats();
  const totalHits = tileStats.hits + baseStats.hits + searchStats.hits;
  const totalLookups = totalHits + tileStats.misses + baseStats.misses + searchStats.misses;
  const lruHitRatio = totalLookups === 0 ? 0 : totalHits / totalLookups;

  const text = prometheusMetrics.renderPrometheus({
    quotaRemaining,
    cityCompleteness,
    connectedClients: io.engine.clientsCount,
    lruHitRatio
  });
  res.status(200);
  res.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
  return res.end(text);
});

// ── API Routes ──
app.get('/api/cities', apiLimiter, (_req, res) => {
  const registered = listCities().filter(
    /** @param {any} c @returns {c is NonNullable<ReturnType<typeof getCity>>} */
    (c) => Boolean(c)
  );
  const ids = registered.map((city) => city.id);
  const cities = registered.map((city) => ({
    id: city.id,
    name: city.name,
    status: city.status,
    junctions: city.junctions.length,
    keyJunctions: city.junctions.filter((/** @type {any} */ j) => j.key === true).length,
    stations: city.policeStations.length,
    landmarks: city.landmarks.length
  }));
  return res.json({ defaultCityId, ids, cities });
});

app.get('/api/cities/:id', apiLimiter, (req, res) => {
  const idParsed = cityIdParamSchema.safeParse(req.params.id);
  const city = idParsed.success ? getCityImpl(idParsed.data) : undefined;
  if (!city) {
    return res.status(404).json({ error: 'City not found' });
  }
  return res.json({
    id: city.id,
    name: city.name,
    country: city.country,
    timezone: city.timezone,
    locale: city.locale,
    status: city.status,
    tomtomView: city.tomtomView,
    map: city.map,
    routeBbox: city.routeBbox,
    search: city.search,
    incidents: city.incidents,
    landmarks: city.landmarks,
    junctions: city.junctions,
    policeStations: city.policeStations,
    thresholds: city.thresholds,
    sources: city.sources
  });
});

app.get('/api/state', apiLimiter, (req, res) => {
  const parsed = stateQuerySchema.safeParse(req.query);
  const cityId = parsed.success ? parsed.data.city || defaultCityId : null;
  if (!cityId || !hasCityImpl(cityId)) {
    return res.status(400).json({ error: 'Unknown or invalid city parameter' });
  }
  if (
    parsed.success &&
    (parsed.data.collector === '1' || parsed.data.collector === 'true') &&
    cityId === defaultCityId &&
    isAuthorizedCollectorRequest(req).ok
  ) {
    const now = Date.now();
    polling.touchCollectorHeartbeat(now);
    polling.triggerMissingOrExpiredRefreshes(now);
  }
  return res.json(polling.getCityStateSnapshot(cityId));
});

app.post('/api/collector/heartbeat', apiLimiter, (req, res) => {
  const auth = isAuthorizedCollectorRequest(req);
  if (!auth.ok) {
    if (auth.status === 401) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return res.status(401).json({ error: 'Unauthorized' });
    }
    return res.status(403).json({ error: 'Forbidden' });
  }
  const now = Date.now();
  const untilMs = polling.touchCollectorHeartbeat(now);
  polling.triggerMissingOrExpiredRefreshes(now);
  return res.json({
    ok: true,
    city: defaultCityId,
    activeCollectorUntil: new Date(untilMs).toISOString(),
    ttlMs: COLLECTOR_HEARTBEAT_TTL_MS
  });
});

app.get('/api/health', healthLimiter, (req, res) => {
  const parsed = stateQuerySchema.safeParse(req.query);
  const cityId = parsed.success ? parsed.data.city || defaultCityId : null;
  if (!cityId || !hasCityImpl(cityId)) {
    return res.status(400).json({ error: 'Unknown or invalid city parameter' });
  }
  const cityState = polling.getCityState(cityId);
  if (!cityState) {
    return res.status(400).json({ error: 'Unknown or invalid city parameter' });
  }
  const tomtomConfigured = Boolean(getTomTomKey());
  const budgetPersistenceDegraded = upstreamBudget.persistenceDegraded;
  const collectorActive = polling.isCollectorActive();
  if (!cityState.polled) {
    return res.json({
      status: 'ok',
      city: cityId,
      defaultCityId,
      tomtomConfigured,
      monitoredJunctions: cityState.monitoredJunctions.length,
      polled: false,
      stale: true,
      lastSuccessAt: null,
      flowIntervalMs: null,
      budgetPersistenceDegraded,
      collectorActive
    });
  }
  const snap = polling.getCityStateSnapshot(cityId);
  const schedule = polling.getPollSchedule();
  return res.json({
    status: 'ok',
    city: cityId,
    defaultCityId,
    tomtomConfigured,
    monitoredJunctions: cityState.monitoredJunctions.length,
    polled: true,
    stale: snap.stale,
    lastSuccessAt: snap.lastSuccessAt,
    flowIntervalMs: schedule.flowIntervalMs,
    budgetPersistenceDegraded,
    collectorActive
  });
});

app.get('/api/metrics', healthLimiter, (req, res) => {
  if (!activeConfig.metricsToken) {
    return res.status(404).json({ error: 'Not found' });
  }
  if (!isValidBearerToken(req.headers.authorization, activeConfig.metricsToken)) {
    res.setHeader('WWW-Authenticate', 'Bearer');
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const parsed = stateQuerySchema.safeParse(req.query);
  const cityId = parsed.success ? parsed.data.city || defaultCityId : null;
  if (!cityId || !hasCityImpl(cityId)) {
    return res.status(400).json({ error: 'Unknown or invalid city parameter' });
  }
  const snap = polling.getCityStateSnapshot(cityId);
  const schedule = polling.getPollSchedule();
  return res.json({
    status: 'ok',
    city: cityId,
    defaultCityId,
    polledCities: [defaultCityId],
    activeClients: io.engine.clientsCount,
    collectorActive: polling.isCollectorActive(),
    alertsCount: snap.predictions.length,
    weatherLoaded: Boolean(snap.weather),
    updatedAt: snap.updatedAt,
    staleSources: snap.staleSources,
    feedHealth: snap.feedHealth,
    pollSchedule: schedule,
      metrics: {
      p95LatencyMs: latencyTracker.p95Ms(),
      trafficTileCache: tileCache.stats(),
      basemapTileCache: basemapTileCache.stats(),
      searchCache: searchCache.stats(),
      upstreamToday: upstreamBudget.snapshot()
    }
  });
});

app.get('/tiles/basemap/:z/:x/:y.png', basemapTileLimiter, async (req, res) => {
  const paramsParsed = tileParamsSchema.safeParse(req.params);
  const queryParsed = tileQuerySchema.safeParse(req.query);
  if (!paramsParsed.success || !queryParsed.success) {
    return res.status(400).json({ error: 'Invalid tile coordinates or parameters' });
  }

  const cityId = queryParsed.data.city || defaultCityId;
  const city = getCityImpl(cityId);
  if (!city) {
    return res.status(400).json({ error: 'Unknown or invalid city parameter' });
  }

  const key = getTomTomKey();
  if (!key) {
    return res.status(204).end();
  }

  const { z, x, y } = paramsParsed.data;
  const theme = queryParsed.data.theme === 'dark' ? 'dark' : 'light';
  const style = theme === 'dark' ? 'night' : 'main';
  const viewTag = city.tomtomView || 'default';
  const cacheKey = `${viewTag}/${theme}/${z}/${x}/${y}`;

  try {
    const { value: buffer } = await basemapTileCache.dedupeFetch(
      cacheKey,
      async () => {
        if (!(await upstreamBudget.tryConsume('tomtomTile', 1))) {
          throw new HttpError(503, 'Daily TomTom tile quota exceeded');
        }
        const viewParam = city.tomtomView ? `&view=${encodeURIComponent(city.tomtomView)}` : '';
        const upstreamUrl =
          `https://api.tomtom.com/map/1/tile/basic/${style}/${z}/${x}/${y}.png` +
          `?tileSize=512${viewParam}&key=${encodeURIComponent(key)}`;
        const upstream = await safeFetch(upstreamUrl, { timeoutMs: UPSTREAM_TIMEOUT_MS }, fetchImpl);
        if (!upstream.ok) {
          const errText = redactKey(await upstream.text().catch(() => ''));
          console.warn('TomTom basemap tile error:', upstream.status, errText);
          throw new HttpError(upstream.status === 404 ? 204 : 502, `Upstream HTTP ${upstream.status}`);
        }
        return Buffer.from(await upstream.arrayBuffer());
      },
      BASEMAP_CACHE_TTL_MS
    );

    res.set('Content-Type', 'image/png');
    res.set('Cache-Control', 'public, max-age=600');
    return res.send(buffer);
  } catch (err) {
    const status = err instanceof HttpError ? err.statusCode : 502;
    return res.status(status).end();
  }
});

app.get('/tiles/traffic/:z/:x/:y.png', trafficTileLimiter, async (req, res) => {
  const paramsParsed = tileParamsSchema.safeParse(req.params);
  const queryParsed = tileQuerySchema.safeParse(req.query);
  if (!paramsParsed.success || !queryParsed.success) {
    return res.status(400).json({ error: 'Invalid tile coordinates or parameters' });
  }

  const cityId = queryParsed.data.city || defaultCityId;
  const city = getCityImpl(cityId);
  if (!city) {
    return res.status(400).json({ error: 'Unknown or invalid city parameter' });
  }

  const key = getTomTomKey();
  if (!key) {
    return res.status(204).end();
  }

  const { z, x, y } = paramsParsed.data;
  const theme = queryParsed.data.theme === 'dark' ? 'dark' : 'light';
  const style = theme === 'dark' ? 'relative0-dark' : 'relative0';
  const viewTag = city.tomtomView || 'default';
  const cacheKey = `${viewTag}/${theme}/${z}/${x}/${y}`;

  try {
    const { value: buffer } = await tileCache.dedupeFetch(
      cacheKey,
      async () => {
        if (!(await upstreamBudget.tryConsume('tomtomTile', 1))) {
          throw new HttpError(503, 'Daily TomTom tile quota exceeded');
        }
        const upstreamUrl =
          `https://api.tomtom.com/traffic/map/4/tile/flow/${style}/${z}/${x}/${y}.png` +
          `?tileSize=512&key=${encodeURIComponent(key)}`;
        const upstream = await safeFetch(upstreamUrl, { timeoutMs: UPSTREAM_TIMEOUT_MS }, fetchImpl);
        if (!upstream.ok) {
          const errText = redactKey(await upstream.text().catch(() => ''));
          console.warn('TomTom tile error:', upstream.status, errText);
          throw new HttpError(upstream.status === 404 ? 204 : 502, `Upstream HTTP ${upstream.status}`);
        }
        return Buffer.from(await upstream.arrayBuffer());
      },
      TILE_CACHE_TTL_MS
    );

    res.set('Content-Type', 'image/png');
    res.set('Cache-Control', 'public, max-age=120');
    return res.send(buffer);
  } catch (err) {
    const status = err instanceof HttpError ? err.statusCode : 502;
    return res.status(status).end();
  }
});

app.get('/api/search', searchLimiter, async (req, res) => {
  const parsed = searchQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'Invalid search query: q must be 2-100 characters with no extra fields',
      results: []
    });
  }

  const cityId = parsed.data.city || defaultCityId;
  const city = getCityImpl(cityId);
  if (!city) {
    return res.status(400).json({
      error: 'Unknown or invalid city parameter',
      results: []
    });
  }

  const key = getTomTomKey();
  if (!key) {
    return res.status(503).json({
      error: 'TOMTOM_API_KEY is not configured on the server',
      tomtomConfigured: false,
      results: []
    });
  }

  const { q } = parsed.data;
  const cacheKey = `${city.id}:${q.toLowerCase()}`;
  try {
    const { value: payload } = await searchCache.dedupeFetch(
      cacheKey,
      async () => {
        if (!(await upstreamBudget.tryConsume('tomtomNonTile', 1))) {
          throw new HttpError(503, 'Daily upstream quota guard reached');
        }
        const url =
          `https://api.tomtom.com/search/2/search/${encodeURIComponent(q)}.json` +
          `?key=${encodeURIComponent(key)}` +
          `&lat=${city.map.center.lat}&lon=${city.map.center.lng}&radius=${city.search.biasRadiusM}&countrySet=${encodeURIComponent(city.search.countrySet)}&limit=6`;

        const data = await fetchJson(url);
        const results = (Array.isArray(data?.results) ? data.results : [])
          .map((/** @type {any} */ item) => {
            const lat = Number(item?.position?.lat);
            const lng = Number(item?.position?.lon);
            if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
            const name = item?.poi?.name || item?.address?.freeformAddress || q;
            const address = item?.address?.freeformAddress || `${city.name}, ${city.country}`;
            return { name, address, lat, lng };
          })
          .filter(Boolean);
        return { city: city.id, results };
      },
      SEARCH_CACHE_TTL_MS
    );

    return res.json(payload);
  } catch (err) {
    if (err instanceof HttpError) {
      return res.status(err.statusCode).json({ error: err.message, results: [] });
    }
    console.warn('Search failed:', redactKey(err instanceof Error ? err.message : err));
    return res.status(502).json({ error: 'Place search service unavailable', results: [] });
  }
});

/**
 * @param {number} fromLat
 * @param {number} fromLng
 * @param {number} toLat
 * @param {number} toLng
 * @param {'fastest' | 'shortest'} routeType
 */
async function fetchTomTomRoute(fromLat, fromLng, toLat, toLng, routeType) {
  const key = getTomTomKey();
  const url =
    `https://api.tomtom.com/routing/1/calculateRoute/${fromLat},${fromLng}:${toLat},${toLng}/json` +
    `?key=${encodeURIComponent(key)}` +
    `&traffic=true&travelMode=car&routeType=${routeType}`;

  const data = await fetchJson(url);
  const route = Array.isArray(data?.routes) ? data.routes[0] : null;
  if (!route || !route.summary) {
    throw new Error(`No ${routeType} route returned`);
  }

  const points = (route.legs || []).flatMap((/** @type {any} */ leg) =>
    (leg.points || []).map((/** @type {any} */ pt) => [pt.latitude, pt.longitude])
  );

  return {
    distanceKm: Math.round((Number(route.summary.lengthInMeters || 0) / 1000) * 10) / 10,
    travelTimeMin: Math.max(1, Math.round(Number(route.summary.travelTimeInSeconds || 0) / 60)),
    trafficDelayMin: Math.round(Number(route.summary.trafficDelayInSeconds || 0) / 60),
    coordinates: points
  };
}

app.get('/api/route', routeLimiter, async (req, res) => {
  const cityId = resolveRequestedCityId(req.query.city);
  const city = cityId ? getCityImpl(cityId) : undefined;
  const cityRouteSchema = cityId ? routeSchemasByCity.get(cityId) : undefined;
  if (!city || !cityRouteSchema) {
    return res.status(400).json({ error: 'Unknown or invalid city parameter' });
  }

  const parsed = cityRouteSchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({
      error: `Valid ${city.name} coordinates (fromLat, fromLng, toLat, toLng) are required`
    });
  }

  const key = getTomTomKey();
  if (!key) {
    return res.status(503).json({
      error: 'TOMTOM_API_KEY is not configured on the server',
      tomtomConfigured: false
    });
  }

  if (!(await upstreamBudget.tryConsume('tomtomNonTile', 2))) {
    return res.status(503).json({ error: 'Daily upstream quota guard reached' });
  }

  const { fromLat, fromLng, toLat, toLng } = parsed.data;
  try {
    const [fastest, shortest] = await Promise.all([
      fetchTomTomRoute(fromLat, fromLng, toLat, toLng, 'fastest'),
      fetchTomTomRoute(fromLat, fromLng, toLat, toLng, 'shortest')
    ]);
    return res.json({ fastest, shortest });
  } catch (err) {
    console.warn('Routing failed:', redactKey(err instanceof Error ? err.message : err));
    return res.status(502).json({ error: 'Routing service unavailable' });
  }
});

app.post('/api/forecast', apiLimiter, async (req, res) => {
  const parsed = forecastQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'Invalid forecast query: horizon must be 5, 10, or 15 with optional valid city'
    });
  }

  const cityId = parsed.data.city || defaultCityId;
  if (!hasCityImpl(cityId)) {
    return res.status(400).json({ error: 'Unknown or invalid city parameter' });
  }
  if (cityId !== 'nagpur') {
    return res.status(501).json({
      error: `15-minute STGNN forecasting is currently supported for nagpur only (received "${cityId}")`,
      supportedCities: ['nagpur']
    });
  }

  const baseUrl = activeConfig.forecastServiceUrl;
  if (!baseUrl) {
    return res.status(503).json({
      error: 'Forecast service not configured (set FORECAST_SERVICE_URL, e.g. http://127.0.0.1:8000)',
      configured: false
    });
  }

  const horizon = parsed.data.horizon;
  const targetUrl = `${baseUrl}/api/forecast?horizon=${horizon}&city=nagpur`;
  const snapshot = polling.getCityStateSnapshot('nagpur');
  const upstreamBody =
    req.body && typeof req.body === 'object' && Array.isArray(req.body.window)
      ? { city: 'nagpur', window: req.body.window, scaled: Boolean(req.body.scaled) }
      : { city: 'nagpur', snapshot };

  try {
    const upstream = await fetchImpl(targetUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(upstreamBody),
      signal: AbortSignal.timeout(3000)
    });
    const data = await upstream.json().catch(() => null);
    if (!upstream.ok || !data || typeof data !== 'object') {
      const msg =
        data && typeof data === 'object' && 'detail' in data
          ? String(data.detail)
          : `Forecast service HTTP ${upstream.status}`;
      return res.status(upstream.status >= 400 && upstream.status < 600 ? upstream.status : 502).json({
        error: msg
      });
    }
    return res.status(200).json(data);
  } catch (err) {
    console.warn('Forecast proxy failed:', redactKey(err instanceof Error ? err.message : err));
    return res.status(502).json({ error: 'Forecast service unavailable' });
  }
});

/**
 * Validate integer slippy-map tile coordinates against zoom grid bounds [0, 2^z).
 * Kept exported for unit tests.
 * @param {number} z
 * @param {number} x
 * @param {number} y
 * @returns {boolean}
 */
function isValidTileCoord(z, x, y) {
  return (
    Number.isInteger(z) &&
    Number.isInteger(x) &&
    Number.isInteger(y) &&
    z >= 0 &&
    z <= 19 &&
    x >= 0 &&
    y >= 0 &&
    x < Math.pow(2, z) &&
    y < Math.pow(2, z)
  );
}

function setupGracefulShutdown() {
  let shuttingDown = false;
  /** @param {string} signal */
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}; shutting down gracefully...`);
    polling.stopPollingLoops();
    console.log(`Active polling timers remaining: ${polling.getActiveTimerCount()}`);

    const forceTimer = setTimeout(() => process.exit(1), 5000);
    forceTimer.unref();

    const finishShutdown = () => {
      Promise.allSettled([
        polling.releaseLeaderLocks(),
        redisStore ? redisStore.disconnect() : Promise.resolve()
      ]).finally(() => {
        clearTimeout(forceTimer);
        process.exit(0);
      });
    };

    io.close(() => {
      if (server.listening) {
        server.close(() => finishShutdown());
      } else {
        finishShutdown();
      }
    });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

/**
 * @param {{
 *   fetch?: typeof fetch,
 *   config?: Partial<ReturnType<typeof loadConfig>>,
 *   getCity?: typeof getCity,
 *   hasCity?: typeof hasCity
 * }} [overrides]
 */
function setTestOverrides({
  fetch: customFetch,
  config: customConfig,
  getCity: customGetCity,
  hasCity: customHasCity
} = {}) {
  if (customFetch) fetchImpl = customFetch;
  if (customGetCity) getCityImpl = customGetCity;
  if (customHasCity) hasCityImpl = customHasCity;
  if (customConfig) {
    activeConfig = { ...activeConfig, ...customConfig };
    app.set('trust proxy', activeConfig.trustProxy > 0 ? activeConfig.trustProxy : false);
  }
}

function resetStateForTests() {
  fetchImpl = globalThis.fetch;
  getCityImpl = getCity;
  hasCityImpl = hasCity;
  activeConfig = loadConfig();
  app.set('trust proxy', activeConfig.trustProxy > 0 ? activeConfig.trustProxy : false);
  tileCache.clear();
  basemapTileCache.clear();
  searchCache.clear();
  upstreamBudget.reset({ persist: false });
  latencyTracker.reset();
  prometheusMetrics.reset();
  healthLimiter.reset();
  apiLimiter.reset();
  basemapTileLimiter.reset();
  trafficTileLimiter.reset();
  searchLimiter.reset();
  routeLimiter.reset();
  socketIpLimiter.reset();
  polling.resetStates();
}

if (require.main === module) {
  polling.startPollingLoops();
  setupGracefulShutdown();
  server.listen(PORT, () => {
    console.log(
      `NGP-TRAFFIC listening on http://localhost:${PORT} (TomTom configured: ${Boolean(getTomTomKey())})`
    );
  });
}

module.exports = {
  app,
  server,
  io,
  predictDeployments,
  computeTrend,
  computeFreshness,
  computeStaleThresholdMs,
  STALE_GRACE_MS,
  isValidTileCoord,
  haversineMeters,
  pointToSegmentDistanceMeters,
  pointToLineStringDistanceMeters,
  normalizeIncidentGeometry,
  extractIncidentPoint,
  distanceToIncidentMeters,
  findNearestPoliceStation,
  describeWeatherCode,
  computeFeedHealthAndJunctions,
  LOW_CONFIDENCE_THRESHOLD,
  FEED_HEALTH_MIN_COMPLETENESS_PCT,
  COLLECTOR_HEARTBEAT_TTL_MS,
  isPollingActive: polling.isPollingActive,
  getFreshnessThresholdsMs: polling.getFreshnessThresholdsMs,
  setTestOverrides,
  resetStateForTests,
  cityStates: polling.cityStates,
  routeSchemasByCity,
  getCityStateSnapshot: polling.getCityStateSnapshot,
  getLiveStateSnapshot: polling.getLiveStateSnapshot,
  refreshCityState: polling.refreshCityState,
  refreshLiveState: polling.refreshLiveState,
  startPollingLoops: polling.startPollingLoops,
  stopPollingLoops: polling.stopPollingLoops,
  getActiveTimerCount: polling.getActiveTimerCount,
  getPollSchedule: polling.getPollSchedule,
  setupGracefulShutdown,
  socketIpLimiter,
  upstreamBudget,
  tileCache,
  basemapTileCache,
  searchCache,
  prometheusMetrics,
  redisStore
};
