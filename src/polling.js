'use strict';

const crypto = require('node:crypto');
const { computeBudgetAwarePollIntervals } = require('./pollBudget');
const { normalizeIncidentGeometry, extractIncidentPoint } = require('./geo');
const { safeFetch, redactSecrets } = require('./security');
const { LOW_CONFIDENCE_THRESHOLD, describeWeatherCode, predictDeployments } = require('./advisory');

const FLOW_POLL_INTERVAL_MS = 4 * 60 * 1000;
const INCIDENTS_POLL_INTERVAL_MS = 12 * 60 * 1000;
const WEATHER_POLL_INTERVAL_MS = 15 * 60 * 1000;
const STALE_GRACE_MS = 60 * 1000;
const UPSTREAM_TIMEOUT_MS = 8000;
const FEED_HEALTH_MIN_COMPLETENESS_PCT = 75;
const COLLECTOR_HEARTBEAT_TTL_MS = 20 * 60 * 1000;

/**
 * Derive per-source staleness threshold from the actual scheduled poll interval.
 * Data is stale when `now - lastSuccessAt > 2 * intervalMs + graceMs`.
 * @param {number} intervalMs
 * @param {number} [graceMs]
 */
function computeStaleThresholdMs(intervalMs, graceMs = STALE_GRACE_MS) {
  return 2 * intervalMs + graceMs;
}

/**
 * Format a bounding box object into TomTom's `west,south,east,north` string.
 * @param {{ west: number, south: number, east: number, north: number }} bbox
 */
function formatBboxStr(bbox) {
  return `${bbox.west},${bbox.south},${bbox.east},${bbox.north}`;
}

/**
 * Derive overall updatedAt and per-source staleness strictly from successful fetches.
 * @param {{
 *   lastSuccessAt: { flow?: string | null, incidents?: string | null, weather?: string | null } | null | undefined,
 *   lastAttemptFailed?: { flow?: boolean, incidents?: boolean, weather?: boolean } | null,
 *   tomtomConfigured: boolean,
 *   hasAttemptedRefresh: boolean,
 *   nowMs?: number,
 *   flowIntervalMs?: number,
 *   incidentsIntervalMs?: number,
 *   weatherIntervalMs?: number,
 *   graceMs?: number
 * }} opts
 */
function computeFreshness({
  lastSuccessAt,
  lastAttemptFailed: failedMap,
  tomtomConfigured,
  hasAttemptedRefresh: attempted,
  nowMs = Date.now(),
  flowIntervalMs = FLOW_POLL_INTERVAL_MS,
  incidentsIntervalMs = INCIDENTS_POLL_INTERVAL_MS,
  weatherIntervalMs = WEATHER_POLL_INTERVAL_MS,
  graceMs = STALE_GRACE_MS
}) {
  /** @type {{ flow: string | null, incidents: string | null, weather: string | null }} */
  const normalized = {
    flow: lastSuccessAt?.flow || null,
    incidents: lastSuccessAt?.incidents || null,
    weather: lastSuccessAt?.weather || null
  };

  let updatedAt = null;
  let maxMs = -1;
  for (const ts of Object.values(normalized)) {
    if (!ts) continue;
    const parsed = Date.parse(ts);
    if (Number.isFinite(parsed) && parsed > maxMs) {
      maxMs = parsed;
      updatedAt = ts;
    }
  }

  /** @type {Array<'flow' | 'incidents' | 'weather'>} */
  const activeSources = tomtomConfigured ? ['flow', 'incidents', 'weather'] : ['weather'];
  const thresholds = {
    flow: computeStaleThresholdMs(flowIntervalMs, graceMs),
    incidents: computeStaleThresholdMs(incidentsIntervalMs, graceMs),
    weather: computeStaleThresholdMs(weatherIntervalMs, graceMs)
  };
  const staleSources = [];

  for (const src of activeSources) {
    const ts = normalized[src];
    const failed = Boolean(failedMap?.[src]);
    const expired = ts !== null && nowMs - Date.parse(ts) > thresholds[src];
    const missingAfterAttempt = Boolean(attempted) && ts === null;
    if (failed || expired || missingAfterAttempt) {
      staleSources.push(src);
    }
  }

  return {
    updatedAt,
    lastSuccessAt: normalized,
    stale: staleSources.length > 0,
    staleSources
  };
}

/**
 * Compute per-junction freshness/confidence state and overall `feedHealth` summary.
 * @param {any} state
 * @param {{ nowMs?: number, flowStaleThresholdMs: number, tomtomConfigured: boolean, incidentsStale?: boolean }} opts
 */
