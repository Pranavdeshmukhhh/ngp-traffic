"""Parquet telemetry loader, 5-min alignment, synthetic fallback, and zero-leakage splits."""

from __future__ import annotations

import math
import random
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd

from forecasting.graph import NagpurRoadGraph, build_nagpur_graph

REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_PARQUET_DIR = REPO_ROOT / "analytics-py" / "data" / "parquet"
IST_TZ = ZoneInfo("Asia/Kolkata")

FREQ_MIN = 5
LOOKBACK_STEPS = 12  # 60 minutes history
HORIZON_STEPS = 3  # +5, +10, +15 minutes ahead
HORIZON_MINUTES = (5, 10, 15)
PURGE_STEPS = 3  # 15-minute purge gap equal to max forecast horizon

LIVE_DATA_SOURCE = "live_logged_parquet"
SYNTHETIC_DATA_SOURCE = "synthetic_nagpur_graph_telemetry"

FEATURE_NAMES: tuple[str, ...] = (
    "congestion_pct",
    "speed_ratio",
    "weather_precip_mm",
    "incident_within_150m",
    "sin_tod",
    "cos_tod",
    "sin_dow",
    "cos_dow",
    "is_weekend",
)
TARGET_FEATURE_INDEX = 0
CONTINUOUS_FEATURE_INDICES: tuple[int, ...] = (0, 1, 2)


def set_global_seed(seed: int = 42) -> None:
    """Fix Python, NumPy, and PyTorch CPU random seeds for reproducibility."""
    random.seed(seed)
    np.random.seed(seed)
    try:
        import torch

        torch.manual_seed(seed)
    except ImportError:
        pass


def is_peak_timestamp_ist(dt_utc: datetime) -> bool:
    """Single-timestamp check for Nagpur weekday peak hours in IST (08:30-11:30, 17:30-21:00)."""
    dt = dt_utc.replace(tzinfo=UTC) if dt_utc.tzinfo is None else dt_utc
    ist = dt.astimezone(IST_TZ)
    if ist.weekday() >= 5:
        return False
    hour_float = ist.hour + ist.minute / 60.0
    return (8.5 <= hour_float < 11.5) or (17.5 <= hour_float < 21.0)


def is_peak_hour_ist(timestamps: pd.DatetimeIndex) -> np.ndarray:
    """Boolean mask for Nagpur weekday peak hours in IST (08:30-11:30, 17:30-21:00)."""
    ts = pd.DatetimeIndex(timestamps)
    if ts.tz is None:
        ts = ts.tz_localize("UTC")
    ist = ts.tz_convert(IST_TZ)
    hour_float = ist.hour + ist.minute / 60.0
    is_weekday = ist.dayofweek < 5
    morning = (hour_float >= 8.5) & (hour_float < 11.5)
    evening = (hour_float >= 17.5) & (hour_float < 21.0)
    return np.asarray(is_weekday & (morning | evening), dtype=bool)


