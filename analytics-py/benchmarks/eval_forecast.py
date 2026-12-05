"""Short-term congestion forecasting benchmark with strict as-of temporal alignment."""

from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd
from sklearn.compose import ColumnTransformer
from sklearn.ensemble import HistGradientBoostingRegressor
from sklearn.impute import SimpleImputer
from sklearn.linear_model import Ridge
from sklearn.metrics import mean_absolute_error, r2_score, root_mean_squared_error
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import OneHotEncoder, OrdinalEncoder, StandardScaler

ANALYTICS_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = ANALYTICS_ROOT.parent
if str(ANALYTICS_ROOT) not in sys.path:
    sys.path.insert(0, str(ANALYTICS_ROOT))

IST_TZ = ZoneInfo("Asia/Kolkata")
BENCHMARKS_DIR = ANALYTICS_ROOT / "benchmarks"
RESULTS_JSON_PATH = BENCHMARKS_DIR / "forecast_results.json"
RESULTS_MD_PATH = BENCHMARKS_DIR / "forecast_results.md"

FALLBACK_KEY_JUNCTIONS: list[dict[str, Any]] = [
    {"id": "J001", "name": "Variety Square", "roadType": "major_intersection"},
    {"id": "J002", "name": "Sitabuldi Square", "roadType": "major_intersection"},
    {"id": "J003", "name": "Dharampeth", "roadType": "major_intersection"},
    {"id": "J004", "name": "Zero Mile", "roadType": "landmark_junction"},
    {"id": "J005", "name": "Hingna T-Point", "roadType": "highway_entry"},
    {"id": "J006", "name": "Manish Nagar Square", "roadType": "major_intersection"},
    {"id": "J007", "name": "Automotive Square", "roadType": "major_intersection"},
    {"id": "J010", "name": "Ganeshpeth", "roadType": "major_intersection"},
    {"id": "J011", "name": "Medical Square", "roadType": "major_intersection"},
    {"id": "J016", "name": "Ajni Square", "roadType": "major_intersection"},
    {"id": "J017", "name": "Wardha Road T-Point", "roadType": "highway_entry"},
    {"id": "J019", "name": "Ambazari T-Point", "roadType": "major_intersection"},
    {"id": "J021", "name": "Pratap Nagar Square", "roadType": "major_intersection"},
    {"id": "J028", "name": "Airport Road Junction", "roadType": "major_intersection"},
    {"id": "J037", "name": "Mihan Gate", "roadType": "highway_entry"},
    {"id": "J046", "name": "Nagpur Railway Station", "roadType": "major_intersection"},
]

CORE_FLOW_FEATURES: list[str] = [
    "congestion_pct",
    "lag_1",
    "lag_2",
    "lag_4",
    "lag_8",
    "delta_1",
    "delta_2",
    "roll_mean_4",
    "roll_std_4",
    "speed_ratio",
    "confidence",
    "stale_flag",
    "sin_tod",
    "cos_tod",
    "sin_dow",
    "cos_dow",
    "is_weekend",
    "incidents_valid",
    "weather_valid",
]
MASKABLE_CONTEXT_FEATURES: list[str] = [
    "incident_within_150m",
    "nearby_incident_count",
    "inv_incident_dist",
    "weather_precip_mm",
    "weather_temp_c",
]
NUM_FEATURES: list[str] = CORE_FLOW_FEATURES + MASKABLE_CONTEXT_FEATURES
CAT_FEATURES: list[str] = ["entity_id"]


def load_nagpur_key_junctions() -> list[dict[str, Any]]:
    """Read key junctions from `config/cities/nagpur.json`, or use embedded fallback."""
    cfg_path = REPO_ROOT / "config" / "cities" / "nagpur.json"
    if cfg_path.exists():
        data = json.loads(cfg_path.read_text(encoding="utf-8"))
        key_junctions = [j for j in data.get("junctions", []) if j.get("key")]
        if key_junctions:
            return key_junctions
    return [dict(item) for item in FALLBACK_KEY_JUNCTIONS]


