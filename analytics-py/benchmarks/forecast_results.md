# Short-Term Congestion Forecasting Benchmark

> **Dataset Provenance:** `synthetic_replay_benchmark` — **SYNTHETIC / REPLAY BENCHMARK DATASET (NOT LIVE NAGPUR TRAFFIC DATA)**  
> REPRODUCIBLE SYNTHETIC/REPLAY BENCHMARK DATASET ONLY — NOT live-logged Nagpur TomTom telemetry. Evaluates modeling pipeline & as-of chronological splits.

- **Cities:** 1 | **Monitored Junctions `(city_id, junction_id)`:** 16 | **Raw rows:** 32256 | **Featured rows:** 32128
- **As-Of Timestamp Alignment:** `flow_observed_at` | **Stale targets excluded:** 15min=`857`, 30min=`857`

## Horizon: 15min (excluded stale targets: 857)

- **Splits (strict chronological, purge-gapped):** train=21850 (`2026-01-05T02:00:00+00:00` -> `2026-01-19T16:30:00+00:00`), val=4658 (`2026-01-19T17:00:00+00:00` -> `2026-01-22T19:45:00+00:00`), test=4716 (`2026-01-22T20:15:00+00:00` -> `2026-01-25T23:30:00+00:00`)

| Model | MAE | RMSE | R² | ΔRMSE vs Persistence [95% CI] | Params |
| --- | ---: | ---: | ---: | --- | --- |
| `persistence` | 3.0803 | 4.2480 | 0.8868 | baseline (0.000) | `{}` |
| `seasonal_naive` | 5.2381 | 7.5863 | 0.6390 | +-3.338 [-3.848, -2.850] (-78.6%) | `{"lag_column": "seasonal_lag_15m"}` |
| `ridge` | 2.8555 | 3.9287 | 0.9032 | +0.319 [0.242, 0.398] (+7.5%) | `{"alpha": 0.1}` |
| `hist_gradient_boosting` | 2.3906 | 3.4554 | 0.9251 | +0.793 [0.691, 0.906] (+18.7%) | `{"max_depth": 8}` |

## Horizon: 30min (excluded stale targets: 857)

- **Splits (strict chronological, purge-gapped):** train=21834 (`2026-01-05T02:00:00+00:00` -> `2026-01-19T16:15:00+00:00`), val=4642 (`2026-01-19T17:00:00+00:00` -> `2026-01-22T19:30:00+00:00`), test=4700 (`2026-01-22T20:15:00+00:00` -> `2026-01-25T23:15:00+00:00`)

| Model | MAE | RMSE | R² | ΔRMSE vs Persistence [95% CI] | Params |
| --- | ---: | ---: | ---: | --- | --- |
| `persistence` | 4.6947 | 6.4262 | 0.7411 | baseline (0.000) | `{}` |
| `seasonal_naive` | 5.2426 | 7.5941 | 0.6384 | +-1.168 [-1.702, -0.671] (-18.2%) | `{"lag_column": "seasonal_lag_30m"}` |
| `ridge` | 4.1205 | 5.5945 | 0.8038 | +0.832 [0.660, 1.013] (+12.9%) | `{"alpha": 10.0}` |
| `hist_gradient_boosting` | 3.0143 | 4.4892 | 0.8737 | +1.937 [1.731, 2.183] (+30.1%) | `{"max_depth": 4}` |

## Per-Junction Test Error Breakdown (15-min Horizon)

| City | Junction ID | Name | Samples | Persist MAE | Seasonal MAE | Ridge MAE | HistGB MAE | HistGB RMSE |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| nagpur | J001 | Variety Square | 291 | 3.4248 | 5.8879 | 3.0677 | 2.6083 | 4.1173 |
| nagpur | J002 | Sitabuldi Square | 291 | 3.2527 | 5.3396 | 3.1354 | 2.6296 | 3.5821 |
| nagpur | J003 | Dharampeth | 299 | 2.9595 | 4.7673 | 2.6612 | 2.2293 | 3.1677 |
| nagpur | J004 | Zero Mile | 297 | 3.1217 | 4.9351 | 2.8890 | 2.4669 | 3.4708 |
| nagpur | J005 | Hingna T-Point | 298 | 2.9126 | 5.1855 | 2.7480 | 2.3753 | 3.2195 |
| nagpur | J006 | Manish Nagar Square | 294 | 3.0345 | 5.4072 | 2.7387 | 2.3087 | 3.2576 |
| nagpur | J007 | Automotive Square | 296 | 3.4230 | 5.9809 | 3.2281 | 2.6899 | 4.2863 |
| nagpur | J010 | Ganeshpeth | 290 | 2.9872 | 5.0242 | 2.7464 | 2.2664 | 3.2475 |
| nagpur | J011 | Medical Square | 294 | 2.8911 | 4.8573 | 2.7364 | 2.3178 | 2.8725 |
| nagpur | J016 | Ajni Square | 299 | 3.1321 | 5.4779 | 3.0164 | 2.4583 | 3.5378 |
| nagpur | J017 | Wardha Road T-Point | 295 | 2.9015 | 4.6698 | 2.6032 | 2.1537 | 3.0738 |
| nagpur | J019 | Ambazari T-Point | 296 | 2.8928 | 4.5547 | 2.7028 | 2.2354 | 2.8334 |
| nagpur | J021 | Pratap Nagar Square | 297 | 2.8231 | 4.9519 | 2.6093 | 2.1677 | 2.7563 |
| nagpur | J028 | Airport Road Junction | 295 | 3.1610 | 5.2428 | 2.8266 | 2.3627 | 3.7112 |
| nagpur | J037 | Mihan Gate | 296 | 2.9363 | 4.9730 | 2.7675 | 2.3103 | 3.3846 |
| nagpur | J046 | Nagpur Railway Station | 288 | 3.4486 | 6.6014 | 3.2260 | 2.6812 | 4.2959 |
