"""Phase 3 unit tests: STGNN forward/backward, spatial coupling vs identity, and ablation."""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import torch

from forecasting.ablation import paired_block_bootstrap_mae_diff, run_ablation
from forecasting.dataset import load_forecasting_dataset, set_global_seed
from forecasting.models.stgnn import NagpurSTGNN
from forecasting.train_bench import (
    calibrate_mondrian_conformal,
    evaluate_mondrian_conformal,
    predict_torch_model,
    run_benchmark,
    save_torch_checkpoint,
)


def test_stgnn_forward_backward_parity_and_spatial_coupling(tmp_path: Path) -> None:
    set_global_seed(42)
    ds = load_forecasting_dataset(parquet_dir=None, synthetic_days=4, seed=42)
    a_road = ds.graph.get_adjacency("road")
    a_eye = ds.graph.get_adjacency("identity")

    set_global_seed(123)
    m_road = NagpurSTGNN(adj=a_road, num_nodes=16, in_features=9, horizon=3, adj_mode="road")
    set_global_seed(123)
    m_eye = NagpurSTGNN(adj=a_eye, num_nodes=16, in_features=9, horizon=3, adj_mode="identity")

    # Exact trainable parameter count parity and 64-dim GRU temporal capacity parity
    assert m_road.gru_hidden_dim == 64 and m_eye.gru_hidden_dim == 64
    p_road = sum(p.numel() for p in m_road.parameters() if p.requires_grad)
    p_eye = sum(p.numel() for p in m_eye.parameters() if p.requires_grad)
    assert p_road == p_eye and p_road > 0

    xb = torch.from_numpy(ds.train.X[:6])
    yb = torch.from_numpy(ds.scaler.transform_congestion(ds.train.Y[:6]))
    for model in (m_road, m_eye):
        out = model(xb)
        assert out.shape == (6, 3, 16)
        assert torch.isfinite(out).all()
        loss = torch.nn.functional.l1_loss(out, yb)
        loss.backward()
        for name, param in model.named_parameters():
            assert param.grad is not None, f"Missing gradient on {name}"
            assert torch.isfinite(param.grad).all(), f"Non-finite gradient on {name}"
            assert float(param.grad.abs().sum()) > 0.0, f"Zero gradient on {name}"

    # Spatial ablation proof:
    # (1) Identity I MUST have zero cross-node coupling (bit-for-bit identical node 0 output)
    # (2) Road Graph A MUST propagate neighbor perturbations into node 0
    x_orig = ds.test.X[:6].copy()
    x_mut = x_orig.copy()
    x_mut[:, :, 1:, :] += 50.0

    p_eye_orig = predict_torch_model(m_eye, x_orig, ds.scaler)
    p_eye_mut = predict_torch_model(m_eye, x_mut, ds.scaler)
    assert np.array_equal(p_eye_orig[:, :, 0], p_eye_mut[:, :, 0])

    p_road_orig = predict_torch_model(m_road, x_orig, ds.scaler)
    p_road_mut = predict_torch_model(m_road, x_mut, ds.scaler)
    assert not np.allclose(p_road_orig[:, :, 0], p_road_mut[:, :, 0], atol=1e-4)

    # weights_only checkpoint round-trip restores both weights and adjacency buffer
    ckpt = save_torch_checkpoint(m_road, ds.scaler, ds.graph.node_ids, tmp_path / "stgnn.pt")
    blob = torch.load(ckpt, map_location="cpu", weights_only=True)
    m_loaded = NagpurSTGNN(adj=blob["state_dict"]["adj"], **blob["config"])
    m_loaded.load_state_dict(blob["state_dict"])
    p_reloaded = predict_torch_model(m_loaded, x_orig, ds.scaler)
    assert np.allclose(p_road_orig, p_reloaded, atol=1e-6)


def test_paired_block_bootstrap_statistical_invariants() -> None:
    rng = np.random.default_rng(7)
    y_true = rng.uniform(20.0, 60.0, size=(60, 3, 16))
    pred_road = y_true + rng.normal(0.0, 1.0, size=y_true.shape)
    pred_ident = y_true + rng.normal(0.0, 3.0, size=y_true.shape)

    gain = paired_block_bootstrap_mae_diff(
        y_true, pred_ident, pred_road, block_size=6, n_boot=500, seed=7
    )
    assert gain["delta_mae"] > 0.5
    assert gain["ci95_low"] > 0.0
    assert gain["ci95_low"] <= gain["delta_mae"] <= gain["ci95_high"]
    assert gain["significant_95"] is True

    same = paired_block_bootstrap_mae_diff(
        y_true, pred_road, pred_road, block_size=6, n_boot=200, seed=7
    )
    assert same["delta_mae"] == 0.0
    assert same["ci95_low"] == 0.0 and same["ci95_high"] == 0.0
    assert same["significant_95"] is False