def generate_synthetic_replay_dataset(seed: int = 42, days: int = 21) -> pd.DataFrame:
    """Generate deterministic 15-minute synthetic corridor congestion for Nagpur junctions.

    Clearly labeled synthetic/replay telemetry with source-accurate timestamps and occasional
    stale flags on flow, weather, and incidents to exercise as-of masking end-to-end.
    """
    rng = np.random.default_rng(seed)
    junctions = load_nagpur_key_junctions()
    n_steps = days * 96
    timestamps = pd.date_range("2026-01-05T00:00:00Z", periods=n_steps, freq="15min")

    ist_times = timestamps.tz_convert(IST_TZ)
    ist_hours = (ist_times.hour + ist_times.minute / 60.0).to_numpy()
    dow = ist_times.dayofweek.to_numpy()
    is_weekend = (dow >= 5).astype(float)

    precip = np.zeros(n_steps, dtype=float)
    t = 0
    while t < n_steps:
        if rng.random() < 0.018:
            dur = int(rng.integers(3, 12))
            intensity = float(rng.uniform(1.5, 11.0))
            for k in range(dur):
                if t + k < n_steps:
                    envelope = math.sin(math.pi * (k + 0.5) / dur)
                    precip[t + k] = round(intensity * envelope, 2)
            t += dur + 4
        else:
            t += 1

    temp_c = 24.0 + 7.5 * np.sin(2.0 * math.pi * (ist_hours - 9.0) / 24.0) - 0.35 * precip
    temp_c = np.round(temp_c + rng.normal(0.0, 0.4, size=n_steps), 1)
    weather_stale_arr = rng.random(size=n_steps) < 0.015
    incidents_stale_arr = rng.random(size=n_steps) < 0.015

    rows: list[dict[str, Any]] = []
    for idx, j in enumerate(junctions):
        road_type = str(j.get("roadType", "major_intersection"))
        free_flow = {"highway_entry": 56.0, "landmark_junction": 42.0}.get(road_type, 46.0)
        base_level = 14.0 + 2.2 * (idx % 4)
        morning_amp = {"highway_entry": 34.0, "landmark_junction": 28.0}.get(road_type, 38.0)
        evening_amp = {"highway_entry": 40.0, "landmark_junction": 34.0}.get(road_type, 44.0)
        rain_sens = 1.9 if road_type == "major_intersection" else 1.3

        morning_peak = np.exp(-0.5 * ((ist_hours - 9.5) / 1.45) ** 2)
        evening_peak = np.exp(-0.5 * ((ist_hours - 18.5) / 1.65) ** 2)
        midday_plateau = 0.28 * np.exp(-0.5 * ((ist_hours - 14.0) / 2.2) ** 2)
        weekend_scale = 1.0 - 0.32 * is_weekend

        eq_profile = (
            base_level
            + weekend_scale
            * (morning_amp * morning_peak + evening_amp * evening_peak + 20.0 * midday_plateau)
            + rain_sens * np.sqrt(precip) * (1.0 + 1.4 * np.maximum(morning_peak, evening_peak))
        )

        inc_count = np.zeros(n_steps, dtype=int)
        inc_dist = np.full(n_steps, np.nan, dtype=float)
        inc_shock = np.zeros(n_steps, dtype=float)
        k = 8
        while k < n_steps - 4:
            if rng.random() < 0.008:
                severity = float(rng.uniform(16.0, 32.0))
                d_m = float(rng.uniform(18.0, 125.0))
                inc_count[k] = 1
                inc_dist[k] = round(d_m, 1)
                inc_shock[k] += severity
                inc_shock[k + 1] += 0.55 * severity
                inc_shock[k + 2] += 0.20 * severity
                k += 6
            else:
                k += 1

        cong = np.zeros(n_steps, dtype=float)
        cong[0] = np.clip(eq_profile[0] + rng.normal(0.0, 2.5), 0.0, 95.0)
        cong[1] = np.clip(0.55 * cong[0] + 0.45 * eq_profile[1] + rng.normal(0.0, 2.2), 0.0, 95.0)
        for step in range(2, n_steps):
            ar_term = 0.52 * (cong[step - 1] - eq_profile[step - 1]) - 0.14 * (
                cong[step - 2] - eq_profile[step - 2]
            )
            val = eq_profile[step] + ar_term + inc_shock[step] + rng.normal(0.0, 2.6)
            cong[step] = float(np.clip(val, 2.0, 96.0))

        raw_conf = (
            0.94 - 0.015 * precip - 0.04 * (inc_count > 0) + rng.normal(0.0, 0.02, size=n_steps)
        )
        confidence = np.clip(raw_conf, 0.42, 0.99)
        stale_flags = rng.random(size=n_steps) < 0.025
        speeds = np.clip(free_flow * (1.0 - cong / 100.0), 3.0, free_flow)

        for step in range(n_steps):
            obs_ts = timestamps[step]
            w_stale = bool(weather_stale_arr[step])
            i_stale = bool(incidents_stale_arr[step])
            rows.append(
                {
                    "sampled_at": obs_ts + pd.Timedelta(seconds=12),
                    "flow_observed_at": obs_ts,
                    "weather_observed_at": obs_ts - pd.Timedelta(minutes=30 if w_stale else 0),
                    "incident_observed_at": obs_ts - pd.Timedelta(minutes=30 if i_stale else 0),
                    "city_id": "nagpur",
                    "junction_id": j["id"],
                    "junction_name": j["name"],
                    "speed": round(float(speeds[step]), 2),
                    "free_flow_speed": free_flow,
                    "congestion_pct": round(float(cong[step]), 2),
                    "confidence": round(float(confidence[step]), 3),
                    "stale": bool(stale_flags[step]),
                    "incidents_stale": i_stale,
                    "incidents_age_sec": 1800 if i_stale else 0,
                    "weather_stale": w_stale,
                    "weather_age_sec": 1800 if w_stale else 0,
                    "weather_precip_mm": float(precip[step]),
                    "weather_temp_c": float(temp_c[step]),
                    "min_incident_dist_m": float(inc_dist[step]),
                    "nearby_incident_count": int(inc_count[step]),
                    "incident_within_150m": bool(inc_count[step] > 0),
                }
            )

    return pd.DataFrame(rows)