function computeFeedHealthAndJunctions(
  state,
  { nowMs = Date.now(), flowStaleThresholdMs, tomtomConfigured, incidentsStale = true }
) {
  const junctions = [];
  const monitoredIds = new Set(state.monitoredJunctions.map((/** @type {any} */ j) => j.id));
  const orderedIds = [
    ...state.monitoredJunctions.map((/** @type {any} */ j) => j.id),
    ...[...state.junctionFlowsById.keys()].filter((id) => !monitoredIds.has(id))
  ];

  let freshCount = 0;
  for (const id of orderedIds) {
    const rec = state.junctionFlowsById.get(id);
    if (!rec) continue;
    const ageSec = Number.isFinite(rec.fetchedAtMs)
      ? Math.max(0, Math.floor((nowMs - rec.fetchedAtMs) / 1000))
      : 0;
    const expired =
      Number.isFinite(rec.fetchedAtMs) && nowMs - rec.fetchedAtMs > flowStaleThresholdMs;
    const stale = Boolean(rec.failedInLastPoll) || expired || !tomtomConfigured;
    const confidence = Number.isFinite(rec.confidence) ? Number(rec.confidence) : 0;
    const lowConfidence = Boolean(rec.lowConfidence) || confidence < LOW_CONFIDENCE_THRESHOLD;
    if (monitoredIds.has(id) && !stale) {
      freshCount += 1;
    }
    junctions.push({
      id: rec.id,
      name: rec.name,
      lat: rec.lat,
      lng: rec.lng,
      roadType: rec.roadType,
      currentSpeed: rec.currentSpeed,
      freeFlowSpeed: rec.freeFlowSpeed,
      currentTravelTime: rec.currentTravelTime,
      freeFlowTravelTime: rec.freeFlowTravelTime,
      confidence,
      lowConfidence,
      roadClosure: rec.roadClosure,
      congestionPct: rec.congestionPct,
      fetchedAt: rec.fetchedAt,
      ageSec,
      stale
    });
  }

  const totalMonitored = state.monitoredJunctions.length;
  const completenessPct = totalMonitored > 0 ? Math.round((freshCount / totalMonitored) * 100) : 0;
  /** @type {'healthy' | 'degraded' | 'stale'} */
  let status = 'stale';
  if (tomtomConfigured && freshCount > 0) {
    status = completenessPct >= FEED_HEALTH_MIN_COMPLETENESS_PCT ? 'healthy' : 'degraded';
  }

  return {
    junctions,
    feedHealth: {
      status,
      freshCount,
      totalMonitored,
      completenessPct,
      incidentsStale: Boolean(incidentsStale),
      incidentsStatus: state.incidentsStatus
    }
  };
}

/**
 * Create isolated polling, city state, and upstream fetcher lifecycle manager.
 * @param {{
 *   defaultCityId: string,
 *   defaultCity: any,
 *   listCities: () => readonly any[],
 *   getActiveConfig: () => any,
 *   getFetchImpl: () => typeof fetch,
 *   getUpstreamBudget: () => any,
 *   getRedisStore?: () => import('./redisStore').RedisStore | null,
 *   instanceId?: string,
 *   leaderLockTtlMs?: number,
 *   onStateEmit?: (cityId: string, snapshot: any) => void,
 *   isSocketActive?: () => boolean
 * }} deps
 */
