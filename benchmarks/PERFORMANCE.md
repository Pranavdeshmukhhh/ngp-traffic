# NGP-TRAFFIC Performance & Load Benchmark

Reproducible local HTTP keep-alive load benchmark against a live booted Express + Socket.IO server (`npm start` app stack with mocked TomTom/Open-Meteo upstreams; zero external API keys required).

## Environment

- **Generated:** `2026-12-05T05:18:19.175Z`
- **Node.js:** `v24.19.0`
- **CPU:** Intel(R) Core(TM) Ultra 5 125H (18 logical cores)
- **Platform:** `win32/x64`
- **Per-Workload Duration:** `10s` at `50` and `100` concurrent connections
- **Peak Server RSS Memory:** `201.7 MB`

## Measured Throughput & Latency

| Workload | Concurrency | RPS | p50 (ms) | p95 (ms) | p99 (ms) | 2xx | 429 | 5xx | Peak RSS (MB) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `GET /api/state` | 50 | 1557.3 | 31.25 | 39.64 | 52.26 | 15595 | 0 | 0 | 118.4 |
| `GET /api/state` | 100 | 1414.1 | 65.45 | 108.24 | 139.88 | 14197 | 0 | 0 | 160.0 |
| `GET /api/cities` | 50 | 2447.0 | 18.06 | 33.10 | 44.08 | 24491 | 0 | 0 | 193.4 |
| `GET /api/cities` | 100 | 2986.5 | 32.62 | 40.49 | 52.80 | 29944 | 0 | 0 | 195.9 |
| `GET /api/search` | 50 | 3020.3 | 16.03 | 21.35 | 25.56 | 30231 | 0 | 0 | 196.4 |
| `GET /api/search` | 100 | 2954.2 | 33.13 | 40.53 | 50.89 | 29584 | 0 | 0 | 201.2 |
| `GET /health/ready` | 50 | 3178.4 | 15.24 | 20.39 | 24.26 | 31812 | 0 | 0 | 201.7 |
| `GET /health/ready` | 100 | 3145.2 | 31.47 | 38.04 | 42.81 | 31543 | 0 | 0 | 201.4 |

## Search LRU Cache Efficiency (`GET /api/search`)

- **Cold Pass (200 unique queries):** `0` hits / `200` misses -> Hit ratio `0.0000` (`0.00%`)
- **Warm Pass (c=100, 10s repeated query):** `29583` hits / `1` misses -> Hit ratio `1.0000` (`100.00%`)

> **Reproduce:** `node benchmarks/load_test.js`