def _ensure_flow_timestamp(df: pd.DataFrame) -> pd.DataFrame:
    out = df.copy()
    if "flow_observed_at" in out.columns:
        out["flow_observed_at"] = pd.to_datetime(out["flow_observed_at"], utc=True)
    elif "timestamp" in out.columns:
        out["flow_observed_at"] = pd.to_datetime(out["timestamp"], utc=True)
    else:
        raise KeyError("Expected 'flow_observed_at' or 'timestamp' column in telemetry dataframe")
    if "sampled_at" in out.columns:
        out["sampled_at"] = pd.to_datetime(out["sampled_at"], utc=True)
    else:
        out["sampled_at"] = out["flow_observed_at"]
    if "city_id" not in out.columns:
        out["city_id"] = "nagpur"
    out["city_id"] = out["city_id"].astype(str)
    out["junction_id"] = out["junction_id"].astype(str)
    return out.dropna(subset=["flow_observed_at"])


def load_live_parquet(parquet_dir: Path) -> pd.DataFrame:
    """Load telemetry Parquet partitions, align to 15-min `flow_observed_at`, and dedupe keys."""
    root = Path(parquet_dir)
    if not root.exists():
        raise FileNotFoundError(f"Parquet directory does not exist: {root}")
    df = pd.read_parquet(root)
    if df.empty:
        raise ValueError(f"No telemetry rows found in Parquet directory: {root}")

    df = _ensure_flow_timestamp(df)
    df["flow_observed_at"] = df["flow_observed_at"].dt.floor("15min")
    df = df.sort_values(["city_id", "junction_id", "flow_observed_at", "sampled_at"])
    df = df.drop_duplicates(
        subset=["city_id", "junction_id", "flow_observed_at"], keep="last"
    ).reset_index(drop=True)
    return df


def build_feature_frame(raw_df: pd.DataFrame) -> pd.DataFrame:
    """Create strictly causal as-of features per `(city_id, junction_id)` with stale masking."""
    df = _ensure_flow_timestamp(raw_df)
    df["flow_observed_at"] = df["flow_observed_at"].dt.floor("15min")
    df = df.sort_values(["city_id", "junction_id", "flow_observed_at", "sampled_at"]).reset_index(
        drop=True
    )

    aligned_parts: list[pd.DataFrame] = []
    for (city_id, jid), group in df.groupby(["city_id", "junction_id"], sort=True):
        g = group.drop_duplicates(subset=["flow_observed_at"], keep="last").set_index(
            "flow_observed_at"
        )
        full_idx = pd.date_range(g.index.min(), g.index.max(), freq="15min", tz="UTC")
        g = g.reindex(full_idx)
        g.index.name = "flow_observed_at"
        g["city_id"] = str(city_id)
        g["junction_id"] = str(jid)
        g["entity_id"] = f"{city_id}::{jid}"
        if "junction_name" in g.columns:
            g["junction_name"] = g["junction_name"].ffill().bfill().fillna(str(jid))
        else:
            g["junction_name"] = str(jid)

        cong = g["congestion_pct"].astype(float)
        g["lag_1"] = cong.shift(1)
        g["lag_2"] = cong.shift(2)
        g["lag_4"] = cong.shift(4)
        g["lag_8"] = cong.shift(8)
        g["delta_1"] = cong - g["lag_1"]
        g["delta_2"] = cong - g["lag_2"]
        g["roll_mean_4"] = cong.rolling(4, min_periods=4).mean()
        g["roll_std_4"] = cong.rolling(4, min_periods=4).std(ddof=0)

        # Seasonal-Naive baseline lags aligned to exact same time-of-day 24h before target:
        # 15min target (t+15m) matches t - 23h45m (shift 95); 30min target matches shift(94).
        g["seasonal_lag_15m"] = cong.shift(95)
        g["seasonal_lag_30m"] = cong.shift(94)

        ff_speed = g["free_flow_speed"].astype(float).replace(0.0, np.nan)
        g["speed_ratio"] = (g["speed"].astype(float) / ff_speed).clip(0.0, 1.5).fillna(1.0)
        g["confidence"] = g["confidence"].astype(float).fillna(0.0)
        stale_bool = g["stale"].fillna(True).astype(bool)
        g["stale_flag"] = stale_bool.astype(float)

        # Strict as-of masking for incidents: disallow stale OR future incident_observed_at > t
        inc_stale_flag = (
            g["incidents_stale"].fillna(True).astype(bool)
            if "incidents_stale" in g.columns
            else pd.Series(False, index=g.index)
        )
        if "incident_observed_at" in g.columns:
            inc_obs = pd.to_datetime(g["incident_observed_at"], utc=True)
            incidents_ok = (~inc_stale_flag) & inc_obs.notna() & (inc_obs <= g.index)
        else:
            incidents_ok = ~inc_stale_flag

        min_dist = pd.to_numeric(g["min_incident_dist_m"], errors="coerce")
        raw_inv_dist = np.where(np.isfinite(min_dist), 1.0 / (min_dist + 25.0), 0.0)
        raw_inc_within = (
            g["incident_within_150m"].fillna(False).astype(float)
            if "incident_within_150m" in g.columns
            else pd.Series(0.0, index=g.index)
        )
        raw_inc_count = (
            pd.to_numeric(g["nearby_incident_count"], errors="coerce").fillna(0.0)
            if "nearby_incident_count" in g.columns
            else pd.Series(0.0, index=g.index)
        )
        g["incidents_valid"] = incidents_ok.astype(float)
        g["incident_within_150m"] = np.where(incidents_ok, raw_inc_within, np.nan)
        g["nearby_incident_count"] = np.where(incidents_ok, raw_inc_count, np.nan)
        g["inv_incident_dist"] = np.where(incidents_ok, raw_inv_dist, np.nan)

        # Strict as-of masking for weather: disallow stale OR future weather_observed_at > t
        w_stale_flag = (
            g["weather_stale"].fillna(True).astype(bool)
            if "weather_stale" in g.columns
            else pd.Series(False, index=g.index)
        )
        if "weather_observed_at" in g.columns:
            w_obs = pd.to_datetime(g["weather_observed_at"], utc=True)
            weather_ok = (~w_stale_flag) & w_obs.notna() & (w_obs <= g.index)
        else:
            weather_ok = ~w_stale_flag

        raw_precip = (
            pd.to_numeric(g["weather_precip_mm"], errors="coerce")
            if "weather_precip_mm" in g.columns
            else pd.Series(np.nan, index=g.index)
        )
        raw_temp = (
            pd.to_numeric(g["weather_temp_c"], errors="coerce")
            if "weather_temp_c" in g.columns
            else pd.Series(np.nan, index=g.index)
        )
        g["weather_valid"] = weather_ok.astype(float)
        g["weather_precip_mm"] = np.where(weather_ok, raw_precip, np.nan)
        g["weather_temp_c"] = np.where(weather_ok, raw_temp, np.nan)

        g["target_15m"] = cong.shift(-1)
        g["target_30m"] = cong.shift(-2)
        g["target_stale_15m"] = g["stale"].shift(-1)
        g["target_stale_30m"] = g["stale"].shift(-2)

        g = g.reset_index()
        g["target_ts_15m"] = g["flow_observed_at"] + pd.Timedelta(minutes=15)
        g["target_ts_30m"] = g["flow_observed_at"] + pd.Timedelta(minutes=30)

        local_ts = g["flow_observed_at"].dt.tz_convert(IST_TZ)
        tod_frac = (local_ts.dt.hour * 60 + local_ts.dt.minute) / (24.0 * 60.0)
        dow = local_ts.dt.dayofweek.astype(float)
        g["sin_tod"] = np.sin(2.0 * np.pi * tod_frac)
        g["cos_tod"] = np.cos(2.0 * np.pi * tod_frac)
        g["sin_dow"] = np.sin(2.0 * np.pi * dow / 7.0)
        g["cos_dow"] = np.cos(2.0 * np.pi * dow / 7.0)
        g["is_weekend"] = (dow >= 5.0).astype(float)

        aligned_parts.append(g)

    featured = pd.concat(aligned_parts, ignore_index=True)
    featured = (
        featured.dropna(subset=CORE_FLOW_FEATURES)
        .sort_values(["flow_observed_at", "city_id", "junction_id"])
        .reset_index(drop=True)
    )
    return featured


