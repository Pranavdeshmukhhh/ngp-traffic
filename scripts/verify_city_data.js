'use strict';

try {
  if (typeof process.loadEnvFile === 'function') {
    process.loadEnvFile();
  }
} catch (_) {
  // .env is optional
}

const fs = require('node:fs');
const path = require('node:path');
const { validateCityConfig, isInsideBbox, isAllowedSourceUrl } = require('../src/citySchema');
const { pointToLineStringDistanceMeters } = require('../src/geo');
const { safeFetch, redactSecrets } = require('../src/security');

const CITIES_DIR = path.join(__dirname, '..', 'config', 'cities');
const MIN_LIVE_CONFIDENCE = 0.5;
const MIN_FREEFLOW_SPEED_KMPH = 10;
const MAX_FREEFLOW_SPEED_KMPH = 150;
const MAX_ROAD_SNAP_DISTANCE_M = 250;

/**
 * Verify key junction coordinates against live TomTom flowSegmentData.
 * Requires non-empty road polyline geometry, confidence >= 0.5, plausible freeFlowSpeed,
 * and point-to-polyline snap distance <= 250 m.
 * @param {any} city
 * @param {string} tomtomApiKey
 * @param {typeof fetch} [fetchImpl]
 */
async function checkLiveJunctionFlows(city, tomtomApiKey, fetchImpl = globalThis.fetch) {
  const keyJunctions = city.junctions.filter((/** @type {any} */ j) => j.key === true);
  /** @type {Array<{ id: string, ok: boolean, currentSpeed?: number, freeFlowSpeed?: number, confidence?: number, frc?: string, snapDistanceM?: number | null, roadClosure?: boolean, error?: string }>} */
  const checks = [];

  for (const j of keyJunctions) {
    const url =
      `https://api.tomtom.com/traffic/services/4/flowSegmentData/absolute/10/json` +
      `?point=${j.lat},${j.lng}&unit=KMPH&key=${encodeURIComponent(tomtomApiKey)}`;
    try {
      const res = await safeFetch(url, { timeoutMs: 8000 }, fetchImpl);
      if (!res.ok) {
        checks.push({ id: j.id, ok: false, error: `HTTP ${res.status}` });
        continue;
      }
      const data = await res.json();
      const seg = data?.flowSegmentData;
      if (!seg) {
        checks.push({ id: j.id, ok: false, error: 'Missing flowSegmentData' });
        continue;
      }

      const currentSpeed = Number(seg.currentSpeed);
      const freeFlowSpeed = Number(seg.freeFlowSpeed);
      const confidence = Number(seg.confidence);
      const reasons = [];

      if (!Number.isFinite(confidence) || confidence < MIN_LIVE_CONFIDENCE) {
        reasons.push(`low confidence (${confidence})`);
      }
      if (
        !Number.isFinite(freeFlowSpeed) ||
        freeFlowSpeed < MIN_FREEFLOW_SPEED_KMPH ||
        freeFlowSpeed > MAX_FREEFLOW_SPEED_KMPH
      ) {
        reasons.push(`implausible freeFlowSpeed (${freeFlowSpeed})`);
      }
      if (
        !Number.isFinite(currentSpeed) ||
        currentSpeed < 0 ||
        (Number.isFinite(freeFlowSpeed) && currentSpeed > freeFlowSpeed * 1.5)
      ) {
        reasons.push(`implausible currentSpeed (${currentSpeed})`);
      }
      if (seg.frc !== undefined && (typeof seg.frc !== 'string' || !seg.frc.trim())) {
        reasons.push('invalid frc road class');
      }

      /** @type {number | null} */
      let snapDistanceM = null;
      const coords = seg.coordinates?.coordinate;
      if (!Array.isArray(coords) || coords.length === 0) {
        reasons.push('missing or empty flowSegmentData road geometry coordinates');
      } else {
        /** @type {Array<[number, number]>} */
        const polyline = [];
        for (const pt of coords) {
          const pLat = Number(pt?.latitude ?? pt?.lat);
          const pLng = Number(pt?.longitude ?? pt?.lng);
          if (Number.isFinite(pLat) && Number.isFinite(pLng)) {
            polyline.push([pLng, pLat]);
          }
        }
        if (polyline.length === 0) {
          reasons.push('invalid flowSegmentData road geometry coordinates');
        } else {
          const rawDist = pointToLineStringDistanceMeters(j.lat, j.lng, polyline);
          if (!Number.isFinite(rawDist)) {
            reasons.push('non-finite polyline snap distance');
          } else {
            snapDistanceM = Math.round(rawDist * 10) / 10;
            if (rawDist > MAX_ROAD_SNAP_DISTANCE_M) {
              reasons.push(`polyline snap ${snapDistanceM}m > ${MAX_ROAD_SNAP_DISTANCE_M}m`);
            }
          }
        }
      }

      checks.push({
        id: j.id,
        ok: reasons.length === 0,
        currentSpeed,
        freeFlowSpeed,
        confidence,
        frc: typeof seg.frc === 'string' ? seg.frc : '',
        snapDistanceM,
        roadClosure: Boolean(seg.roadClosure),
        ...(reasons.length > 0 ? { error: reasons.join('; ') } : {})
      });
    } catch (err) {
      checks.push({
        id: j.id,
        ok: false,
        error: redactSecrets(/** @type {Error} */ (err).message, tomtomApiKey)
      });
    }
  }

  return checks;
}