def test_full_4model_benchmark_and_ablation_plots_smoke(tmp_path: Path) -> None:
    bench = run_benchmark(
        models=("persistence", "xgboost", "temporal_gru", "stgnn"),
        parquet_dir=None,
        synthetic_days=10,
        seed=42,
        epochs=2,
        xgb_n_estimators=10,
        latency_runs=5,
        results_dir=tmp_path,
    )
    assert set(bench["models"].keys()) == {"persistence", "xgboost", "temporal_gru", "stgnn"}

    ablation = run_ablation(
        parquet_dir=None,
        synthetic_days=10,
        seed=42,
        epochs=2,
        block_size=4,
        n_boot=200,
        results_dir=tmp_path,
        generate_plots=True,
    )
    assert ablation["param_count_parity"] is True
    assert (tmp_path / "ablation_results.json").exists()
    parsed = json.loads((tmp_path / "ablation_results.json").read_text(encoding="utf-8"))
    assert set(parsed["paired_bootstrap_mae_diff"].keys()) == {"overall", "peak", "offpeak"}

    expected_pngs = (
        tmp_path / "benchmark_horizon_comparison.png",
        tmp_path / "spatial_ablation_peak_vs_offpeak.png",
        tmp_path / "nagpur_forecast_sample_trace.png",
    )
    for png in expected_pngs:
        assert png.exists() and png.stat().st_size > 10_000
        assert png.read_bytes()[:8] == b"\x89PNG\r\n\x1a\n"


def test_mondrian_conformal_calibration_and_multiseed_smoke(tmp_path: Path) -> None:
    rng = np.random.default_rng(42)
    n_cal, n_test = 160, 160
    cal_peak = np.arange(n_cal) % 4 == 0
    test_peak = np.arange(n_test) % 4 == 0

    cal_y = rng.uniform(20.0, 75.0, size=(n_cal, 3, 16))
    cal_noise = np.where(cal_peak[:, None, None], 4.5, 1.8) * rng.normal(size=(n_cal, 3, 16))
    cal_pred = np.clip(cal_y + cal_noise, 0.0, 100.0)

    test_y = rng.uniform(20.0, 75.0, size=(n_test, 3, 16))
    test_noise = np.where(test_peak[:, None, None], 4.5, 1.8) * rng.normal(size=(n_test, 3, 16))
    test_pred = np.clip(test_y + test_noise, 0.0, 100.0)

    cal = calibrate_mondrian_conformal(cal_y, cal_pred, cal_peak, alpha=0.10)
    assert cal["nominal_coverage"] == 0.9
    assert cal["quantiles"]["peak"]["15m"] > cal["quantiles"]["off_peak"]["15m"]

    cov = evaluate_mondrian_conformal(test_y, test_pred, test_peak, cal["quantiles"])
    assert 0.85 <= cov["peak"]["coverage"] <= 0.96
    assert 0.85 <= cov["off_peak"]["coverage"] <= 0.96
    assert cov["peak"]["mean_width_pct"] > cov["off_peak"]["mean_width_pct"]

    # 2-seed benchmark smoke verifies multi_seed summary + conformal metadata inside checkpoint
    bench = run_benchmark(
        models=("persistence", "stgnn"),
        parquet_dir=None,
        synthetic_days=10,
        seeds=(42, 43),
        epochs=1,
        latency_runs=3,
        results_dir=tmp_path,
    )
    assert bench["seeds"] == [42, 43]
    assert "multi_seed" in bench["models"]["stgnn"]
    assert set(bench["models"]["stgnn"]["multi_seed"]["per_seed"].keys()) == {"42", "43"}
    assert "conformal_calibration" in bench
    ckpt_blob = torch.load(
        tmp_path / "checkpoints" / "stgnn_road.pt", map_location="cpu", weights_only=True
    )
    assert ckpt_blob["config"]["gru_hidden_dim"] == 64
    assert "conformal" in ckpt_blob["meta"]
