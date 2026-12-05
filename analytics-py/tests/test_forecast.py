"""Tests for forecasting benchmark: as-of masking, seasonal-naive, multi-city, no leakage."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path

import numpy as np
import pandas as pd

from benchmarks.eval_forecast import (
    NUM_FEATURES,
    build_feature_frame,
    chronological_split,
    filter_stale_targets,
    generate_synthetic_replay_dataset,
    run_benchmark,
    verify_results,
)
from src.telemetry_logger import append_to_parquet, extract_junction_records


def test_causal_features_and_as_of_context_masking() -> None:
    base_df = generate_synthetic_replay_dataset(seed=7, days=2)
    cutoff = pd.Timestamp("2026-01-06T06:00:00Z")

    mutated_df = base_df.copy()
    future_mask = mutated_df["flow_observed_at"] > cutoff
    mutated_df.loc[future_mask, "congestion_pct"] = 99.0
    mutated_df.loc[future_mask, "speed"] = 1.0
    mutated_df.loc[future_mask, "weather_precip_mm"] = 50.0
    mutated_df.loc[future_mask, "incident_within_150m"] = True

    feat_base = build_feature_frame(base_df)
    feat_mut = build_feature_frame(mutated_df)

    sub_base = feat_base[feat_base["flow_observed_at"] <= cutoff].reset_index(drop=True)
    sub_mut = feat_mut[feat_mut["flow_observed_at"] <= cutoff].reset_index(drop=True)
    pd.testing.assert_frame_equal(sub_base[NUM_FEATURES], sub_mut[NUM_FEATURES])

    # Adversarial injection on a target timestamp t_adv:
    # future weather_observed_at > flow_observed_at, future incident_observed_at > flow_observed_at,
    # and incidents_stale=True MUST mask context features without perturbing earlier rows.
    adv_df = base_df.copy()
    t_adv = pd.Timestamp("2026-01-06T03:00:00Z")
    adv_mask = adv_df["flow_observed_at"] == t_adv
    adv_df.loc[adv_mask, "weather_observed_at"] = t_adv + pd.Timedelta(minutes=15)
    adv_df.loc[adv_mask, "incident_observed_at"] = t_adv + pd.Timedelta(minutes=15)
    adv_df.loc[adv_mask, "incidents_stale"] = True
    adv_df.loc[adv_mask, "weather_precip_mm"] = 99.0
    adv_df.loc[adv_mask, "weather_temp_c"] = 55.0
    adv_df.loc[adv_mask, "incident_within_150m"] = True
    adv_df.loc[adv_mask, "nearby_incident_count"] = 5

    feat_adv = build_feature_frame(adv_df)
    adv_rows = feat_adv[feat_adv["flow_observed_at"] == t_adv]
    assert not adv_rows.empty
    assert (adv_rows["weather_valid"] == 0.0).all()
    assert (adv_rows["incidents_valid"] == 0.0).all()
    assert adv_rows["weather_precip_mm"].isna().all()
    assert adv_rows["weather_temp_c"].isna().all()
    assert adv_rows["incident_within_150m"].isna().all()
    assert adv_rows["nearby_incident_count"].isna().all()
    assert adv_rows["inv_incident_dist"].isna().all()

    earlier_base = feat_base[feat_base["flow_observed_at"] < t_adv].reset_index(drop=True)
    earlier_adv = feat_adv[feat_adv["flow_observed_at"] < t_adv].reset_index(drop=True)
    pd.testing.assert_frame_equal(earlier_base[NUM_FEATURES], earlier_adv[NUM_FEATURES])


def test_chronological_split_enforces_strict_purge_gap() -> None:
    raw = generate_synthetic_replay_dataset(seed=11, days=4)
    feat = build_feature_frame(raw)

    horizons = (("target_15m", "target_ts_15m"), ("target_30m", "target_ts_30m"))
    for target_col, target_ts_col in horizons:
        train_df, val_df, test_df, _ = chronological_split(feat, target_col, target_ts_col)
        assert train_df[target_ts_col].max() < val_df["flow_observed_at"].min()
        assert val_df[target_ts_col].max() < test_df["flow_observed_at"].min()


def test_multicity_shared_junction_id_and_stale_target_exclusion(tmp_path: Path) -> None:
    start = datetime(2026, 3, 1, 0, 0, tzinfo=UTC)
    all_records = []
    for step in range(48):
        ts = start + timedelta(minutes=15 * step)
        ngp_cong = 30.0 + 15.0 * np.sin(step / 5.0)
        pune_cong = 55.0 + 12.0 * np.cos(step / 5.0)
        for city_id, jname, cong, stale_flag in (
            ("nagpur", "Variety Square", ngp_cong, step == 20),
            ("pune", "Shivajinagar", pune_cong, False),
        ):
            snap = {
                "cityId": city_id,
                "updatedAt": ts.isoformat(),
                "lastSuccessAt": {
                    "flow": ts.isoformat(),
                    "weather": ts.isoformat(),
                    "incidents": ts.isoformat(),
                },
                "feedHealth": {"status": "healthy", "incidentsStale": False},
                "weather": {
                    "temperatureC": 28.0,
                    "precipitation": 0.0,
                    "weatherCode": 0,
                    "updatedAt": ts.isoformat(),
                },
                "junctions": [
                    {
                        "id": "J001",
                        "name": jname,
                        "lat": 21.1458,
                        "lng": 79.0882,
                        "currentSpeed": 45.0 * (1.0 - cong / 100.0),
                        "freeFlowSpeed": 45.0,
                        "congestionPct": float(cong),
                        "confidence": 0.9,
                        "stale": stale_flag,
                        "fetchedAt": ts.isoformat(),
                    }
                ],
                "incidents": [],
            }
            all_records.extend(extract_junction_records(snap, recorded_at=ts.isoformat()))

    append_to_parquet(all_records, tmp_path)
    results = run_benchmark(parquet_dir=tmp_path)
    assert results["dataset_type"] == "live_logged_parquet"
    assert results["is_live_data"] is True
    assert results["n_cities"] == 2
    assert results["n_junctions"] == 2

    feat = build_feature_frame(pd.read_parquet(tmp_path))
    target_stale_ts = start + timedelta(minutes=15 * 19)
    ngp_row = feat[(feat["city_id"] == "nagpur") & (feat["flow_observed_at"] == target_stale_ts)]
    assert bool(ngp_row["stale_flag"].iloc[0]) is False
    assert bool(ngp_row["target_stale_15m"].iloc[0]) is True

    clean_15m, excluded_15m = filter_stale_targets(feat, "target_15m", "target_stale_15m")
    assert excluded_15m == 1
    remaining = clean_15m[
        (clean_15m["city_id"] == "nagpur") & (clean_15m["flow_observed_at"] == target_stale_ts)
    ]
    assert len(remaining) == 0


def test_synthetic_benchmark_runs_with_seasonal_naive_and_bootstrap_cis() -> None:
    results = run_benchmark(seed=42, days=10)
    verify_results(results)

    assert results["dataset_type"] == "synthetic_replay_benchmark"
    assert results["is_live_data"] is False
    assert results["n_junctions"] == 16
    assert results["excluded_stale_targets"]["15min"] > 0
    for h_key in ("15min", "30min"):
        h = results["horizons"][h_key]
        assert set(h["models"].keys()) == {
            "persistence",
            "seasonal_naive",
            "ridge",
            "hist_gradient_boosting",
        }
        assert "rmse_improvement_vs_persistence" in h["models"]["seasonal_naive"]
        assert "rmse_improvement_vs_persistence" in h["models"]["hist_gradient_boosting"]
        assert len(h["per_junction"]) == 16
