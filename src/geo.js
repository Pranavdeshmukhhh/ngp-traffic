'use strict';

const EARTH_RADIUS_M = 6371000;
const RAD_PER_DEG = Math.PI / 180;

/**
 * Compute great-circle distance in meters between two WGS84 coordinates.
 * @param {number} lat1
 * @param {number} lng1
 * @param {number} lat2
 * @param {number} lng2
 * @returns {number}
 */
function haversineMeters(lat1, lng1, lat2, lng2) {
  const dLat = (lat2 - lat1) * RAD_PER_DEG;
  const dLng = (lng2 - lng1) * RAD_PER_DEG;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * RAD_PER_DEG) *
      Math.cos(lat2 * RAD_PER_DEG) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_M * c;
}

/**
 * Shortest distance in meters from `(lat, lng)` to line segment `A(aLat, aLng) -> B(bLat, bLng)`.
 * Projects onto a local equirectangular tangent plane centered at `(lat, lng)`, clamps the
 * closest point parameter `t` to `[0, 1]`, and measures the final distance via Haversine.
 * @param {number} lat
 * @param {number} lng
 * @param {number} aLat
 * @param {number} aLng
 * @param {number} bLat
 * @param {number} bLng
 * @returns {number}
 */
function pointToSegmentDistanceMeters(lat, lng, aLat, aLng, bLat, bLng) {
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    !Number.isFinite(aLat) ||
    !Number.isFinite(aLng) ||
    !Number.isFinite(bLat) ||
    !Number.isFinite(bLng)
  ) {
    return Infinity;
  }

  const cosLat = Math.cos(lat * RAD_PER_DEG);
  const ax = (aLng - lng) * cosLat;
  const ay = aLat - lat;
  const bx = (bLng - lng) * cosLat;
  const by = bLat - lat;

  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) {
    return haversineMeters(lat, lng, aLat, aLng);
  }

  const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq));
  const closestLat = aLat + t * (bLat - aLat);
  const closestLng = aLng + t * (bLng - aLng);
  return haversineMeters(lat, lng, closestLat, closestLng);
}

/**
 * Filter an array of GeoJSON `[lng, lat]` coordinates to valid finite pairs.
 * @param {unknown} rawCoords
 * @returns {Array<[number, number]>}
 */
function sanitizeCoordList(rawCoords) {
  if (!Array.isArray(rawCoords)) return [];
  /** @type {Array<[number, number]>} */
  const valid = [];
  for (const pt of rawCoords) {
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const lng = Number(pt[0]);
    const lat = Number(pt[1]);
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      valid.push([lng, lat]);
    }
  }
  return valid;
}

/**
 * Compute shortest distance in meters from `(lat, lng)` to a GeoJSON `[lng, lat][]` polyline.
 * @param {number} lat
 * @param {number} lng
 * @param {unknown} coords
 * @returns {number}
 */
function pointToLineStringDistanceMeters(lat, lng, coords) {
  const pts = sanitizeCoordList(coords);
  if (pts.length === 0) return Infinity;
  if (pts.length === 1) {
    return haversineMeters(lat, lng, pts[0][1], pts[0][0]);
  }

  let minDist = Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    const [aLng, aLat] = pts[i];
    const [bLng, bLat] = pts[i + 1];
    const d = pointToSegmentDistanceMeters(lat, lng, aLat, aLng, bLat, bLng);
    if (d < minDist) minDist = d;
  }
  return minDist;
}

/**
 * Preserve and normalize valid GeoJSON Point, LineString, or MultiLineString geometry.
 * @param {any} geometry
 * @returns {{ type: 'Point', coordinates: [number, number] } | { type: 'LineString', coordinates: Array<[number, number]> } | { type: 'MultiLineString', coordinates: Array<Array<[number, number]>> } | null}
 */
function normalizeIncidentGeometry(geometry) {
  if (!geometry || typeof geometry !== 'object') return null;

  if (geometry.type === 'Point' && Array.isArray(geometry.coordinates) && geometry.coordinates.length >= 2) {
    const lng = Number(geometry.coordinates[0]);
    const lat = Number(geometry.coordinates[1]);
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      return { type: 'Point', coordinates: [lng, lat] };
    }
    return null;
  }

  if (geometry.type === 'LineString') {
    const coords = sanitizeCoordList(geometry.coordinates);
    if (coords.length === 0) return null;
    return { type: 'LineString', coordinates: coords };
  }

  if (geometry.type === 'MultiLineString' && Array.isArray(geometry.coordinates)) {
    const lines = geometry.coordinates.map(sanitizeCoordList).filter((/** @type {Array<[number, number]>} */ line) => line.length > 0);
    if (lines.length === 0) return null;
    return { type: 'MultiLineString', coordinates: lines };
  }

  return null;
}

/**
 * Extract a representative `{ lat, lng }` point for map markers from Point, LineString, or MultiLineString.
 * @param {any} geometry
 * @returns {{ lat: number, lng: number } | null}
 */
function extractIncidentPoint(geometry) {
  const normalized = normalizeIncidentGeometry(geometry);
  if (!normalized) return null;

  if (normalized.type === 'Point') {
    return { lat: normalized.coordinates[1], lng: normalized.coordinates[0] };
  }

  if (normalized.type === 'LineString') {
    const mid = normalized.coordinates[Math.floor(normalized.coordinates.length / 2)];
    return { lat: mid[1], lng: mid[0] };
  }

  let bestLine = normalized.coordinates[0];
  for (const line of normalized.coordinates) {
    if (line.length > bestLine.length) bestLine = line;
  }
  const mid = bestLine[Math.floor(bestLine.length / 2)];
  return { lat: mid[1], lng: mid[0] };
}

/**
 * Compute shortest distance in meters from `(lat, lng)` to an incident, evaluating its full
 * `LineString` / `MultiLineString` / `Point` geometry when available, or falling back to `(inc.lat, inc.lng)`.
 * @param {number} lat
 * @param {number} lng
 * @param {any} incident
 * @returns {number}
 */
function distanceToIncidentMeters(lat, lng, incident) {
  if (!incident || !Number.isFinite(lat) || !Number.isFinite(lng)) return Infinity;

  const geom = incident.geometry;
  if (geom && typeof geom === 'object') {
    if (geom.type === 'Point' && Array.isArray(geom.coordinates) && geom.coordinates.length >= 2) {
      const pLng = Number(geom.coordinates[0]);
      const pLat = Number(geom.coordinates[1]);
      if (Number.isFinite(pLat) && Number.isFinite(pLng)) {
        return haversineMeters(lat, lng, pLat, pLng);
      }
    }
    if (geom.type === 'LineString') {
      return pointToLineStringDistanceMeters(lat, lng, geom.coordinates);
    }
    if (geom.type === 'MultiLineString' && Array.isArray(geom.coordinates)) {
      let minDist = Infinity;
      for (const line of geom.coordinates) {
        const d = pointToLineStringDistanceMeters(lat, lng, line);
        if (d < minDist) minDist = d;
      }
      return minDist;
    }
  }

  if (Number.isFinite(incident.lat) && Number.isFinite(incident.lng)) {
    return haversineMeters(lat, lng, Number(incident.lat), Number(incident.lng));
  }
  return Infinity;
}

module.exports = {
  haversineMeters,
  pointToSegmentDistanceMeters,
  pointToLineStringDistanceMeters,
  normalizeIncidentGeometry,
  extractIncidentPoint,
  distanceToIncidentMeters
};
