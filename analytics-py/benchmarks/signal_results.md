# Single-Intersection Signal Control Benchmark (Multi-Regime, 20 Seeds)

> **Simulator:** `deterministic_synthetic_queue_simulator` | `gymnasium` installed: `False` | **Seeds:** `n=20` (`42..61`) | **Bootstrap:** `2000` resamples (95% CI)

> **Right-Censoring & Scope:** Episodes terminate at fixed horizon T=360 steps (1800s). Accumulated vehicle-step delay excludes post-horizon delay for queued vehicles (`end_queue_veh`); all comparisons are finite-horizon right-censored at 1800s. QueuePressureActuatedController operates on isolated intersection queue sums (no downstream spillback coupling from neighboring intersections).

## Regime: `balanced`

| Policy | Avg Queue [95% CI] | Avg Delay [95% CI] (s/veh) | Max Queue [95% CI] | End Queue | Spillback Dropped |
| --- | ---: | ---: | ---: | ---: | ---: |
| `fixed_time` | 9.77 [9.53, 10.00] | 16.19 [15.99, 16.39] | 12.6 [12.1, 13.1] | 8.80 | 0.00 |
| `queue_pressure_actuated` | 7.17 [6.89, 7.45] | 11.88 [11.52, 12.20] | 9.7 [9.2, 10.2] | 7.30 | 0.00 |

- **Paired difference (`queue_pressure_actuated - fixed_time`) in `balanced`:** queue=-2.60 [-2.79, -2.40] veh (`+26.59%`), delay=-4.31 [-4.66, -3.97] s/veh (`+26.65%`).

## Regime: `directional_peak_shift`

| Policy | Avg Queue [95% CI] | Avg Delay [95% CI] (s/veh) | Max Queue [95% CI] | End Queue | Spillback Dropped |
| --- | ---: | ---: | ---: | ---: | ---: |
| `fixed_time` | 16.94 [15.72, 18.16] | 27.14 [25.44, 28.85] | 25.5 [23.1, 28.1] | 20.20 | 0.00 |
| `queue_pressure_actuated` | 7.04 [6.86, 7.21] | 11.31 [11.09, 11.52] | 11.9 [11.3, 12.6] | 7.45 | 0.00 |

- **Paired difference (`queue_pressure_actuated - fixed_time`) in `directional_peak_shift`:** queue=-9.89 [-10.99, -8.77] veh (`+58.42%`), delay=-15.82 [-17.42, -14.17] s/veh (`+58.31%`).

## Regime: `lane_capacity_incident`

| Policy | Avg Queue [95% CI] | Avg Delay [95% CI] (s/veh) | Max Queue [95% CI] | End Queue | Spillback Dropped |
| --- | ---: | ---: | ---: | ---: | ---: |
| `fixed_time` | 16.75 [15.11, 18.46] | 27.62 [25.21, 30.11] | 21.4 [19.1, 23.6] | 13.70 | 0.00 |
| `queue_pressure_actuated` | 14.48 [12.98, 16.02] | 23.85 [21.65, 26.07] | 15.7 [14.2, 17.2] | 13.10 | 0.00 |

- **Paired difference (`queue_pressure_actuated - fixed_time`) in `lane_capacity_incident`:** queue=-2.27 [-3.26, -1.32] veh (`+13.56%`), delay=-3.77 [-5.37, -2.19] s/veh (`+13.65%`).
