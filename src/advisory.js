'use strict';

const { haversineMeters, distanceToIncidentMeters } = require('./geo');
const { DEFAULT_THRESHOLDS } = require('./citySchema');

const LOW_CONFIDENCE_THRESHOLD = 0.5;
const ROADWORKS_OR_CLOSURE_CODES = new Set([7, 8, 9]);
const ACCIDENT_OR_BREAKDOWN_CODES = new Set([1, 14]);

/**
 * Format measurement age seconds cleanly as Xs, Xm, or Xh.
 * @param {number} ageSec
 */
function formatAgeLabel(ageSec) {
  const sec = Number.isFinite(Number(ageSec)) ? Math.max(0, Math.floor(Number(ageSec))) : 0;
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  if (mins < 60) return `${mins}m`;
  return `${Math.floor(mins / 60)}h`;
}

/**
 * Find the nearest police station to a coordinate using straight-line Haversine distance
 * as a proximity hint (does not model road routing or live station dispatch capacity).
 * @param {number} lat
 * @param {number} lng
 * @param {Array<any>} stationList
 */
function findNearestPoliceStation(lat, lng, stationList) {
  if (!Array.isArray(stationList) || stationList.length === 0) return null;
  let best = null;
  let bestDist = Infinity;

  for (const s of stationList) {
    if (!Number.isFinite(s.lat) || !Number.isFinite(s.lng)) continue;
    const d = haversineMeters(lat, lng, s.lat, s.lng);
    if (d < bestDist) {
      bestDist = d;
      best = s;
    }
  }

  if (!best) return null;
  return {
    id: best.id,
    name: best.name,
    shortName: best.name.replace(/Police Station/i, 'PS').trim(),
    zone: best.zone,
    lat: best.lat,
    lng: best.lng,
    distanceKm: Math.round((bestDist / 1000) * 10) / 10,
    distanceMethod: 'haversine_straight_line'
  };
}

/**
 * Map Open-Meteo WMO weather codes to concise labels.
 * @param {number | string} code
 */
function describeWeatherCode(code) {
  const c = Number(code);
  if (c === 0) return 'Clear';
  if (c === 1 || c === 2) return 'Partly Cloudy';
  if (c === 3) return 'Overcast';
  if (c === 45 || c === 48) return 'Fog';
  if (c >= 51 && c <= 57) return 'Drizzle';
  if ((c >= 61 && c <= 67) || (c >= 71 && c <= 77)) return 'Rain';
  if (c >= 80 && c <= 82) return 'Showers';
  if (c >= 95) return 'Thunderstorm';
  return 'Clear';
}

/**
 * Compute congestion trend from the last 2-3 snapshots for a junction.
 * @param {number[]} snapshots
 * @param {number} [trendDeltaPct]
 */
function computeTrend(snapshots, trendDeltaPct = DEFAULT_THRESHOLDS.trendDeltaPct) {
  if (!Array.isArray(snapshots) || snapshots.length < 2) return 'stable';
  const delta = snapshots[snapshots.length - 1] - snapshots[0];
  if (delta >= trendDeltaPct) return 'worsening';
  if (delta <= -trendDeltaPct) return 'improving';
  return 'stable';
}

/**
 * Rule-based traffic advisory heuristic from corridor speed telemetry, incident
 * point/polyline proximity, contextual city-center weather, and nearest station proximity.
 * Not a predictive ML optimizer or road-dispatch capacity allocator.
 * @param {Array<any>} junctionFlows
 * @param {Array<any>} incidents
 * @param {any} weather
 * @param {Array<any>} stationList
 * @param {Map<string, number[]>} historyMap
 * @param {any} [thresholds]
 * @param {{ incidentsStale?: boolean }} [options]
 */