/**
 * Verify a single city configuration file under explicit `--schema` or `--live` mode.
 * `verified` status requires complete provenance across ALL junctions, police stations,
 * and landmarks as documented in docs/CITY_VERIFICATION.md.
 * @param {string} fullPath
 * @param {{ mode?: 'schema' | 'live', tomtomApiKey?: string, fetchImpl?: typeof fetch }} [opts]
 */
async function verifyCityFile(
  fullPath,
  { mode = 'schema', tomtomApiKey = '', fetchImpl = globalThis.fetch } = {}
) {
  const file = path.basename(fullPath);
  const expectedId = file.replace(/\.json$/, '');
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const warnings = [];

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
  } catch (err) {
    return {
      file,
      id: expectedId,
      mode,
      ok: false,
      schemaValid: false,
      provenanceComplete: false,
      liveVerified: false,
      boundsOk: false,
      errors: [`Invalid JSON: ${/** @type {Error} */ (err).message}`],
      warnings: []
    };
  }

  const schemaRes = validateCityConfig(parsed, { expectedId });
  if (!schemaRes.ok || !schemaRes.data) {
    return {
      file,
      id: expectedId,
      mode,
      ok: false,
      schemaValid: false,
      provenanceComplete: false,
      liveVerified: false,
      boundsOk: false,
      errors: (schemaRes.issues || []).map((i) => `${i.path}: ${i.message}`),
      warnings: []
    };
  }

  const city = schemaRes.data;
  if (schemaRes.warnings) warnings.push(...schemaRes.warnings);

  const bbox = city.map.bbox;
  const routeBbox = city.routeBbox;
  let boundsFailures = 0;

  for (const pt of [...city.landmarks, ...city.junctions, ...city.policeStations]) {
    if (!isInsideBbox(pt.lat, pt.lng, bbox)) {
      boundsFailures += 1;
      errors.push(`Coordinate "${pt.id}" (${pt.lat}, ${pt.lng}) outside map.bbox`);
    }
    if (!isInsideBbox(pt.lat, pt.lng, routeBbox)) {
      boundsFailures += 1;
      errors.push(`Coordinate "${pt.id}" (${pt.lat}, ${pt.lng}) outside routeBbox`);
    }
  }

  const schemaValid = boundsFailures === 0;
  const isValidOptionalUrl = (/** @type {string | undefined} */ u) =>
    typeof u === 'string' && isAllowedSourceUrl(u);
  const keyJunctions = city.junctions.filter((j) => j.key === true);
  const junctionsWithSourceUrl = city.junctions.filter((j) => isValidOptionalUrl(j.sourceUrl)).length;
  const keyJunctionsWithSourceUrl = keyJunctions.filter((j) => isValidOptionalUrl(j.sourceUrl)).length;
  const landmarksWithSourceUrl = city.landmarks.filter((l) => isValidOptionalUrl(l.sourceUrl)).length;
  const policeStationsWithSourceUrl = city.policeStations.filter((s) =>
    isValidOptionalUrl(s.sourceUrl)
  ).length;

  const provenanceComplete =
    junctionsWithSourceUrl === city.junctions.length &&
    landmarksWithSourceUrl === city.landmarks.length &&
    policeStationsWithSourceUrl === city.policeStations.length;

  if (!provenanceComplete) {
    warnings.push(
      `Incomplete per-item sourceUrl provenance (${junctionsWithSourceUrl}/${city.junctions.length} junctions, ${policeStationsWithSourceUrl}/${city.policeStations.length} policeStations, ${landmarksWithSourceUrl}/${city.landmarks.length} landmarks)`
    );
  }
  if (city.status === 'verified' && !provenanceComplete) {
    errors.push(
      'City status is "verified" but provenance sourceUrl is missing on one or more junctions, policeStations, or landmarks'
    );
  }

  let liveVerified = false;
  /** @type {{ status: string, reason?: string, passed?: number, total?: number, checks?: any[] }} */
  let liveFlow = {
    status: 'skipped',
    reason: mode === 'live' ? 'TOMTOM_API_KEY not set' : 'Schema-only mode (--schema)'
  };

  if (mode === 'live') {
    if (!tomtomApiKey) {
      errors.push('TOMTOM_API_KEY is required when running --live verification');
      liveFlow = { status: 'failed', reason: 'TOMTOM_API_KEY missing' };
    } else {
      const checks = await checkLiveJunctionFlows(city, tomtomApiKey, fetchImpl);
      const passed = checks.filter((c) => c.ok).length;
      liveVerified = checks.length > 0 && passed === checks.length;
      liveFlow = {
        status: passed === checks.length ? 'ok' : passed > 0 ? 'partial' : 'failed',
        passed,
        total: checks.length,
        checks
      };
      if (!liveVerified) {
        errors.push(`Live TomTom flow check passed only ${passed}/${checks.length} key junctions`);
      }
    }
  }

  const ok = schemaValid && errors.length === 0 && (mode !== 'live' || liveVerified);

  return {
    file,
    id: city.id,
    name: city.name,
    status: city.status,
    mode,
    ok,
    schemaValid,
    provenanceComplete,
    liveVerified,
    boundsOk: schemaValid,
    provenance: {
      junctionsTotal: city.junctions.length,
      keyJunctions: keyJunctions.length,
      junctionsWithSourceUrl,
      keyJunctionsWithSourceUrl,
      landmarksTotal: city.landmarks.length,
      landmarksWithSourceUrl,
      policeStationsTotal: city.policeStations.length,
      policeStationsWithSourceUrl,
      sources: city.sources
    },
    liveFlow,
    errors,
    warnings
  };
}