def filter_stale_targets(
    featured: pd.DataFrame,
    target_col: str,
    target_stale_col: str,
) -> tuple[pd.DataFrame, int]:
    """Exclude rows whose future target observation is stale or missing."""
    has_target = featured.dropna(subset=[target_col, target_stale_col]).copy()
    stale_mask = has_target[target_stale_col].astype(bool)
    excluded_count = int(stale_mask.sum())
    clean = has_target[~stale_mask].copy().reset_index(drop=True)
    return clean, excluded_count


def chronological_split(
    df: pd.DataFrame,
    target_col: str,
    target_ts_col: str,
    train_frac: float = 0.70,
    val_frac: float = 0.15,
) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame, dict[str, str]]:
    """Split chronologically with purge gaps so no label window crosses split boundaries."""
    valid = (
        df.dropna(subset=[target_col, target_ts_col])
        .sort_values(["flow_observed_at", "city_id", "junction_id"])
        .reset_index(drop=True)
    )
    unique_ts = np.sort(valid["flow_observed_at"].unique())
    n_ts = len(unique_ts)
    if n_ts < 12:
        raise ValueError(f"Need >= 12 distinct timestamps for chronological split, got {n_ts}")

    train_idx = max(1, int(n_ts * train_frac) - 1)
    val_idx = max(train_idx + 2, int(n_ts * (train_frac + val_frac)) - 1)
    if val_idx >= n_ts - 1:
        val_idx = n_ts - 2

    raw_train_cut = pd.Timestamp(unique_ts[train_idx])
    raw_val_cut = pd.Timestamp(unique_ts[val_idx])
    train_cutoff = (
        raw_train_cut.tz_localize("UTC") if raw_train_cut.tzinfo is None else raw_train_cut
    )
    val_cutoff = raw_val_cut.tz_localize("UTC") if raw_val_cut.tzinfo is None else raw_val_cut

    train_df = valid[
        (valid["flow_observed_at"] <= train_cutoff) & (valid[target_ts_col] <= train_cutoff)
    ].copy()
    val_df = valid[
        (valid["flow_observed_at"] > train_cutoff)
        & (valid["flow_observed_at"] <= val_cutoff)
        & (valid[target_ts_col] <= val_cutoff)
    ].copy()
    test_df = valid[valid["flow_observed_at"] > val_cutoff].copy()

    if train_df.empty or val_df.empty or test_df.empty:
        raise ValueError("One or more chronological splits are empty after target purge gap")
    if train_df[target_ts_col].max() >= val_df["flow_observed_at"].min():
        raise AssertionError("Leakage detected: train target window reaches val timestamps")
    if val_df[target_ts_col].max() >= test_df["flow_observed_at"].min():
        raise AssertionError("Leakage detected: val target window reaches test timestamps")

    boundaries = {
        "train_start": train_df["flow_observed_at"].min().isoformat(),
        "train_end": train_df["flow_observed_at"].max().isoformat(),
        "val_start": val_df["flow_observed_at"].min().isoformat(),
        "val_end": val_df["flow_observed_at"].max().isoformat(),
        "test_start": test_df["flow_observed_at"].min().isoformat(),
        "test_end": test_df["flow_observed_at"].max().isoformat(),
    }
    return train_df, val_df, test_df, boundaries