function predictDeployments(
  junctionFlows,
  incidents,
  weather,
  stationList,
  historyMap,
  thresholds = DEFAULT_THRESHOLDS,
  options = {}
) {
  if (!Array.isArray(junctionFlows) || junctionFlows.length === 0) return [];

  const incidentsStale = Boolean(options && options.incidentsStale);
  const activeIncidents = !incidentsStale && Array.isArray(incidents) ? incidents : [];
  const rainfallMm = Number(weather?.precipitation || 0);
  const weatherContext =
    rainfallMm >= thresholds.moderateRainMmHr
      ? {
          cityCenterRainMmHr: rainfallMm,
          level: rainfallMm >= thresholds.heavyRainMmHr ? 'heavy' : 'moderate',
          note: 'City-center Open-Meteo rainfall (contextual modifier, not a junction-level sensor)'
        }
      : null;
  const predictions = [];

  for (const j of junctionFlows) {
    if (!j || !Number.isFinite(j.lat) || !Number.isFinite(j.lng)) continue;

    const currentSpeed = Math.max(0, Number(j.currentSpeed ?? 0));
    const freeFlowSpeed = Math.max(1, Number(j.freeFlowSpeed ?? 1));
    const congestionPct = Math.max(
      0,
      Math.min(100, Math.round((1 - Math.min(1, currentSpeed / freeFlowSpeed)) * 100))
    );

    const nearbyIncidents = [];
    let verifiedAccidentWithin100m = null;
    for (const inc of activeIncidents) {
      const distM = distanceToIncidentMeters(j.lat, j.lng, inc);
      if (distM <= thresholds.incidentRadiusM) {
        nearbyIncidents.push(inc);
      }
      if (
        !verifiedAccidentWithin100m &&
        Number(inc?.iconCategory) === 1 &&
        distM <= thresholds.accidentFreeflowRadiusM
      ) {
        verifiedAccidentWithin100m = inc;
      }
    }

    // Free-flow guard: never flag full-speed junctions unless roadClosure or verified accident within range
    if (
      congestionPct < thresholds.freeFlowGuardPct &&
      j.roadClosure !== true &&
      !verifiedAccidentWithin100m
    ) {
      continue;
    }

    const clearingIncident = nearbyIncidents.find((inc) =>
      ROADWORKS_OR_CLOSURE_CODES.has(Number(inc.iconCategory))
    );
    const officerIncident = nearbyIncidents.find((inc) =>
      ACCIDENT_OR_BREAKDOWN_CODES.has(Number(inc.iconCategory))
    );

    let severity = null;
    let category = null;
    let badge = null;
    let action = null;
    let reason = null;

    if (
      j.roadClosure === true ||
      (Boolean(clearingIncident) && congestionPct >= thresholds.clearingIncidentCongestionPct)
    ) {
      severity = 'HIGH';
      category = 'clearing';
      badge = 'Clearing Needed';
      action = 'Road Clearing Needed';
      if (j.roadClosure === true) {
        reason = 'Active road closure reported on corridor';
      } else {
        reason =
          clearingIncident.description ||
          `Roadworks or lane closure within ${thresholds.incidentRadiusM} m`;
      }
    } else if (
      (congestionPct < thresholds.freeFlowGuardPct
        ? Boolean(verifiedAccidentWithin100m)
        : Boolean(officerIncident)) ||
      congestionPct >= thresholds.officerCongestionPct
    ) {
      severity = 'HIGH';
      category = 'officer';
      badge = 'Officer Needed';
      action = 'Traffic Officer Needed';
      const activeOfficerInc =
        congestionPct < thresholds.freeFlowGuardPct ? verifiedAccidentWithin100m : officerIncident;
      if (activeOfficerInc) {
        reason =
          activeOfficerInc.description ||
          `Accident or breakdown within ${thresholds.incidentRadiusM} m`;
      } else {
        reason = `Severe congestion (${congestionPct}% below free-flow speed)`;
      }
    } else if (congestionPct >= thresholds.monitorCongestionPct) {
      severity = 'MEDIUM';
      category = 'monitor';
      badge = 'Monitor';
      action = 'Standby / Monitor';
      reason = `Moderate slowdown (${congestionPct}% below free-flow speed)`;
    }

    if (!severity) continue;

    if (weatherContext) {
      reason = `${reason}; city-center rain ${rainfallMm.toFixed(1)} mm/hr (contextual)`;
    }

    const isStale = Boolean(j.stale);
    const parsedAge = Number(j.ageSec);
    const ageSec = Number.isFinite(parsedAge)
      ? Math.max(0, Math.floor(parsedAge))
      : j.fetchedAt && Number.isFinite(Date.parse(j.fetchedAt))
        ? Math.max(0, Math.floor((Date.now() - Date.parse(j.fetchedAt)) / 1000))
        : 0;

    const hasConfidence =
      j.confidence !== null && j.confidence !== undefined && Number.isFinite(Number(j.confidence));
    const confidence = hasConfidence ? Number(j.confidence) : null;
    const lowConfidence = hasConfidence && /** @type {number} */ (confidence) < LOW_CONFIDENCE_THRESHOLD;
    if (lowConfidence) {
      const confPct = Math.round(/** @type {number} */ (confidence) * 100);
      if (!isStale && severity === 'HIGH') {
        severity = 'MEDIUM';
        category = 'monitor';
        badge = 'Low Confidence';
        action = 'Monitor (Low Confidence Telemetry)';
      }
      reason = `${reason} [Low confidence: ${confPct}%]`;
    }

    if (isStale) {
      severity = 'LOW';
      category = 'stale';
      badge = 'Stale Data';
      action = 'Advisory Paused (Stale Telemetry)';
      reason = `Stale reading (last updated ${formatAgeLabel(ageSec)} ago) — ${reason}`;
    }

    const delaySec = Math.max(
      0,
      Number(j.currentTravelTime || 0) - Number(j.freeFlowTravelTime || 0)
    );
    const speedPart = 0.55 * congestionPct;
    const delayPart = Math.min(1, delaySec / thresholds.delayCapSec) * 25;
    const incidentPart = nearbyIncidents.length > 0 || j.roadClosure === true ? 15 : 0;
    const rainPart =
      rainfallMm >= thresholds.heavyRainMmHr
        ? 10
        : rainfallMm >= thresholds.moderateRainMmHr
          ? 5
          : 0;
    const severityScore = Math.max(
      0,
      Math.min(100, Math.round(speedPart + delayPart + incidentPart + rainPart))
    );

    const snapshots = historyMap instanceof Map ? historyMap.get(j.id) || [] : [];
    const trend = computeTrend(snapshots, thresholds.trendDeltaPct);

    predictions.push({
      id: j.id,
      name: j.name,
      lat: j.lat,
      lng: j.lng,
      roadType: j.roadType || 'major_intersection',
      currentSpeed: Math.round(currentSpeed),
      freeFlowSpeed: Math.round(freeFlowSpeed),
      congestionPct,
      confidence,
      lowConfidence,
      stale: isStale,
      ageSec,
      fetchedAt: j.fetchedAt || null,
      severityScore,
      trend,
      roadClosure: Boolean(j.roadClosure),
      severity,
      category,
      badge,
      action,
      reason,
      weatherContext,
      nearestStation:
        severity === 'HIGH' ? findNearestPoliceStation(j.lat, j.lng, stationList) : null
    });
  }

  /** @type {Record<string, number>} */
  const severityRank = { HIGH: 3, MEDIUM: 2, LOW: 1 };
  predictions.sort((a, b) => {
    if (Boolean(a.stale) !== Boolean(b.stale)) return a.stale ? 1 : -1;
    if (b.severityScore !== a.severityScore) return b.severityScore - a.severityScore;
    const rankDiff = (severityRank[b.severity] || 0) - (severityRank[a.severity] || 0);
    if (rankDiff !== 0) return rankDiff;
    return b.congestionPct - a.congestionPct;
  });

  return predictions;
}

module.exports = {
  LOW_CONFIDENCE_THRESHOLD,
  ROADWORKS_OR_CLOSURE_CODES,
  ACCIDENT_OR_BREAKDOWN_CODES,
  formatAgeLabel,
  findNearestPoliceStation,
  describeWeatherCode,
  computeTrend,
  predictDeployments
};
