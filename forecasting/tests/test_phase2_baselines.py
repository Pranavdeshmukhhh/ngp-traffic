"""Phase 2 unit tests: baselines, spatial isolation, gradient sanity, and harness smoke test."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import torch

from forecasting.dataset import SYNTHETIC_DATA_SOURCE, load_forecasting_dataset, set_global_seed
from forecasting.models.baselines import (
    NaivePersistenceBaseline,
    TemporalGRUBaseline,
    XGBoostMultiHorizonBaseline,
)
from forecasting.train_bench import (
    compute_regression_metrics,
    predict_torch_model,
    run_benchmark,
    save_torch_checkpoint,
)


def test_naive_persistence_matches_last_observed_value() -> None:
    ds = load_forecasting_dataset(parquet_dir=None, synthetic_days=4, seed=11)
    model = NaivePersistenceBaseline(horizon=ds.horizon)
    preds = model.predict(ds.test.X, ds.scaler)

    assert preds.shape == ds.test.Y.shape
    expected_last = np.clip(
        ds.scaler.inverse_transform_congestion(ds.test.X[:, -1, :, 0]), 0.0, 100.0
    )
    for h in range(ds.horizon):
        assert np.allclose(preds[:, h, :], expected_last, atol=1e-5)


def test_xgboost_fit_save_load_and_spatial_isolation(tmp_path: Path) -> None:
    ds = load_forecasting_dataset(parquet_dir=None, synthetic_days=4, seed=13)
    xgb = XGBoostMultiHorizonBaseline(horizon=ds.horizon, n_estimators=15, seed=13).fit(
        ds.train.X, ds.train.Y, ds.val.X, ds.val.Y
    )
    preds = xgb.predict(ds.test.X)
    assert preds.shape == ds.test.Y.shape
    assert np.all(np.isfinite(preds))
    assert float(preds.min()) >= 0.0 and float(preds.max()) <= 100.0

    # Pickle-free zip save/load round-trip
    ckpt = xgb.save(tmp_path / "xgb.zip")
    loaded = XGBoostMultiHorizonBaseline.load(ckpt, n_jobs=1)
    preds_loaded = loaded.predict(ds.test.X)
    assert np.allclose(preds, preds_loaded, atol=1e-5)

    # Spatial isolation: perturbing nodes 1..15 MUST NOT alter node 0's predictions
    x_mut = ds.test.X[:8].copy()
    x_mut[:, :, 1:, :] += 50.0
    p_orig = loaded.predict(ds.test.X[:8])
    p_mut = loaded.predict(x_mut)
    assert np.array_equal(p_orig[:, :, 0], p_mut[:, :, 0])


def test_temporal_gru_forward_backward_isolation_and_checkpoint(tmp_path: Path) -> None:
    set_global_seed(7)
    ds = load_forecasting_dataset(parquet_dir=None, synthetic_days=4, seed=7)
    gru = TemporalGRUBaseline(
        num_nodes=ds.graph.num_nodes,
        in_features=len(ds.feature_names),
        horizon=ds.horizon,
        hidden_dim=32,
        num_layers=2,
    )

    xb = torch.from_numpy(ds.train.X[:8])
    yb = torch.from_numpy(ds.scaler.transform_congestion(ds.train.Y[:8]))
    out = gru(xb)
    assert out.shape == (8, ds.horizon, ds.graph.num_nodes)
    assert torch.isfinite(out).all()

    loss = torch.nn.functional.l1_loss(out, yb)
    loss.backward()
    for name, param in gru.named_parameters():
        assert param.grad is not None, f"Missing gradient on {name}"
        assert torch.isfinite(param.grad).all(), f"Non-finite gradient on {name}"
        assert float(param.grad.abs().sum()) > 0.0, f"Zero gradient on {name}"

    # Spatial isolation: perturbing nodes 1..15 MUST NOT alter node 0's output
    gru.eval()
    x_mut = ds.test.X[:8].copy()
    x_mut[:, :, 1:, :] += 50.0
    p_orig = predict_torch_model(gru, ds.test.X[:8], ds.scaler)
    p_mut = predict_torch_model(gru, x_mut, ds.scaler)
    assert np.array_equal(p_orig[:, :, 0], p_mut[:, :, 0])

    # Safe weights_only checkpoint round-trip
    ckpt = save_torch_checkpoint(gru, ds.scaler, ds.graph.node_ids, tmp_path / "gru.pt")
    loaded_blob = torch.load(ckpt, map_location="cpu", weights_only=True)
    gru2 = TemporalGRUBaseline(**loaded_blob["config"])
    gru2.load_state_dict(loaded_blob["state_dict"])
    p_reloaded = predict_torch_model(gru2, ds.test.X[:8], ds.scaler)
    assert np.allclose(p_orig, p_reloaded, atol=1e-6)


def test_metrics_mape_zero_guard_and_harness_smoke(tmp_path: Path) -> None:
    y_true = np.array([0.0, 20.0, 40.0], dtype=np.float32)
    y_pred = np.array([1.0, 22.0, 36.0], dtype=np.float32)
    m = compute_regression_metrics(y_true, y_pred, mape_floor=1.0)
    assert np.isfinite(m["mape"])
    assert np.isclose(m["mae"], (1.0 + 2.0 + 4.0) / 3.0, atol=1e-4)

    out_json = tmp_path / "bench.json"
    res = run_benchmark(
        models=("persistence", "xgboost", "temporal_gru"),
        parquet_dir=None,
        synthetic_days=4,
        seed=42,
        epochs=2,
        xgb_n_estimators=12,
        latency_runs=5,
        results_dir=tmp_path,
        out_json=out_json,
    )
    assert out_json.exists()
    parsed = json.loads(out_json.read_text(encoding="utf-8"))
    assert parsed["dataset"]["is_live_data"] is False
    assert parsed["dataset"]["data_source"] == SYNTHETIC_DATA_SOURCE
    assert set(parsed["models"].keys()) == {"persistence", "xgboost", "temporal_gru"}
    for key in ("persistence", "xgboost", "temporal_gru"):
        info = parsed["models"][key]
        assert set(info["metrics"]["by_horizon"].keys()) == {"5m", "10m", "15m"}
        for h_key in ("5m", "10m", "15m"):
            assert set(info["metrics"]["by_horizon"][h_key].keys()) == {"mae", "rmse", "mape"}
        assert info["latency_ms"]["p50_ms"] >= 0.0
        assert info["latency_ms"]["p95_ms"] >= info["latency_ms"]["p50_ms"]
        if key != "persistence":
            assert info["checkpoint_mb"] > 0.0
    assert res["models"]["persistence"]["checkpoint_mb"] == 0.0