def _compute_metrics(y_true: np.ndarray, y_pred: np.ndarray) -> dict[str, float]:
    clipped = np.clip(y_pred, 0.0, 100.0)
    return {
        "mae": round(float(mean_absolute_error(y_true, clipped)), 4),
        "rmse": round(float(root_mean_squared_error(y_true, clipped)), 4),
        "r2": round(float(r2_score(y_true, clipped)), 4),
    }


def _paired_rmse_improvement_ci(
    timestamps: pd.Series,
    y_true: np.ndarray,
    pred_baseline: np.ndarray,
    pred_model: np.ndarray,
    *,
    n_boot: int = 1000,
    seed: int = 42,
) -> dict[str, float]:
    """Paired block-bootstrap 95% CI on `rmse(baseline) - rmse(model)` over test timestamps."""
    sq_base = (y_true - np.clip(pred_baseline, 0.0, 100.0)) ** 2
    sq_model = (y_true - np.clip(pred_model, 0.0, 100.0)) ** 2
    rmse_base = float(np.sqrt(np.mean(sq_base)))
    rmse_model = float(np.sqrt(np.mean(sq_model)))
    point = rmse_base - rmse_model
    pct = (point / max(1e-9, rmse_base)) * 100.0

    frame = pd.DataFrame({"ts": timestamps.to_numpy(), "sb": sq_base, "sm": sq_model})
    grouped = frame.groupby("ts", sort=True).agg(
        sb=("sb", "sum"), sm=("sm", "sum"), n=("sb", "count")
    )
    if len(grouped) < 2:
        return {
            "point_estimate": round(point, 4),
            "ci95_low": round(point, 4),
            "ci95_high": round(point, 4),
            "pct_improvement": round(pct, 2),
        }

    sb_arr = grouped["sb"].to_numpy(dtype=float)
    sm_arr = grouped["sm"].to_numpy(dtype=float)
    n_arr = grouped["n"].to_numpy(dtype=float)

    rng = np.random.default_rng(seed + 1000)
    idx = rng.integers(0, len(grouped), size=(n_boot, len(grouped)))
    denom = np.sum(n_arr[idx], axis=1)
    boot_base = np.sqrt(np.sum(sb_arr[idx], axis=1) / denom)
    boot_model = np.sqrt(np.sum(sm_arr[idx], axis=1) / denom)
    boot_diff = boot_base - boot_model
    ci_low, ci_high = np.percentile(boot_diff, [2.5, 97.5])
    return {
        "point_estimate": round(point, 4),
        "ci95_low": round(float(ci_low), 4),
        "ci95_high": round(float(ci_high), 4),
        "pct_improvement": round(pct, 2),
    }


