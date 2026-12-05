'use strict';

const DEFAULT_DURATION_BUCKETS = Object.freeze([
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10
]);

const ALLOWED_METHODS = new Set(['GET', 'POST', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']);

/**
 * Normalize an HTTP method into a bounded label value.
 * @param {unknown} rawMethod
 * @returns {string}
 */
function normalizeMethod(rawMethod) {
  const upper = String(rawMethod || 'GET').toUpperCase();
  return ALLOWED_METHODS.has(upper) ? upper : 'OTHER';
}

/**
 * Bucket HTTP status codes to prevent unbounded cardinality.
 * @param {number} statusCode
 * @returns {'2xx' | '3xx' | '4xx' | '5xx' | 'other'}
 */
function statusClass(statusCode) {
  if (statusCode >= 200 && statusCode < 300) return '2xx';
  if (statusCode >= 300 && statusCode < 400) return '3xx';
  if (statusCode >= 400 && statusCode < 500) return '4xx';
  if (statusCode >= 500 && statusCode < 600) return '5xx';
  return 'other';
}

/**
 * Normalize any Express request path to a strictly bounded route template label.
 * Unmatched paths map to `/other` to avoid high-cardinality Prometheus series.
 * @param {{ path?: string, originalUrl?: string, url?: string }} req
 * @returns {string}
 */
function normalizeRoute(req) {
  const raw = String(req?.path || req?.originalUrl || req?.url || '/').split('?')[0];
  if (raw === '/' || raw === '/index.html') return '/';
  if (raw === '/health/live') return '/health/live';
  if (raw === '/health/ready') return '/health/ready';
  if (raw === '/metrics') return '/metrics';
  if (raw === '/api/cities') return '/api/cities';
  if (raw.startsWith('/api/cities/')) return '/api/cities/:id';
  if (raw === '/api/state') return '/api/state';
  if (raw === '/api/health') return '/api/health';
  if (raw === '/api/metrics') return '/api/metrics';
  if (raw === '/api/search') return '/api/search';
  if (raw === '/api/route') return '/api/route';
  if (raw === '/api/collector/heartbeat') return '/api/collector/heartbeat';
  if (raw.startsWith('/tiles/basemap/')) return '/tiles/basemap/:z/:x/:y.png';
  if (raw.startsWith('/tiles/traffic/')) return '/tiles/traffic/:z/:x/:y.png';
  if (raw.startsWith('/socket.io')) return '/socket.io';
  if (raw.startsWith('/js/') || raw.startsWith('/css/') || raw === '/favicon.ico') {
    return '/static';
  }
  return '/other';
}

/**
 * Escape a Prometheus label value per exposition format 0.0.4.
 * @param {unknown} value
 * @returns {string}
 */
function escapeLabelValue(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/"/g, '\\"');
}

/**
 * Lightweight zero-dependency Prometheus 0.0.4 registry with bounded HTTP histograms.
 */
class MetricsRegistry {
  /**
   * @param {readonly number[]} [buckets]
   */
  constructor(buckets = DEFAULT_DURATION_BUCKETS) {
    this.buckets = [...buckets].sort((a, b) => a - b);
    /**
     * @type {Map<string, {
     *   method: string,
     *   route: string,
     *   statusClass: string,
     *   count: number,
     *   sum: number,
     *   bucketCounts: number[]
     * }>}
     */
    this.httpSeries = new Map();
  }

  /**
   * Observe one completed HTTP response.
   * @param {string} rawMethod
   * @param {string} route
   * @param {number} statusCode
   * @param {number} durationSeconds
   */
  observeHttpRequest(rawMethod, route, statusCode, durationSeconds) {
    const method = normalizeMethod(rawMethod);
    const sClass = statusClass(Number(statusCode));
    const dur = Number.isFinite(durationSeconds) && durationSeconds >= 0 ? durationSeconds : 0;
    const key = `${method}\t${route}\t${sClass}`;

    let series = this.httpSeries.get(key);
    if (!series) {
      series = {
        method,
        route,
        statusClass: sClass,
        count: 0,
        sum: 0,
        bucketCounts: new Array(this.buckets.length).fill(0)
      };
      this.httpSeries.set(key, series);
    }

    series.count += 1;
    series.sum += dur;
    for (let i = 0; i < this.buckets.length; i += 1) {
      if (dur <= this.buckets[i]) {
        series.bucketCounts[i] += 1;
      }
    }
  }

  /**
   * Render metrics in Prometheus 0.0.4 text exposition format.
   * @param {{
   *   quotaRemaining: Record<string, number>,
   *   cityCompleteness: Record<string, number>,
   *   connectedClients: number,
   *   lruHitRatio: number
   * }} gauges
   * @returns {string}
   */
  renderPrometheus({ quotaRemaining, cityCompleteness, connectedClients, lruHitRatio }) {
    /** @type {string[]} */
    const lines = [];
    const sortedSeries = [...this.httpSeries.values()].sort((a, b) =>
      `${a.route}:${a.method}:${a.statusClass}`.localeCompare(
        `${b.route}:${b.method}:${b.statusClass}`
      )
    );

    lines.push(
      '# HELP ngp_http_request_duration_seconds HTTP request duration histogram in seconds.',
      '# TYPE ngp_http_request_duration_seconds histogram'
    );
    for (const s of sortedSeries) {
      const baseLabels = `method="${escapeLabelValue(s.method)}",route="${escapeLabelValue(s.route)}",status_class="${escapeLabelValue(s.statusClass)}"`;
      for (let i = 0; i < this.buckets.length; i += 1) {
        lines.push(
          `ngp_http_request_duration_seconds_bucket{${baseLabels},le="${this.buckets[i]}"} ${s.bucketCounts[i]}`
        );
      }
      lines.push(`ngp_http_request_duration_seconds_bucket{${baseLabels},le="+Inf"} ${s.count}`);
      lines.push(`ngp_http_request_duration_seconds_sum{${baseLabels}} ${s.sum.toFixed(6)}`);
      lines.push(`ngp_http_request_duration_seconds_count{${baseLabels}} ${s.count}`);
    }

    lines.push(
      '# HELP ngp_http_requests_total Total completed HTTP requests.',
      '# TYPE ngp_http_requests_total counter'
    );
    for (const s of sortedSeries) {
      const baseLabels = `method="${escapeLabelValue(s.method)}",route="${escapeLabelValue(s.route)}",status_class="${escapeLabelValue(s.statusClass)}"`;
      lines.push(`ngp_http_requests_total{${baseLabels}} ${s.count}`);
    }

    lines.push(
      '# HELP ngp_upstream_quota_remaining Remaining daily upstream API calls by bucket.',
      '# TYPE ngp_upstream_quota_remaining gauge'
    );
    for (const [bucket, val] of Object.entries(quotaRemaining).sort(([a], [b]) =>
      a.localeCompare(b)
    )) {
      lines.push(
        `ngp_upstream_quota_remaining{bucket="${escapeLabelValue(bucket)}"} ${Number.isFinite(val) ? val : 0}`
      );
    }

    lines.push(
      '# HELP ngp_feed_completeness_pct Percentage of monitored key corridors with fresh flow telemetry.',
      '# TYPE ngp_feed_completeness_pct gauge'
    );
    for (const [city, pct] of Object.entries(cityCompleteness).sort(([a], [b]) =>
      a.localeCompare(b)
    )) {
      lines.push(
        `ngp_feed_completeness_pct{city="${escapeLabelValue(city)}"} ${Number.isFinite(pct) ? pct : 0}`
      );
    }

    lines.push(
      '# HELP ngp_socketio_connected_clients Currently connected Socket.IO clients.',
      '# TYPE ngp_socketio_connected_clients gauge',
      `ngp_socketio_connected_clients ${Number.isFinite(connectedClients) ? connectedClients : 0}`
    );

    lines.push(
      '# HELP ngp_lru_cache_hit_ratio Aggregate LRU cache hit ratio across tile and search caches.',
      '# TYPE ngp_lru_cache_hit_ratio gauge',
      `ngp_lru_cache_hit_ratio ${Number.isFinite(lruHitRatio) ? lruHitRatio.toFixed(4) : '0.0000'}`
    );

    return `${lines.join('\n')}\n`;
  }

  reset() {
    this.httpSeries.clear();
  }
}

module.exports = {
  DEFAULT_DURATION_BUCKETS,
  normalizeMethod,
  normalizeRoute,
  statusClass,
  escapeLabelValue,
  MetricsRegistry
};
