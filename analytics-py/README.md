# `analytics-py` — Offline ITS Research & Analytics Module

Standalone Python research module for `ngp-traffic` covering resilient telemetry archival, strict as-of temporal forecasting, and multi-regime traffic signal control benchmarking. Completely decoupled from the Node.js production server (`server.js`).

## Setup

```bash
python -m pip install -r analytics-py/requirements.txt
```

## 1. Resilient Telemetry Collector (`src/telemetry_logger.py`)

Consumes `GET /api/state` (and renews `POST /api/collector/heartbeat`), validates `city_id` against `^[a-z0-9_-]{1,32}$`, computes local equirectangular + Haversine incident proximity, records 4 separate source-accurate UTC timestamps (`sampled_at`, `flow_observed_at`, `weather_observed_at`, `incident_observed_at`) plus `weather_stale`, `weather_age_sec`, `incidents_stale`, and `incidents_age_sec`, and writes immutable unique Parquet chunks under `analytics-py/data/parquet/city=<city>/date=YYYY-MM-DD/part-<utc>-<uuid8>.parquet`:

```bash
cp .env.example .env   # Set TOMTOM_API_KEY and ALLOWED_ORIGIN before Docker Compose
docker compose up --build
```

For standalone single-shot capture:

```bash
python analytics-py/src/telemetry_logger.py --api-url http://localhost:3000 --city nagpur --once
```

## 2. Short-Term Congestion Forecasting (`benchmarks/eval_forecast.py`)

Evaluates **Persistence** vs **Seasonal-Naive (same time-of-day previous day)** vs **Ridge Regression** vs **HistGradientBoosting** at 15-min and 30-min horizons:
- Deduplicates, groups, lag-shifts, and reports strictly by composite `(city_id, junction_id)` aligned to `flow_observed_at`.
- Performs **true as-of context masking**: nullifies weather (`weather_precip_mm`, `weather_temp_c`) or incident features (`incident_within_150m`, `nearby_incident_count`, `inv_incident_dist`) and sets `weather_valid=0`/`incidents_valid=0` whenever the source is stale OR its `observed_at > flow_observed_at`.
- Excludes stale future targets before chronological splitting and reports paired block-bootstrap 95% CIs on RMSE improvement over Persistence.

> **Important Provenance Note:** Committed results (`benchmarks/forecast_results.json` and `benchmarks/forecast_results.md`) come from the **deterministic synthetic/replay benchmark dataset (`synthetic_replay_benchmark`, `is_live_data=false`)** — **NOT** live-logged Nagpur traffic telemetry.

```bash
python analytics-py/benchmarks/eval_forecast.py --verify
python analytics-py/benchmarks/eval_forecast.py --write --verify
```

## 3. Signal Control Benchmark (`benchmarks/eval_signal_env.py`)

Deterministic 4-approach, 2-phase isolated-intersection queue simulator (Gymnasium-compatible API, with pure-NumPy fallback when `gymnasium` is omitted locally) comparing **Fixed-Time** vs **`QueuePressureActuatedController`** across **3 regimes** (`balanced`, `directional_peak_shift`, `lane_capacity_incident` with 45% saturation reduction) and **20 seeds** (`42..61`), reporting paired 95% bootstrap CIs (`queue_pressure_actuated - fixed_time`), spillback drops, and finite-horizon right-censoring notes:

```bash
python analytics-py/benchmarks/eval_signal_env.py --verify
python analytics-py/benchmarks/eval_signal_env.py --write --verify
```

## Testing & Linting

```bash
ruff check analytics-py --config analytics-py/pyproject.toml
pytest -q analytics-py/tests
```
