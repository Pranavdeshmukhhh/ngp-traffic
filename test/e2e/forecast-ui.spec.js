'use strict';

const { test, expect } = require('@playwright/test');

const TRANSPARENT_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
);

/** @type {Map<string, { status: number, contentType: string, body: Buffer }>} */
const leafletAssetCache = new Map();

/**
 * Build deterministic mocked forecast payload for a given horizon.
 * @param {5 | 10 | 15} horizon
 * @param {'peak' | 'off_peak'} regime
 */
function makeForecastPayload(horizon, regime = 'peak') {
  const halfWidth = horizon === 5 ? 4.4 : horizon === 10 ? 5.8 : 6.6;
  const pred = horizon === 5 ? 42.0 : horizon === 10 ? 46.5 : 51.2;
  return {
    city: 'nagpur',
    horizon_min: horizon,
    generated_at: '2026-01-22T04:30:00+00:00',
    model: 'NagpurSTGNN',
    adj_mode: 'road',
    is_live_data: false,
    data_source: 'synthetic_nagpur_graph_telemetry',
    input_mode: 'live_snapshot',
    regime,
    calibration_method: 'mondrian_split_conformal_90',
    nominal_coverage: 0.9,
    interval_half_width_pct: halfWidth,
    history_steps_observed: 12,
    bootstrap_seeded: false,
    live_junctions_present: 16,
    inference_latency_ms: 4.5,
    uncertainty_mae_pct: 2.5,
    mae_band_pct: 2.5,
    nodes: [
      {
        id: 'J001',
        name: 'Variety Square',
        lat: 21.1458,
        lng: 79.0882,
        road_type: 'major_intersection',
        predicted_congestion_pct: pred,
        current_congestion_pct: 40.0,
        delta_pct: Math.round((pred - 40.0) * 10) / 10,
        lower_pct: Math.max(0, Math.round((pred - halfWidth) * 10) / 10),
        upper_pct: Math.min(100, Math.round((pred + halfWidth) * 10) / 10),
        severity: pred >= 60 ? 'severe' : pred >= 35 ? 'moderate' : 'clear',
        confidence: 'high'
      },
      {
        id: 'J002',
        name: 'Sitabuldi Square',
        lat: 21.14358,
        lng: 79.08063,
        road_type: 'major_intersection',
        predicted_congestion_pct: 64.0,
        current_congestion_pct: 58.0,
        delta_pct: 6.0,
        lower_pct: Math.round((64.0 - halfWidth) * 10) / 10,
        upper_pct: Math.round((64.0 + halfWidth) * 10) / 10,
        severity: 'severe',
        confidence: 'high'
      }
    ]
  };
}

/** @param {import('@playwright/test').Page} page */
async function stubBaseAppRoutes(page) {
  await page.route('https://unpkg.com/leaflet@1.9.4/**', async (route) => {
    const url = route.request().url();
    const cached = leafletAssetCache.get(url);
    if (cached) {
      await route.fulfill({
        status: cached.status,
        contentType: cached.contentType,
        headers: { 'access-control-allow-origin': '*' },
        body: cached.body
      });
      return;
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await route.fetch({ timeout: 10_000 });
        if (res.ok()) {
          const body = await res.body();
          const entry = {
            status: res.status(),
            contentType: res.headers()['content-type'] || 'application/octet-stream',
            body
          };
          leafletAssetCache.set(url, entry);
          await route.fulfill({
            status: entry.status,
            contentType: entry.contentType,
            headers: { 'access-control-allow-origin': '*' },
            body: entry.body
          });
          return;
        }
      } catch {
        // Retry transient CDN/DNS hiccups below
      }
      await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
    }
    await route.continue();
  });
  await page.route('**/tiles/**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'image/png',
      body: TRANSPARENT_PNG_BYTES
    });
  });
  await page.route('https://tile.openstreetmap.org/**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'image/png',
      body: TRANSPARENT_PNG_BYTES
    });
  });
  await page.route('**/api/cities', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        defaultCityId: 'nagpur',
        ids: ['nagpur'],
        cities: [
          {
            id: 'nagpur',
            name: 'Nagpur',
            status: 'experimental',
            junctions: 50,
            keyJunctions: 16,
            stations: 10,
            landmarks: 5
          }
        ]
      })
    });
  });
  await page.route('**/api/cities/nagpur', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 'nagpur',
        name: 'Nagpur',
        country: 'IN',
        timezone: 'Asia/Kolkata',
        locale: 'en-IN',
        status: 'experimental',
        map: { center: { lat: 21.1458, lng: 79.0882 }, zoom: 13, minZoom: 10, maxZoom: 18 },
        landmarks: [{ id: 'sitabuldi', label: 'Sitabuldi', lat: 21.1436, lng: 79.0806 }]
      })
    });
  });
  await page.route('**/api/state**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        cityId: 'nagpur',
        polled: true,
        updatedAt: '2026-01-22T04:30:00Z',
        lastSuccessAt: {
          flow: '2026-01-22T04:30:00Z',
          incidents: '2026-01-22T04:30:00Z',
          weather: '2026-01-22T04:30:00Z'
        },
        stale: false,
        staleSources: [],
        tomtomConfigured: true,
        weather: { temperatureC: 28, precipitation: 0, weatherCode: 0, condition: 'Clear' },
        junctions: [],
        incidents: [],
        predictions: []
      })
    });
  });
}

