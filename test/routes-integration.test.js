'use strict';

const net = require('node:net');
const { spawn } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  server,
  io,
  setTestOverrides,
  resetStateForTests,
  routeSchemasByCity,
  refreshCityState,
  startPollingLoops,
  stopPollingLoops,
  getActiveTimerCount,
  tileCache,
  basemapTileCache,
  upstreamBudget
} = require('../server');
const { getCity, hasCity } = require('../src/cityRegistry');

const TEST_TOMTOM_KEY = 'mock_tomtom_key_99999';

/** @param {unknown} body */
function makeJsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

function makePngResponse(bytes = 'mock-png-bytes', status = 200) {
  return new Response(Buffer.from(bytes), {
    status,
    headers: { 'content-type': 'image/png' }
  });
}

test('Integration suite: routes, mocked upstreams, failure paths, rate limits & CSP', async (t) => {
  const httpServer = server.listen(0);
  await new Promise((resolve) => httpServer.once('listening', resolve));
  const addr = httpServer.address();
  assert.ok(addr && typeof addr === 'object');
  const { port } = addr;
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    resetStateForTests();
    await new Promise((resolve) => httpServer.close(resolve));
  });

  await t.test('GET /api/health is minimal public JSON, /api/metrics is bearer-protected, and CSP headers hold', async () => {
    resetStateForTests();
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);

    const csp = res.headers.get('content-security-policy') || '';
    assert.equal(csp.includes("script-src 'self' https://unpkg.com"), true);
    assert.equal(csp.includes("'unsafe-inline'") && csp.split('script-src')[1].split(';')[0].includes("'unsafe-inline'"), false);
    assert.equal(res.headers.get('x-powered-by'), null);
    assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');

    const homeRes = await fetch(`${baseUrl}/`);
    assert.equal(homeRes.status, 200);
    assert.equal(homeRes.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');

    const body = await res.json();
    assert.deepEqual(Object.keys(body).sort(), [
      'budgetPersistenceDegraded',
      'city',
      'collectorActive',
      'defaultCityId',
      'flowIntervalMs',
      'lastSuccessAt',
      'monitoredJunctions',
      'polled',
      'stale',
      'status',
      'tomtomConfigured'
    ]);
    assert.equal(body.status, 'ok');
    assert.equal(body.polled, true);
    assert.equal(typeof body.flowIntervalMs, 'number');

    const forbiddenPublicKeys = [
      'dailyBudget',
      'pollBudgetRatio',
      'pollingBudget',
      'reservedOnDemandBudget',
      'projectedDailyCalls',
      'projectedFlowCalls',
      'projectedIncidentCalls',
      'budgetConstrained',
      'cappedAtMaxInterval',
      'roundsPerCity',
      'activeCities',
      'occupiedCities',
      'cityTurnIntervalMs',
      'perCityIncidentsIntervalMs',
      'incidentsIntervalMs',
      'maxActiveCities',
      'pollSchedule',
      'metrics',
      'activeClients',
      'alertsCount',
      'weatherLoaded',
      'updatedAt',
      'staleSources'
    ];
    for (const key of forbiddenPublicKeys) {
      assert.equal(key in body, false, `Public /api/health must not expose "${key}"`);
    }

    // /api/metrics is disabled (404) when METRICS_TOKEN is unset
    const disabledMetrics = await fetch(`${baseUrl}/api/metrics`);
    assert.equal(disabledMetrics.status, 404);

    // /api/metrics requires Bearer token (401 without/wrong token, 200 with valid token)
    setTestOverrides({ config: { metricsToken: 'test-metrics-secret' } });
    const noAuthMetrics = await fetch(`${baseUrl}/api/metrics`);
    assert.equal(noAuthMetrics.status, 401);
    const badAuthMetrics = await fetch(`${baseUrl}/api/metrics`, {
      headers: { authorization: 'Bearer wrong-token' }
    });
    assert.equal(badAuthMetrics.status, 401);

    const okMetricsRes = await fetch(`${baseUrl}/api/metrics`, {
      headers: { authorization: 'Bearer test-metrics-secret' }
    });
    assert.equal(okMetricsRes.status, 200);
    const okMetrics = await okMetricsRes.json();
    assert.ok(okMetrics.pollSchedule);
    assert.equal(typeof okMetrics.pollSchedule.perCityIncidentsIntervalMs, 'number');
    assert.equal('incidentsIntervalMs' in okMetrics.pollSchedule, false);
    assert.equal('maxActiveCities' in okMetrics, false);
    assert.equal(typeof okMetrics.collectorActive, 'boolean');
    assert.equal(typeof okMetrics.metrics.p95LatencyMs, 'number');
    assert.ok(okMetrics.metrics.trafficTileCache);
    assert.ok(okMetrics.metrics.upstreamToday);
  });

  await t.test('GET /api/search validates strict schema and handles mocked success + 502 error', async () => {
    resetStateForTests();
    setTestOverrides({
      config: { tomtomApiKey: TEST_TOMTOM_KEY },
      fetch: async () =>
        makeJsonResponse({
          results: [
            {
              poi: { name: 'Sitabuldi' },
              address: { freeformAddress: 'Sitabuldi, Nagpur' },
              position: { lat: 21.1436, lon: 79.0806 }
            }
          ]
        })
    });

    // Reject unknown query field & short query
    const extraField = await fetch(`${baseUrl}/api/search?q=Sitabuldi&evil=1`);
    assert.equal(extraField.status, 400);
    const shortQ = await fetch(`${baseUrl}/api/search?q=a`);
    assert.equal(shortQ.status, 400);

    // Mocked success
    const okRes = await fetch(`${baseUrl}/api/search?q=Sitabuldi`);
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.results[0].name, 'Sitabuldi');

    // Upstream 500 -> clean 502 without leaking key
    setTestOverrides({
      fetch: async () => new Response(`fail key=${TEST_TOMTOM_KEY}`, { status: 500 })
    });
    const failRes = await fetch(`${baseUrl}/api/search?q=Dharampeth`);
    assert.equal(failRes.status, 502);
    const failBody = await failRes.json();
    assert.equal(JSON.stringify(failBody).includes(TEST_TOMTOM_KEY), false);
  });

  await t.test('GET /api/route rejects out-of-Nagpur coords and returns parallel mocked routes', async () => {
    resetStateForTests();
    setTestOverrides({
      config: { tomtomApiKey: TEST_TOMTOM_KEY },
      fetch: async (url) => {
        const isFastest = String(url).includes('routeType=fastest');
        return makeJsonResponse({
          routes: [
            {
              summary: {
                lengthInMeters: isFastest ? 8400 : 7100,
                travelTimeInSeconds: isFastest ? 1080 : 1440,
                trafficDelayInSeconds: isFastest ? 180 : 540
              },
              legs: [
                {
                  points: [
                    { latitude: 21.1458, longitude: 79.0882 },
                    { latitude: 21.1068, longitude: 79.0634 }
                  ]
                }
              ]
            }
          ]
        });
      }
    });

    // Reject coordinates outside Nagpur/Vidarbha bounding box
    const outside = await fetch(
      `${baseUrl}/api/route?fromLat=28.61&fromLng=77.20&toLat=28.62&toLng=77.21`
    );
    assert.equal(outside.status, 400);

    const okRes = await fetch(
      `${baseUrl}/api/route?fromLat=21.1458&fromLng=79.0882&toLat=21.1068&toLng=79.0634`
    );
    assert.equal(okRes.status, 200);
    const data = await okRes.json();
    assert.equal(data.fastest.distanceKm, 8.4);
    assert.equal(data.shortest.distanceKm, 7.1);

    // Upstream failure -> 502
    setTestOverrides({
      fetch: async () => {
        throw new Error('Upstream timeout');
      }
    });
    const errRes = await fetch(
      `${baseUrl}/api/route?fromLat=21.1458&fromLng=79.0882&toLat=21.1068&toLng=79.0634`
    );
    assert.equal(errRes.status, 502);
  });

  await t.test('Tile proxies validate bounds, dedupe in-flight fetches, and handle upstream 500', async () => {
    resetStateForTests();
    let fetchCount = 0;
    setTestOverrides({
      config: { tomtomApiKey: TEST_TOMTOM_KEY },
      fetch: async () => {
        fetchCount += 1;
        await new Promise((r) => setTimeout(r, 20));
        return makePngResponse('png-data-ok');
      }
    });

    // Concurrent identical requests coalesce to 1 upstream call
    const [r1, r2, r3] = await Promise.all([
      fetch(`${baseUrl}/tiles/traffic/13/5897/3585.png?theme=dark`),
      fetch(`${baseUrl}/tiles/traffic/13/5897/3585.png?theme=dark`),
      fetch(`${baseUrl}/tiles/traffic/13/5897/3585.png?theme=dark`)
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r3.status, 200);
    assert.equal(fetchCount, 1);

    // Unknown query parameter rejected
    const badParam = await fetch(`${baseUrl}/tiles/basemap/13/5897/3585.png?foo=bar`);
    assert.equal(badParam.status, 400);

    // Upstream 500 -> 502 cleanly
    setTestOverrides({
      fetch: async () => new Response(`upstream error ${TEST_TOMTOM_KEY}`, { status: 500 })
    });
    const badTile = await fetch(`${baseUrl}/tiles/basemap/13/5897/3586.png?theme=light`);
    assert.equal(badTile.status, 502);
  });

  await t.test('Tile limiters allow >300 req/min/IP per layer without blocking panning', async () => {
    resetStateForTests();
    let fetchCount = 0;
    setTestOverrides({
      config: { tomtomApiKey: TEST_TOMTOM_KEY },
      fetch: async () => {
        fetchCount += 1;
        return makePngResponse('png-tile-ok');
      }
    });

    // Warm basemap cache then issue 305 total basemap tile requests (> old 300/min limit)
    for (let batch = 0; batch < 305; batch += 25) {
      const count = Math.min(25, 305 - batch);
      const responses = await Promise.all(
        Array.from({ length: count }, () =>
          fetch(`${baseUrl}/tiles/basemap/13/5897/3585.png?theme=light`)
        )
      );
      for (const tileRes of responses) {
        assert.equal(tileRes.status, 200);
      }
    }
    assert.equal(fetchCount, 1);

    // Traffic tile route uses an independent limiter
    const trafficRes = await fetch(`${baseUrl}/tiles/traffic/13/5897/3585.png?theme=light`);
    assert.equal(trafficRes.status, 200);
    assert.equal(fetchCount, 2);
  });

  await t.test('Rate limiter returns 429 and daily budget guard returns 503', async () => {
    resetStateForTests();
    setTestOverrides({
      config: { tomtomApiKey: TEST_TOMTOM_KEY },
      fetch: async () => makeJsonResponse({ results: [] })
    });

    // Budget guard test (limit to 1 call temporarily)
    const origLimit = upstreamBudget.tomtomNonTileLimit;
    upstreamBudget.tomtomNonTileLimit = 1;
    try {
      const first = await fetch(`${baseUrl}/api/search?q=Sitabuldi`);
      assert.equal(first.status, 200);
      const second = await fetch(`${baseUrl}/api/search?q=Dharampeth`);
      assert.equal(second.status, 503);
    } finally {
      upstreamBudget.tomtomNonTileLimit = origLimit;
    }

    // Rate limiter test on /api/route (max 20/min/IP)
    resetStateForTests();
    setTestOverrides({
      config: { tomtomApiKey: TEST_TOMTOM_KEY },
      fetch: async () =>
        makeJsonResponse({
          routes: [
            { summary: { lengthInMeters: 1000, travelTimeInSeconds: 120, trafficDelayInSeconds: 0 }, legs: [] }
          ]
        })
    });

    let lastStatus = 200;
    let retryAfter = null;
    for (let i = 0; i < 21; i++) {
      const res = await fetch(
        `${baseUrl}/api/route?fromLat=21.1458&fromLng=79.0882&toLat=21.1068&toLng=79.0634`
      );
      lastStatus = res.status;
      retryAfter = res.headers.get('retry-after');
    }
    assert.equal(lastStatus, 429);
    assert.ok(Number(retryAfter) >= 1);
  });

  await t.test('Proxy-aware rate limiter blocks spoofed X-Forwarded-For rotation and isolates real clients', async () => {
    const routeMock = async () =>
      makeJsonResponse({
        routes: [
          { summary: { lengthInMeters: 1000, travelTimeInSeconds: 120, trafficDelayInSeconds: 0 }, legs: [] }
        ]
      });

    // 1) trustProxy=0: rotating spoofed X-Forwarded-For headers still shares the peer IP bucket and hits 429
    resetStateForTests();
    setTestOverrides({
      config: { tomtomApiKey: TEST_TOMTOM_KEY, trustProxy: 0 },
      fetch: routeMock
    });

    let directLast = 200;
    for (let i = 0; i < 21; i++) {
      const res = await fetch(
        `${baseUrl}/api/route?fromLat=21.1458&fromLng=79.0882&toLat=21.1068&toLng=79.0634`,
        { headers: { 'x-forwarded-for': `198.51.100.${i + 1}` } }
      );
      directLast = res.status;
    }
    assert.equal(directLast, 429);

    // 2) trustProxy=1: attacker rotating leftmost XFF cannot bypass cap for client .50, while client .51 is unaffected
    resetStateForTests();
    setTestOverrides({
      config: { tomtomApiKey: TEST_TOMTOM_KEY, trustProxy: 1 },
      fetch: routeMock
    });

    let proxiedLast = 200;
    for (let i = 0; i < 21; i++) {
      const res = await fetch(
        `${baseUrl}/api/route?fromLat=21.1458&fromLng=79.0882&toLat=21.1068&toLng=79.0634`,
        { headers: { 'x-forwarded-for': `203.0.113.${i + 1}, 198.51.100.50` } }
      );
      proxiedLast = res.status;
    }
    assert.equal(proxiedLast, 429);

    const otherClient = await fetch(
      `${baseUrl}/api/route?fromLat=21.1458&fromLng=79.0882&toLat=21.1068&toLng=79.0634`,
      { headers: { 'x-forwarded-for': '198.51.100.51' } }
    );
    assert.equal(otherClient.status, 200);

    // 3) >4 KB spoofed X-Forwarded-For prefix fails closed to peer IP instead of truncating the right end
    resetStateForTests();
    setTestOverrides({
      config: { tomtomApiKey: TEST_TOMTOM_KEY, trustProxy: 1 },
      fetch: routeMock
    });

    let hugeHeaderLast = 200;
    for (let i = 0; i < 21; i++) {
      const spoofedPrefix = `203.0.113.${(i % 200) + 1}, `.repeat(320);
      const hugeXff = `${spoofedPrefix}198.51.100.${i + 10}`;
      assert.ok(hugeXff.length > 4096);
      const res = await fetch(
        `${baseUrl}/api/route?fromLat=21.1458&fromLng=79.0882&toLat=21.1068&toLng=79.0634`,
        { headers: { 'x-forwarded-for': hugeXff } }
      );
      hugeHeaderLast = res.status;
    }
    assert.equal(hugeHeaderLast, 429);
  });

  await t.test('Socket.IO per-IP connection cap enforces trustProxy hops and fails closed on >4 KB XFF', async () => {
    resetStateForTests();
    setTestOverrides({
      config: { trustProxy: 1, tomtomApiKey: '' },
      fetch: async () => makeJsonResponse({ current: { temperature_2m: 30, precipitation: 0, weather_code: 0 } })
    });

    /** @param {string} xff */
    async function connectSocketPolling(xff) {
      const openRes = await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling`, {
        headers: { 'x-forwarded-for': xff }
      });
      const openText = await openRes.text();
      const sid = JSON.parse(openText.slice(1)).sid;

      await fetch(`${baseUrl}/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sid)}`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain;charset=UTF-8', 'x-forwarded-for': xff },
        body: '40'
      });

      const pollRes = await fetch(
        `${baseUrl}/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sid)}`,
        { headers: { 'x-forwarded-for': xff } }
      );
      return pollRes.text();
    }

    try {
      // Open 8 allowed sockets from 203.0.113.5 (with varying spoofed leftmost XFF)
      for (let i = 0; i < 8; i++) {
        const body = await connectSocketPolling(`1.1.1.${i + 1}, 203.0.113.5`);
        assert.equal(body.includes('40{'), true, `Socket ${i + 1} expected connect ack, got ${body}`);
      }

      // 9th socket from same resolved IP must be rejected even with a new spoofed leftmost IP
      const ninth = await connectSocketPolling('9.9.9.9, 203.0.113.5');
      assert.equal(ninth.includes('Too many concurrent connections'), true);

      // Different real client IP behind same proxy is still accepted
      const other = await connectSocketPolling('203.0.113.6');
      assert.equal(other.includes('40{'), true);

      // Oversized (>4 KB) X-Forwarded-For fails closed to peer IP (127.0.0.1), pinning all 8 sockets on peer
      io.disconnectSockets(true);
      resetStateForTests();
      setTestOverrides({
        config: { trustProxy: 1, tomtomApiKey: '' },
        fetch: async () => makeJsonResponse({ current: { temperature_2m: 30, precipitation: 0, weather_code: 0 } })
      });

      for (let i = 0; i < 8; i++) {
        const spoofedPrefix = `203.0.113.${(i % 200) + 1}, `.repeat(320);
        const hugeXff = `${spoofedPrefix}198.51.100.${i + 20}`;
        assert.ok(hugeXff.length > 4096);
        const body = await connectSocketPolling(hugeXff);
        assert.equal(body.includes('40{'), true, `Oversized XFF socket ${i + 1} expected connect ack, got ${body}`);
      }
      const hugeNinth = await connectSocketPolling(`${'203.0.113.9, '.repeat(350)}198.51.100.99`);
      assert.equal(hugeNinth.includes('Too many concurrent connections'), true);
    } finally {
      io.disconnectSockets(true);
    }
  });

  await t.test('Multi-city metadata, honest inactive state, and ?city= scoping with view-isolated tile caches', async () => {
    resetStateForTests();
    let fetchCalls = 0;
    setTestOverrides({
      config: { tomtomApiKey: TEST_TOMTOM_KEY },
      fetch: async () => {
        fetchCalls += 1;
        return makeJsonResponse({});
      }
    });

    // GET /api/cities schema shape: plain string ids + explicit structured cities objects
    const citiesRes = await fetch(`${baseUrl}/api/cities`);
    assert.equal(citiesRes.status, 200);
    const citiesBody = await citiesRes.json();
    assert.deepEqual(Object.keys(citiesBody).sort(), ['cities', 'defaultCityId', 'ids']);
    assert.equal(citiesBody.defaultCityId, 'nagpur');
    assert.deepEqual(citiesBody.ids, ['bengaluru', 'nagpur', 'pune']);
    for (const id of citiesBody.ids) {
      assert.match(id, /^[a-z0-9-]+$/);
    }
    assert.equal(citiesBody.cities.length, 3);
    for (const entry of citiesBody.cities) {
      assert.deepEqual(Object.keys(entry).sort(), [
        'id',
        'junctions',
        'keyJunctions',
        'landmarks',
        'name',
        'stations',
        'status'
      ]);
    }
    const puneSummary = citiesBody.cities.find((/** @type {any} */ c) => c.id === 'pune');
    assert.deepEqual(puneSummary, {
      id: 'pune',
      name: 'Pune',
      status: 'experimental',
      junctions: 10,
      keyJunctions: 10,
      stations: 0,
      landmarks: 5
    });

    // GET /api/cities/:id returns full config for valid city, 404 with no raw echo otherwise
    const puneRes = await fetch(`${baseUrl}/api/cities/pune`);
    assert.equal(puneRes.status, 200);
    const puneDetail = await puneRes.json();
    assert.equal(puneDetail.id, 'pune');
    assert.equal(puneDetail.junctions.length, 10);

    const badCityRes = await fetch(`${baseUrl}/api/cities/atlantis`);
    assert.equal(badCityRes.status, 404);
    assert.equal((await badCityRes.text()).includes('atlantis'), false);

    const traversalCityRes = await fetch(`${baseUrl}/api/cities/..%2F..%2Fetc%2Fpasswd`);
    assert.equal(traversalCityRes.status, 404);
    assert.equal((await traversalCityRes.text()).includes('passwd'), false);

    // Honest inactive city state: Pune is valid but not polled -> ZERO upstream calls, polled:false, stale:true
    const puneStateRes = await fetch(`${baseUrl}/api/state?city=pune`);
    assert.equal(puneStateRes.status, 200);
    const puneState = await puneStateRes.json();
    assert.equal(puneState.cityId, 'pune');
    assert.equal(puneState.polled, false);
    assert.equal(puneState.stale, true);
    assert.equal(puneState.lastSuccessAt, null);
    assert.equal(puneState.updatedAt, null);
    assert.equal(puneState.weather, null);
    assert.deepEqual(puneState.junctions, []);
    assert.deepEqual(puneState.incidents, []);
    assert.deepEqual(puneState.predictions, []);

    const puneHealthRes = await fetch(`${baseUrl}/api/health?city=pune`);
    assert.equal(puneHealthRes.status, 200);
    const puneHealth = await puneHealthRes.json();
    assert.equal(puneHealth.city, 'pune');
    assert.equal(puneHealth.polled, false);
    assert.equal(puneHealth.stale, true);
    assert.equal(puneHealth.lastSuccessAt, null);
    assert.equal(puneHealth.flowIntervalMs, null);
    assert.equal(puneHealth.monitoredJunctions, 10);
    assert.equal(fetchCalls, 0);

    // Active default city stays polled:true
    const defaultState = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal(defaultState.cityId, 'nagpur');
    assert.equal(defaultState.polled, true);
    assert.equal(fetchCalls, 0);

    const unknownStateRes = await fetch(`${baseUrl}/api/state?city=unknown_xyz`);
    assert.equal(unknownStateRes.status, 400);
    const unknownStateBody = await unknownStateRes.json();
    assert.equal(unknownStateBody.error, 'Unknown or invalid city parameter');
    assert.equal(JSON.stringify(unknownStateBody).includes('unknown_xyz'), false);

    const traversalStateRes = await fetch(`${baseUrl}/api/state?city=../../etc/passwd`);
    assert.equal(traversalStateRes.status, 400);
    assert.equal((await traversalStateRes.text()).includes('passwd'), false);

    // Unknown ?city= consumes 0 upstream quota across /api/search, /api/route, /api/health, /tiles/basemap, /tiles/traffic
    /** @type {string[]} */
    const fetchedUrls = [];
    setTestOverrides({
      config: { tomtomApiKey: TEST_TOMTOM_KEY },
      fetch: async (url) => {
        const u = String(url);
        fetchedUrls.push(u);
        if (u.includes('/map/1/tile/') || u.includes('/traffic/map/4/tile/')) {
          const isInView = u.includes('view=IN');
          return makePngResponse(isInView ? 'tile-view-in' : 'tile-view-default');
        }
        if (u.includes('/search/2/search/')) {
          return makeJsonResponse({
            results: [
              {
                poi: { name: 'Shaniwar Wada' },
                address: { freeformAddress: 'Pune, Maharashtra' },
                position: { lat: 18.5191, lon: 73.8555 }
              }
            ]
          });
        }
        return makeJsonResponse({
          routes: [
            {
              summary: { lengthInMeters: 5200, travelTimeInSeconds: 780, trafficDelayInSeconds: 120 },
              legs: []
            }
          ]
        });
      }
    });

    const beforeBudget = upstreamBudget.snapshot().tomtomNonTile;
    for (const badPath of [
      '/api/search?q=Shaniwar&city=unknown_xyz',
      '/api/route?city=unknown_xyz&fromLat=18.52&fromLng=73.85&toLat=18.53&toLng=73.86',
      '/api/health?city=unknown_xyz',
      '/tiles/basemap/13/5897/3585.png?city=unknown_xyz',
      '/tiles/traffic/13/5897/3585.png?city=unknown_xyz'
    ]) {
      const r = await fetch(`${baseUrl}${badPath}`);
      assert.equal(r.status, 400, `Expected 400 for ${badPath}`);
      assert.equal((await r.text()).includes('unknown_xyz'), false);
    }
    assert.equal(upstreamBudget.snapshot().tomtomNonTile, beforeBudget);
    assert.equal(fetchedUrls.length, 0);

    // Search and route still work on non-active city (Pune) and use Pune bias + pre-built routeSchemasByCity
    assert.equal(routeSchemasByCity.has('nagpur'), true);
    assert.equal(routeSchemasByCity.has('pune'), true);
    assert.equal(routeSchemasByCity.has('bengaluru'), true);

    const searchPuneRes = await fetch(`${baseUrl}/api/search?q=Shaniwar&city=pune`);
    assert.equal(searchPuneRes.status, 200);
    const searchUrl = fetchedUrls.find((u) => u.includes('/search/2/search/'));
    assert.ok(searchUrl);
    assert.equal(searchUrl.includes('lat=18.521111'), true);
    assert.equal(searchUrl.includes('lon=73.855278'), true);
    assert.equal(searchUrl.includes('radius=30000'), true);

    const puneRouteOk = await fetch(
      `${baseUrl}/api/route?city=pune&fromLat=18.52&fromLng=73.85&toLat=18.59&toLng=73.74`
    );
    assert.equal(puneRouteOk.status, 200);
    const puneRouteOnNagpur = await fetch(
      `${baseUrl}/api/route?fromLat=18.52&fromLng=73.85&toLat=18.59&toLng=73.74`
    );
    assert.equal(puneRouteOnNagpur.status, 400);

    // View isolation for BOTH basemap and traffic tile caches (two different TomTom views never share a cached tile)
    const nagpurCfg = getCity('nagpur');
    assert.ok(nagpurCfg);
    const noViewCity = { ...nagpurCfg, id: 'default-view-city', tomtomView: undefined };
    setTestOverrides({
      getCity: (id) => (id === 'default-view-city' ? noViewCity : getCity(id)),
      hasCity: (id) => id === 'default-view-city' || hasCity(id),
      fetch: async (url) => {
        const u = String(url);
        fetchedUrls.push(u);
        if (u.includes('/map/1/tile/')) {
          return makePngResponse(u.includes('view=IN') ? 'basemap-IN' : 'basemap-default');
        }
        return makePngResponse(u.includes('view=') || u.includes('city-tag=IN') ? 'traffic-IN' : 'traffic-default');
      }
    });

    const trafficIn1 = await fetch(`${baseUrl}/tiles/traffic/13/5897/3585.png?theme=light&city=nagpur`);
    const trafficDefault1 = await fetch(
      `${baseUrl}/tiles/traffic/13/5897/3585.png?theme=light&city=default-view-city`
    );
    assert.equal(trafficIn1.status, 200);
    assert.equal(trafficDefault1.status, 200);
    assert.ok(tileCache.get('IN/light/13/5897/3585'));
    assert.ok(tileCache.get('default/light/13/5897/3585'));

    const trafficCallsBeforeCache = fetchedUrls.filter((u) => u.includes('/traffic/map/4/tile/')).length;
    assert.equal(trafficCallsBeforeCache, 2);
    // Repeated hits reuse separate cache entries (0 new upstream fetches)
    await fetch(`${baseUrl}/tiles/traffic/13/5897/3585.png?theme=light&city=nagpur`);
    await fetch(`${baseUrl}/tiles/traffic/13/5897/3585.png?theme=light&city=default-view-city`);
    assert.equal(
      fetchedUrls.filter((u) => u.includes('/traffic/map/4/tile/')).length,
      trafficCallsBeforeCache
    );

    const baseIn1 = await fetch(`${baseUrl}/tiles/basemap/13/5897/3585.png?theme=light&city=nagpur`);
    const baseDefault1 = await fetch(
      `${baseUrl}/tiles/basemap/13/5897/3585.png?theme=light&city=default-view-city`
    );
    assert.equal(await baseIn1.text(), 'basemap-IN');
    assert.equal(await baseDefault1.text(), 'basemap-default');
    assert.ok(basemapTileCache.get('IN/light/13/5897/3585'));
    assert.ok(basemapTileCache.get('default/light/13/5897/3585'));
  });

  await t.test('Per-city freshness isolation and polling timer cleanup', async () => {
    resetStateForTests();
    setTestOverrides({
      config: { tomtomApiKey: TEST_TOMTOM_KEY },
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('api.open-meteo.com')) {
          return makeJsonResponse({
            current: { temperature_2m: 31, precipitation: 0, weather_code: 0 }
          });
        }
        if (u.includes('flowSegmentData')) {
          // Pune points start around lat 18.x; Nagpur around 21.x
          if (u.includes('point=18.')) {
            return new Response('pune flow down', { status: 500 });
          }
          return makeJsonResponse({
            flowSegmentData: {
              currentSpeed: 28,
              freeFlowSpeed: 50,
              currentTravelTime: 180,
              freeFlowTravelTime: 100,
              confidence: 0.9,
              roadClosure: false
            }
          });
        }
        if (u.includes('incidentDetails')) {
          return makeJsonResponse({ incidents: [] });
        }
        return makeJsonResponse({});
      }
    });

    await refreshCityState('nagpur', { forceFlow: true, forceIncidents: true, forceWeather: true });
    await refreshCityState('pune', { forceFlow: true, forceIncidents: true, forceWeather: true });

    const nagpurState = await (await fetch(`${baseUrl}/api/state?city=nagpur`)).json();
    const puneState = await (await fetch(`${baseUrl}/api/state?city=pune`)).json();

    assert.equal(nagpurState.cityId, 'nagpur');
    assert.equal(nagpurState.stale, false);
    assert.equal(nagpurState.junctions.length, 16);

    assert.equal(puneState.cityId, 'pune');
    assert.equal(puneState.stale, true);
    assert.equal(puneState.staleSources.includes('flow'), true);
    assert.equal(puneState.junctions.length, 0);

    // Calling startPollingLoops twice does not leak duplicate timers; stopPollingLoops clears all
    startPollingLoops();
    startPollingLoops();
    assert.equal(getActiveTimerCount(), 3);
    stopPollingLoops();
    assert.equal(getActiveTimerCount(), 0);
  });

  await t.test('Partial-flow polling retains prior junction readings and reports degraded/stale feedHealth', async () => {
    resetStateForTests();
    let mode = 'all_ok';
    const keyPoints = /** @type {NonNullable<ReturnType<typeof getCity>>} */ (getCity('nagpur'))
      .junctions.filter((j) => j.key === true)
      .slice(0, 2)
      .map((j) => `point=${j.lat},${j.lng}`);

    setTestOverrides({
      config: { tomtomApiKey: TEST_TOMTOM_KEY },
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('api.open-meteo.com')) {
          return makeJsonResponse({
            current: { temperature_2m: 30, precipitation: 0, weather_code: 0 }
          });
        }
        if (u.includes('incidentDetails')) {
          return makeJsonResponse({ incidents: [] });
        }
        if (u.includes('flowSegmentData')) {
          if (mode === 'all_fail') {
            return new Response('all down', { status: 500 });
          }
          if (mode === 'partial_2_ok') {
            // Only the first 2 key junctions succeed; the other 14 fail
            const keep = keyPoints.some((pt) => u.includes(pt));
            if (!keep) {
              return new Response('partial failure', { status: 500 });
            }
            return makeJsonResponse({
              flowSegmentData: {
                currentSpeed: 18,
                freeFlowSpeed: 50,
                currentTravelTime: 210,
                freeFlowTravelTime: 100,
                confidence: 0.9,
                roadClosure: false
              }
            });
          }
          return makeJsonResponse({
            flowSegmentData: {
              currentSpeed: 32,
              freeFlowSpeed: 50,
              currentTravelTime: 140,
              freeFlowTravelTime: 100,
              confidence: 0.85,
              roadClosure: false
            }
          });
        }
        return makeJsonResponse({});
      }
    });

    // Poll 1: 16/16 succeed -> healthy (100%)
    await refreshCityState('nagpur', { forceFlow: true, forceIncidents: true, forceWeather: true });
    const s1 = await (await fetch(`${baseUrl}/api/state?city=nagpur`)).json();
    assert.equal(s1.junctions.length, 16);
    assert.equal(s1.junctions.every((/** @type {any} */ j) => j.stale === false), true);
    assert.ok(s1.freshnessThresholdsMs);
    assert.deepEqual(s1.feedHealth, {
      status: 'healthy',
      freshCount: 16,
      totalMonitored: 16,
      completenessPct: 100,
      incidentsStale: false,
      incidentsStatus: 'ok'
    });

    // Poll 2: 2/16 succeed, 14/16 fail -> all 16 retained, 14 marked stale with prior speed 32, feedHealth degraded
    mode = 'partial_2_ok';
    await refreshCityState('nagpur', { forceFlow: true });
    const s2 = await (await fetch(`${baseUrl}/api/state?city=nagpur`)).json();
    assert.equal(s2.junctions.length, 16);
    const freshJ = s2.junctions.filter((/** @type {any} */ j) => j.stale === false);
    const staleJ = s2.junctions.filter((/** @type {any} */ j) => j.stale === true);
    assert.equal(freshJ.length, 2);
    assert.equal(staleJ.length, 14);
    assert.equal(freshJ.every((/** @type {any} */ j) => j.currentSpeed === 18), true);
    assert.equal(staleJ.every((/** @type {any} */ j) => j.currentSpeed === 32), true);
    assert.deepEqual(s2.feedHealth, {
      status: 'degraded',
      freshCount: 2,
      totalMonitored: 16,
      completenessPct: 13,
      incidentsStale: false,
      incidentsStatus: 'ok'
    });

    // Poll 3: 0/16 succeed -> all 16 prior readings STILL retained, marked stale, feedHealth stale
    // Also verify retained 80%-congestion stale readings CANNOT produce actionable HIGH alerts!
    mode = 'all_fail';
    await refreshCityState('nagpur', { forceFlow: true });
    const s3 = await (await fetch(`${baseUrl}/api/state?city=nagpur`)).json();
    assert.equal(s3.junctions.length, 16);
    assert.equal(s3.junctions.every((/** @type {any} */ j) => j.stale === true), true);
    assert.deepEqual(s3.feedHealth, {
      status: 'stale',
      freshCount: 0,
      totalMonitored: 16,
      completenessPct: 0,
      incidentsStale: false,
      incidentsStatus: 'ok'
    });
    assert.equal(s3.predictions.some((/** @type {any} */ p) => p.severity === 'HIGH'), false);
    assert.equal(s3.predictions.every((/** @type {any} */ p) => p.stale === true && p.severity === 'LOW'), true);
    assert.equal(s3.predictions.every((/** @type {any} */ p) => Number.isInteger(p.ageSec)), true);
  });

  await t.test('Stale 80%-congestion reading is downgraded to LOW with stale metadata and ageSec', async () => {
    resetStateForTests();
    let failNow = false;
    setTestOverrides({
      config: { tomtomApiKey: TEST_TOMTOM_KEY },
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('api.open-meteo.com')) {
          return makeJsonResponse({ current: { temperature_2m: 28, precipitation: 0, weather_code: 0 } });
        }
        if (u.includes('incidentDetails')) {
          return makeJsonResponse({ incidents: [] });
        }
        if (u.includes('flowSegmentData')) {
          if (failNow) return new Response('down', { status: 500 });
          return makeJsonResponse({
            flowSegmentData: {
              currentSpeed: 10,
              freeFlowSpeed: 50,
              currentTravelTime: 250,
              freeFlowTravelTime: 100,
              confidence: 0.95,
              roadClosure: false
            }
          });
        }
        return makeJsonResponse({});
      }
    });

    await refreshCityState('nagpur', { forceFlow: true, forceIncidents: true, forceWeather: true });
    const freshState = await (await fetch(`${baseUrl}/api/state?city=nagpur`)).json();
    assert.equal(freshState.predictions.some((/** @type {any} */ p) => p.severity === 'HIGH'), true);

    failNow = true;
    await refreshCityState('nagpur', { forceFlow: true });
    const staleState = await (await fetch(`${baseUrl}/api/state?city=nagpur`)).json();
    assert.equal(
      staleState.predictions.some((/** @type {any} */ p) => p.severity === 'HIGH' || p.severity === 'MEDIUM'),
      false
    );
    assert.equal(staleState.predictions.length, 16);
    assert.equal(staleState.predictions[0].stale, true);
    assert.equal(staleState.predictions[0].severity, 'LOW');
    assert.equal(typeof staleState.predictions[0].ageSec, 'number');
    assert.match(staleState.predictions[0].reason, /^Stale reading \(last updated /);
  });

  await t.test('Incident-poll quota exhaustion preserves prior incidents and marks incidentsStatus quota_paused', async () => {
    resetStateForTests();
    setTestOverrides({
      config: { tomtomApiKey: TEST_TOMTOM_KEY, dailyTomTomNonTileBudget: 20 },
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('api.open-meteo.com')) {
          return makeJsonResponse({ current: { temperature_2m: 29, precipitation: 0, weather_code: 0 } });
        }
        if (u.includes('incidentDetails')) {
          return makeJsonResponse({
            incidents: [
              {
                geometry: { type: 'Point', coordinates: [79.0882, 21.1458] },
                properties: {
                  id: 'inc-preserve-1',
                  iconCategory: 1,
                  magnitudeOfDelay: 3,
                  events: [{ description: 'Preserved crash' }],
                  from: 'Variety Square',
                  to: 'Sitabuldi',
                  delay: 180,
                  length: 120
                }
              }
            ]
          });
        }
        if (u.includes('flowSegmentData')) {
          return makeJsonResponse({
            flowSegmentData: {
              currentSpeed: 30,
              freeFlowSpeed: 50,
              confidence: 0.9,
              roadClosure: false
            }
          });
        }
        return makeJsonResponse({});
      }
    });

    await refreshCityState('nagpur', { forceFlow: true, forceIncidents: true, forceWeather: true });
    const s1 = await (await fetch(`${baseUrl}/api/state?city=nagpur`)).json();
    assert.equal(s1.incidents.length, 1);
    assert.equal(s1.incidents[0].id, 'inc-preserve-1');
    const firstIncidentTs = s1.lastSuccessAt.incidents;
    assert.ok(firstIncidentTs);
    assert.equal(s1.feedHealth.incidentsStatus, 'ok');
    assert.equal(s1.feedHealth.incidentsStale, false);

    // Exhaust non-tile quota right up to active limit so next incident poll hits quota_exhausted
    const snapBefore = upstreamBudget.snapshot();
    const remaining = snapBefore.limits.tomtomNonTile - snapBefore.tomtomNonTile;
    if (remaining > 0) {
      assert.equal(upstreamBudget.tryConsume('tomtomNonTile', remaining), true);
    }

    await refreshCityState('nagpur', { forceIncidents: true });
    const s2 = await (await fetch(`${baseUrl}/api/state?city=nagpur`)).json();
    assert.equal(s2.incidents.length, 1);
    assert.equal(s2.incidents[0].id, 'inc-preserve-1');
    assert.equal(s2.lastSuccessAt.incidents, firstIncidentTs);
    assert.equal(s2.staleSources.includes('incidents'), true);
    assert.equal(s2.feedHealth.incidentsStale, true);
    assert.equal(s2.feedHealth.incidentsStatus, 'quota_paused');
  });

  await t.test('Collector heartbeat activates polling flag and health reports budgetPersistenceDegraded', async () => {
    resetStateForTests();
    setTestOverrides({
      config: { collectorToken: 'secret-collector-token', tomtomApiKey: '' },
      fetch: async () =>
        makeJsonResponse({ current: { temperature_2m: 28, precipitation: 0, weather_code: 0 } })
    });

    const unauthorized = await fetch(`${baseUrl}/api/collector/heartbeat`, { method: 'POST' });
    assert.equal(unauthorized.status, 401);

    const authorized = await fetch(`${baseUrl}/api/collector/heartbeat`, {
      method: 'POST',
      headers: { Authorization: 'Bearer secret-collector-token' }
    });
    assert.equal(authorized.status, 200);
    const hbBody = await authorized.json();
    assert.equal(hbBody.ok, true);
    assert.equal(hbBody.city, 'nagpur');

    const healthRes = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(healthRes.collectorActive, true);
    assert.equal(healthRes.budgetPersistenceDegraded, false);

    // /health/live always returns 200 live; /health/ready checks budget persistence & active flow health
    const liveProbe = await fetch(`${baseUrl}/health/live`);
    assert.equal(liveProbe.status, 200);
    assert.deepEqual(await liveProbe.json(), { status: 'live' });

    const readyProbe = await fetch(`${baseUrl}/health/ready`);
    assert.equal(readyProbe.status, 200);
    assert.deepEqual(await readyProbe.json(), { status: 'ready' });

    // Simulated budget persistence degradation makes /health/ready return 503
    upstreamBudget.persistenceDegraded = true;
    try {
      const degradedReady = await fetch(`${baseUrl}/health/ready`);
      assert.equal(degradedReady.status, 503);
      const degradedBody = await degradedReady.json();
      assert.equal(degradedBody.status, 'not_ready');
      assert.equal(degradedBody.reasons.includes('budget_persistence_degraded'), true);
    } finally {
      upstreamBudget.persistenceDegraded = false;
    }

    // Wait for initial keyless weather refresh before forcing TomTom flow failure
    await refreshCityState('nagpur');

    // Active polling + failed flow refresh -> stale feed -> 503 not_ready
    setTestOverrides({
      config: { tomtomApiKey: TEST_TOMTOM_KEY },
      fetch: async () => new Response('down', { status: 500 })
    });
    await refreshCityState('nagpur', { forceFlow: true, forceIncidents: true });
    const staleReady = await fetch(`${baseUrl}/health/ready`);
    assert.equal(staleReady.status, 503);
    const staleReadyBody = await staleReady.json();
    assert.equal(staleReadyBody.status, 'not_ready');
    assert.equal(staleReadyBody.reasons.includes('flow_feed_stale'), true);
  });

  await t.test('GET /metrics exposes Prometheus 0.0.4 exposition format with bounded routes and search LRU caching saves quota', async () => {
    resetStateForTests();
    let searchFetchCalls = 0;
    setTestOverrides({
      config: { tomtomApiKey: TEST_TOMTOM_KEY },
      fetch: async (url) => {
        if (String(url).includes('/search/2/search/')) {
          searchFetchCalls += 1;
        }
        return makeJsonResponse({
          results: [{ poi: { name: 'Sitabuldi' }, position: { lat: 21.1436, lon: 79.0806 } }]
        });
      }
    });

    const firstSearch = await fetch(`${baseUrl}/api/search?q=Sitabuldi&city=nagpur`);
    assert.equal(firstSearch.status, 200);
    const secondSearch = await fetch(`${baseUrl}/api/search?q=sitabuldi&city=nagpur`);
    assert.equal(secondSearch.status, 200);
    assert.equal(searchFetchCalls, 1);

    // Trigger an unmatched route to ensure bounded route="/other" cardinality
    const notFoundRes = await fetch(`${baseUrl}/does-not-exist-${Date.now()}`);
    assert.equal(notFoundRes.status, 404);

    const promRes = await fetch(`${baseUrl}/metrics`);
    assert.equal(promRes.status, 200);
    assert.match(promRes.headers.get('content-type') || '', /^text\/plain; version=0\.0\.4/);
    const body = await promRes.text();
    for (const expectedMetric of [
      'ngp_http_request_duration_seconds_bucket',
      'ngp_http_request_duration_seconds_sum',
      'ngp_http_request_duration_seconds_count',
      'ngp_http_requests_total',
      'ngp_upstream_quota_remaining{bucket="tomtomNonTile"}',
      'ngp_feed_completeness_pct{city="nagpur"}',
      'ngp_socketio_connected_clients',
      'ngp_lru_cache_hit_ratio'
    ]) {
      assert.equal(body.includes(expectedMetric), true, `Missing Prometheus metric: ${expectedMetric}`);
    }
    assert.equal(body.includes('route="/other"'), true);
    assert.equal(body.includes('does-not-exist'), false);

    // When METRICS_TOKEN is configured, /metrics requires Bearer auth
    setTestOverrides({ config: { metricsToken: 'prom-secret-token' } });
    const denied = await fetch(`${baseUrl}/metrics`);
    assert.equal(denied.status, 401);
    const allowed = await fetch(`${baseUrl}/metrics`, {
      headers: { authorization: 'Bearer prom-secret-token' }
    });
    assert.equal(allowed.status, 200);
  });

  await t.test('POST /api/forecast enforces Nagpur-only guard, horizon validation, and upstream proxy', async () => {
    resetStateForTests();

    // Invalid horizon -> 400
    const badHorizon = await fetch(`${baseUrl}/api/forecast?horizon=20`, { method: 'POST' });
    assert.equal(badHorizon.status, 400);

    // Non-Nagpur city explicitly rejected with 501 (never silently returning Nagpur forecasts)
    const nonNagpur = await fetch(`${baseUrl}/api/forecast?horizon=15&city=pune`, {
      method: 'POST'
    });
    assert.equal(nonNagpur.status, 501);
    const nonNagpurBody = await nonNagpur.json();
    assert.deepEqual(nonNagpurBody.supportedCities, ['nagpur']);

    // Unconfigured FORECAST_SERVICE_URL -> clean 503
    setTestOverrides({ config: { forecastServiceUrl: '' } });
    const unconfigured = await fetch(`${baseUrl}/api/forecast?horizon=15&city=nagpur`, {
      method: 'POST'
    });
    assert.equal(unconfigured.status, 503);

    // Configured FORECAST_SERVICE_URL -> forwards Nagpur snapshot and returns 200 JSON
    let forwardedUrl = '';
    /** @type {any} */
    let forwardedPayload = null;
    setTestOverrides({
      config: { forecastServiceUrl: 'http://127.0.0.1:8000' },
      fetch: async (url, init) => {
        forwardedUrl = String(url);
        forwardedPayload = init && typeof init.body === 'string' ? JSON.parse(init.body) : null;
        return makeJsonResponse({
          city: 'nagpur',
          horizon_min: 15,
          generated_at: '2026-01-22T04:00:00+00:00',
          model: 'NagpurSTGNN',
          adj_mode: 'road',
          is_live_data: false,
          data_source: 'synthetic_nagpur_graph_telemetry',
          input_mode: 'demo_window',
          history_steps_observed: 0,
          bootstrap_seeded: true,
          live_junctions_present: 0,
          inference_latency_ms: 4.2,
          uncertainty_mae_pct: 2.51,
          nodes: [
            {
              id: 'J001',
              name: 'Variety Square',
              lat: 21.1458,
              lng: 79.0882,
              road_type: 'major_intersection',
              predicted_congestion_pct: 48.2,
              current_congestion_pct: 44.0,
              delta_pct: 4.2,
              lower_pct: 45.7,
              upper_pct: 50.7,
              severity: 'moderate',
              confidence: 'low'
            }
          ]
        });
      }
    });

    const okRes = await fetch(`${baseUrl}/api/forecast?horizon=15&city=nagpur`, {
      method: 'POST'
    });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(forwardedUrl, 'http://127.0.0.1:8000/api/forecast?horizon=15&city=nagpur');
    assert.equal(forwardedPayload?.city, 'nagpur');
    assert.equal(typeof forwardedPayload?.snapshot, 'object');
    assert.equal(okBody.model, 'NagpurSTGNN');
    assert.equal(okBody.nodes[0].id, 'J001');
  });
});

test(
  'OS SIGTERM shuts down server cleanly with exit code 0 and zero polling timers (non-Windows)',
  { skip: process.platform === 'win32' },
  async () => {
    const freePort = await new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const addr = probe.address();
        const port = addr && typeof addr === 'object' ? addr.port : 0;
        probe.close(() => resolve(port));
      });
    });

    const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      cwd: path.join(__dirname, '..'),
      env: { ...process.env, PORT: String(freePort), TOMTOM_API_KEY: '', NODE_ENV: 'development' },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });

    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Timeout waiting for listen log: ${stdout} ${stderr}`)),
          5000
        );
        const onData = () => {
          if (stdout.includes('listening on')) {
            clearTimeout(timer);
            resolve(undefined);
          }
        };
        child.stdout.on('data', onData);
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`Child exited early (${code}): ${stdout} ${stderr}`));
        });
      });

      const exitResult = await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`SIGTERM shutdown timed out after 5s: ${stdout} ${stderr}`)),
          5000
        );
        child.once('exit', (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        });
        child.kill('SIGTERM');
      });

      assert.equal(exitResult.code, 0, `Expected exit 0, got ${JSON.stringify(exitResult)}`);
      assert.equal(exitResult.signal, null);
      assert.equal(stdout.includes('Received SIGTERM; shutting down gracefully...'), true);
      assert.equal(stdout.includes('Active polling timers remaining: 0'), true);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
  }
);