def _evaluate_horizon(
    featured: pd.DataFrame,
    *,
    horizon_label: str,
    target_col: str,
    target_ts_col: str,
    target_stale_col: str,
    seasonal_col: str,
    seed: int,
) -> dict[str, Any]:
    clean_df, excluded_stale_targets = filter_stale_targets(
        featured, target_col, target_stale_col
    )
    train_df, val_df, test_df, boundaries = chronological_split(clean_df, target_col, target_ts_col)
    feature_cols = NUM_FEATURES + CAT_FEATURES

    X_train, y_train = train_df[feature_cols], train_df[target_col].to_numpy(dtype=float)
    X_val, y_val = val_df[feature_cols], val_df[target_col].to_numpy(dtype=float)
    X_test, y_test = test_df[feature_cols], test_df[target_col].to_numpy(dtype=float)

    # 1. Persistence Baseline: y_hat(t + h) = congestion_pct(t)
    pred_persistence = np.clip(X_test["congestion_pct"].to_numpy(dtype=float), 0.0, 100.0)

    # 2. Seasonal-Naive Baseline: same time-of-day previous day (with persistence fallback if <24h)
    raw_seasonal = test_df[seasonal_col]
    seasonal_fallbacks = int(raw_seasonal.isna().sum())
    pred_seasonal = np.clip(
        raw_seasonal.fillna(test_df["congestion_pct"]).to_numpy(dtype=float),
        0.0,
        100.0,
    )

    # 3. Ridge Regression (train-only median imputer + scaler; alpha selected on val RMSE)
    best_ridge: Pipeline | None = None
    best_ridge_alpha = 1.0
    best_ridge_val_rmse = math.inf
    for alpha in (0.1, 1.0, 10.0, 100.0):
        ridge_pipe = Pipeline(
            steps=[
                (
                    "prep",
                    ColumnTransformer(
                        transformers=[
                            (
                                "num",
                                Pipeline(
                                    steps=[
                                        ("imp", SimpleImputer(strategy="median")),
                                        ("sc", StandardScaler()),
                                    ]
                                ),
                                NUM_FEATURES,
                            ),
                            (
                                "cat",
                                OneHotEncoder(sparse_output=False, handle_unknown="ignore"),
                                CAT_FEATURES,
                            ),
                        ]
                    ),
                ),
                ("model", Ridge(alpha=alpha)),
            ]
        )
        ridge_pipe.fit(X_train, y_train)
        val_pred = np.clip(ridge_pipe.predict(X_val), 0.0, 100.0)
        val_rmse = float(root_mean_squared_error(y_val, val_pred))
        if val_rmse < best_ridge_val_rmse:
            best_ridge_val_rmse = val_rmse
            best_ridge = ridge_pipe
            best_ridge_alpha = alpha

    assert best_ridge is not None
    pred_ridge = np.clip(best_ridge.predict(X_test), 0.0, 100.0)

    # 4. HistGradientBoostingRegressor (native NaN handling; max_depth selected on val RMSE)
    cat_col_idx = len(NUM_FEATURES)
    best_hgb: Pipeline | None = None
    best_hgb_depth = 6
    best_hgb_val_rmse = math.inf
    for depth in (4, 6, 8):
        hgb_pipe = Pipeline(
            steps=[
                (
                    "prep",
                    ColumnTransformer(
                        transformers=[
                            ("num", "passthrough", NUM_FEATURES),
                            (
                                "cat",
                                OrdinalEncoder(
                                    handle_unknown="use_encoded_value",
                                    unknown_value=-1,
                                    encoded_missing_value=-1,
                                ),
                                CAT_FEATURES,
                            ),
                        ]
                    ),
                ),
                (
                    "model",
                    HistGradientBoostingRegressor(
                        max_iter=180,
                        learning_rate=0.06,
                        max_depth=depth,
                        min_samples_leaf=20,
                        categorical_features=[cat_col_idx],
                        random_state=seed,
                    ),
                ),
            ]
        )
        hgb_pipe.fit(X_train, y_train)
        val_pred = np.clip(hgb_pipe.predict(X_val), 0.0, 100.0)
        val_rmse = float(root_mean_squared_error(y_val, val_pred))
        if val_rmse < best_hgb_val_rmse:
            best_hgb_val_rmse = val_rmse
            best_hgb = hgb_pipe
            best_hgb_depth = depth

    assert best_hgb is not None
    pred_hgb = np.clip(best_hgb.predict(X_test), 0.0, 100.0)

    test_ts = test_df["flow_observed_at"]
    models_summary = {
        "persistence": {
            **_compute_metrics(y_test, pred_persistence),
            "selected_params": {},
        },
        "seasonal_naive": {
            **_compute_metrics(y_test, pred_seasonal),
            "fallback_to_persistence_rows": seasonal_fallbacks,
            "rmse_improvement_vs_persistence": _paired_rmse_improvement_ci(
                test_ts, y_test, pred_persistence, pred_seasonal, seed=seed
            ),
            "selected_params": {"lag_column": seasonal_col},
        },
        "ridge": {
            **_compute_metrics(y_test, pred_ridge),
            "rmse_improvement_vs_persistence": _paired_rmse_improvement_ci(
                test_ts, y_test, pred_persistence, pred_ridge, seed=seed
            ),
            "selected_params": {"alpha": best_ridge_alpha},
        },
        "hist_gradient_boosting": {
            **_compute_metrics(y_test, pred_hgb),
            "rmse_improvement_vs_persistence": _paired_rmse_improvement_ci(
                test_ts, y_test, pred_persistence, pred_hgb, seed=seed
            ),
            "selected_params": {"max_depth": best_hgb_depth},
        },
    }

    eval_frame = test_df[["city_id", "junction_id", "junction_name"]].copy()
    eval_frame["y_true"] = y_test
    eval_frame["pred_persistence"] = pred_persistence
    eval_frame["pred_seasonal_naive"] = pred_seasonal
    eval_frame["pred_ridge"] = pred_ridge
    eval_frame["pred_hist_gradient_boosting"] = pred_hgb

    per_junction: list[dict[str, Any]] = []
    for (cid, jid), grp in eval_frame.groupby(["city_id", "junction_id"], sort=True):
        yt = grp["y_true"].to_numpy(dtype=float)
        per_junction.append(
            {
                "city_id": str(cid),
                "junction_id": str(jid),
                "junction_name": str(grp["junction_name"].iloc[0]),
                "n_samples": int(len(grp)),
                "persistence_mae": round(
                    float(mean_absolute_error(yt, grp["pred_persistence"])), 4
                ),
                "seasonal_naive_mae": round(
                    float(mean_absolute_error(yt, grp["pred_seasonal_naive"])), 4
                ),
                "ridge_mae": round(float(mean_absolute_error(yt, grp["pred_ridge"])), 4),
                "hist_gradient_boosting_mae": round(
                    float(mean_absolute_error(yt, grp["pred_hist_gradient_boosting"])), 4
                ),
                "hist_gradient_boosting_rmse": round(
                    float(root_mean_squared_error(yt, grp["pred_hist_gradient_boosting"])), 4
                ),
            }
        )

    return {
        "horizon": horizon_label,
        "excluded_stale_targets": excluded_stale_targets,
        "split_counts": {
            "train": int(len(train_df)),
            "val": int(len(val_df)),
            "test": int(len(test_df)),
        },
        "split_boundaries": boundaries,
        "models": models_summary,
        "per_junction": per_junction,
    }