test('15-min Forecast overlay defaults off, renders Mondrian 90% PI markers, and switches horizons cleanly', async ({
  page
}) => {
  /** @type {string[]} */
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await stubBaseAppRoutes(page);

  /** @type {number[]} */
  const requestedHorizons = [];
  await page.route('**/api/forecast**', async (route) => {
    const url = new URL(route.request().url());
    const h = Number(url.searchParams.get('horizon') || '15');
    /** @type {5 | 10 | 15} */
    const hLit = h === 5 ? 5 : h === 10 ? 10 : 15;
    requestedHorizons.push(hLit);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(makeForecastPayload(hLit, 'peak'))
    });
  });

  await page.goto('/');

  // Default state: opt-in checkbox unchecked, pill hidden, zero forecast calls
  await expect(page.locator('#layer-forecast')).not.toBeChecked();
  await expect(page.locator('#forecast-pill')).toHaveClass(/hidden/);
  expect(requestedHorizons).toEqual([]);

  // Open Layers popover and enable 15-min Forecast
  await page.locator('#layers-btn').click();
  await page.locator('#layer-forecast').check();

  await expect(page.locator('#forecast-pill')).not.toHaveClass(/hidden/);
  await expect(page.locator('#forecast-meta')).toContainText('90% PI ±6.6% (Peak)');
  await expect(page.locator('#map .leaflet-overlay-pane path.leaflet-interactive')).toHaveCount(2);

  // Switch cleanly to +5m and +10m
  await page.locator('.forecast-horizon-btn[data-horizon="5"]').click();
  await expect(page.locator('.forecast-horizon-btn[data-horizon="5"]')).toHaveAttribute(
    'aria-pressed',
    'true'
  );
  await expect(page.locator('#forecast-meta')).toContainText('90% PI ±4.4% (Peak)');

  await page.locator('.forecast-horizon-btn[data-horizon="10"]').click();
  await expect(page.locator('.forecast-horizon-btn[data-horizon="10"]')).toHaveAttribute(
    'aria-pressed',
    'true'
  );
  await expect(page.locator('#forecast-meta')).toContainText('90% PI ±5.8% (Peak)');
  expect(requestedHorizons).toEqual([15, 5, 10]);

  // Dismiss via close button
  await page.locator('#forecast-close-btn').click();
  await expect(page.locator('#forecast-pill')).toHaveClass(/hidden/);
  await expect(page.locator('#layer-forecast')).not.toBeChecked();
  await expect(page.locator('#map .leaflet-overlay-pane path.leaflet-interactive')).toHaveCount(0);
  expect(pageErrors).toEqual([]);
});

test('Rapid horizon switch cancels stale delayed +5m response so +15m stays displayed', async ({
  page
}) => {
  await stubBaseAppRoutes(page);

  let initialCallDone = false;
  await page.route('**/api/forecast**', async (route) => {
    const url = new URL(route.request().url());
    const h = Number(url.searchParams.get('horizon') || '15');
    if (h === 5) {
      // Simulate slow mobile network for +5m so it arrives after fast +15m
      await new Promise((r) => setTimeout(r, 450));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(makeForecastPayload(5, 'off_peak'))
      });
      return;
    }
    if (initialCallDone) {
      await new Promise((r) => setTimeout(r, 20));
    }
    initialCallDone = true;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(makeForecastPayload(15, 'peak'))
    });
  });

  await page.goto('/');
  await page.locator('#layers-btn').click();
  await page.locator('#layer-forecast').check();
  await expect(page.locator('#forecast-meta')).toContainText('90% PI ±6.6% (Peak)');

  // Rapidly click +5m (delayed 450ms) then immediately click +15m (fast 20ms)
  await page.locator('.forecast-horizon-btn[data-horizon="5"]').click();
  await page.locator('.forecast-horizon-btn[data-horizon="15"]').click();

  await expect(page.locator('.forecast-horizon-btn[data-horizon="15"]')).toHaveAttribute(
    'aria-pressed',
    'true'
  );
  await expect(page.locator('#forecast-meta')).toContainText('90% PI ±6.6% (Peak)');

  // Wait past delayed +5m window and confirm stale +5m (Off-Peak ±4.4%) never overwrote +15m
  await page.waitForTimeout(600);
  await expect(page.locator('#forecast-meta')).toContainText('90% PI ±6.6% (Peak)');
  await expect(page.locator('#forecast-meta')).not.toContainText('±4.4%');
});

test('Forecast upstream 503 degrades calmly to inline status with 0 page errors and 0 CSP violations', async ({
  page
}) => {
  /** @type {string[]} */
  const pageErrors = [];
  await page.addInitScript(() => {
    /** @type {any} */ (window).__cspViolations = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      /** @type {any} */ (window).__cspViolations.push(e.violatedDirective);
    });
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await stubBaseAppRoutes(page);
  await page.route('**/api/forecast**', async (route) => {
    await route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Forecast service not configured', configured: false })
    });
  });

  await page.goto('/');
  await page.locator('#layers-btn').click();
  await page.locator('#layer-forecast').check();

  await expect(page.locator('#forecast-pill')).not.toHaveClass(/hidden/);
  await expect(page.locator('#forecast-meta')).toHaveClass(/error/);
  await expect(page.locator('#forecast-meta')).toContainText('Forecast service not configured');
  await expect(page.locator('#map .leaflet-overlay-pane path.leaflet-interactive')).toHaveCount(0);

  const cspViolations = await page.evaluate(
    () => /** @type {string[]} */ (/** @type {any} */ (window).__cspViolations || [])
  );
  expect(pageErrors).toEqual([]);
  expect(cspViolations).toEqual([]);
});