function createPollingManager({
  defaultCityId,
  defaultCity,
  listCities,
  getActiveConfig,
  getFetchImpl,
  getUpstreamBudget,
  getRedisStore = () => null,
  instanceId = crypto.randomUUID(),
  leaderLockTtlMs = 90_000,
  onStateEmit = () => { },
  isSocketActive = () => false
}) {
  let stateEpoch = 0;
  let activeCollectorUntilMs = 0;
  /** @type {ReturnType<typeof setInterval>[]} */
  let pollTimers = [];
  /** @type {Set<string>} */
  const heldLeaderCities = new Set();

  const getTomTomKey = () => String(getActiveConfig().tomtomApiKey || '');
  /** @param {unknown} text */
  const redactKey = (text) => redactSecrets(text, getTomTomKey());

  /** @param {string} url */
  async function fetchJson(url) {
    const res = await safeFetch(url, { timeoutMs: UPSTREAM_TIMEOUT_MS }, getFetchImpl());
    if (!res.ok) {
      throw new Error(`Upstream HTTP ${res.status}`);
    }
    return res.json();
  }

  /** @param {{ flowIntervalMs: number, perCityIncidentsIntervalMs: number }} schedule */
  function computeFreshnessThresholdsMs(schedule) {
    return {
      flow: computeStaleThresholdMs(schedule.flowIntervalMs),
      incidents: computeStaleThresholdMs(schedule.perCityIncidentsIntervalMs),
      weather: computeStaleThresholdMs(WEATHER_POLL_INTERVAL_MS)
    };
  }

  /** @param {any} city */
  function createCityState(city) {
    const isInitiallyPolled = city.id === defaultCityId;
    const monitoredJunctions = city.junctions.filter((/** @type {any} */ j) => j.key === true);
    return {
      city,
      polled: isInitiallyPolled,
      monitoredJunctions,
      junctionFlowsById: /** @type {Map<string, any>} */ (new Map()),
      junctionHistory: new Map(),
      liveState: {
        cityId: city.id,
        polled: isInitiallyPolled,
        updatedAt: /** @type {string | null} */ (null),
        lastSuccessAt: /** @type {{ flow: string | null, incidents: string | null, weather: string | null }} */ ({
          flow: null,
          incidents: null,
          weather: null
        }),
        stale: false,
        staleSources: /** @type {string[]} */ ([]),
        feedHealth: {
          status: /** @type {'healthy' | 'degraded' | 'stale'} */ ('stale'),
          freshCount: 0,
          totalMonitored: monitoredJunctions.length,
          completenessPct: 0,
          incidentsStale: true,
          incidentsStatus: /** @type {'ok' | 'quota_paused' | 'failed' | 'unpolled'} */ ('unpolled')
        },
        freshnessThresholdsMs: {
          flow: computeStaleThresholdMs(FLOW_POLL_INTERVAL_MS),
          incidents: computeStaleThresholdMs(INCIDENTS_POLL_INTERVAL_MS),
          weather: computeStaleThresholdMs(WEATHER_POLL_INTERVAL_MS)
        },
        tomtomConfigured: Boolean(getTomTomKey()),
        weather: /** @type {any} */ (null),
        junctions: /** @type {any[]} */ ([]),
        incidents: /** @type {any[]} */ ([]),
        predictions: /** @type {any[]} */ ([])
      },
      lastAttemptFailed: {
        flow: false,
        incidents: false,
        weather: false
      },
      incidentsStatus: /** @type {'ok' | 'quota_paused' | 'failed' | 'unpolled'} */ ('unpolled'),
      hasAttemptedRefresh: false,
      lastFlowFetchMs: 0,
      lastIncidentsFetchMs: 0,
      lastWeatherFetchMs: 0,
      refreshInFlight: /** @type {Promise<any> | null} */ (null)
    };
  }

  /** @type {Map<string, ReturnType<typeof createCityState>>} */
  const cityStates = new Map();
  for (const city of listCities()) {
    cityStates.set(city.id, createCityState(city));
  }

  function getCityState(cityId = defaultCityId) {
    return cityStates.get(cityId);
  }

  function getPollSchedule() {
    const cfg = getActiveConfig();
    const defaultState = getCityState(defaultCityId);
    const defaultKeyCount = defaultState ? defaultState.monitoredJunctions.length : 0;
    return computeBudgetAwarePollIntervals({
      dailyBudget: cfg.dailyTomTomNonTileBudget,
      keyJunctionCounts: [defaultKeyCount],
      activeCities: 1,
      occupiedCities: 1
    });
  }

  function getFreshnessThresholdsMs(schedule = getPollSchedule()) {
    return computeFreshnessThresholdsMs(schedule);
  }

  function isPollingActive(nowMs = Date.now()) {
    return Boolean(isSocketActive()) || nowMs < activeCollectorUntilMs;
  }

  function isCollectorActive(nowMs = Date.now()) {
    return nowMs < activeCollectorUntilMs;
  }

  function touchCollectorHeartbeat(nowMs = Date.now()) {
    activeCollectorUntilMs = nowMs + COLLECTOR_HEARTBEAT_TTL_MS;
    return activeCollectorUntilMs;
  }

  /** @param {any} [city] */
  async function fetchWeather(city = defaultCity) {
    await getUpstreamBudget().tryConsume('openMeteo', 1);
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${city.map.center.lat}` +
      `&longitude=${city.map.center.lng}&current=temperature_2m,precipitation,weather_code`;
    const data = await fetchJson(url);
    const current = data?.current || {};
    return {
      temperatureC: Math.round(Number(current.temperature_2m ?? 0)),
      precipitation: Number(current.precipitation ?? 0),
      weatherCode: Number(current.weather_code ?? 0),
      condition: describeWeatherCode(current.weather_code ?? 0),
      updatedAt: new Date().toISOString()
    };
  }

  /** @param {any} junction */
  async function fetchJunctionFlow(junction) {
    const key = getTomTomKey();
    const url =
      `https://api.tomtom.com/traffic/services/4/flowSegmentData/absolute/10/json` +
      `?point=${junction.lat},${junction.lng}&unit=KMPH&key=${encodeURIComponent(key)}`;
    const data = await fetchJson(url);
    const seg = data?.flowSegmentData;
    if (!seg) return null;

    const currentSpeed = Math.max(0, Number(seg.currentSpeed ?? 0));
    const freeFlowSpeed = Math.max(1, Number(seg.freeFlowSpeed ?? 1));
    const congestionPct = Math.max(
      0,
      Math.min(100, Math.round((1 - Math.min(1, currentSpeed / freeFlowSpeed)) * 100))
    );

    const confidence = Number.isFinite(Number(seg.confidence)) ? Number(seg.confidence) : 0;
    return {
      id: junction.id,
      name: junction.name,
      lat: junction.lat,
      lng: junction.lng,
      roadType: junction.roadType,
      currentSpeed: Math.round(currentSpeed),
      freeFlowSpeed: Math.round(freeFlowSpeed),
      currentTravelTime: Number(seg.currentTravelTime ?? 0),
      freeFlowTravelTime: Number(seg.freeFlowTravelTime ?? 0),
      confidence,
      lowConfidence: confidence < LOW_CONFIDENCE_THRESHOLD,
      roadClosure: Boolean(seg.roadClosure),
      congestionPct
    };
  }

  /**
   * @param {any[]} monitoredList
   * @param {number} [epoch]
   */
  async function fetchAllJunctionFlows(monitoredList, epoch = stateEpoch) {
    if (!getTomTomKey()) return [];
    if (!Array.isArray(monitoredList) || monitoredList.length === 0) return [];
    if (!(await getUpstreamBudget().tryConsume('tomtomNonTile', monitoredList.length))) {
      console.warn('Daily TomTom non-tile quota guard paused flow poll');
      return [];
    }
    /** @type {any[]} */
    const results = [];
    const batchSize = 4;

    for (let i = 0; i < monitoredList.length; i += batchSize) {
      if (epoch !== stateEpoch) return [];
      const batch = monitoredList.slice(i, i + batchSize);
      const settled = await Promise.allSettled(batch.map((j) => fetchJunctionFlow(j)));
      if (epoch !== stateEpoch) return [];
      for (const item of settled) {
        if (item.status === 'fulfilled' && item.value) {
          results.push(item.value);
        }
      }
    }
    return results;
  }

  /**
   * @param {any} [city]
   * @returns {Promise<{ ok: boolean, incidents?: any[], reason?: 'no_key' | 'quota_exhausted' }>}
   */
  async function fetchIncidents(city = defaultCity) {
    const key = getTomTomKey();
    if (!key) return { ok: false, reason: 'no_key', incidents: [] };
    if (!(await getUpstreamBudget().tryConsume('tomtomNonTile', 1))) {
      console.warn('Daily TomTom non-tile quota guard paused incidents poll');
      return { ok: false, reason: 'quota_exhausted' };
    }
    const fields = encodeURIComponent(
      '{incidents{type,geometry{type,coordinates},properties{id,iconCategory,magnitudeOfDelay,events{description,code},startTime,endTime,from,to,length,delay,roadNumbers}}}'
    );
    const url =
      `https://api.tomtom.com/traffic/services/5/incidentDetails` +
      `?key=${encodeURIComponent(key)}` +
      `&bbox=${formatBboxStr(city.map.bbox)}&fields=${fields}&language=${encodeURIComponent(city.incidents.language)}&timeValidityFilter=present`;

    const data = await fetchJson(url);
    const list = Array.isArray(data?.incidents) ? data.incidents : [];

    const mapped = list
      .map((/** @type {any} */ raw, /** @type {number} */ idx) => {
        const geometry = normalizeIncidentGeometry(raw.geometry);
        const point = extractIncidentPoint(geometry);
        if (!point) return null;
        const props = raw.properties || {};
        const firstEvent = Array.isArray(props.events) && props.events[0] ? props.events[0] : {};
        return {
          id: props.id || `inc_${idx}`,
          lat: point.lat,
          lng: point.lng,
          geometry,
          iconCategory: Number(props.iconCategory ?? 0),
          magnitudeOfDelay: Number(props.magnitudeOfDelay ?? 0),
          description: firstEvent.description || 'Traffic incident',
          from: props.from || '',
          to: props.to || '',
          delaySec: Number(props.delay ?? 0),
          lengthMeters: Number(props.length ?? 0),
          roadNumbers: Array.isArray(props.roadNumbers) ? props.roadNumbers : []
        };
      })
      .filter(Boolean);
    return { ok: true, incidents: mapped };
  }

  function getCityStateSnapshot(cityId = defaultCityId, nowMs = Date.now()) {
    const state = cityStates.get(cityId);
    if (!state) {
      throw new Error(`Unknown city state: ${cityId}`);
    }
    const tomtomConfigured = Boolean(getTomTomKey());
    const schedule = getPollSchedule();
    const freshnessThresholdsMs = getFreshnessThresholdsMs(schedule);
    if (!state.polled) {
      return {
        cityId: state.city.id,
        polled: false,
        updatedAt: null,
        lastSuccessAt: null,
        stale: true,
        staleSources: /** @type {string[]} */ ([]),
        feedHealth: {
          status: /** @type {'healthy' | 'degraded' | 'stale'} */ ('stale'),
          freshCount: 0,
          totalMonitored: state.monitoredJunctions.length,
          completenessPct: 0,
          incidentsStale: true,
          incidentsStatus: state.incidentsStatus
        },
        freshnessThresholdsMs,
        tomtomConfigured,
        weather: null,
        junctions: /** @type {any[]} */ ([]),
        incidents: /** @type {any[]} */ ([]),
        predictions: /** @type {any[]} */ ([])
      };
    }
    const freshness = computeFreshness({
      lastSuccessAt: state.liveState.lastSuccessAt,
      lastAttemptFailed: state.lastAttemptFailed,
      tomtomConfigured,
      hasAttemptedRefresh: state.hasAttemptedRefresh,
      nowMs,
      flowIntervalMs: schedule.flowIntervalMs,
      incidentsIntervalMs: schedule.perCityIncidentsIntervalMs,
      weatherIntervalMs: WEATHER_POLL_INTERVAL_MS
    });
    const incidentsStale = !tomtomConfigured || freshness.staleSources.includes('incidents');
    const { junctions, feedHealth } = computeFeedHealthAndJunctions(state, {
      nowMs,
      flowStaleThresholdMs: freshnessThresholdsMs.flow,
      tomtomConfigured,
      incidentsStale
    });
    state.liveState.polled = true;
    state.liveState.updatedAt = freshness.updatedAt;
    state.liveState.lastSuccessAt = freshness.lastSuccessAt;
    state.liveState.stale = freshness.stale;
    state.liveState.staleSources = freshness.staleSources;
    state.liveState.junctions = junctions;
    state.liveState.feedHealth = feedHealth;
    state.liveState.freshnessThresholdsMs = freshnessThresholdsMs;
    state.liveState.predictions = predictDeployments(
      junctions,
      state.liveState.incidents,
      state.liveState.weather,
      state.city.policeStations,
      state.junctionHistory,
      state.city.thresholds,
      { incidentsStale }
    );
    state.liveState.tomtomConfigured = tomtomConfigured;
    return state.liveState;
  }

  function getLiveStateSnapshot(nowMs = Date.now()) {
    return getCityStateSnapshot(defaultCityId, nowMs);
  }

  /** @param {ReturnType<typeof createCityState>} state */
  function recomputePredictions(state) {
    const schedule = getPollSchedule();
    const tomtomConfigured = Boolean(getTomTomKey());
    const nowMs = Date.now();
    const freshness = computeFreshness({
      lastSuccessAt: state.liveState.lastSuccessAt,
      lastAttemptFailed: state.lastAttemptFailed,
      tomtomConfigured,
      hasAttemptedRefresh: state.hasAttemptedRefresh,
      nowMs,
      flowIntervalMs: schedule.flowIntervalMs,
      incidentsIntervalMs: schedule.perCityIncidentsIntervalMs,
      weatherIntervalMs: WEATHER_POLL_INTERVAL_MS
    });
    const freshnessThresholdsMs = getFreshnessThresholdsMs(schedule);
    const incidentsStale = !tomtomConfigured || freshness.staleSources.includes('incidents');
    const { junctions, feedHealth } = computeFeedHealthAndJunctions(state, {
      nowMs,
      flowStaleThresholdMs: freshnessThresholdsMs.flow,
      tomtomConfigured,
      incidentsStale
    });
    state.liveState.junctions = junctions;
    state.liveState.feedHealth = feedHealth;
    state.liveState.freshnessThresholdsMs = freshnessThresholdsMs;
    state.liveState.predictions = predictDeployments(
      junctions,
      state.liveState.incidents,
      state.liveState.weather,
      state.city.policeStations,
      state.junctionHistory,
      state.city.thresholds,
      { incidentsStale }
    );
    state.liveState.tomtomConfigured = tomtomConfigured;
  }

  /**
   * @param {string} [cityId]
   * @param {{ forceFlow?: boolean, forceIncidents?: boolean, forceWeather?: boolean }} [opts]
   */
  async function refreshCityState(
    cityId = defaultCityId,
    { forceFlow = false, forceIncidents = false, forceWeather = false } = {}
  ) {
    const state = cityStates.get(cityId);
    if (!state) {
      throw new Error(`Unknown city state: ${cityId}`);
    }
    if (state.refreshInFlight) return state.refreshInFlight;

    state.polled = true;
    state.liveState.polled = true;
    const epoch = stateEpoch;
    state.refreshInFlight = (async () => {
      const now = Date.now();
      /** @type {Promise<void>[]} */
      const tasks = [];
      const hasKey = Boolean(getTomTomKey());
      const schedule = getPollSchedule();
      const historyLimit = state.city.thresholds.historyLimit;

      const shouldWeather =
        forceWeather ||
        now - state.lastWeatherFetchMs >= WEATHER_POLL_INTERVAL_MS ||
        !state.liveState.weather;
      const shouldFlow =
        hasKey &&
        (forceFlow ||
          now - state.lastFlowFetchMs >= schedule.flowIntervalMs ||
          state.junctionFlowsById.size === 0);
      const shouldIncidents =
        hasKey &&
        (forceIncidents || now - state.lastIncidentsFetchMs >= schedule.perCityIncidentsIntervalMs);

      if (!shouldWeather && !shouldFlow && !shouldIncidents) {
        return getCityStateSnapshot(cityId);
      }

      const redisStore = getRedisStore();
      if (redisStore) {
        try {
          const isLeader = await redisStore.acquireOrRenewLeaderLock(
            cityId,
            instanceId,
            leaderLockTtlMs
          );
          if (!isLeader) {
            heldLeaderCities.delete(cityId);
            return getCityStateSnapshot(cityId);
          }
          heldLeaderCities.add(cityId);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.error(
            JSON.stringify({
              level: 'error',
              component: 'PollingManager',
              event: 'leader_lock_error',
              cityId,
              error: message
            })
          );
          if (getActiveConfig().requirePersistentBudget) {
            getUpstreamBudget().persistenceDegraded = true;
            return getCityStateSnapshot(cityId);
          }
        }
      }

      if (shouldWeather) {
        tasks.push(
          fetchWeather(state.city)
            .then((w) => {
              if (epoch !== stateEpoch) return;
              const ts = Date.now();
              state.liveState.weather = w;
              state.lastWeatherFetchMs = ts;
              state.liveState.lastSuccessAt.weather = new Date(ts).toISOString();
              state.lastAttemptFailed.weather = false;
            })
            .catch((err) => {
              if (epoch !== stateEpoch) return;
              state.lastAttemptFailed.weather = true;
              console.warn(`Weather fetch failed (${cityId}):`, redactKey(err?.message || err));
            })
        );
      }

      if (shouldFlow) {
        tasks.push(
          fetchAllJunctionFlows(state.monitoredJunctions, epoch)
            .then((flows) => {
              if (epoch !== stateEpoch) return;
              const ts = Date.now();
              const tsIso = new Date(ts).toISOString();
              const succeededIds = new Set(flows.map((f) => f.id));

              for (const flow of flows) {
                const list = state.junctionHistory.get(flow.id) || [];
                list.push(flow.congestionPct);
                if (list.length > historyLimit) list.shift();
                state.junctionHistory.set(flow.id, list);

                state.junctionFlowsById.set(flow.id, {
                  ...flow,
                  fetchedAt: tsIso,
                  fetchedAtMs: ts,
                  confidence: Number.isFinite(flow.confidence) ? Number(flow.confidence) : 0,
                  lowConfidence:
                    (Number.isFinite(flow.confidence) ? Number(flow.confidence) : 0) <
                    LOW_CONFIDENCE_THRESHOLD,
                  failedInLastPoll: false
                });
              }

              // Retain prior readings for junctions that failed/timed out instead of wiping state
              for (const j of state.monitoredJunctions) {
                if (!succeededIds.has(j.id)) {
                  const prev = state.junctionFlowsById.get(j.id);
                  if (prev) {
                    prev.failedInLastPoll = true;
                  }
                }
              }

              if (flows.length > 0) {
                state.lastFlowFetchMs = ts;
                state.liveState.lastSuccessAt.flow = tsIso;
                state.lastAttemptFailed.flow = false;
              } else {
                state.lastAttemptFailed.flow = true;
                console.warn(`Flow fetch failed (${cityId}): 0 junctions succeeded`);
              }
            })
            .catch((err) => {
              if (epoch !== stateEpoch) return;
              for (const rec of state.junctionFlowsById.values()) {
                rec.failedInLastPoll = true;
              }
              state.lastAttemptFailed.flow = true;
              console.warn(`Flow fetch failed (${cityId}):`, redactKey(err?.message || err));
            })
        );
      }

      if (shouldIncidents) {
        tasks.push(
          fetchIncidents(state.city)
            .then((res) => {
              if (epoch !== stateEpoch) return;
              if (res && res.ok) {
                const ts = Date.now();
                state.liveState.incidents = Array.isArray(res.incidents) ? res.incidents : [];
                state.lastIncidentsFetchMs = ts;
                state.liveState.lastSuccessAt.incidents = new Date(ts).toISOString();
                state.lastAttemptFailed.incidents = false;
                state.incidentsStatus = 'ok';
              } else if (res && res.reason === 'quota_exhausted') {
                state.lastAttemptFailed.incidents = true;
                state.incidentsStatus = 'quota_paused';
              } else {
                state.lastAttemptFailed.incidents = true;
                state.incidentsStatus = 'failed';
              }
            })
            .catch((err) => {
              if (epoch !== stateEpoch) return;
              state.lastAttemptFailed.incidents = true;
              state.incidentsStatus = 'failed';
              console.warn(`Incidents fetch failed (${cityId}):`, redactKey(err?.message || err));
            })
        );
      }

      if (tasks.length === 0) return getCityStateSnapshot(cityId);

      await Promise.all(tasks);
      if (epoch !== stateEpoch) return getCityStateSnapshot(cityId);
      state.hasAttemptedRefresh = true;
      recomputePredictions(state);
      const snapshot = getCityStateSnapshot(cityId);
      if (cityId === defaultCityId) {
        onStateEmit(cityId, snapshot);
      }
      return snapshot;
    })().finally(() => {
      if (epoch === stateEpoch) {
        state.refreshInFlight = null;
      }
    });

    return state.refreshInFlight;
  }

  async function refreshLiveState(opts = {}) {
    return refreshCityState(defaultCityId, opts);
  }

  function triggerMissingOrExpiredRefreshes(nowMs = Date.now()) {
    const defaultState = /** @type {ReturnType<typeof createCityState>} */ (getCityState(defaultCityId));
    const schedule = getPollSchedule();
    const hasKey = Boolean(getTomTomKey());
    const shouldRefreshFlow =
      hasKey &&
      (!defaultState.liveState.lastSuccessAt.flow ||
        nowMs - defaultState.lastFlowFetchMs > schedule.flowIntervalMs);
    const shouldRefreshWeather =
      !defaultState.liveState.lastSuccessAt.weather ||
      nowMs - defaultState.lastWeatherFetchMs > WEATHER_POLL_INTERVAL_MS;
    const shouldRefreshIncidents =
      hasKey &&
      (!defaultState.liveState.lastSuccessAt.incidents ||
        nowMs - defaultState.lastIncidentsFetchMs > schedule.perCityIncidentsIntervalMs);

    if (shouldRefreshFlow || shouldRefreshWeather || shouldRefreshIncidents) {
      return refreshCityState(defaultCityId, {
        forceFlow: shouldRefreshFlow,
        forceWeather: shouldRefreshWeather,
        forceIncidents: shouldRefreshIncidents
      });
    }
    return null;
  }

  function stopPollingLoops() {
    for (const timer of pollTimers) clearInterval(timer);
    pollTimers = [];
  }

  function getActiveTimerCount() {
    return pollTimers.length;
  }

  function startPollingLoops() {
    stopPollingLoops();
    const schedule = getPollSchedule();
    pollTimers.push(
      setInterval(() => {
        if (isPollingActive()) {
          refreshCityState(defaultCityId, { forceFlow: true });
        }
      }, schedule.flowIntervalMs),
      setInterval(() => {
        if (isPollingActive()) {
          refreshCityState(defaultCityId, { forceIncidents: true });
        }
      }, schedule.perCityIncidentsIntervalMs),
      setInterval(() => {
        if (isPollingActive()) {
          refreshCityState(defaultCityId, { forceWeather: true });
        }
      }, WEATHER_POLL_INTERVAL_MS)
    );

    if (getRedisStore()) {
      const renewIntervalMs = Math.max(5000, Math.floor(leaderLockTtlMs / 2));
      pollTimers.push(
        setInterval(() => {
          const store = getRedisStore();
          if (!store || !isPollingActive() || !heldLeaderCities.has(defaultCityId)) return;
          store.acquireOrRenewLeaderLock(defaultCityId, instanceId, leaderLockTtlMs).catch((err) => {
            console.warn(
              'Leader lock renewal failed:',
              redactKey(err instanceof Error ? err.message : String(err))
            );
          });
        }, renewIntervalMs)
      );
    }
  }

  async function releaseLeaderLocks() {
    const store = getRedisStore();
    if (!store || heldLeaderCities.size === 0) return;
    const cities = [...heldLeaderCities];
    heldLeaderCities.clear();
    await Promise.allSettled(
      cities.map((cId) => store.releaseLeaderLock(cId, instanceId))
    );
  }

  function resetStates() {
    stateEpoch += 1;
    activeCollectorUntilMs = 0;
    stopPollingLoops();
    const tomtomConfigured = Boolean(getTomTomKey());
    for (const state of cityStates.values()) {
      const isInitiallyPolled = state.city.id === defaultCityId;
      state.polled = isInitiallyPolled;
      state.junctionFlowsById.clear();
      state.junctionHistory.clear();
      state.liveState.polled = isInitiallyPolled;
      state.liveState.updatedAt = null;
      state.liveState.lastSuccessAt = { flow: null, incidents: null, weather: null };
      state.liveState.stale = false;
      state.liveState.staleSources = [];
      state.liveState.feedHealth = {
        status: 'stale',
        freshCount: 0,
        totalMonitored: state.monitoredJunctions.length,
        completenessPct: 0,
        incidentsStale: true,
        incidentsStatus: 'unpolled'
      };
      state.liveState.freshnessThresholdsMs = getFreshnessThresholdsMs();
      state.liveState.tomtomConfigured = tomtomConfigured;
      state.liveState.weather = null;
      state.liveState.junctions = [];
      state.liveState.incidents = [];
      state.liveState.predictions = [];
      state.lastAttemptFailed.flow = false;
      state.lastAttemptFailed.incidents = false;
      state.lastAttemptFailed.weather = false;
      state.incidentsStatus = 'unpolled';
      state.hasAttemptedRefresh = false;
      state.lastFlowFetchMs = 0;
      state.lastIncidentsFetchMs = 0;
      state.lastWeatherFetchMs = 0;
      state.refreshInFlight = null;
    }
  }

  return {
    cityStates,
    getCityState,
    getPollSchedule,
    getFreshnessThresholdsMs,
    isPollingActive,
    isCollectorActive,
    touchCollectorHeartbeat,
    getCityStateSnapshot,
    getLiveStateSnapshot,
    recomputePredictions,
    refreshCityState,
    refreshLiveState,
    triggerMissingOrExpiredRefreshes,
    startPollingLoops,
    stopPollingLoops,
    releaseLeaderLocks,
    getActiveTimerCount,
    resetStates
  };
}

module.exports = {
  FLOW_POLL_INTERVAL_MS,
  INCIDENTS_POLL_INTERVAL_MS,
  WEATHER_POLL_INTERVAL_MS,
  STALE_GRACE_MS,
  UPSTREAM_TIMEOUT_MS,
  FEED_HEALTH_MIN_COMPLETENESS_PCT,
  COLLECTOR_HEARTBEAT_TTL_MS,
  computeStaleThresholdMs,
  computeFreshness,
  computeFeedHealthAndJunctions,
  formatBboxStr,
  createPollingManager
};