@dataclass(frozen=True)
class FeatureScaler:
    """Train-only StandardScaler for continuous node feature channels."""

    mean: np.ndarray  # (len(feature_indices),) float64
    std: np.ndarray  # (len(feature_indices),) float64
    feature_indices: tuple[int, ...] = CONTINUOUS_FEATURE_INDICES

    @classmethod
    def fit(
        cls,
        train_features: np.ndarray,
        feature_indices: tuple[int, ...] = CONTINUOUS_FEATURE_INDICES,
    ) -> FeatureScaler:
        """Fit per-channel mean/std strictly on the training segment `(T_train, N, F)`."""
        arr = np.asarray(train_features, dtype=np.float64)
        if arr.ndim != 3:
            raise ValueError(f"Expected 3D (T, N, F) train features, got shape {arr.shape}")
        sub = arr[:, :, list(feature_indices)]
        means = np.nanmean(sub, axis=(0, 1))
        stds = np.nanstd(sub, axis=(0, 1))
        means = np.where(np.isfinite(means), means, 0.0)
        stds = np.where(np.isfinite(stds) & (stds >= 1e-6), stds, 1.0)
        return cls(mean=means, std=stds, feature_indices=tuple(feature_indices))

    def transform(self, features: np.ndarray) -> np.ndarray:
        """Standardize continuous channels only, preserving cyclical/binary features."""
        out = np.asarray(features, dtype=np.float32).copy()
        idx = list(self.feature_indices)
        out[..., idx] = (
            out[..., idx] - self.mean.astype(np.float32)
        ) / self.std.astype(np.float32)
        return out

    def transform_congestion(self, y: np.ndarray) -> np.ndarray:
        """Scale raw congestion percentage `[0, 100]` using train-fitted statistics."""
        return (
            (np.asarray(y, dtype=np.float32) - float(self.mean[0])) / float(self.std[0])
        ).astype(np.float32)

    def inverse_transform_congestion(self, z: np.ndarray) -> np.ndarray:
        """Invert standardized congestion back to percentage points `[0, 100]`."""
        return (
            np.asarray(z, dtype=np.float32) * float(self.std[0]) + float(self.mean[0])
        ).astype(np.float32)

    def to_dict(self) -> dict[str, Any]:
        return {
            "mean": [float(v) for v in self.mean],
            "std": [float(v) for v in self.std],
            "feature_indices": list(self.feature_indices),
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> FeatureScaler:
        return cls(
            mean=np.asarray(data["mean"], dtype=np.float64),
            std=np.asarray(data["std"], dtype=np.float64),
            feature_indices=tuple(int(i) for i in data["feature_indices"]),
        )


@dataclass(frozen=True)
class AlignedPanel:
    """5-minute UTC-aligned multi-node panel tensor ready for chronological splitting."""

    timestamps: pd.DatetimeIndex  # (T,) UTC
    features: np.ndarray  # (T, N, F) float32 (raw unscaled, NaN where unfillable)
    target_raw: np.ndarray  # (T, N) float32 (raw observed congestion_pct)
    target_valid: np.ndarray  # (T, N) bool (finite & non-stale raw observation)
    node_ids: tuple[str, ...]
    is_live_data: bool
    data_source: str
    provenance_note: str


@dataclass(frozen=True)
class WindowSplit:
    """Sliding-window tensors and exact UTC window bounds for one split."""

    X: np.ndarray  # (B, L, N, F) float32 (continuous channels train-scaled)
    Y: np.ndarray  # (B, H, N) float32 (raw congestion_pct in [0, 100])
    input_start_ts: pd.DatetimeIndex  # (B,) timestamp of X[:, 0]
    anchor_ts: pd.DatetimeIndex  # (B,) timestamp of X[:, -1]
    target_end_ts: pd.DatetimeIndex  # (B,) timestamp of Y[:, -1] (+15m)
    is_peak: np.ndarray  # (B,) bool evaluated at anchor_ts in IST
    dropped_windows: int

    def __len__(self) -> int:
        return int(self.X.shape[0])


@dataclass(frozen=True)
class ForecastingDataset:
    """Complete leak-free train/val/test dataset with graph, scaler, and provenance."""

    graph: NagpurRoadGraph
    scaler: FeatureScaler
    train: WindowSplit
    val: WindowSplit
    test: WindowSplit
    is_live_data: bool
    data_source: str
    provenance_note: str
    lookback: int
    horizon: int
    purge_steps: int
    feature_names: tuple[str, ...] = FEATURE_NAMES

    def summary(self) -> dict[str, Any]:
        return {
            "data_source": self.data_source,
            "is_live_data": self.is_live_data,
            "provenance_note": self.provenance_note,
            "num_nodes": self.graph.num_nodes,
            "num_features": len(self.feature_names),
            "lookback_steps": self.lookback,
            "horizon_steps": self.horizon,
            "purge_steps": self.purge_steps,
            "purge_minutes": self.purge_steps * FREQ_MIN,
            "splits": {
                name: {
                    "samples": len(split),
                    "dropped_windows": split.dropped_windows,
                    "peak_samples": int(split.is_peak.sum()),
                    "offpeak_samples": int((~split.is_peak).sum()),
                    "input_start": split.input_start_ts[0].isoformat(),
                    "anchor_start": split.anchor_ts[0].isoformat(),
                    "anchor_end": split.anchor_ts[-1].isoformat(),
                    "target_end": split.target_end_ts[-1].isoformat(),
                }
                for name, split in (("train", self.train), ("val", self.val), ("test", self.test))
            },
        }


def generate_synthetic_nagpur_telemetry(
    graph: NagpurRoadGraph,
    *,
    days: int = 21,
    seed: int = 42,
    start_utc: str = "2026-01-04T00:00:00Z",
) -> pd.DataFrame:
    """Generate deterministic 5-min Nagpur synthetic telemetry conforming to `TELEMETRY_SCHEMA`.

    Clearly labeled synthetic fallback ONLY (not real TomTom telemetry). Models IST commuter
    peaks, rain, localized incidents, and moderate peak-hour spatial spillover along Nagpur's
    road graph `W` plus realistic noise so temporal and tree baselines remain competitive.
    """
    if days < 3:
        raise ValueError(f"Need >= 3 days for synthetic train/val/test splits, got {days}")

    rng = np.random.default_rng(seed)
    n_nodes = graph.num_nodes
    n_steps = days * (24 * 60 // FREQ_MIN)
    timestamps = pd.date_range(start_utc, periods=n_steps, freq=f"{FREQ_MIN}min", tz="UTC")

    ist = timestamps.tz_convert(IST_TZ)
    ist_hours = (ist.hour + ist.minute / 60.0).to_numpy(dtype=np.float64)
    dow = ist.dayofweek.to_numpy(dtype=np.int64)
    is_weekend = (dow >= 5).astype(np.float64)

    # City-wide intermittent rainfall episodes and smooth diurnal temperature
    precip = np.zeros(n_steps, dtype=np.float64)
    t = 0
    while t < n_steps:
        if rng.random() < 0.008:
            dur = int(rng.integers(6, 24))
            intensity = float(rng.uniform(1.5, 10.0))
            for k in range(dur):
                if t + k < n_steps:
                    precip[t + k] = round(intensity * math.sin(math.pi * (k + 0.5) / dur), 2)
            t += dur + 12
        else:
            t += 1

    temp_c = 24.0 + 7.5 * np.sin(2.0 * math.pi * (ist_hours - 9.0) / 24.0) - 0.35 * precip
    temp_c = np.round(temp_c + rng.normal(0.0, 0.35, size=n_steps), 1)
    weather_stale = rng.random(size=n_steps) < 0.015
    incidents_stale = rng.random(size=n_steps) < 0.015
    # Snapshot-level transient feed staleness (~1.2%) + rare per-node hiccup (~0.05%)
    feed_stale = (rng.random(size=(n_steps, 1)) < 0.012) | (
        rng.random(size=(n_steps, n_nodes)) < 0.0005
    )

    morning_peak = np.exp(-0.5 * ((ist_hours - 9.5) / 1.4) ** 2)
    evening_peak = np.exp(-0.5 * ((ist_hours - 18.5) / 1.6) ** 2)
    midday_bump = 0.25 * np.exp(-0.5 * ((ist_hours - 13.8) / 2.0) ** 2)
    weekend_scale = 1.0 - 0.32 * is_weekend
    peak_gate = (1.0 - 0.55 * is_weekend) * np.maximum(morning_peak, evening_peak)

    # Equilibrium diurnal profiles per junction
    free_flow = np.empty(n_nodes, dtype=np.float64)
    eq_profile = np.empty((n_steps, n_nodes), dtype=np.float64)
    for idx, node in enumerate(graph.nodes):
        rtype = str(node.get("roadType", "major_intersection"))
        free_flow[idx] = {"highway_entry": 56.0, "landmark_junction": 42.0}.get(rtype, 46.0)
        base_lvl = 13.0 + 2.0 * (idx % 4)
        m_amp = {"highway_entry": 33.0, "landmark_junction": 28.0}.get(rtype, 37.0)
        e_amp = {"highway_entry": 39.0, "landmark_junction": 33.0}.get(rtype, 43.0)
        rain_sens = 1.8 if rtype == "major_intersection" else 1.2
        eq_profile[:, idx] = (
            base_lvl
            + weekend_scale * (m_amp * morning_peak + e_amp * evening_peak + 18.0 * midday_bump)
            + rain_sens * np.sqrt(precip) * (1.0 + 1.2 * np.maximum(morning_peak, evening_peak))
        )

    # Localized incident shocks (propagate to neighbors via graph spillover below)
    inc_count = np.zeros((n_steps, n_nodes), dtype=np.int64)
    inc_dist = np.full((n_steps, n_nodes), np.nan, dtype=np.float64)
    inc_shock = np.zeros((n_steps, n_nodes), dtype=np.float64)
    for idx in range(n_nodes):
        k = 12
        while k < n_steps - 8:
            if rng.random() < 0.0028:
                sev = float(rng.uniform(12.0, 24.0))
                d_m = float(rng.uniform(20.0, 125.0))
                inc_count[k : k + 3, idx] = 1
                inc_dist[k : k + 3, idx] = round(d_m, 1)
                inc_shock[k, idx] += sev
                inc_shock[k + 1, idx] += 0.65 * sev
                inc_shock[k + 2, idx] += 0.35 * sev
                inc_shock[k + 3, idx] += 0.15 * sev
                k += 18
            else:
                k += 1

    # Spatio-temporal AR(2) + moderate peak-hour neighbor spillover + realistic noise
    p_nbr = graph.neighbor_transition_matrix()  # row-normalized off-diagonal W
    cong = np.zeros((n_steps, n_nodes), dtype=np.float64)
    resid = np.zeros((n_steps, n_nodes), dtype=np.float64)

    cong[0] = np.clip(eq_profile[0] + rng.normal(0.0, 2.2, size=n_nodes), 2.0, 96.0)
    resid[0] = cong[0] - eq_profile[0]
    cong[1] = np.clip(
        eq_profile[1] + 0.68 * resid[0] + rng.normal(0.0, 2.2, size=n_nodes), 2.0, 96.0
    )
    resid[1] = cong[1] - eq_profile[1]

    city_noise = rng.normal(0.0, 0.55, size=n_steps)
    node_noise = rng.normal(0.0, 2.15, size=(n_steps, n_nodes))
    for step in range(2, n_steps):
        g = peak_gate[step]
        # Moderate spillover: negligible off-peak (0.02), meaningful at peak (~0.20 + 0.08)
        spill_1 = (0.02 + 0.18 * g) * (p_nbr @ resid[step - 1])
        spill_2 = (0.08 * g) * (p_nbr @ np.maximum(0.0, resid[step - 2]))
        ar_local = 0.68 * resid[step - 1] - 0.10 * resid[step - 2]
        val = (
            eq_profile[step]
            + ar_local
            + spill_1
            + spill_2
            + inc_shock[step]
            + city_noise[step]
            + node_noise[step]
        )
        cong[step] = np.clip(val, 2.0, 96.0)
        resid[step] = cong[step] - eq_profile[step]

    speeds = np.clip(free_flow[None, :] * (1.0 - cong / 100.0), 3.0, free_flow[None, :])
    confidence = np.clip(
        0.94
        - 0.014 * precip[:, None]
        - 0.04 * (inc_count > 0)
        + rng.normal(0.0, 0.02, size=(n_steps, n_nodes)),
        0.42,
        0.99,
    )

    # Flatten (n_steps, n_nodes) into exact TELEMETRY_SCHEMA columns
    flow_ts = timestamps.repeat(n_nodes)
    sampled_ts = flow_ts + pd.Timedelta(seconds=12)
    w_stale_flat = np.repeat(weather_stale, n_nodes)
    i_stale_flat = np.repeat(incidents_stale, n_nodes)
    w_obs_ts = flow_ts - pd.to_timedelta(np.where(w_stale_flat, 30, 0), unit="m")
    i_obs_ts = flow_ts - pd.to_timedelta(np.where(i_stale_flat, 30, 0), unit="m")

    j_ids = np.tile([str(n["id"]) for n in graph.nodes], n_steps)
    j_names = np.tile([str(n["name"]) for n in graph.nodes], n_steps)
    lats = np.tile([float(n["lat"]) for n in graph.nodes], n_steps)
    lngs = np.tile([float(n["lng"]) for n in graph.nodes], n_steps)
    rtypes = np.tile([str(n.get("roadType", "unknown")) for n in graph.nodes], n_steps)
    ff_flat = np.tile(free_flow, n_steps)
    precip_flat = np.repeat(precip, n_nodes)
    temp_flat = np.repeat(temp_c, n_nodes)
    conf_flat = np.round(confidence.ravel(), 3)
    inc_cnt_flat = inc_count.ravel()
    feed_stale_flat = feed_stale.ravel()

    return pd.DataFrame(
        {
            "sampled_at": pd.to_datetime(sampled_ts, utc=True),
            "flow_observed_at": pd.to_datetime(flow_ts, utc=True),
            "weather_observed_at": pd.to_datetime(w_obs_ts, utc=True),
            "incident_observed_at": pd.to_datetime(i_obs_ts, utc=True),
            "city_id": "nagpur",
            "junction_id": j_ids,
            "junction_name": j_names,
            "lat": lats,
            "lng": lngs,
            "road_type": rtypes,
            "speed": np.round(speeds.ravel(), 2),
            "free_flow_speed": ff_flat,
            "congestion_pct": np.round(cong.ravel(), 2),
            "confidence": conf_flat,
            "low_confidence": conf_flat < 0.5,
            "stale": feed_stale_flat,
            "age_sec": np.where(feed_stale_flat, 900, 12).astype(np.int64),
            "road_closure": False,
            "feed_health_status": np.where(feed_stale_flat, "stale", "healthy"),
            "incidents_stale": i_stale_flat,
            "incidents_age_sec": np.where(i_stale_flat, 1800, 0).astype(np.int64),
            "incidents_status": np.where(i_stale_flat, "stale", "healthy"),
            "weather_stale": w_stale_flat,
            "weather_age_sec": np.where(w_stale_flat, 1800, 0).astype(np.int64),
            "weather_temp_c": temp_flat,
            "weather_precip_mm": precip_flat,
            "weather_code": np.where(precip_flat > 0.0, 61, 0).astype(np.int64),
            "weather_condition": np.where(precip_flat > 0.0, "rain", "clear"),
            "min_incident_dist_m": inc_dist.ravel(),
            "nearby_incident_count": inc_cnt_flat,
            "incident_within_150m": inc_cnt_flat > 0,
        }
    )


def build_panel_from_dataframe(
    raw_df: pd.DataFrame,
    graph: NagpurRoadGraph,
    *,
    city_id: str = "nagpur",
    ffill_limit: int = 2,
    is_live_data: bool,
    data_source: str,
    provenance_note: str,
) -> AlignedPanel:
    """Align raw `TELEMETRY_SCHEMA` records to a 5-min UTC `(T, N, F)` panel with zero `bfill`.

    - Deduplicates `(junction_id, 5min)` keeping the latest `sampled_at`.
    - Applies strictly causal as-of masking for weather and incidents (`observed_at <= bucket_ts`
      and not stale).
    - Bounded causal `ffill(limit=ffill_limit)` fills short input gaps only; raw targets keep
      `target_valid=False` whenever missing or stale so evaluation never scores imputed targets.
    """
    if raw_df.empty:
        raise ValueError("Cannot align empty telemetry DataFrame")

    df = raw_df.copy()
    if "city_id" in df.columns:
        df = df[df["city_id"].astype(str) == city_id]
    elif "city" in df.columns:
        df = df[df["city"].astype(str) == city_id]

    df["junction_id"] = df["junction_id"].astype(str)
    df = df[df["junction_id"].isin(graph.node_ids)]
    if df.empty:
        raise ValueError(f"No telemetry rows match city={city_id!r} and Nagpur key junctions")

    if "flow_observed_at" not in df.columns:
        raise KeyError("Expected 'flow_observed_at' column matching TELEMETRY_SCHEMA")
    df["flow_observed_at"] = pd.to_datetime(df["flow_observed_at"], utc=True)
    if "sampled_at" in df.columns:
        df["sampled_at"] = pd.to_datetime(df["sampled_at"], utc=True)
    else:
        df["sampled_at"] = df["flow_observed_at"]
    df = df.dropna(subset=["flow_observed_at"])

    df["bucket_ts"] = df["flow_observed_at"].dt.floor(f"{FREQ_MIN}min")
    df = df.sort_values(["junction_id", "bucket_ts", "sampled_at"])
    df = df.drop_duplicates(subset=["junction_id", "bucket_ts"], keep="last")

    t_min = df["bucket_ts"].min()
    t_max = df["bucket_ts"].max()
    full_idx = pd.date_range(t_min, t_max, freq=f"{FREQ_MIN}min", tz="UTC")
    n_steps = len(full_idx)
    n_nodes = graph.num_nodes
    n_feat = len(FEATURE_NAMES)

    # Shared IST cyclical calendar features
    ist = full_idx.tz_convert(IST_TZ)
    tod_frac = (ist.hour * 60 + ist.minute) / (24.0 * 60.0)
    dow = ist.dayofweek.to_numpy(dtype=np.float64)
    sin_tod = np.sin(2.0 * np.pi * tod_frac).to_numpy(dtype=np.float32)
    cos_tod = np.cos(2.0 * np.pi * tod_frac).to_numpy(dtype=np.float32)
    sin_dow = np.sin(2.0 * np.pi * dow / 7.0).astype(np.float32)
    cos_dow = np.cos(2.0 * np.pi * dow / 7.0).astype(np.float32)
    is_wknd = (dow >= 5.0).astype(np.float32)

    features = np.full((n_steps, n_nodes, n_feat), np.nan, dtype=np.float32)
    target_raw = np.full((n_steps, n_nodes), np.nan, dtype=np.float32)
    target_valid = np.zeros((n_steps, n_nodes), dtype=bool)

    grouped = {str(k): grp for k, grp in df.groupby("junction_id", sort=False)}
    for n_idx, jid in enumerate(graph.node_ids):
        features[:, n_idx, 4] = sin_tod
        features[:, n_idx, 5] = cos_tod
        features[:, n_idx, 6] = sin_dow
        features[:, n_idx, 7] = cos_dow
        features[:, n_idx, 8] = is_wknd

        grp = grouped.get(jid)
        if grp is None:
            continue
        g = grp.set_index("bucket_ts").reindex(full_idx)

        cong_raw = pd.to_numeric(g["congestion_pct"], errors="coerce")
        if "stale" in g.columns:
            stale_series = g["stale"].astype("boolean").fillna(True).astype(bool)
        else:
            stale_series = cong_raw.isna()

        cong_np = cong_raw.to_numpy(dtype=np.float64)
        stale_np = stale_series.to_numpy(dtype=bool)
        target_raw[:, n_idx] = cong_np.astype(np.float32)
        target_valid[:, n_idx] = np.isfinite(cong_np) & (~stale_np)

        # Strictly causal bounded forward-fill on input flow channels (zero bfill)
        cong_in = cong_raw.ffill(limit=ffill_limit)
        speed = pd.to_numeric(g["speed"], errors="coerce") if "speed" in g.columns else None
        ff = (
            pd.to_numeric(g["free_flow_speed"], errors="coerce").replace(0.0, np.nan)
            if "free_flow_speed" in g.columns
            else None
        )
        if speed is not None and ff is not None:
            speed_ratio = (speed / ff).clip(0.0, 1.5).ffill(limit=ffill_limit)
        else:
            speed_ratio = (1.0 - cong_in / 100.0).clip(0.0, 1.5)

        flow_obs = pd.to_datetime(g["flow_observed_at"], utc=True)

        # Strict as-of masking for weather (disallow stale or future observation timestamps)
        if "weather_stale" in g.columns:
            w_stale = g["weather_stale"].astype("boolean").fillna(True).astype(bool)
        else:
            w_stale = pd.Series(False, index=full_idx)
        if "weather_observed_at" in g.columns:
            w_obs = pd.to_datetime(g["weather_observed_at"], utc=True)
            weather_ok = (~w_stale) & w_obs.notna() & flow_obs.notna() & (w_obs <= flow_obs)
        else:
            weather_ok = (~w_stale) & flow_obs.notna()
        raw_precip = (
            pd.to_numeric(g["weather_precip_mm"], errors="coerce").fillna(0.0)
            if "weather_precip_mm" in g.columns
            else pd.Series(0.0, index=full_idx)
        )
        precip_masked = np.where(weather_ok.to_numpy(), raw_precip.to_numpy(dtype=np.float64), 0.0)

        # Strict as-of masking for incidents (disallow stale or future observation timestamps)
        if "incidents_stale" in g.columns:
            i_stale = g["incidents_stale"].astype("boolean").fillna(True).astype(bool)
        else:
            i_stale = pd.Series(False, index=full_idx)
        if "incident_observed_at" in g.columns:
            i_obs = pd.to_datetime(g["incident_observed_at"], utc=True)
            inc_ok = (~i_stale) & i_obs.notna() & flow_obs.notna() & (i_obs <= flow_obs)
        else:
            inc_ok = (~i_stale) & flow_obs.notna()
        raw_inc = (
            g["incident_within_150m"].astype("boolean").fillna(False).astype(float)
            if "incident_within_150m" in g.columns
            else pd.Series(0.0, index=full_idx)
        )
        inc_masked = np.where(inc_ok.to_numpy(), raw_inc.to_numpy(dtype=np.float64), 0.0)

        features[:, n_idx, 0] = cong_in.to_numpy(dtype=np.float32)
        features[:, n_idx, 1] = speed_ratio.to_numpy(dtype=np.float32)
        features[:, n_idx, 2] = precip_masked.astype(np.float32)
        features[:, n_idx, 3] = inc_masked.astype(np.float32)

    return AlignedPanel(
        timestamps=full_idx,
        features=features,
        target_raw=target_raw,
        target_valid=target_valid,
        node_ids=graph.node_ids,
        is_live_data=is_live_data,
        data_source=data_source,
        provenance_note=provenance_note,
    )


def _build_windows_for_segment(
    timestamps: pd.DatetimeIndex,
    scaled_features: np.ndarray,
    target_raw: np.ndarray,
    target_valid: np.ndarray,
    *,
    lookback: int,
    horizon: int,
) -> WindowSplit:
    seg_len = len(timestamps)
    min_needed = lookback + horizon
    if seg_len < min_needed:
        raise ValueError(f"Segment length {seg_len} < required lookback+horizon ({min_needed})")

    x_list: list[np.ndarray] = []
    y_list: list[np.ndarray] = []
    in_starts: list[pd.Timestamp] = []
    anchors: list[pd.Timestamp] = []
    tgt_ends: list[pd.Timestamp] = []
    dropped = 0

    for anchor in range(lookback - 1, seg_len - horizon):
        x_win = scaled_features[anchor - lookback + 1 : anchor + 1]
        y_win = target_raw[anchor + 1 : anchor + horizon + 1]
        y_ok = target_valid[anchor + 1 : anchor + horizon + 1]
        if not (np.all(np.isfinite(x_win)) and np.all(y_ok) and np.all(np.isfinite(y_win))):
            dropped += 1
            continue
        x_list.append(x_win)
        y_list.append(y_win)
        in_starts.append(timestamps[anchor - lookback + 1])
        anchors.append(timestamps[anchor])
        tgt_ends.append(timestamps[anchor + horizon])

    if not x_list:
        raise ValueError("No valid sliding windows remained after NaN/stale filtering")

    anchor_idx = pd.DatetimeIndex(anchors)
    return WindowSplit(
        X=np.stack(x_list, axis=0).astype(np.float32),
        Y=np.stack(y_list, axis=0).astype(np.float32),
        input_start_ts=pd.DatetimeIndex(in_starts),
        anchor_ts=anchor_idx,
        target_end_ts=pd.DatetimeIndex(tgt_ends),
        is_peak=is_peak_hour_ist(anchor_idx),
        dropped_windows=dropped,
    )


def create_chronological_splits(
    panel: AlignedPanel,
    graph: NagpurRoadGraph,
    *,
    lookback: int = LOOKBACK_STEPS,
    horizon: int = HORIZON_STEPS,
    purge_steps: int = PURGE_STEPS,
    train_frac: float = 0.70,
    val_frac: float = 0.15,
) -> ForecastingDataset:
    """Split `(T, N, F)` panel 70/15/15 with purge gaps, train-only scaler, and zero overlap.

    Slicing the raw timeline BEFORE window construction with `purge_steps` excluded between
    segments guarantees that neither target horizons NOR lookback input windows cross a split
    boundary.
    """
    if purge_steps < horizon:
        raise ValueError(f"purge_steps ({purge_steps}) must be >= horizon ({horizon})")
    if not (0.0 < train_frac < 1.0 and 0.0 < val_frac < 1.0 and train_frac + val_frac < 1.0):
        raise ValueError(f"Invalid split fractions: train={train_frac}, val={val_frac}")

    n_steps = len(panel.timestamps)
    train_end = int(n_steps * train_frac)
    val_start = train_end + purge_steps
    val_end = val_start + int(n_steps * val_frac)
    test_start = val_end + purge_steps

    min_seg = lookback + horizon
    if train_end < min_seg or (val_end - val_start) < min_seg or (n_steps - test_start) < min_seg:
        raise ValueError(
            f"Insufficient timesteps ({n_steps}) for 70/15/15 split with "
            f"lookback={lookback}, horizon={horizon}, purge={purge_steps}"
        )

    # Fit scaler STRICTLY on training segment raw features only
    scaler = FeatureScaler.fit(panel.features[:train_end])

    train_split = _build_windows_for_segment(
        panel.timestamps[:train_end],
        scaler.transform(panel.features[:train_end]),
        panel.target_raw[:train_end],
        panel.target_valid[:train_end],
        lookback=lookback,
        horizon=horizon,
    )
    val_split = _build_windows_for_segment(
        panel.timestamps[val_start:val_end],
        scaler.transform(panel.features[val_start:val_end]),
        panel.target_raw[val_start:val_end],
        panel.target_valid[val_start:val_end],
        lookback=lookback,
        horizon=horizon,
    )
    test_split = _build_windows_for_segment(
        panel.timestamps[test_start:],
        scaler.transform(panel.features[test_start:]),
        panel.target_raw[test_start:],
        panel.target_valid[test_start:],
        lookback=lookback,
        horizon=horizon,
    )

    min_gap = pd.Timedelta(minutes=purge_steps * FREQ_MIN)
    if (val_split.input_start_ts[0] - train_split.target_end_ts[-1]) < min_gap:
        raise AssertionError("Temporal leakage: train target window violates purge gap before val")
    if (test_split.input_start_ts[0] - val_split.target_end_ts[-1]) < min_gap:
        raise AssertionError("Temporal leakage: val target window violates purge gap before test")

    return ForecastingDataset(
        graph=graph,
        scaler=scaler,
        train=train_split,
        val=val_split,
        test=test_split,
        is_live_data=panel.is_live_data,
        data_source=panel.data_source,
        provenance_note=panel.provenance_note,
        lookback=lookback,
        horizon=horizon,
        purge_steps=purge_steps,
    )


def _has_parquet_files(parquet_dir: Path) -> bool:
    return parquet_dir.exists() and any(parquet_dir.rglob("*.parquet"))


def _display_path(path: Path) -> str:
    try:
        return path.resolve().relative_to(REPO_ROOT).as_posix()
    except ValueError:
        return path.as_posix()


def load_forecasting_dataset(
    *,
    parquet_dir: Path | str | None = DEFAULT_PARQUET_DIR,
    graph: NagpurRoadGraph | None = None,
    allow_synthetic_fallback: bool = True,
    synthetic_days: int = 21,
    seed: int = 42,
    lookback: int = LOOKBACK_STEPS,
    horizon: int = HORIZON_STEPS,
    purge_steps: int = PURGE_STEPS,
    min_live_steps: int = 288,
) -> ForecastingDataset:
    """Load live Nagpur Parquet telemetry, or fall back transparently to synthetic telemetry."""
    road_graph = graph if graph is not None else build_nagpur_graph()

    live_reason = "no parquet_dir provided"
    if parquet_dir is not None:
        p_dir = Path(parquet_dir)
        disp = _display_path(p_dir)
        if _has_parquet_files(p_dir):
            raw_live = pd.read_parquet(p_dir)
            panel = build_panel_from_dataframe(
                raw_live,
                road_graph,
                is_live_data=True,
                data_source=LIVE_DATA_SOURCE,
                provenance_note=f"Evaluated on live-logged Parquet telemetry from {disp}",
            )
            if len(panel.timestamps) >= min_live_steps:
                return create_chronological_splits(
                    panel,
                    road_graph,
                    lookback=lookback,
                    horizon=horizon,
                    purge_steps=purge_steps,
                )
            live_reason = (
                f"Parquet at {disp} has only {len(panel.timestamps)} 5-min steps "
                f"(< min_live_steps={min_live_steps})"
            )
        else:
            live_reason = f"no .parquet files found under {disp}"

    if not allow_synthetic_fallback:
        raise FileNotFoundError(
            f"Live Parquet telemetry unavailable ({live_reason}) and synthetic fallback disabled."
        )

    raw_syn = generate_synthetic_nagpur_telemetry(road_graph, days=synthetic_days, seed=seed)
    panel = build_panel_from_dataframe(
        raw_syn,
        road_graph,
        is_live_data=False,
        data_source=SYNTHETIC_DATA_SOURCE,
        provenance_note=(
            f"DETERMINISTIC SYNTHETIC TELEMETRY FALLBACK ({live_reason}) — NOT live Nagpur "
            f"TomTom logs. {synthetic_days}d @ 5-min resolution, seed={seed}, Nagpur 16-node graph."
        ),
    )
    return create_chronological_splits(
        panel,
        road_graph,
        lookback=lookback,
        horizon=horizon,
        purge_steps=purge_steps,
    )
