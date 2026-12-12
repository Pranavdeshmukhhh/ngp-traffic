"""Phase 1 unit tests: Nagpur graph invariants, Parquet alignment, and zero-leakage splits."""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq
import pytest

from forecasting.dataset import (
    FEATURE_NAMES,
    FREQ_MIN,
    HORIZON_STEPS,
    LIVE_DATA_SOURCE,
    LOOKBACK_STEPS,
    PURGE_STEPS,
    SYNTHETIC_DATA_SOURCE,
    AlignedPanel,
    build_panel_from_dataframe,
    create_chronological_splits,
    generate_synthetic_nagpur_telemetry,
    load_forecasting_dataset,
)
from forecasting.graph import REPO_ROOT, build_nagpur_graph, symmetric_normalize


def _load_telemetry_schema() -> pa.Schema:
    logger_path = REPO_ROOT / "analytics-py" / "src" / "telemetry_logger.py"
    spec = importlib.util.spec_from_file_location("_ngp_telemetry_logger", logger_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod.TELEMETRY_SCHEMA


def test_nagpur_graph_structure_and_connectivity() -> None:
    g = build_nagpur_graph(k=3)
    assert g.num_nodes == 16
    assert g.node_ids == tuple(sorted(g.node_ids))
    assert "J005" in g.node_index  # Hingna T-Point (outer highway node)
    assert g.connected_components() == 1
    assert len(g.edges) == 31

    w = g.weighted_adj
    assert w.shape == (16, 16)
    assert np.allclose(w, w.T, atol=1e-6)
    assert np.allclose(np.diag(w), 0.0)
    assert np.all(w >= 0.0) and np.all(w <= 1.0)

    degrees = (w > 0.0).sum(axis=1)
    assert int(degrees.min()) >= 3
    j005_idx = g.node_index["J005"]
    assert float(w[j005_idx].max()) > 0.05  # non-vanishing Gaussian edge weight

    p = g.neighbor_transition_matrix()
    assert np.allclose(np.diag(p), 0.0)
    assert np.allclose(p.sum(axis=1), 1.0, atol=1e-6)


def test_adjacency_normalization_and_identity_ablation() -> None:
    g = build_nagpur_graph(k=3)
    a_hat = g.get_adjacency("road")
    a_eye = g.get_adjacency("identity")

    assert a_hat.shape == (16, 16)
    assert np.allclose(a_hat, a_hat.T, atol=1e-6)
    assert np.all(a_hat >= 0.0)
    assert np.all(np.diag(a_hat) > 0.0)

    # Spectral radius of D^{-1/2}(W+I)D^{-1/2} must equal 1.0, all eigenvalues in [-1, 1]
    eigvals = np.linalg.eigvalsh(a_hat.astype(np.float64))
    assert eigvals.min() >= -1.0 - 1e-5
    assert np.isclose(eigvals.max(), 1.0, atol=1e-5)

    # Top eigenvector must be proportional to D^{1/2} * 1
    deg_sqrt = np.sqrt((g.weighted_adj.astype(np.float64) + np.eye(16)).sum(axis=1))
    assert np.allclose(a_hat.astype(np.float64) @ deg_sqrt, deg_sqrt, atol=1e-5)

    # Identity ablation mode must have zero cross-node coupling
    assert np.array_equal(a_eye, np.eye(16, dtype=np.float32))
    assert np.allclose(np.linalg.eigvalsh(a_eye), 1.0)

    # Normalization must guard isolated zero-degree node without NaN/Inf
    zero_adj = np.zeros((4, 4), dtype=np.float32)
    assert np.all(np.isfinite(symmetric_normalize(zero_adj, add_self_loops=False)))

    with pytest.raises(ValueError, match="Unsupported adjacency mode"):
        g.get_adjacency("invalid")  # type: ignore[arg-type]


def test_parquet_roundtrip_and_tensor_shapes(tmp_path: Path) -> None:
    g = build_nagpur_graph(k=3)
    schema = _load_telemetry_schema()
    syn_df = generate_synthetic_nagpur_telemetry(g, days=4, seed=17)

    # Write exact Hive-partitioned Parquet matching analytics-py/src/telemetry_logger.py
    part_dir = tmp_path / "city=nagpur" / "date=2026-01-05"
    part_dir.mkdir(parents=True)
    table = pa.Table.from_pandas(syn_df, schema=schema, preserve_index=False)
    pq.write_table(table, part_dir / "part-test.parquet", compression="snappy")

    ds = load_forecasting_dataset(
        parquet_dir=tmp_path,
        graph=g,
        allow_synthetic_fallback=False,
        min_live_steps=200,
    )
    assert ds.is_live_data is True
    assert ds.data_source == LIVE_DATA_SOURCE

    for split in (ds.train, ds.val, ds.test):
        assert len(split) > 0
        assert split.X.ndim == 4
        assert split.X.shape[1:] == (LOOKBACK_STEPS, 16, len(FEATURE_NAMES))
        assert split.Y.shape == (len(split), HORIZON_STEPS, 16)
        assert split.X.dtype == np.float32
        assert split.Y.dtype == np.float32
        assert np.all(np.isfinite(split.X))
        assert np.all(np.isfinite(split.Y))
        assert float(split.Y.min()) >= 0.0 and float(split.Y.max()) <= 100.0

    # Missing Parquet must trigger labeled synthetic fallback or fail if disabled
    empty_dir = tmp_path / "does_not_exist"
    with pytest.raises(FileNotFoundError):
        load_forecasting_dataset(parquet_dir=empty_dir, graph=g, allow_synthetic_fallback=False)

    fb = load_forecasting_dataset(
        parquet_dir=empty_dir, graph=g, allow_synthetic_fallback=True, synthetic_days=4, seed=42
    )
    assert fb.is_live_data is False
    assert fb.data_source == SYNTHETIC_DATA_SOURCE


def test_zero_temporal_overlap_and_purge_gap() -> None:
    ds = load_forecasting_dataset(parquet_dir=None, synthetic_days=6, seed=42)
    min_gap = pd.Timedelta(minutes=PURGE_STEPS * FREQ_MIN)

    assert ds.train.target_end_ts.max() < ds.val.input_start_ts.min()
    assert (ds.val.input_start_ts.min() - ds.train.target_end_ts.max()) >= min_gap
    assert ds.val.target_end_ts.max() < ds.test.input_start_ts.min()
    assert (ds.test.input_start_ts.min() - ds.val.target_end_ts.max()) >= min_gap

    def _all_touched_timestamps(split) -> set[pd.Timestamp]:
        touched: set[pd.Timestamp] = set()
        for start, end in zip(split.input_start_ts, split.target_end_ts, strict=True):
            touched.update(pd.date_range(start, end, freq=f"{FREQ_MIN}min", tz="UTC"))
        return touched

    tr_ts = _all_touched_timestamps(ds.train)
    va_ts = _all_touched_timestamps(ds.val)
    te_ts = _all_touched_timestamps(ds.test)
    assert tr_ts.isdisjoint(va_ts)
    assert va_ts.isdisjoint(te_ts)
    assert tr_ts.isdisjoint(te_ts)


def test_scaler_fit_strictly_on_train_only() -> None:
    g = build_nagpur_graph(k=3)
    raw = generate_synthetic_nagpur_telemetry(g, days=5, seed=99)
    panel = build_panel_from_dataframe(
        raw, g, is_live_data=False, data_source=SYNTHETIC_DATA_SOURCE, provenance_note="test"
    )
    ds_base = create_chronological_splits(panel, g)

    # Perturb every feature after the 70% training boundary by +1000
    train_end = int(len(panel.timestamps) * 0.70)
    mut_features = panel.features.copy()
    mut_features[train_end:, :, :3] += 1000.0
    mut_panel = AlignedPanel(
        timestamps=panel.timestamps,
        features=mut_features,
        target_raw=panel.target_raw,
        target_valid=panel.target_valid,
        node_ids=panel.node_ids,
        is_live_data=panel.is_live_data,
        data_source=panel.data_source,
        provenance_note=panel.provenance_note,
    )
    ds_mut = create_chronological_splits(mut_panel, g)

    assert np.array_equal(ds_base.scaler.mean, ds_mut.scaler.mean)
    assert np.array_equal(ds_base.scaler.std, ds_mut.scaler.std)
    assert np.array_equal(ds_base.train.X, ds_mut.train.X)


def test_no_bfill_and_causal_as_of_masking() -> None:
    g = build_nagpur_graph(k=3)
    raw = generate_synthetic_nagpur_telemetry(g, days=3, seed=7)
    t0 = raw["flow_observed_at"].min()

    # Drop first 2 steps for J001 -> must stay NaN (proving zero bfill)
    j001_idx = g.node_index["J001"]
    drop_head = (raw["junction_id"] == "J001") & (
        raw["flow_observed_at"] < t0 + pd.Timedelta(minutes=10)
    )
    # Drop 1 interior step at t0 + 25min -> input ffills from t0+20m, but target_valid must be False
    t_gap = t0 + pd.Timedelta(minutes=25)
    drop_gap = (raw["junction_id"] == "J001") & (raw["flow_observed_at"] == t_gap)
    # Inject adversarial future weather/incident timestamps at t0 + 60min
    t_adv = t0 + pd.Timedelta(minutes=60)
    mut = raw[~(drop_head | drop_gap)].copy()
    adv_mask = mut["flow_observed_at"] == t_adv
    mut.loc[adv_mask, "weather_observed_at"] = t_adv + pd.Timedelta(minutes=10)
    mut.loc[adv_mask, "weather_precip_mm"] = 88.0
    mut.loc[adv_mask, "weather_stale"] = False
    mut.loc[adv_mask, "incident_observed_at"] = t_adv + pd.Timedelta(minutes=10)
    mut.loc[adv_mask, "incident_within_150m"] = True
    mut.loc[adv_mask, "incidents_stale"] = False

    panel = build_panel_from_dataframe(
        mut, g, is_live_data=False, data_source=SYNTHETIC_DATA_SOURCE, provenance_note="test"
    )
    # Zero bfill at leading missing timestamps
    assert np.isnan(panel.features[0, j001_idx, 0])
    assert np.isnan(panel.features[1, j001_idx, 0])
    assert np.isfinite(panel.features[2, j001_idx, 0])

    # Interior 1-step gap causally ffilled for input only, target_valid strictly False
    gap_pos = panel.timestamps.get_loc(t_gap)
    assert np.isfinite(panel.features[gap_pos, j001_idx, 0])
    assert panel.features[gap_pos, j001_idx, 0] == panel.features[gap_pos - 1, j001_idx, 0]
    assert bool(panel.target_valid[gap_pos, j001_idx]) is False

    # Adversarial future weather/incident observations masked to 0.0
    adv_pos = panel.timestamps.get_loc(t_adv)
    assert np.all(panel.features[adv_pos, :, 2] == 0.0)
    assert np.all(panel.features[adv_pos, :, 3] == 0.0)


def test_synthetic_fallback_deterministic_and_peak_split() -> None:
    ds1 = load_forecasting_dataset(parquet_dir=None, synthetic_days=10, seed=42)
    ds2 = load_forecasting_dataset(parquet_dir=None, synthetic_days=10, seed=42)

    assert np.array_equal(ds1.train.X, ds2.train.X)
    assert np.array_equal(ds1.test.Y, ds2.test.Y)
    assert int(ds1.test.is_peak.sum()) > 0
    assert int((~ds1.test.is_peak).sum()) > 0