def run_benchmark(
    *,
    parquet_dir: Path | None = None,
    seed: int = 42,
    days: int = 21,
) -> dict[str, Any]:
    """Run 15-min and 30-min as-of aligned benchmarks on Parquet or synthetic replay data."""
    if parquet_dir is not None:
        raw_df = load_live_parquet(parquet_dir)
        dataset_type = "live_logged_parquet"
        is_live_data = True
        provenance_note = (
            f"Evaluated on live-logged telemetry Parquet directory: {Path(parquet_dir)}"
        )
    else:
        raw_df = generate_synthetic_replay_dataset(seed=seed, days=days)
        dataset_type = "synthetic_replay_benchmark"
        is_live_data = False
        provenance_note = (
            "REPRODUCIBLE SYNTHETIC/REPLAY BENCHMARK DATASET ONLY — NOT live-logged Nagpur "
            "TomTom telemetry. Evaluates modeling pipeline & as-of chronological splits."
        )

    featured = build_feature_frame(raw_df)
    h15 = _evaluate_horizon(
        featured,
        horizon_label="15min",
        target_col="target_15m",
        target_ts_col="target_ts_15m",
        target_stale_col="target_stale_15m",
        seasonal_col="seasonal_lag_15m",
        seed=seed,
    )
    h30 = _evaluate_horizon(
        featured,
        horizon_label="30min",
        target_col="target_30m",
        target_ts_col="target_ts_30m",
        target_stale_col="target_stale_30m",
        seasonal_col="seasonal_lag_30m",
        seed=seed,
    )

    n_entities = int(featured.groupby(["city_id", "junction_id"]).ngroups)
    return {
        "benchmark": "short_term_congestion_forecasting",
        "dataset_type": dataset_type,
        "is_live_data": is_live_data,
        "provenance_note": provenance_note,
        "seed": seed if not is_live_data else None,
        "days": days if not is_live_data else None,
        "aligned_timestamp_col": "flow_observed_at",
        "as_of_context_masking": True,
        "entity_key": ["city_id", "junction_id"],
        "total_raw_rows": int(len(raw_df)),
        "total_featured_rows": int(len(featured)),
        "n_cities": int(featured["city_id"].nunique()),
        "n_junctions": n_entities,
        "excluded_stale_targets": {
            "15min": h15["excluded_stale_targets"],
            "30min": h30["excluded_stale_targets"],
        },
        "features": NUM_FEATURES + CAT_FEATURES,
        "horizons": {
            "15min": h15,
            "30min": h30,
        },
    }


