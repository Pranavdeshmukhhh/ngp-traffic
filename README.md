# NGP-TRAFFIC

[![CI](https://github.com/Pranavdeshmukhhh/ngp-traffic/actions/workflows/ci.yml/badge.svg)](https://github.com/Pranavdeshmukhhh/ngp-traffic/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Horizontally scalable real-time urban traffic telemetry proxy, dual-route comparator, deterministic corridor advisory engine, and reproducible Python/Parquet ITS forecasting and signal-control pipeline.

## 15-Second TL;DR

| Axis | Verified Result (`benchmarks/load_results.json`, `analytics-py/benchmarks/`) |
| :--- | :--- |
| **HTTP Load (`GET /api/state`, `C=50`)** | **`1,557.3 RPS`**, **`p50 31.25 ms` / `p95 39.64 ms` / `p99 52.26 ms`**, `0` errors (`15,595` `2xx`, `118.4 MB` RSS; `201.7 MB` suite peak RSS) |
| **Search LRU Cache (`C=100`, 10s warm)** | **`29,583` hits / `1` miss** (`100.00%` hit ratio, `2,954.2 RPS`, `p95 40.53 ms`) |
| **Multi-Replica Coordination** | Atomic Redis 7 Lua scripts for daily upstream quotas, sliding rate limits, and polling leader locks + `@socket.io/redis-adapter` (optional local fallback when `REDIS_URL` is unset) |
| **3-Regime Signal Control (`20` seeds)** | **`13.56%–58.42%` queue reduction** vs fixed-time (`balanced` `-2.60 [-2.79, -2.40]` veh, `directional_peak_shift` `-9.89 [-10.99, -8.77]` veh, `lane_capacity_incident` `-2.27 [-3.26, -1.32]` veh; 95% paired CIs) |
| **Congestion Forecasting (Replay)** | `HistGradientBoosting` cuts RMSE vs persistence by **`+18.7%`** at 15 min (`3.4554` vs `4.2480`) and **`+30.1%`** at 30 min (`4.4892` vs `6.4262`) |
| **15-Min STGNN Forecasting (Synthetic Fallback, 3 Seeds)** | With 64-dim GRU parity (`0.160 MB`), `STGNN` beats all baselines on **Overall (`2.226±0.006` vs `2.229±0.011`) and Peak MAE (`2.368±0.013` vs `2.405±0.015`)**; controlled Road `A` vs Identity `I` ablation confirms **`+2.37%` Peak gain** (`[+0.016, +0.106]`, 95% block-boot CI; Off-Peak `-0.10%` `n.s.`); **Mondrian 90% Conformal** achieves **`90.1%` Overall / `89.6%` Peak / `90.2%` Off-Peak** empirical test coverage |
| **Type Safety, Security & E2E** | Strict `checkJs` (`0 @ts-ignore`), `0 .innerHTML` / inline scripts, Bearer/loopback-gated `/metrics`, Playwright E2E, live Redis CI tests |

## Why This Exists

Naively horizontally scaled traffic dashboards multiply upstream TomTom polling per replica, blow through daily API quotas under concurrent load, and risk exposing provider keys in browser bundles. On the analytics side, unmasked stale telemetry triggers false emergency advisories and leaks future corridor state across time-series train/test splits. NGP-TRAFFIC puts all upstream calls behind `safeFetch` host allow-lists, bounded LRU caches, and atomic Redis Lua quotas/leader locks, while a companion Python collector writes immutable date-partitioned Parquet logs for leak-free as-of forecasting and 20-seed signal-control evaluation.

## Architecture

```mermaid
flowchart LR
    B["Browser UI (api.js / search-route.js / render.js / app.js)"] -->|"HTTPS and WebSockets"| E["Express + Socket.IO (@socket.io/redis-adapter)"]
    E <-->|"Atomic Lua Quota, Rate Limit and Leader Lock"| R["Redis 7 (Optional Multi-Replica Store)"]
    E -->|"safeFetch (HTTPS + Host Allow-List)"| T["TomTom Flow, Incidents, Search, Routing and Open-Meteo"]
    E -->|"GET /api/state (JSON)"| P["Python Collector (telemetry_logger.py)"]
    E -->|"POST /api/forecast (Nagpur Only)"| F["FastAPI STGNN Microservice (forecasting/serve.py)"]
    P -->|"Immutable Chunks"| Q["Date-Partitioned Parquet (city= / date=)"]
    Q -->|"As-Of Time-Aligned Features"| M["Offline ITS Benchmarks (eval_forecast.py, eval_signal_env.py, forecasting/)"]
```

* **Zero Simulation Loop & Zero Client Key Exposure:** Serves real TomTom corridor telemetry and Open-Meteo rainfall ([CC BY 4.0](https://open-meteo.com/)) behind Express proxies and bounded LRU caches (`tileCache`, `basemapTileCache`, `searchCache`).
* **Single-Instance vs. Multi-Replica Operation:** Boots cleanly with zero Redis dependencies (`REDIS_URL` unset -> atomic UTC file quota persistence + in-memory limiters) and coordinates across replicas via Redis Lua scripts and Socket.IO pub/sub when `REDIS_URL` is configured.

---

## Verified Benchmarks

### 1. HTTP Load Benchmark (`benchmarks/PERFORMANCE.md` -> `benchmarks/load_results.json`)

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

* **Search LRU Cache Efficiency:** Cold pass (`200` unique queries): `0` hits / `200` misses (`0.0000` hit ratio); Warm pass (`c=100`, `10s`): `29,583` hits / `1` miss (`1.0000` hit ratio).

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

### 4. 15-Minute Nagpur STGNN Congestion Forecasting (`forecasting/results/`)

> **Provenance Notice:** Local Parquet telemetry logs were absent (`analytics-py/data/parquet/`), so committed benchmarks evaluate the deterministic **`synthetic_nagpur_graph_telemetry`** fallback (`is_live_data=false`, `21 days` @ `5-min` intervals, `data_seed=42`, model seeds `[42, 43, 44]`, `45` epochs with `CosineAnnealingLR` and patience `10`, `16` TomTom-polled Nagpur key junctions, `31` symmetric $k=3$ Gaussian-kernel edges, $\sigma = 2.0339\text{ km}$) — **NOT** live-logged Nagpur TomTom telemetry. To retrain and benchmark on real collected Parquet logs, run `python -m forecasting.train_bench --parquet-dir analytics-py/data/parquet --no-synthetic-fallback`.

All 4 models share the exact chronological `70 / 15 / 15` timeline-first split (`train=3,941`, `val=854`, `test=843` = `150` IST Peak [`08:30–11:30`, `17:30–21:00` weekdays] / `693` Off-Peak) with a strict `15-min` purge gap, zero `bfill`, and train-only scaling (`MAPE` floored at `max(|y_true|, 1.0)`).

#### 4-Model 3-Seed Benchmark (`forecasting/results/benchmark_results.json`, `mean ± std` over seeds `42, 43, 44`)

| Model | 5m MAE / RMSE | 10m MAE / RMSE | 15m MAE / RMSE | Overall MAE (RMSE) | Peak MAE / 15m RMSE | Latency p50 / p95 (ms) | Ckpt (MB) |
| --- | --- | --- | --- | --- | --- | ---: | ---: |
| `persistence` | 2.147 / 2.822 | 3.048 / 4.085 | 3.633 / 4.906 | `2.943 ± 0.000` (`4.030`) | `3.365 ± 0.000` / 5.697 | 0.02 / 0.03 | 0.000 |
| `xgboost` | 1.889 / 2.503 | 2.396 / 3.295 | 2.615 / 3.655 | `2.300 ± 0.001` (`3.188`) | `2.515 ± 0.002` / 4.075 | 4.90 / 6.68 | 1.362 |
| `temporal_gru` (64-dim GRU) | 1.855 / 2.465 | 2.322 / 3.216 | **2.509 / 3.545** | `2.229 ± 0.011` (`3.108`) | `2.405 ± 0.015` / 3.932 | 2.64 / 5.69 | 0.074 |
| `stgnn` (Road `A`, 32-dim GCN + 64-dim GRU) | **1.848 / 2.452** | **2.320 / 3.207** | 2.511 / 3.550 | **`2.226 ± 0.006`** (**`3.104`**) | **`2.368 ± 0.013`** / **3.891** | 7.52 / 12.45 | 0.160 |

#### Spatial Spillover Ablation (`forecasting/results/ablation_results.json`, 3 Seeds, Exact `38,595` Params)

Exact parameter-matched ablation (`38,595` params, seeds `42, 43, 44`, `45` epochs) comparing `NagpurSTGNN` with normalized road graph $\hat{A} = \tilde{D}^{-1/2}(W+I)\tilde{D}^{-1/2}$ vs. Identity $I_{16}$ (zero cross-node message passing), evaluated with 30-min (`block_size=6`) paired moving-block bootstrap (`2,000` resamples) on 3-seed mean predictions alongside per-seed `ΔMAE` `mean ± std`:

| Regime | Test Windows | Per-Seed ΔMAE (`I − A`) | Mean-Pred Identity `I` | Mean-Pred Road `A` | Paired ΔMAE [95% Block-Boot CI] | % Gain | Sig (95%) |
| --- | ---: | ---: | ---: | ---: | --- | ---: | :---: |
| **Overall** | 843 | `+0.0131 ± 0.0061` | 2.2214 | 2.2130 | `+0.0083 [-0.0026, +0.0207]` | `+0.37%` | no |
| **Peak Hours (IST)** | 150 | **`+0.0621 ± 0.0101`** | 2.4012 | 2.3442 | **`+0.0570 [+0.0158, +0.1063]`** | **`+2.37%`** | **YES** |
| — Peak `+5m` | 150 | `+0.0348 ± 0.0069` | 1.9257 | 1.8921 | `+0.0335 [+0.0122, +0.0581]` | `+1.74%` | **YES** |
| — Peak `+10m` | 150 | `+0.0722 ± 0.0126` | 2.5232 | 2.4564 | `+0.0667 [+0.0182, +0.1233]` | `+2.65%` | **YES** |
| — Peak `+15m` | 150 | **`+0.0792 ± 0.0111`** | 2.7548 | 2.6842 | **`+0.0706 [+0.0077, +0.1380]`** | **`+2.56%`** | **YES** |
| **Off-Peak** | 693 | `+0.0026 ± 0.0056` | 2.1824 | 2.1846 | `-0.0022 [-0.0116, +0.0076]` | `-0.10%` | no |

#### Mondrian Split Conformal Calibration (`nominal = 90.0%`, `α = 0.10`, Calibrated Strictly on `val`)

| Regime | Val Cal Quantiles `q` (`5m / 10m / 15m`) | Canonical Test Coverage (`5m / 10m / 15m`) | Mean Clamped Width | 3-Seed Test Coverage (`mean ± std`) |
| --- | --- | --- | ---: | ---: |
| **Overall** | regime-routed | **`90.1%`** (`89.9% / 90.2% / 90.2%`) | `8.88%` | `89.9% ± 0.15%` |
| **Peak (IST)** | `3.82 / 4.87 / 5.23%` | **`89.6%`** (`89.6% / 89.4% / 89.6%`) | `9.27%` | `89.2% ± 0.28%` |
| **Off-Peak** | `3.70 / 4.59 / 4.90%` | **`90.2%`** (`90.0% / 90.3% / 90.3%`) | `8.79%` | `90.0% ± 0.12%` |

* **Charts:** [`benchmark_horizon_comparison.png`](forecasting/results/benchmark_horizon_comparison.png) · [`spatial_ablation_peak_vs_offpeak.png`](forecasting/results/spatial_ablation_peak_vs_offpeak.png) · [`nagpur_forecast_sample_trace.png`](forecasting/results/nagpur_forecast_sample_trace.png)
* **Sidecar Serving & Observability (`forecasting/serve.py`):** Exposes `GET /health`, `POST /api/forecast?horizon=5|10|15` (returns regime-aware Mondrian 90% conformal intervals `[lower_pct, upper_pct]`, Nagpur-only `501` guard), and zero-dependency Prometheus `GET /metrics` (`forecast_requests_total`, `forecast_inference_latency_ms_{last,avg}`, `forecast_ring_buffer_depth`, `forecast_bootstrap_seeded_total`, `forecast_stale_input_ratio`) safe under `read_only: true`.
* **Honest Trade-Off & Failure-Mode Analysis:**
  * *Peak vs. Off-Peak dilution:* Widening STGNN's temporal GRU to 64 dims removes the earlier capacity confound so `STGNN` beats `Temporal GRU` on both Overall MAE (`2.226±0.006` vs `2.229±0.011`) and Peak MAE (`2.368±0.013` vs `2.405±0.015`, with half the seed variance), while `Temporal GRU` remains `2.8×` faster on CPU (`2.64 ms` vs `7.52 ms` p50). Because 82.2% of test windows are free-flow Off-Peak (`-0.10%`, `n.s.`), aggregate `ΔMAE` (`+0.37%`) is diluted whereas every Peak horizon (`+5m/+10m/+15m`) shows a statistically significant spatial gain (`+1.74%` to `+2.65%`).
  * *Unannounced crash onset:* All causal models miss the initial `+15m` jump of an unobserved crash; once detected at time $t$, `STGNN` propagates 2-hop queue spillback and recovery waves across adjacent junctions.
  * *Live-transfer & serving caveats:* Undirected Haversine $k=3$ edges ignore one-way streets, flyovers, and directional rush asymmetry; Nagpur's `3.76 km` median spacing between polled key junctions allows waves to dissipate via unmonitored intermediate roads. `serve.py` stores its 12-step live snapshot ring buffer in process RAM (externalize to Redis for multi-replica serving), and conformal coverage requires exchangeability (monitor live coverage and recalibrate if monsoon/construction causes covariate shift).

---

## Security, Concurrency & Advisory Architecture

* **Strict Type Safety (`0 @ts-ignore`):** `tsc --noEmit` enforces `"strict": true`, `"noImplicitAny": true`, and `"strictNullChecks": true` across Node modules, tests, benchmarks, and all browser scripts under [`public/js/`](public/js/).
* **DOM, Transport & Supply-Chain Hardening:** `0` `.innerHTML`, `0` inline `<script>` tags, `0` inline `on*` handlers, Helmet strict CSP, `safeFetch` HTTPS host allow-list, constant-time Bearer token checks (`METRICS_TOKEN` / `COLLECTOR_TOKEN`), proxy-aware IP rate limiting (`TRUST_PROXY`), `.dockerignore` secret exclusions (`test ! -e /app/.env` in CI), Gitleaks, `pip-audit`, live `redis:7-alpine` 50-concurrent Lua quota tests ([`test/redis-concurrency.test.js`](test/redis-concurrency.test.js)), and Playwright Chromium E2E tests ([`test/e2e/ui.spec.js`](test/e2e/ui.spec.js)).
* **Observability & Probes:** `GET /health/live` (`200 { status: "live" }`), fail-closed `GET /health/ready` (`503` on broken quota persistence or stale active flows), bounded-cardinality Prometheus `GET /metrics` (Bearer/loopback-gated in production), and JSON `GET /api/metrics`.
* **Rule-Based Traffic Advisory Engine (`src/advisory.js`):** Deterministic heuristic evaluating exact point-to-polyline incident distances (`<= 150 m` roadworks/incidents, `<= 100 m` free-flow accidents), confidence gating (`< 0.5` downgraded to `MEDIUM`), stale telemetry safety gating (`stale === true` capped strictly to `LOW`, incident escalations suppressed when `incidentsStale === true`), contextual city-center rainfall modifiers, and straight-line Haversine proximity hints (`distanceMethod: "haversine_straight_line"`).

---

## Quickstart & 1-Command Reproducibility

### Option A: Docker Compose (Node + Redis 7 + Companion Parquet Collector)

```bash
cp .env.example .env
# Set TOMTOM_API_KEY and ALLOWED_ORIGIN=http://localhost:3000 inside .env
docker compose up --build
```

[`render.yaml`](render.yaml) provides single-click Render blueprint config (`healthCheckPath: /health/live`). `docker-compose.yml` mounts `budget_data:/app/data/runtime`, enforces `REQUIRE_PERSISTENT_BUDGET=true`, binds Redis strictly to `127.0.0.1:6379:6379` with `--appendonly yes`, and archives snapshots into `telemetry_data`.

### Option B: Local Single-Instance Node Server (`REDIS_URL` Unset)

```bash
npm install
cp .env.example .env
npm start
```

> Omitting `TOMTOM_API_KEY` in development boots with Open-Meteo weather telemetry and OpenStreetMap fallback tiles while showing a setup banner in the UI.

<details>
<summary>Key Environment Variables</summary>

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
| `FORECAST_SERVICE_URL` | No | `""` | Optional FastAPI STGNN sidecar URL (`http://127.0.0.1:8000` locally, `http://forecasting:8000` in Compose) for `POST /api/forecast` |

</details>

### Option C: Local STGNN Forecast Microservice + Map Overlay

```bash
python -m pip install --index-url https://download.pytorch.org/whl/cpu "torch>=2.2,<3"
python -m pip install -r forecasting/requirements.txt
uvicorn forecasting.serve:app --host 127.0.0.1 --port 8000
# In another shell, point Express at the local sidecar and toggle "15-min Forecast" in the Layers menu:
FORECAST_SERVICE_URL=http://127.0.0.1:8000 npm start
```

### 1-Command Verification & Benchmark Reproduction

```bash
npm run typecheck && npm run lint && npm test && npm run validate:cities && npm run verify:cities -- --schema && npx playwright test
node benchmarks/load_test.js
ruff check analytics-py --config analytics-py/pyproject.toml && pytest -q analytics-py/tests
python analytics-py/benchmarks/eval_forecast.py --verify && python analytics-py/benchmarks/eval_signal_env.py --verify
ruff check forecasting --config analytics-py/pyproject.toml && pytest -q forecasting/tests
python -m forecasting.train_bench --seeds 42 43 44 --epochs 45 --patience 10 --workers 3 && python -m forecasting.ablation --seeds 42 43 44 --epochs 45 --patience 10 --workers 3 --reuse-road-ckpt
```

---

## Engineering Trade-Offs & Known Limitations

* **Single-Region Redis & Single-Instance Fallback:** Multi-replica Lua quotas, sliding rate limits, polling leader locks, and Socket.IO pub/sub assume a single-region Redis instance (`REDIS_URL`); when `REDIS_URL` is unset, file-backed quota persistence and in-memory limiters restrict deployment to a single Node process.
* **Experimental City Provenance & Rule-Based Advisory Scope:** Nagpur (`50` junctions / `16` polled corridors), Pune, and Bengaluru remain `"status": "experimental"` (`nagpur` currently has `0/50` per-item `sourceUrl` provenance annotations; see [`docs/CITY_VERIFICATION.md`](docs/CITY_VERIFICATION.md)), and `predictDeployments()` computes straight-line Haversine proximity (`distanceMethod: "haversine_straight_line"`) rather than road-routed dispatch or shift capacity.
* **Offline Simulation & Replay Dataset Scope:** Committed forecasting (`synthetic_replay_benchmark`, `is_live_data=false`) and signal-control benchmarks (isolated single intersection with no downstream spillback coupling, finite-horizon right-censored at `1800s`) validate pipeline methodology until longitudinal live Parquet telemetry is collected.

---

## License

* Software source code: [MIT License](LICENSE)
* City & telemetry attribution details: [DATA_LICENSE.md](config/cities/DATA_LICENSE.md)
