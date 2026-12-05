'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DEFAULT_THRESHOLDS,
  isAllowedSourceUrl,
  isInsideBbox,
  validateCityConfig
} = require('../src/citySchema');
const { DEFAULT_CITY_ID, getCity, hasCity, listCities, loadCityRegistry } = require('../src/cityRegistry');
const { verifyAllCities } = require('../scripts/verify_city_data');

const rootDir = path.join(__dirname, '..');

function makeValidCityFixture(overrides = {}) {
  return {
    schemaVersion: 1,
    id: 'testcity',
    name: 'Test City',
    country: 'IN',
    timezone: 'Asia/Kolkata',
    locale: 'en-IN',
    status: 'experimental',
    map: {
      center: { lat: 18.52, lng: 73.85 },
      zoom: 12,
      minZoom: 10,
      maxZoom: 18,
      bbox: { south: 18.4, west: 73.7, north: 18.65, east: 74.0 }
    },
    search: { biasRadiusM: 25000 },
    landmarks: [
      { id: 'center', label: 'Center', lat: 18.52, lng: 73.85 }
    ],
    junctions: [
      { id: 'J001', name: 'Main Square', lat: 18.52, lng: 73.85, key: true }
    ],
    policeStations: [],
    sources: {
      junctions: 'Synthetic test fixture',
      policeStations: 'None',
      retrievedOn: '2026-11-25',
      licence: 'CC0-1.0'
    },
    ...overrides
  };
}

test('config/cities/nagpur.json passes citySchema and preserves exact parity with migrated Nagpur baseline', () => {
  const raw = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'config', 'cities', 'nagpur.json'), 'utf8')
  );
  const res = validateCityConfig(raw, { expectedId: 'nagpur' });
  assert.equal(res.ok, true);
  assert.deepEqual(res.warnings, []);
  const city = res.data;

  // Center, map bbox, routeBbox, search, incidents, view literals
  assert.deepEqual(city.map.center, { lat: 21.1458, lng: 79.0882 });
  assert.equal(city.map.zoom, 13);
  assert.deepEqual(city.map.bbox, { south: 21.05, west: 78.95, north: 21.25, east: 79.2 });
  assert.deepEqual(city.routeBbox, { south: 20.5, west: 78.4, north: 21.8, east: 79.8 });
  assert.deepEqual(city.search, { biasRadiusM: 25000, countrySet: 'IN' });
  assert.deepEqual(city.incidents, { language: 'en-GB' });
  assert.equal(city.tomtomView, 'IN');
  assert.deepEqual(city.thresholds, DEFAULT_THRESHOLDS);

  // Landmarks, junctions, stations counts, ID ranges & (id, lat, lng) checksums
  assert.equal(city.landmarks.length, 5);
  assert.equal(city.junctions.length, 50);
  assert.equal(city.junctions.filter((j) => j.key === true).length, 16);
  assert.equal(city.junctions[0].id, 'J001');
  assert.equal(city.junctions[city.junctions.length - 1].id, 'J050');

  assert.equal(city.policeStations.length, 10);
  assert.equal(city.policeStations[0].id, 'PS01');
  assert.equal(city.policeStations[city.policeStations.length - 1].id, 'PS10');

  const junctionChecksum = crypto
    .createHash('sha256')
    .update(JSON.stringify(city.junctions.map((j) => [j.id, j.lat, j.lng])))
    .digest('hex');
  const stationChecksum = crypto
    .createHash('sha256')
    .update(JSON.stringify(city.policeStations.map((s) => [s.id, s.lat, s.lng])))
    .digest('hex');

  assert.equal(
    junctionChecksum,
    'e3828e516902a050ac9f8cb6197f858f6f5cd0e15b7468739982a0bd584151ff'
  );
  assert.equal(city.status, 'experimental');
  assert.equal(
    stationChecksum,
    '9d338694ff71c7510060aef6ce1d6515ad8283631a09c9a4e6f6448cc77a954c'
  );
});

