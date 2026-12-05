'use strict';

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.TOMTOM_API_KEY = '';

const {
  server,
  io,
  setTestOverrides,
  resetStateForTests,
  refreshCityState,
  searchCache,
  tileCache,
  basemapTileCache,
  upstreamBudget,
  stopPollingLoops
} = require('../server');

const RESULTS_JSON_PATH = path.join(__dirname, 'load_results.json');
const PERFORMANCE_MD_PATH = path.join(__dirname, 'PERFORMANCE.md');

/**
 * Compute linear-interpolated percentile in milliseconds from a pre-sorted array.
 * @param {number[]} sorted
 * @param {number} p
 * @returns {number}
 */
function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 100) / 100;
}

/**
 * Execute one HTTP GET request over a keep-alive agent and measure round-trip latency.
 * @param {{ agent: http.Agent, host: string, port: number, reqPath: string, xff: string }} opts
 * @returns {Promise<{ status: number, latencyMs: number, error: boolean }>}
 */
function sendKeepAliveGet({ agent, host, port, reqPath, xff }) {
  return new Promise((resolve) => {
    const start = performance.now();
    const req = http.request(
      {
        host,
        port,
        path: reqPath,
        method: 'GET',
        agent,
        headers: {
          'x-forwarded-for': xff
        }
      },
      (res) => {
        res.resume();
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            latencyMs: performance.now() - start,
            error: false
          });
        });
      }
    );
    req.on('error', () => {
      resolve({
        status: 0,
        latencyMs: performance.now() - start,
        error: true
      });
    });
    req.end();
  });
}

/**
 * Run a fixed-duration concurrent HTTP workload against local server.
 * @param {{
 *   port: number,
 *   name: string,
 *   reqPath: string,
 *   concurrency: number,
 *   durationMs: number,
 *   resetBefore?: () => void
 * }} config
 */
