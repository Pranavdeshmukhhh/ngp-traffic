'use strict';

const { test, expect } = require('@playwright/test');

const TRANSPARENT_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
);

/** @param {import('@playwright/test').Page} page */
async function stubMapTiles(page) {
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
}

test('Clean Boot & Dynamic City renders metadata cleanly with 0 console errors and 0 CSP violations', async ({
  page
}) => {
  /** @type {string[]} */
  const consoleErrors = [];
  /** @type {string[]} */
  const pageErrors = [];
  /** @type {string[]} */
  const cspViolations = [];

  await page.addInitScript(() => {
    /** @type {any} */ (window).__cspViolations = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      /** @type {any} */ (window).__cspViolations.push({
        violatedDirective: e.violatedDirective,
        blockedURI: e.blockedURI
      });
    });
  });

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });

  await stubMapTiles(page);

  await page.route('**/api/cities', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        defaultCityId: 'pune',
        ids: ['pune', 'nagpur'],
        cities: [
          {
            id: 'pune',
            name: 'Pune',
            status: 'experimental',
            junctions: 10,
            keyJunctions: 10,
            stations: 0,
            landmarks: 2
          }
        ]
      })
    });
  });

  await page.route('**/api/cities/pune', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 'pune',
        name: 'Pune',
        country: 'IN',
        timezone: 'Asia/Kolkata',
        locale: 'en-IN',
        status: 'experimental',
        map: { center: { lat: 18.521111, lng: 73.855278 }, zoom: 13, minZoom: 10, maxZoom: 18 },
        landmarks: [
          { id: 'shaniwar-wada', label: 'Shaniwar Wada', lat: 18.5196, lng: 73.8553 },
          { id: 'hinjewadi', label: 'Hinjewadi', lat: 18.5913, lng: 73.7389 }
        ]
      })
    });
  });

  await page.route('**/api/state?city=pune', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        cityId: 'pune',
        polled: true,
        updatedAt: new Date().toISOString(),
        lastSuccessAt: {
          flow: new Date().toISOString(),
          incidents: new Date().toISOString(),
          weather: new Date().toISOString()
        },
        stale: false,
        staleSources: [],
        feedHealth: { status: 'healthy', freshCount: 10, totalMonitored: 10, completenessPct: 100 },
        tomtomConfigured: true,
        weather: { temperatureC: 27, precipitation: 0, weatherCode: 0, condition: 'Clear' },
        junctions: [],
        incidents: [],
        predictions: []
      })
    });
  });

  await page.goto('/');

  await expect(page).toHaveTitle('Pune Live Traffic');
  await expect(page.locator('#status-brand-title')).toHaveText('Pune Live');
  await expect(page.locator('#route-brand-title')).toHaveText('Pune Route');
  await expect(page.locator('#map')).toHaveAttribute('data-center', '18.521111,73.855278');
  await expect(page.locator('#quick-chips')).toContainText('Shaniwar Wada');

  const collectedCsp = await page.evaluate(
    () => /** @type {any[]} */ (/** @type {any} */ (window).__cspViolations || [])
  );
  cspViolations.push(...collectedCsp.map((c) => JSON.stringify(c)));

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
  expect(cspViolations).toEqual([]);
});