test('citySchema rejects invalid structures, geo bounds, IDs, counts, and unknown keys', () => {
  const base = makeValidCityFixture();

  // Defaults work cleanly when optional fields omitted
  const validMinimal = validateCityConfig(base, { expectedId: 'testcity' });
  assert.equal(validMinimal.ok, true);
  assert.ok(validMinimal.data && validMinimal.warnings);
  assert.equal(validMinimal.data.tomtomView, 'IN');
  assert.deepEqual(validMinimal.data.routeBbox, base.map.bbox);
  assert.equal(validMinimal.data.search.countrySet, 'IN');
  assert.equal(validMinimal.data.incidents.language, 'en-GB');
  assert.equal(validMinimal.warnings.length, 1);

  // Non-IN cities omit tomtomView unless explicitly configured
  const nonInOmitted = validateCityConfig(
    {
      ...base,
      id: 'london',
      name: 'London',
      country: 'GB',
      timezone: 'Europe/London',
      locale: 'en-GB'
    },
    { expectedId: 'london' }
  );
  assert.equal(nonInOmitted.ok, true);
  assert.ok(nonInOmitted.data);
  assert.equal(nonInOmitted.data.tomtomView, undefined);
  assert.equal(nonInOmitted.data.search.countrySet, 'GB');

  const nonInExplicit = validateCityConfig(
    {
      ...base,
      id: 'london',
      name: 'London',
      country: 'GB',
      timezone: 'Europe/London',
      locale: 'en-GB',
      tomtomView: 'IL'
    },
    { expectedId: 'london' }
  );
  assert.equal(nonInExplicit.ok, true);
  assert.ok(nonInExplicit.data);
  assert.equal(nonInExplicit.data.tomtomView, 'IL');

  // Unknown key rejected (.strict)
  const unknownKey = validateCityConfig({ ...base, extraField: 123 }, { expectedId: 'testcity' });
  assert.equal(unknownKey.ok, false);

  // Bad id slug & id/filename mismatch
  assert.equal(validateCityConfig({ ...base, id: 'Bad_ID' }).ok, false);
  const mismatch = validateCityConfig(base, { expectedId: 'othercity' });
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.issues);
  assert.equal(mismatch.issues[0].path, 'id');

  // Inverted bbox
  const badBbox = validateCityConfig({
    ...base,
    map: { ...base.map, bbox: { south: 18.7, west: 73.7, north: 18.6, east: 74.0 } }
  });
  assert.equal(badBbox.ok, false);

  // Point outside bbox
  const outPoint = validateCityConfig({
    ...base,
    junctions: [{ id: 'J001', name: 'Far Away', lat: 19.5, lng: 73.85, key: true }]
  });
  assert.equal(outPoint.ok, false);
  assert.ok(outPoint.issues);
  assert.equal(outPoint.issues.some((i) => i.path === 'junctions.0'), true);

  // routeBbox not enclosing map.bbox
  const smallRoute = validateCityConfig({
    ...base,
    routeBbox: { south: 18.45, west: 73.75, north: 18.6, east: 73.95 }
  });
  assert.equal(smallRoute.ok, false);
  assert.ok(smallRoute.issues);
  assert.equal(smallRoute.issues.some((i) => i.path === 'routeBbox'), true);

  // Duplicate IDs
  const dupIds = validateCityConfig({
    ...base,
    junctions: [
      { id: 'J001', name: 'A', lat: 18.52, lng: 73.85, key: true },
      { id: 'J001', name: 'B', lat: 18.53, lng: 73.86 }
    ]
  });
  assert.equal(dupIds.ok, false);
  assert.ok(dupIds.issues);
  assert.equal(dupIds.issues.some((i) => i.path === 'junctions.1.id'), true);

  // Zero key junctions rejected
  const noKey = validateCityConfig({
    ...base,
    junctions: [{ id: 'J001', name: 'Main Square', lat: 18.52, lng: 73.85, key: false }]
  });
  assert.equal(noKey.ok, false);

  // Oversized junctions array (>200) rejected
  const oversized = Array.from({ length: 201 }, (_, i) => ({
    id: `J${String(i + 1).padStart(3, '0')}`,
    name: `Junction ${i + 1}`,
    lat: 18.52,
    lng: 73.85,
    key: i === 0 ? true : undefined
  }));
  assert.equal(validateCityConfig({ ...base, junctions: oversized }).ok, false);

  // Bad thresholds (NaN / monitor > officer)
  const badThresholds = validateCityConfig({
    ...base,
    thresholds: { monitorCongestionPct: 70, officerCongestionPct: 50 }
  });
  assert.equal(badThresholds.ok, false);
});