def render_markdown_report(results: dict[str, Any]) -> str:
    """Format benchmark JSON results as a concise Markdown report."""
    badge = (
        "LIVE LOGGED PARQUET DATA"
        if results["is_live_data"]
        else "SYNTHETIC / REPLAY BENCHMARK DATASET (NOT LIVE NAGPUR TRAFFIC DATA)"
    )
    excl = results["excluded_stale_targets"]
    lines = [
        "# Short-Term Congestion Forecasting Benchmark",
        "",
        f"> **Dataset Provenance:** `{results['dataset_type']}` — **{badge}**  ",
        f"> {results['provenance_note']}",
        "",
        f"- **Cities:** {results['n_cities']} | **Monitored Junctions `(city_id, junction_id)`:** "
        f"{results['n_junctions']} | **Raw rows:** {results['total_raw_rows']} | "
        f"**Featured rows:** {results['total_featured_rows']}",
        f"- **As-Of Timestamp Alignment:** `flow_observed_at` | "
        f"**Stale targets excluded:** 15min=`{excl['15min']}`, 30min=`{excl['30min']}`",
        "",
    ]

    for h_key in ("15min", "30min"):
        h = results["horizons"][h_key]
        b = h["split_boundaries"]
        c = h["split_counts"]
        lines.extend(
            [
                f"## Horizon: {h_key} (excluded stale targets: {h['excluded_stale_targets']})",
                "",
                f"- **Splits (strict chronological, purge-gapped):** "
                f"train={c['train']} (`{b['train_start']}` -> `{b['train_end']}`), "
                f"val={c['val']} (`{b['val_start']}` -> `{b['val_end']}`), "
                f"test={c['test']} (`{b['test_start']}` -> `{b['test_end']}`)",
                "",
                "| Model | MAE | RMSE | R² | ΔRMSE vs Persistence [95% CI] | Params |",
                "| --- | ---: | ---: | ---: | --- | --- |",
            ]
        )
        for model_name in ("persistence", "seasonal_naive", "ridge", "hist_gradient_boosting"):
            m = h["models"][model_name]
            ci = m.get("rmse_improvement_vs_persistence")
            ci_str = (
                f"+{ci['point_estimate']:.3f} [{ci['ci95_low']:.3f}, {ci['ci95_high']:.3f}] "
                f"({ci['pct_improvement']:+.1f}%)"
                if ci
                else "baseline (0.000)"
            )
            lines.append(
                f"| `{model_name}` | {m['mae']:.4f} | {m['rmse']:.4f} | {m['r2']:.4f} | "
                f"{ci_str} | `{json.dumps(m['selected_params'])}` |"
            )
        lines.append("")

    h15_junctions = results["horizons"]["15min"]["per_junction"]
    lines.extend(
        [
            "## Per-Junction Test Error Breakdown (15-min Horizon)",
            "",
            "| City | Junction ID | Name | Samples | Persist MAE | Seasonal MAE "
            "| Ridge MAE | HistGB MAE | HistGB RMSE |",
            "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )
    for row in h15_junctions:
        lines.append(
            f"| {row['city_id']} | {row['junction_id']} | {row['junction_name']} | "
            f"{row['n_samples']} | {row['persistence_mae']:.4f} | {row['seasonal_naive_mae']:.4f} "
            f"| {row['ridge_mae']:.4f} | {row['hist_gradient_boosting_mae']:.4f} "
            f"| {row['hist_gradient_boosting_rmse']:.4f} |"
        )
    lines.append("")
    return "\n".join(lines)


def verify_results(results: dict[str, Any]) -> None:
    """Assert deterministic quality invariants and as-of evaluation across both horizons."""
    if results["dataset_type"] not in {"synthetic_replay_benchmark", "live_logged_parquet"}:
        raise AssertionError(f"Unexpected dataset_type: {results['dataset_type']}")
    if results.get("aligned_timestamp_col") != "flow_observed_at":
        raise AssertionError("Forecast horizon must align to flow_observed_at")
    if not results.get("as_of_context_masking"):
        raise AssertionError("As-of context masking must be enabled")
    if results.get("entity_key") != ["city_id", "junction_id"]:
        raise AssertionError("Entity key must be composite [city_id, junction_id]")

    for h_key in ("15min", "30min"):
        h = results["horizons"][h_key]
        if h.get("excluded_stale_targets", -1) < 0:
            raise AssertionError(f"[{h_key}] Missing excluded_stale_targets")
        models = h["models"]
        for name in ("persistence", "seasonal_naive", "ridge", "hist_gradient_boosting"):
            if name not in models:
                raise AssertionError(f"Missing model {name} in horizon {h_key}")
            for metric in ("mae", "rmse", "r2"):
                if not math.isfinite(models[name][metric]):
                    raise AssertionError(f"Non-finite {metric} for {name} in {h_key}")
            if name != "persistence":
                ci = models[name].get("rmse_improvement_vs_persistence")
                if not ci or ci["ci95_low"] > ci["point_estimate"] + 1e-9:
                    raise AssertionError(f"Invalid paired bootstrap CI for {name} in {h_key}")

        p_rmse = models["persistence"]["rmse"]
        if models["ridge"]["rmse"] >= p_rmse:
            raise AssertionError(
                f"[{h_key}] Expected Ridge RMSE ({models['ridge']['rmse']}) "
                f"< Persistence RMSE ({p_rmse})"
            )
        if models["hist_gradient_boosting"]["rmse"] >= p_rmse:
            raise AssertionError(
                f"[{h_key}] Expected HistGB RMSE ({models['hist_gradient_boosting']['rmse']}) "
                f"< Persistence RMSE ({p_rmse})"
            )
        if not h["per_junction"] or "city_id" not in h["per_junction"][0]:
            raise AssertionError(f"[{h_key}] Per-junction breakdown must include city_id")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Evaluate 15m/30m congestion forecasting models")
    parser.add_argument("--parquet-dir", type=Path, default=None, help="Live Parquet root dir")
    parser.add_argument("--seed", type=int, default=42, help="Synthetic replay seed")
    parser.add_argument("--days", type=int, default=21, help="Synthetic replay horizon in days")
    parser.add_argument("--write", action="store_true", help="Write JSON and Markdown reports")
    parser.add_argument("--verify", action="store_true", help="Verify invariants for CI")
    args = parser.parse_args(argv)

    results = run_benchmark(parquet_dir=args.parquet_dir, seed=args.seed, days=args.days)

    if args.verify:
        verify_results(results)

    if args.write:
        BENCHMARKS_DIR.mkdir(parents=True, exist_ok=True)
        RESULTS_JSON_PATH.write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")
        RESULTS_MD_PATH.write_text(render_markdown_report(results), encoding="utf-8")

    excl = results["excluded_stale_targets"]
    print(
        f"Forecast benchmark [{results['dataset_type']} | is_live_data={results['is_live_data']}] "
        f"cities={results['n_cities']} entities={results['n_junctions']} "
        f"excluded_stale=(15m:{excl['15min']}, 30m:{excl['30min']})"
    )
    for h_key in ("15min", "30min"):
        m = results["horizons"][h_key]["models"]
        p_m = m["persistence"]
        s_m = m["seasonal_naive"]
        r_m = m["ridge"]
        h_m = m["hist_gradient_boosting"]
        print(
            f"  {h_key}: persist(RMSE={p_m['rmse']:.3f}) | "
            f"seasonal(RMSE={s_m['rmse']:.3f}) | "
            f"ridge(RMSE={r_m['rmse']:.3f}, R2={r_m['r2']:.3f}) | "
            f"hist_gb(RMSE={h_m['rmse']:.3f}, R2={h_m['r2']:.3f})"
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