async function runWorkload({ port, name, reqPath, concurrency, durationMs, resetBefore }) {
  if (typeof resetBefore === 'function') {
    resetBefore();
  }

  const agent = new http.Agent({
    keepAlive: true,
    maxSockets: concurrency,
    maxFreeSockets: concurrency
  });

  /** @type {number[]} */
  const latencies = [];
  let status2xx = 0;
  let status429 = 0;
  let status5xx = 0;
  let otherStatus = 0;
  let errors = 0;
  let peakRssBytes = process.memoryUsage().rss;
  let reqSeq = 0;

  const rssTimer = setInterval(() => {
    const rss = process.memoryUsage().rss;
    if (rss > peakRssBytes) peakRssBytes = rss;
  }, 200);

  const startedAt = performance.now();
  const deadline = startedAt + durationMs;

  async function worker() {
    while (performance.now() < deadline) {
      const idx = reqSeq++;
      // Rotate across 4800 simulated client IPs behind trusted proxy hop=1
      const bucketIdx = idx % 4800;
      const octet2 = Math.floor(bucketIdx / 250);
      const octet3 = bucketIdx % 250;
      const xff = `10.${octet2}.${octet3}.1`;

      const outcome = await sendKeepAliveGet({
        agent,
        host: '127.0.0.1',
        port,
        reqPath,
        xff
      });

      if (outcome.error) {
        errors += 1;
      } else {
        latencies.push(outcome.latencyMs);
        if (outcome.status >= 200 && outcome.status < 300) status2xx += 1;
        else if (outcome.status === 429) status429 += 1;
        else if (outcome.status >= 500) status5xx += 1;
        else otherStatus += 1;
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  } finally {
    clearInterval(rssTimer);
    agent.destroy();
  }

  const elapsedSec = Math.max(0.001, (performance.now() - startedAt) / 1000);
  latencies.sort((a, b) => a - b);
  const totalRequests = latencies.length + errors;
  const rps = Math.round((latencies.length / elapsedSec) * 10) / 10;

  return {
    name,
    path: reqPath,
    concurrency,
    durationSec: Math.round(elapsedSec * 100) / 100,
    totalRequests,
    rps,
    latencyMs: {
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      p99: percentile(latencies, 99)
    },
    statusCounts: {
      '2xx': status2xx,
      '429': status429,
      '5xx': status5xx,
      other: otherStatus,
      errors
    },
    peakRssMb: Math.round((peakRssBytes / (1024 * 1024)) * 10) / 10
  };
}

/**
 * Format benchmark JSON into concise Markdown report `benchmarks/PERFORMANCE.md`.
 * @param {any} report
 * @returns {string}
 */
function renderMarkdown(report) {
  const lines = [
    '# NGP-TRAFFIC Performance & Load Benchmark',
    '',
    'Reproducible local HTTP keep-alive load benchmark against a live booted Express + Socket.IO server (`npm start` app stack with mocked TomTom/Open-Meteo upstreams; zero external API keys required).',
    '',
    '## Environment',
    '',
    `- **Generated:** \`${report.generatedAt}\``,
    `- **Node.js:** \`${report.environment.nodeVersion}\``,
    `- **CPU:** ${report.environment.cpuModel} (${report.environment.cpuCores} logical cores)`,
    `- **Platform:** \`${report.environment.platform}/${report.environment.arch}\``,
    `- **Per-Workload Duration:** \`${report.durationSecPerRun}s\` at \`50\` and \`100\` concurrent connections`,
    `- **Peak Server RSS Memory:** \`${report.peakRssMb} MB\``,
    '',
    '## Measured Throughput & Latency',
    '',
    '| Workload | Concurrency | RPS | p50 (ms) | p95 (ms) | p99 (ms) | 2xx | 429 | 5xx | Peak RSS (MB) |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'
  ];

  for (const r of report.runs) {
    lines.push(
      `| \`${r.name}\` | ${r.concurrency} | ${r.rps.toFixed(1)} | ${r.latencyMs.p50.toFixed(2)} | ${r.latencyMs.p95.toFixed(2)} | ${r.latencyMs.p99.toFixed(2)} | ${r.statusCounts['2xx']} | ${r.statusCounts['429']} | ${r.statusCounts['5xx']} | ${r.peakRssMb.toFixed(1)} |`
    );
  }

  lines.push(
    '',
    '## Search LRU Cache Efficiency (`GET /api/search`)',
    '',
    `- **Cold Pass (200 unique queries):** \`${report.searchCacheBenchmark.cold.hits}\` hits / \`${report.searchCacheBenchmark.cold.misses}\` misses -> Hit ratio \`${report.searchCacheBenchmark.cold.hitRatio.toFixed(4)}\` (\`${(report.searchCacheBenchmark.cold.hitRatio * 100).toFixed(2)}%\`)`,
    `- **Warm Pass (c=100, 10s repeated query):** \`${report.searchCacheBenchmark.warm100.hits}\` hits / \`${report.searchCacheBenchmark.warm100.misses}\` misses -> Hit ratio \`${report.searchCacheBenchmark.warm100.hitRatio.toFixed(4)}\` (\`${(report.searchCacheBenchmark.warm100.hitRatio * 100).toFixed(2)}%\`)`,
    '',
    '> **Reproduce:** `node benchmarks/load_test.js`',
    ''
  );

  return lines.join('\n');
}

async function main() {
  const durArg = process.argv.find((a) => a.startsWith('--duration-sec='));
  const durationSec = durArg ? Math.max(1, Number(durArg.slice('--duration-sec='.length))) : 10;
  const durationMs = durationSec * 1000;

  resetStateForTests();
  setTestOverrides({
    config: {
      tomtomApiKey: 'bench_mock_tomtom_key',
      dailyTomTomNonTileBudget: 100_000,
      trustProxy: 1,
      metricsToken: ''
    },
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('api.open-meteo.com')) {
        return new Response(
          JSON.stringify({ current: { temperature_2m: 29, precipitation: 0, weather_code: 0 } }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('incidentDetails')) {
        return new Response(
          JSON.stringify({
            incidents: [
              {
                geometry: { type: 'Point', coordinates: [79.0806, 21.1436] },
                properties: {
                  id: 'bench-inc-1',
                  iconCategory: 1,
                  magnitudeOfDelay: 2,
                  events: [{ description: 'Lane slowdown near Sitabuldi' }],
                  delay: 120
                }
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (u.includes('flowSegmentData')) {
        return new Response(
          JSON.stringify({
            flowSegmentData: {
              currentSpeed: 18,
              freeFlowSpeed: 45,
              currentTravelTime: 180,
              freeFlowTravelTime: 80,
              confidence: 0.92,
              roadClosure: false
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          results: [
            {
              poi: { name: 'Sitabuldi Square' },
              address: { freeformAddress: 'Sitabuldi, Nagpur' },
              position: { lat: 21.1436, lon: 79.0806 }
            }
          ]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
  });

  await refreshCityState('nagpur', { forceFlow: true, forceIncidents: true, forceWeather: true });

  const httpServer = server.listen(0, '127.0.0.1');
  await new Promise((resolve) => httpServer.once('listening', () => resolve(undefined)));
  const addr = httpServer.address();
  if (!addr || typeof addr !== 'object') {
    throw new Error('Failed to bind load-test HTTP server');
  }
  const { port } = addr;

  try {
    // 1. Measure cold LRU baseline cleanly (200 distinct uncached queries)
    searchCache.clear();
    const coldAgent = new http.Agent({ keepAlive: true, maxSockets: 10 });
    for (let i = 0; i < 200; i += 1) {
      await sendKeepAliveGet({
        agent: coldAgent,
        host: '127.0.0.1',
        port,
        reqPath: `/api/search?q=bench_cold_${i}&city=nagpur`,
        xff: `10.99.${Math.floor(i / 200)}.${i % 200}`
      });
    }
    coldAgent.destroy();
    const coldStats = searchCache.stats();

    /** @type {Array<{ name: string, path: string, isSearch?: boolean }>} */
    const workloads = [
      { name: 'GET /api/state', path: '/api/state?city=nagpur' },
      { name: 'GET /api/cities', path: '/api/cities' },
      { name: 'GET /api/search', path: '/api/search?q=sitabuldi&city=nagpur', isSearch: true },
      { name: 'GET /health/ready', path: '/health/ready' }
    ];

    const runs = [];
    let warm100Stats = { hits: 0, misses: 0, hitRatio: 0 };

    for (const wl of workloads) {
      for (const concurrency of [50, 100]) {
        const result = await runWorkload({
          port,
          name: wl.name,
          reqPath: wl.path,
          concurrency,
          durationMs,
          resetBefore: () => {
            if (wl.isSearch) {
              searchCache.clear();
              upstreamBudget.reset({ persist: false });
            }
          }
        });

        let extraLru = null;
        if (wl.isSearch) {
          const s = searchCache.stats();
          const total = s.hits + s.misses;
          const hitRatio = total === 0 ? 0 : Math.round((s.hits / total) * 10000) / 10000;
          extraLru = { hits: s.hits, misses: s.misses, hitRatio };
          if (concurrency === 100) {
            warm100Stats = extraLru;
          }
        }
        runs.push({ ...result, ...(extraLru ? { lruStats: extraLru } : {}) });
        console.log(
          `${wl.name} [c=${concurrency}] -> ${result.rps.toFixed(1)} req/s | p50=${result.latencyMs.p50}ms | p95=${result.latencyMs.p95}ms | p99=${result.latencyMs.p99}ms | 2xx=${result.statusCounts['2xx']} 429=${result.statusCounts['429']} 5xx=${result.statusCounts['5xx']} | RSS=${result.peakRssMb}MB`
        );
      }
    }

    const cpus = os.cpus();
    const peakRssMb = Math.max(...runs.map((r) => r.peakRssMb));
    const report = {
      generatedAt: new Date().toISOString(),
      durationSecPerRun: durationSec,
      environment: {
        nodeVersion: process.version,
        cpuModel: cpus[0] ? cpus[0].model.trim() : 'unknown',
        cpuCores: cpus.length,
        platform: process.platform,
        arch: process.arch
      },
      peakRssMb,
      searchCacheBenchmark: {
        cold: {
          hits: coldStats.hits,
          misses: coldStats.misses,
          hitRatio:
            coldStats.hits + coldStats.misses === 0
              ? 0
              : Math.round((coldStats.hits / (coldStats.hits + coldStats.misses)) * 10000) / 10000
        },
        warm100: warm100Stats
      },
      runs
    };

    fs.writeFileSync(RESULTS_JSON_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    fs.writeFileSync(PERFORMANCE_MD_PATH, renderMarkdown(report), 'utf8');
    console.log(`Wrote ${RESULTS_JSON_PATH} and ${PERFORMANCE_MD_PATH}`);
  } finally {
    stopPollingLoops();
    tileCache.clear();
    basemapTileCache.clear();
    io.close();
    await new Promise((resolve) => httpServer.close(() => resolve(undefined)));
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