test('cityRegistry freezes configs, blocks path traversal / prototype lookups, and fails closed on invalid CITY or JSON', () => {
  const defaultCity = getCity(DEFAULT_CITY_ID);
  assert.ok(defaultCity);
  assert.equal(defaultCity.id, 'nagpur');
  assert.equal(listCities().length >= 1, true);

  // Deep freeze prevents accidental runtime mutations
  assert.equal(Object.isFrozen(defaultCity), true);
  assert.equal(Object.isFrozen(defaultCity.junctions), true);
  assert.equal(Object.isFrozen(defaultCity.junctions[0]), true);
  assert.equal(Object.isFrozen(defaultCity.thresholds), true);
  assert.throws(() => {
    defaultCity.junctions.sort(() => 0);
  }, TypeError);

  // Path-like & prototype pollution lookups must return undefined / false cleanly
  for (const evil of ['../../etc/passwd', 'nagpur%2f..', '__proto__', 'constructor', 'toString']) {
    assert.equal(hasCity(evil), false);
    assert.equal(getCity(evil), undefined);
  }

  // Exact CITY match enforcement + temp dir fail-closed behavior
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngp-city-reg-'));
  try {
    // Empty dir -> fail closed
    assert.throws(() => loadCityRegistry({ citiesDir: tmpDir }), /no city config files/i);

    const nagpurRaw = JSON.parse(
      fs.readFileSync(path.join(rootDir, 'config', 'cities', 'nagpur.json'), 'utf8')
    );
    fs.writeFileSync(path.join(tmpDir, 'nagpur.json'), JSON.stringify(nagpurRaw), 'utf8');
    // Ignored template file must not crash loader
    fs.writeFileSync(path.join(tmpDir, '_template.json'), '{not json', 'utf8');

    // Default / exact match succeeds; case/whitespace mismatch or unknown id fails closed
    assert.equal(loadCityRegistry({ citiesDir: tmpDir, envCity: undefined }).defaultCityId, 'nagpur');
    assert.equal(loadCityRegistry({ citiesDir: tmpDir, envCity: '' }).defaultCityId, 'nagpur');
    assert.equal(loadCityRegistry({ citiesDir: tmpDir, envCity: 'nagpur' }).defaultCityId, 'nagpur');
    assert.throws(() => loadCityRegistry({ citiesDir: tmpDir, envCity: 'NAGPUR' }), /CITY=/);
    assert.throws(() => loadCityRegistry({ citiesDir: tmpDir, envCity: ' nagpur ' }), /CITY=/);
    assert.throws(() => loadCityRegistry({ citiesDir: tmpDir, envCity: 'unknown' }), /CITY=/);
    assert.throws(() => loadCityRegistry({ citiesDir: tmpDir, envCity: '__proto__' }), /CITY=/);

    // Invalid JSON file fails closed
    fs.writeFileSync(path.join(tmpDir, 'broken.json'), '{bad json', 'utf8');
    assert.throws(() => loadCityRegistry({ citiesDir: tmpDir }), /invalid JSON/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('sourceUrl enforces HTTPS, host allow-list, length limit, and strict fields', () => {
  const base = makeValidCityFixture();
  assert.equal(isAllowedSourceUrl('https://www.openstreetmap.org/node/2262754119'), true);
  assert.equal(isAllowedSourceUrl('https://openstreetmap.org/node/2262754119'), true);
  assert.equal(isAllowedSourceUrl('https://en.wikipedia.org/wiki/Pune'), true);
  assert.equal(isAllowedSourceUrl('https://data.gov.in/resource/nagpur-traffic'), true);
  assert.equal(isAllowedSourceUrl('https://mahapolice.gov.in/stations'), true);
  assert.equal(isAllowedSourceUrl('https://nagpur.nic.in/police'), true);

  assert.equal(isAllowedSourceUrl('http://www.openstreetmap.org/node/2262754119'), false);
  assert.equal(isAllowedSourceUrl('https://evil.example.com/node/1'), false);
  assert.equal(isAllowedSourceUrl('https://evil-gov.in/fake'), false);
  assert.equal(isAllowedSourceUrl('https://gov.in.evil.com/fake'), false);
  assert.equal(isAllowedSourceUrl('https://user:pass@en.wikipedia.org/wiki/Pune'), false);
  assert.equal(isAllowedSourceUrl(`https://en.wikipedia.org/wiki/${'a'.repeat(300)}`), false);

  const validWithUrls = validateCityConfig({
    ...base,
    landmarks: [
      {
        ...base.landmarks[0],
        sourceUrl: 'https://en.wikipedia.org/wiki/Pune',
        retrievedAt: '2026-12-01',
        license: 'CC BY-SA 4.0'
      }
    ],
    junctions: [
      {
        ...base.junctions[0],
        sourceUrl: 'https://www.openstreetmap.org/node/2262754119',
        retrievedAt: '2026-12-01',
        license: 'ODbL 1.0'
      }
    ]
  });
  assert.equal(validWithUrls.ok, true);

  const badRetrievedAt = validateCityConfig({
    ...base,
    junctions: [{ ...base.junctions[0], retrievedAt: '2026-02-31' }]
  });
  assert.equal(badRetrievedAt.ok, false);

  const badJunctionUrl = validateCityConfig({
    ...base,
    junctions: [
      { ...base.junctions[0], sourceUrl: 'https://evil.example.com/node/1' }
    ]
  });
  assert.equal(badJunctionUrl.ok, false);

  const badLandmarkUrl = validateCityConfig({
    ...base,
    landmarks: [
      { ...base.landmarks[0], sourceUrl: 'http://en.wikipedia.org/wiki/Pune' }
    ]
  });
  assert.equal(badLandmarkUrl.ok, false);
});

test('all shipped cities load with unique IDs, points inside bbox, allowed sourceUrls, and CITY env smoke loads', () => {
  const cities = listCities();
  const cityIds = cities.map((c) => c.id);
  assert.equal(cityIds.includes('nagpur'), true);
  assert.equal(cityIds.includes('pune'), true);
  assert.equal(cityIds.includes('bengaluru'), true);

  for (const city of cities) {
    assert.equal(getCity(city.id)?.id, city.id);

    const lmIds = new Set(city.landmarks.map((l) => l.id));
    const jIds = new Set(city.junctions.map((j) => j.id));
    const psIds = new Set(city.policeStations.map((s) => s.id));
    assert.equal(lmIds.size, city.landmarks.length);
    assert.equal(jIds.size, city.junctions.length);
    assert.equal(psIds.size, city.policeStations.length);

    for (const lm of city.landmarks) {
      assert.equal(isInsideBbox(lm.lat, lm.lng, city.map.bbox), true);
      if (city.id !== DEFAULT_CITY_ID) {
        assert.equal(isAllowedSourceUrl(lm.sourceUrl), true);
      }
    }
    for (const j of city.junctions) {
      assert.equal(isInsideBbox(j.lat, j.lng, city.map.bbox), true);
      if (city.id !== DEFAULT_CITY_ID) {
        assert.equal(isAllowedSourceUrl(j.sourceUrl), true);
      }
    }
    for (const ps of city.policeStations) {
      assert.equal(isInsideBbox(ps.lat, ps.lng, city.map.bbox), true);
    }
  }

  for (const starterId of ['pune', 'bengaluru']) {
    const reg = loadCityRegistry({ envCity: starterId });
    assert.equal(reg.getDefaultCityId(), starterId);
    const active = reg.getCity(reg.getDefaultCityId());
    assert.ok(active);
    assert.equal(active.status, 'experimental');
    assert.equal(active.junctions.length >= 8 && active.junctions.length <= 12, true);
    assert.equal(active.policeStations.length, 0);
    assert.equal(active.tomtomView, 'IN');
  }
});

test('removed mock files remain absent and README/app.js stay aligned', () => {
  const removedFiles = [
    'public/simulation.html',
    'public/js/simulation.js',
    'public/officer.html',
    'public/citizen.html',
    'data/officer-credentials.json',
    'data/officers.json',
    'data/preset-incidents.json',
    'data/road-segments.json',
    'ml-engine.js',
    'training_data.csv',
    'routing-engine.js'
  ];
  for (const rel of removedFiles) {
    assert.equal(fs.existsSync(path.join(rootDir, rel)), false, `${rel} should not exist`);
  }

  const readme = fs.readFileSync(path.join(rootDir, 'README.md'), 'utf8');
  assert.equal(readme.includes('150 m'), true);
  assert.equal(readme.includes('within 500 m'), false);

  const appJs = fs.readFileSync(path.join(rootDir, 'public', 'js', 'app.js'), 'utf8');
  const lightMatch = appJs.match(/light:\s*'([^']+)'/);
  const darkMatch = appJs.match(/dark:\s*'([^']+)'/);
  assert.ok(lightMatch && darkMatch);
  assert.notEqual(lightMatch[1], darkMatch[1]);
});

test('verify_city_data separates --schema and --live modes with 3 explicit booleans', async () => {
  const schemaOnly = await verifyAllCities({ mode: 'schema', tomtomApiKey: '' });
  assert.equal(schemaOnly.ok, true);
  assert.equal(schemaOnly.schemaValid, true);
  assert.equal(schemaOnly.liveVerified, false);
  assert.equal(schemaOnly.reports.length, 3);
  const nagpurReport = schemaOnly.reports.find((r) => r.id === 'nagpur');
  assert.ok(nagpurReport && nagpurReport.provenance);
  assert.equal(nagpurReport.status, 'experimental');
  assert.equal(nagpurReport.schemaValid, true);
  assert.equal(nagpurReport.provenanceComplete, false);
  assert.equal(nagpurReport.liveVerified, false);
  assert.equal(nagpurReport.provenance.keyJunctions, 16);
  assert.equal(nagpurReport.provenance.policeStationsTotal, 10);
  assert.equal(nagpurReport.liveFlow?.status, 'skipped');

  // --live without TOMTOM_API_KEY MUST fail closed (ok === false)
  const missingKeyLive = await verifyAllCities({ mode: 'live', tomtomApiKey: '' });
  assert.equal(missingKeyLive.ok, false);
  assert.equal(missingKeyLive.liveVerified, false);
  assert.match(String(missingKeyLive.error), /TOMTOM_API_KEY is required/);

  // Mocked --live check on Pune requires polyline coordinates and <= 250 m snap
  const missingCoordsLive = await verifyAllCities({
    cityId: 'pune',
    mode: 'live',
    tomtomApiKey: 'mock_verify_key',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          flowSegmentData: {
            frc: 'FRC2',
            currentSpeed: 24,
            freeFlowSpeed: 40,
            confidence: 0.92,
            roadClosure: false
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
  });
  assert.equal(missingCoordsLive.ok, false);
  assert.equal(missingCoordsLive.liveVerified, false);

  const mockedLive = await verifyAllCities({
    cityId: 'pune',
    mode: 'live',
    tomtomApiKey: 'mock_verify_key',
    fetchImpl: async (url) => {
      const parsed = new URL(String(url));
      const [lat, lng] = (parsed.searchParams.get('point') || '18.52,73.85')
        .split(',')
        .map(Number);
      return new Response(
        JSON.stringify({
          flowSegmentData: {
            frc: 'FRC2',
            currentSpeed: 24,
            freeFlowSpeed: 40,
            confidence: 0.92,
            roadClosure: false,
            coordinates: {
              coordinate: [
                { latitude: lat, longitude: lng - 0.0005 },
                { latitude: lat, longitude: lng + 0.0005 }
              ]
            }
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
  });
  assert.equal(mockedLive.ok, true);
  assert.equal(mockedLive.liveVerified, true);
  assert.equal(mockedLive.reports[0].liveVerified, true);
  assert.equal(mockedLive.reports[0].liveFlow?.status, 'ok');
  assert.equal(mockedLive.reports[0].liveFlow?.passed, 10);

  // Promoting a city to status='verified' fails if any junction (even non-key) lacks sourceUrl
  const tmpCities = fs.mkdtempSync(path.join(os.tmpdir(), 'ngp-verify-prov-'));
  try {
    const pune = JSON.parse(
      fs.readFileSync(path.join(rootDir, 'config', 'cities', 'pune.json'), 'utf8')
    );
    pune.status = 'verified';
    pune.junctions.push({
      id: 'J999',
      name: 'Unverified NonKey Crossing',
      lat: pune.map.center.lat,
      lng: pune.map.center.lng,
      key: false
    });
    fs.writeFileSync(path.join(tmpCities, 'pune.json'), JSON.stringify(pune), 'utf8');
    const verifiedRes = await verifyAllCities({ citiesDir: tmpCities, mode: 'schema' });
    assert.equal(verifiedRes.ok, false);
    assert.equal(verifiedRes.reports[0].provenanceComplete, false);
  } finally {
    fs.rmSync(tmpCities, { recursive: true, force: true });
  }
});
