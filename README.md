# NGP-TRAFFIC

**Horizontally scalable real-time urban traffic telemetry, dual-route comparison, rule-based corridor advisory engine, and reproducible ITS research pipeline.**

[![CI](https://github.com/Pranavdeshmukhhh/ngp-traffic/actions/workflows/ci.yml/badge.svg)](https://github.com/Pranavdeshmukhhh/ngp-traffic/actions/workflows/ci.yml)
![Node.js >=20.12](https://img.shields.io/badge/node-%3E%3D20.12-339933?logo=node.js&logoColor=white)
![Python 3.12](https://img.shields.io/badge/python-3.12-3776AB?logo=python&logoColor=white)
![Redis 7 Optional](https://img.shields.io/badge/redis-7%20optional-DC382D?logo=redis&logoColor=white)
![License MIT](https://img.shields.io/badge/license-MIT-blue)

- **Live Demo (Render):** `https://<your-render-service>.onrender.com` *(deploy via [`render.yaml`](render.yaml) with `healthCheckPath: /health/live`)*
- **UI Screenshots:** [`docs/screenshots/`](docs/screenshots/) *(add screenshots here after deploying your live instance)*

---

## System Architecture

```mermaid
flowchart LR
    B["Browser UI (api.js / search-route.js / render.js / app.js)"] -->|"HTTPS / WebSockets"| E["Express + Socket.IO (@socket.io/redis-adapter)"]
    E <-->|"Atomic Lua Quota, Rate Limit & Leader Lock"| R["Redis 7 (Optional Multi-Replica Store)"]
    E -->|"safeFetch (HTTPS + Host Allow-List)"| T["TomTom Flow, Incidents, Search, Routing & Open-Meteo"]
    E -->|"GET /api/state (JSON)"| P["Python Collector (telemetry_logger.py)"]
    P -->|"Immutable Chunks"| Q["Date-Partitioned Parquet (city=/date=)"]
    Q -->|"As-Of Time-Aligned Features"| M["Offline ITS Benchmarks (eval_forecast.py & eval_signal_env.py)"]
```

- **Zero Simulation Loop & Zero Client Key Exposure:** Serves real TomTom corridor telemetry and Open-Meteo rainfall ([CC BY 4.0](https://open-meteo.com/)) behind Express proxies and bounded LRU caches (`tileCache`, `basemapTileCache`, `searchCache`).
- **Seamless Single-Instance vs. Multi-Replica Operation:** Runs cleanly with zero Redis dependencies (`REDIS_URL` unset -> atomic UTC file quota persistence + in-memory limiters) and scales horizontally across replicas when `REDIS_URL` is configured.

---

## Verified Engineering & Performance Numbers

### 1. HTTP Load Benchmark (`benchmarks/load_test.js` -> `benchmarks/load_results.json`)

> **Environment:** Node `v24.19.0`, Intel(R) Core(TM) Ultra 5 125H (`18` logical cores), `win32/x64`, `10s` sustained keep-alive per run, mocked TomTom/Open-Meteo upstreams, Peak Server RSS: `201.7 MB`.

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

- **Search LRU Cache Efficiency:** Cold pass (`200` unique queries): `0` hits / `200` misses (`0.0000` hit ratio); Warm pass (`c=100`, `10s`): `29,583` hits / `1` miss (`1.0000` hit ratio).

### 2. Short-Term Congestion Forecasting (`analytics-py/benchmarks/forecast_results.json`)

> **Provenance Notice:** Committed metrics evaluate `synthetic_replay_benchmark` (`is_live_data=false`, **NOT** live Nagpur TomTom telemetry; see [`analytics-py/README.md`](analytics-py/README.md) to run on live Parquet logs). Strict chronological purge-gapped splits with as-of source freshness masking (`flow_observed_at`); `857` stale target rows excluded per horizon.

#### 15-Minute Horizon (`train=21,850`, `val=4,658`, `test=4,716`)

| Model | MAE | RMSE | R² | ΔRMSE vs Persistence [95% CI] |
| --- | ---: | ---: | ---: | --- |
| `persistence` | 3.0803 | 4.2480 | 0.8868 | baseline (`0.000`) |
| `seasonal_naive` | 5.2381 | 7.5863 | 0.6390 | `-3.338 [-3.848, -2.850]` (`-78.6%`) |
| `ridge` | 2.8555 | 3.9287 | 0.9032 | `+0.319 [0.242, 0.398]` (`+7.5%`) |
| `hist_gradient_boosting` | 2.3906 | 3.4554 | 0.9251 | `+0.793 [0.691, 0.906]` (`+18.7%`) |

#### 30-Minute Horizon (`train=21,834`, `val=4,642`, `test=4,700`)

| Model | MAE | RMSE | R² | ΔRMSE vs Persistence [95% CI] |
| --- | ---: | ---: | ---: | --- |
| `persistence` | 4.6947 | 6.4262 | 0.7411 | baseline (`0.000`) |
| `seasonal_naive` | 5.2426 | 7.5941 | 0.6384 | `-1.168 [-1.702, -0.671]` (`-18.2%`) |
| `ridge` | 4.1205 | 5.5945 | 0.8038 | `+0.832 [0.660, 1.013]` (`+12.9%`) |
| `hist_gradient_boosting` | 3.0143 | 4.4892 | 0.8737 | `+1.937 [1.731, 2.183]` (`+30.1%`) |

### 3. Single-Intersection Signal Control (`analytics-py/benchmarks/signal_results.json`)

> **Simulator Scope:** `deterministic_synthetic_queue_simulator`, `n=20` seeds (`42..61`), finite-horizon right-censored at `T=360` steps (`1800s`), `2,000` bootstrap resamples (`95%` paired CI). Isolated intersection queue pressure (`QueuePressureActuatedController` vs `fixed_time`).

| Regime | Fixed Avg Queue | QP Avg Queue | Paired ΔQueue [95% CI] | Delay Reduction |
| --- | ---: | ---: | ---: | ---: |
| `balanced` | 9.77 veh | 7.17 veh | `-2.60 [-2.79, -2.40]` veh (`+26.59%`) | `+26.65%` |
| `directional_peak_shift` | 16.94 veh | 7.04 veh | `-9.89 [-10.99, -8.77]` veh (`+58.42%`) | `+58.31%` |
| `lane_capacity_incident` | 16.75 veh | 14.48 veh | `-2.27 [-3.26, -1.32]` veh (`+13.56%`) | `+13.65%` |

---

## Production, Security & Advisory Highlights

- **Strict Type Safety (`0` `@ts-ignore`):** `tsc --noEmit` enforces `"strict": true`, `"noImplicitAny": true`, and `"strictNullChecks": true` across Node modules, tests, benchmarks, and all browser scripts under [`public/js/`](public/js/).
- **DOM & Transport Hardening:** `0` `.innerHTML`, `0` inline `<script>` tags, `0` inline `on*` handlers, strict Helmet CSP, `safeFetch` HTTPS host allow-list, constant-time Bearer token checks (`METRICS_TOKEN` / `COLLECTOR_TOKEN`), proxy-aware IP rate limiting (`TRUST_PROXY`), and `0` high/critical npm audit findings.
- **Container & CI Supply-Chain Gates:** `.dockerignore` blocks `.env*` (`!.env.example`), `*.pem`, `*.key`, and local runtime data; CI builds verify `test ! -e /app/.env`, run Gitleaks, spin up `redis:7-alpine` for live 50-concurrent Lua quota tests ([`test/redis-concurrency.test.js`](test/redis-concurrency.test.js)), run `pip-audit`, and execute headless Chromium E2E tests ([`test/e2e/ui.spec.js`](test/e2e/ui.spec.js)) proving zero console/CSP errors, autocomplete race cancellation (`400ms` vs `20ms`), and XSS-safe `STALE` alert rendering.
- **Observability & Probes:** `GET /health/live` (`200 { status: "live" }`), fail-closed `GET /health/ready` (`503` on broken quota persistence or stale active flows), bounded-cardinality Prometheus `GET /metrics` (`text/plain; version=0.0.4; charset=utf-8`, Bearer/loopback-gated in production), and backward-compatible JSON `GET /api/metrics`.
- **Rule-Based Traffic Advisory Engine (`src/advisory.js`):** Deterministic heuristic evaluating exact point-to-polyline incident distances (`<= 150 m` roadworks/incidents, `<= 100 m` free-flow accidents), confidence gating (`< 0.5` downgraded to `MEDIUM`), stale telemetry safety gating (`stale === true` capped strictly to `LOW`, incident escalations suppressed when `incidentsStale === true`), contextual city-center rainfall modifiers, and straight-line Haversine proximity hints (`distanceMethod: "haversine_straight_line"`).

---

## 5-Minute Quickstart

### Option A: Docker Compose (Node + Redis 7 + Companion Parquet Collector)

```bash
cp .env.example .env
# Set TOMTOM_API_KEY and ALLOWED_ORIGIN=http://localhost:3000 inside .env
docker compose up --build
```

`docker-compose.yml` mounts `budget_data:/app/data/runtime`, enforces `REQUIRE_PERSISTENT_BUDGET=true`, binds Redis strictly to `127.0.0.1:6379:6379` with `--appendonly yes`, and archives snapshots into `telemetry_data`.

### Option B: Local Single-Instance Node Server (`REDIS_URL` Unset)

```bash
npm install
cp .env.example .env
npm start
```

> Omitting `TOMTOM_API_KEY` in development boots with Open-Meteo weather telemetry and OpenStreetMap fallback tiles while showing a setup banner in the UI.

### Key Environment Variables

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `TOMTOM_API_KEY` | Yes in prod (unless `ALLOW_KEYLESS_START=true`) | `""` | Server-only TomTom API key |
| `ALLOWED_ORIGIN` | Yes in prod | `*` | Comma-separated CORS origin allow-list (`*` fails closed in prod) |
| `TRUST_PROXY` | No | `0` | Reverse-proxy hop count (`0–5`; set `1` behind Render/Nginx) |
| `CITY` | No | `nagpur` | Default city config ID (`config/cities/<id>.json`) |
| `REDIS_URL` | No | `""` | Optional Redis URL for shared Lua quota, rate limits, leader lock & Socket.IO pub/sub |
| `REQUIRE_PERSISTENT_BUDGET` | No | `false` | Fail closed when persistent quota storage (Redis or disk) is unavailable |
| `METRICS_TOKEN` | No | `""` | Bearer token for `GET /api/metrics` (`404` when unset) and optional auth for `GET /metrics` |
| `COLLECTOR_TOKEN` | No | `""` | Optional bearer token for `POST /api/collector/heartbeat` |

---

## Verification Commands

```bash
npm run typecheck
npm run lint
npm test
npm run validate:cities
npm run verify:cities -- --schema
npx playwright test
node benchmarks/load_test.js
ruff check analytics-py --config analytics-py/pyproject.toml
pytest -q analytics-py/tests
python analytics-py/benchmarks/eval_forecast.py --verify
python analytics-py/benchmarks/eval_signal_env.py --verify
```

---

## Honest Limitations

- **City Provenance Status:** Nagpur (`50` junctions / `16` polled key corridors), Pune, and Bengaluru remain marked `"status": "experimental"` (`nagpur` currently has `0/50` per-item `sourceUrl` provenance annotations; run `TOMTOM_API_KEY=... npm run verify:cities -- --live` to verify live corridor geometry).
- **Advisory Heuristic vs. Dispatch Modeling:** `predictDeployments()` is a deterministic rule-based advisory engine, not an AI optimizer; police station distances use straight-line Haversine distance (`distanceMethod: "haversine_straight_line"`) and do not model road routing or officer shift capacity.
- **Single-Point Weather Context:** City-center Open-Meteo rainfall annotates advisories contextually rather than acting as an independent clearing trigger across distant corridors.
- **Forecasting & Signal Datasets:** Committed Python benchmark tables reflect reproducible offline simulation/replay (`is_live_data=false`) until longitudinal Parquet telemetry is collected from a live deployment.

## License

- Software source code: [MIT License](LICENSE)
- City & telemetry attribution details: [DATA_LICENSE.md](config/cities/DATA_LICENSE.md)