test('Autocomplete race cancellation prevents delayed first response from overwriting newer query', async ({
  page
}) => {
  await stubMapTiles(page);

  await page.route('**/api/cities', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        defaultCityId: 'nagpur',
        ids: ['nagpur'],
        cities: [{ id: 'nagpur', name: 'Nagpur', status: 'experimental', junctions: 50, keyJunctions: 16, stations: 10, landmarks: 5 }]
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
        updatedAt: new Date().toISOString(),
        lastSuccessAt: { flow: new Date().toISOString(), incidents: null, weather: new Date().toISOString() },
        stale: false,
        staleSources: [],
        tomtomConfigured: true,
        weather: { temperatureC: 30, precipitation: 0, weatherCode: 0, condition: 'Clear' },
        junctions: [],
        incidents: [],
        predictions: []
      })
    });
  });

  await page.route('**/api/search**', async (route) => {
    const url = new URL(route.request().url());
    const q = (url.searchParams.get('q') || '').toLowerCase();
    if (q.includes('sitabuldi')) {
      await new Promise((r) => setTimeout(r, 400));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          city: 'nagpur',
          results: [
            {
              name: 'STALE_FIRST_QUERY_RESULT',
              address: 'Sitabuldi, Nagpur',
              lat: 21.1436,
              lng: 79.0806
            }
          ]
        })
      });
      return;
    }

    await new Promise((r) => setTimeout(r, 20));
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        city: 'nagpur',
        results: [
          {
            name: 'MIHAN SEZ Hub',
            address: 'Wardha Road, Nagpur',
            lat: 21.0593,
            lng: 79.0358
          }
        ]
      })
    });
  });

  await page.goto('/');
  await expect(page.locator('#status-brand-title')).toHaveText('Nagpur Live');

  const originInput = page.locator('#origin-input');
  const dropdown = page.locator('#origin-dropdown');

  await originInput.fill('sitabuldi');
  // Wait past the 260ms debounce so the slow first request is in-flight
  await page.waitForTimeout(320);

  await originInput.fill('mihan');
  await expect(dropdown).toContainText('MIHAN SEZ Hub');

  // Even after the delayed 400ms first response finishes, it must NOT overwrite newer query
  await page.waitForTimeout(500);
  await expect(dropdown).toContainText('MIHAN SEZ Hub');
  await expect(dropdown).not.toContainText('STALE_FIRST_QUERY_RESULT');
});

test('Stale alert rendering displays STALE badge + age and blocks raw HTML injection', async ({
  page
}) => {
  await stubMapTiles(page);

  await page.route('**/api/cities', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        defaultCityId: 'pune',
        ids: ['pune'],
        cities: [{ id: 'pune', name: 'Pune', status: 'experimental', junctions: 10, keyJunctions: 10, stations: 0, landmarks: 1 }]
      })
    });
  });

  await page.route('**/api/cities/pune', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        id: 'pune',
        name: 'Pune',
        country: 'IN',
        timezone: 'Asia/Kolkata',
        locale: 'en-IN',
        status: 'experimental',
        map: { center: { lat: 18.521111, lng: 73.855278 }, zoom: 13, minZoom: 10, maxZoom: 18 },
        landmarks: [{ id: 'shaniwar-wada', label: 'Shaniwar Wada', lat: 18.5196, lng: 73.8553 }]
      })
    });
  });

  await page.route('**/api/state?city=pune', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        cityId: 'pune',
        polled: true,
        updatedAt: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
        lastSuccessAt: {
          flow: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
          incidents: null,
          weather: new Date().toISOString()
        },
        stale: true,
        staleSources: ['flow'],
        feedHealth: { status: 'stale', freshCount: 0, totalMonitored: 10, completenessPct: 0 },
        tomtomConfigured: true,
        weather: { temperatureC: 26, precipitation: 0, weatherCode: 0, condition: 'Clear' },
        junctions: [],
        incidents: [],
        predictions: [
          {
            id: 'J001',
            name: '<img src=x onerror="window.__xss=1">Variety Square',
            lat: 18.52,
            lng: 73.85,
            currentSpeed: 8,
            freeFlowSpeed: 40,
            congestionPct: 80,
            stale: true,
            ageSec: 1200,
            severityScore: 72,
            trend: 'worsening',
            severity: 'LOW',
            category: 'stale',
            badge: 'Stale Data',
            reason: 'Stale reading (last updated 20m ago) — <b>raw</b>',
            nearestStation: null
          }
        ]
      })
    });
  });

  await page.goto('/');

  const card = page.locator('.alert-card.stale');
  await expect(card).toBeVisible();
  await expect(card.locator('.alert-stale-badge')).toHaveText('STALE');
  await expect(card.locator('.alert-age')).toHaveText('20m ago');

  // Verify raw HTML markup is escaped cleanly via textContent (0 injected elements, no XSS trigger)
  await expect(card.locator('img')).toHaveCount(0);
  await expect(card.locator('b')).toHaveCount(0);
  await expect(card).toContainText('<img src=x');
  const xssTriggered = await page.evaluate(() => /** @type {any} */ (window).__xss);
  expect(xssTriggered).toBeUndefined();
});