/**
 * Verify all city JSON configurations in `citiesDir` under explicit `--schema` or `--live` mode.
 * @param {{ citiesDir?: string, cityId?: string, mode?: 'schema' | 'live', tomtomApiKey?: string, fetchImpl?: typeof fetch }} [opts]
 */
async function verifyAllCities({
  citiesDir = CITIES_DIR,
  cityId = '',
  mode = 'schema',
  tomtomApiKey = (process.env.TOMTOM_API_KEY || '').trim(),
  fetchImpl = globalThis.fetch
} = {}) {
  if (!fs.existsSync(citiesDir)) {
    return {
      ok: false,
      mode,
      schemaValid: false,
      provenanceComplete: false,
      liveVerified: false,
      error: `Cities directory not found: ${citiesDir}`,
      reports: []
    };
  }

  if (mode === 'live' && !tomtomApiKey) {
    return {
      ok: false,
      mode,
      schemaValid: false,
      provenanceComplete: false,
      liveVerified: false,
      error: 'TOMTOM_API_KEY is required when running verify_city_data with --live',
      reports: []
    };
  }

  let files = fs
    .readdirSync(citiesDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json') && !entry.name.startsWith('_'))
    .map((entry) => entry.name)
    .sort();

  if (cityId) {
    files = files.filter((f) => f === `${cityId}.json`);
  }

  const reports = [];
  for (const file of files) {
    reports.push(
      await verifyCityFile(path.join(citiesDir, file), { mode, tomtomApiKey, fetchImpl })
    );
  }

  const schemaValid = reports.length > 0 && reports.every((r) => r.schemaValid);
  const provenanceComplete = reports.length > 0 && reports.every((r) => r.provenanceComplete);
  const liveVerified = mode === 'live' && reports.length > 0 && reports.every((r) => r.liveVerified);
  const ok = reports.length > 0 && reports.every((r) => r.ok) && (mode !== 'live' || liveVerified);

  return { ok, mode, schemaValid, provenanceComplete, liveVerified, reports };
}

async function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const wantsLive = args.includes('--live');
  const wantsSchema = args.includes('--schema');
  if (wantsLive && wantsSchema) {
    console.error('Specify either --schema or --live, not both.');
    return 1;
  }
  const mode = wantsLive ? 'live' : 'schema';
  const cityArg = args.find((a) => a.startsWith('--city='));
  const cityId = cityArg ? cityArg.slice('--city='.length).trim() : '';

  const result = await verifyAllCities({ cityId, mode });
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    if (result.error) {
      console.error(`ERROR: ${result.error}`);
      return 1;
    }
    console.log(`City Verification Report (mode=${mode}):`);
    console.log(
      'id           | status       | schemaValid | provenanceComplete | liveVerified | junc(url) | stations(url) | liveFlow'
    );
    console.log(
      '-------------|--------------|-------------|--------------------|--------------|-----------|---------------|---------'
    );
    for (const r of result.reports) {
      if (!r.provenance) {
        console.log(
          `${String(r.id).padEnd(12)} | INVALID JSON | false       | false              | false        | -         | -             | -`
        );
        for (const e of r.errors || []) console.error(`  ERROR [${r.id}]: ${e}`);
        continue;
      }
      const p = r.provenance;
      const juncStr = `${p.junctionsTotal}(${p.junctionsWithSourceUrl})`;
      const stStr = `${p.policeStationsTotal}(${p.policeStationsWithSourceUrl})`;
      const liveStr =
        r.liveFlow?.status === 'skipped'
          ? 'skipped'
          : `${r.liveFlow?.passed}/${r.liveFlow?.total} (${r.liveFlow?.status})`;
      console.log(
        `${r.id.padEnd(12)} | ${String(r.status).padEnd(12)} | ${String(r.schemaValid).padEnd(11)} | ${String(r.provenanceComplete).padEnd(18)} | ${String(r.liveVerified).padEnd(12)} | ${juncStr.padEnd(9)} | ${stStr.padEnd(13)} | ${liveStr}`
      );
      for (const w of r.warnings || []) console.warn(`  WARN [${r.id}]: ${w}`);
      for (const e of r.errors || []) console.error(`  ERROR [${r.id}]: ${e}`);
    }
    console.log(
      `Summary: schemaValid=${result.schemaValid} provenanceComplete=${result.provenanceComplete} liveVerified=${result.liveVerified}`
    );
  }
  return result.ok ? 0 : 1;
}

if (require.main === module) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}

module.exports = {
  checkLiveJunctionFlows,
  verifyCityFile,
  verifyAllCities
};
