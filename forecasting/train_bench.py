"""Unified CPU training and fair evaluation harness for Nagpur 15-min forecasting."""

from __future__ import annotations

import argparse
import copy
import json
import os
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

import numpy as np
import torch
import torch.nn as nn
from torch.utils.data import DataLoader, TensorDataset

from forecasting.dataset import (
    DEFAULT_PARQUET_DIR,
    HORIZON_MINUTES,
    FeatureScaler,
    ForecastingDataset,
    load_forecasting_dataset,
    set_global_seed,
)
from forecasting.models.baselines import (
    NaivePersistenceBaseline,
    TemporalGRUBaseline,
    XGBoostMultiHorizonBaseline,
)
from forecasting.models.stgnn import NagpurSTGNN

FORECASTING_ROOT = Path(__file__).resolve().parent
DEFAULT_RESULTS_DIR = FORECASTING_ROOT / "results"
DEFAULT_BENCHMARK_JSON = DEFAULT_RESULTS_DIR / "benchmark_results.json"
MAPE_FLOOR = 1.0  # Guards free-flow 0% congestion denominators from Inf MAPE


def compute_regression_metrics(
    y_true: np.ndarray,
    y_pred: np.ndarray,
    *,
    mape_floor: float = MAPE_FLOOR,
) -> dict[str, float]:
    """Compute MAE, RMSE, and floored MAPE (%) in original congestion percentage points."""
    yt = np.asarray(y_true, dtype=np.float64)
    yp = np.clip(np.asarray(y_pred, dtype=np.float64), 0.0, 100.0)
    err = yp - yt
    abs_err = np.abs(err)
    denom = np.maximum(np.abs(yt), mape_floor)
    return {
        "mae": round(float(np.mean(abs_err)), 4),
        "rmse": round(float(np.sqrt(np.mean(err * err))), 4),
        "mape": round(float(np.mean(abs_err / denom) * 100.0), 4),
    }


def evaluate_predictions(
    y_true: np.ndarray,
    y_pred: np.ndarray,
    is_peak: np.ndarray,
) -> dict[str, Any]:
    """Evaluate `(B, H, N)` predictions per horizon (5m, 10m, 15m), overall, and peak/off-peak."""
    yt = np.asarray(y_true, dtype=np.float64)
    yp = np.clip(np.asarray(y_pred, dtype=np.float64), 0.0, 100.0)
    if yt.shape != yp.shape or yt.ndim != 3:
        raise ValueError(f"Expected matching 3D (B, H, N) arrays, got {yt.shape} vs {yp.shape}")

    horizon_labels = [f"{m}m" for m in HORIZON_MINUTES[: yt.shape[1]]]

    def _slice_report(mask: np.ndarray | None) -> dict[str, Any]:
        sub_t = yt if mask is None else yt[mask]
        sub_p = yp if mask is None else yp[mask]
        if sub_t.size == 0:
            return {"samples": 0, "overall": {}, "by_horizon": {}}
        return {
            "samples": int(sub_t.shape[0]),
            "overall": compute_regression_metrics(sub_t, sub_p),
            "by_horizon": {
                lbl: compute_regression_metrics(sub_t[:, h, :], sub_p[:, h, :])
                for h, lbl in enumerate(horizon_labels)
            },
        }

    peak_mask = np.asarray(is_peak, dtype=bool)
    full = _slice_report(None)
    return {
        "overall": full["overall"],
        "by_horizon": full["by_horizon"],
        "regimes": {
            "peak": _slice_report(peak_mask),
            "offpeak": _slice_report(~peak_mask),
        },
    }


def measure_single_request_latency_ms(
    predict_single_fn: Callable[[np.ndarray], np.ndarray],
    x_single: np.ndarray,
    *,
    warmup: int = 10,
    runs: int = 100,
) -> dict[str, float]:
    """Benchmark single-request `(1, L, N, F)` CPU inference latency (p50, p95 ms)."""
    for _ in range(warmup):
        _ = predict_single_fn(x_single)

    times_ms = np.empty(runs, dtype=np.float64)
    for i in range(runs):
        t0 = time.perf_counter()
        _ = predict_single_fn(x_single)
        times_ms[i] = (time.perf_counter() - t0) * 1000.0

    return {
        "p50_ms": round(float(np.percentile(times_ms, 50)), 4),
        "p95_ms": round(float(np.percentile(times_ms, 95)), 4),
        "mean_ms": round(float(np.mean(times_ms)), 4),
        "runs": int(runs),
    }


def predict_torch_model(
    model: nn.Module,
    x_scaled: np.ndarray,
    scaler: FeatureScaler,
    *,
    batch_size: int = 128,
) -> np.ndarray:
    """Run CPU inference for a PyTorch forecaster and invert outputs to `[0, 100]` congestion."""
    model.eval()
    preds: list[np.ndarray] = []
    with torch.inference_mode():
        for start in range(0, len(x_scaled), batch_size):
            xb = torch.from_numpy(x_scaled[start : start + batch_size])
            z_pred = model(xb).cpu().numpy()
            preds.append(scaler.inverse_transform_congestion(z_pred))
    return np.clip(np.concatenate(preds, axis=0), 0.0, 100.0).astype(np.float32)


def train_torch_model(
    model: nn.Module,
    dataset: ForecastingDataset,
    *,
    epochs: int = 30,
    batch_size: int = 128,
    lr: float = 2e-3,
    weight_decay: float = 1e-4,
    patience: int = 7,
    grad_clip: float = 1.0,
    seed: int = 42,
) -> tuple[nn.Module, dict[str, Any]]:
    """Train a PyTorch forecaster on CPU with L1 loss, LR plateau decay, and val early stopping."""
    torch.set_num_threads(min(4, os.cpu_count() or 4))
    set_global_seed(seed)
    y_train_z = dataset.scaler.transform_congestion(dataset.train.Y)
    train_ds = TensorDataset(
        torch.from_numpy(dataset.train.X),
        torch.from_numpy(y_train_z),
    )
    gen = torch.Generator().manual_seed(seed)
    train_loader = DataLoader(train_ds, batch_size=batch_size, shuffle=True, generator=gen)

    optimizer = torch.optim.AdamW(model.parameters(), lr=lr, weight_decay=weight_decay)
    scheduler = torch.optim.lr_scheduler.ReduceLROnPlateau(
        optimizer, mode="min", factor=0.5, patience=3
    )
    criterion = nn.L1Loss()

    best_val_mae = float("inf")
    best_epoch = 0
    best_state = copy.deepcopy(model.state_dict())
    stale_epochs = 0

    for epoch in range(1, epochs + 1):
        model.train()
        for xb, yb in train_loader:
            optimizer.zero_grad(set_to_none=True)
            pred_z = model(xb)
            loss = criterion(pred_z, yb)
            loss.backward()
            if grad_clip > 0.0:
                nn.utils.clip_grad_norm_(model.parameters(), grad_clip)
            optimizer.step()

        val_pred = predict_torch_model(model, dataset.val.X, dataset.scaler)
        val_mae = compute_regression_metrics(dataset.val.Y, val_pred)["mae"]
        scheduler.step(val_mae)

        if val_mae < best_val_mae - 1e-4:
            best_val_mae = val_mae
            best_epoch = epoch
            best_state = copy.deepcopy(model.state_dict())
            stale_epochs = 0
        else:
            stale_epochs += 1
            if stale_epochs >= patience:
                break

    model.load_state_dict(best_state)
    model.eval()
    param_count = sum(p.numel() for p in model.parameters() if p.requires_grad)
    return model, {
        "best_epoch": int(best_epoch),
        "epochs_run": int(epoch),
        "max_epochs": int(epochs),
        "seed": int(seed),
        "best_val_mae": round(float(best_val_mae), 4),
        "param_count": int(param_count),
    }


def save_torch_checkpoint(
    model: nn.Module,
    scaler: FeatureScaler,
    node_ids: tuple[str, ...],
    path: Path,
    extra_meta: dict[str, Any] | None = None,
) -> Path:
    """Persist PyTorch model weights + scaler metadata safely (weights_only-loadable)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "model_class": model.__class__.__name__,
        "config": model.config_dict() if hasattr(model, "config_dict") else {},
        "state_dict": model.state_dict(),
        "scaler": scaler.to_dict(),
        "node_ids": list(node_ids),
        "meta": extra_meta or {},
    }
    torch.save(payload, path)
    return path


def _file_size_mb(path: Path | None) -> float:
    if path is None or not path.exists():
        return 0.0
    return round(path.stat().st_size / (1024.0 * 1024.0), 4)


def run_benchmark(
    *,
    models: tuple[str, ...] = ("persistence", "xgboost", "temporal_gru", "stgnn"),
    parquet_dir: Path | str | None = DEFAULT_PARQUET_DIR,
    allow_synthetic_fallback: bool = True,
    synthetic_days: int = 21,
    seed: int = 42,
    epochs: int = 30,
    xgb_n_estimators: int = 350,
    latency_runs: int = 100,
    results_dir: Path | str = DEFAULT_RESULTS_DIR,
    out_json: Path | str | None = None,
) -> dict[str, Any]:
    """Train and fairly evaluate selected models on the exact same chronological test split."""
    set_global_seed(seed)
    dataset = load_forecasting_dataset(
        parquet_dir=parquet_dir,
        allow_synthetic_fallback=allow_synthetic_fallback,
        synthetic_days=synthetic_days,
        seed=seed,
    )

    out_dir = Path(results_dir)
    ckpt_dir = out_dir / "checkpoints"
    ckpt_dir.mkdir(parents=True, exist_ok=True)
    x_single = dataset.test.X[0:1].copy()

    model_results: dict[str, Any] = {}
    saved_preds: dict[str, np.ndarray] = {}

    for name in models:
        if name == "persistence":
            t0 = time.perf_counter()
            model = NaivePersistenceBaseline(horizon=dataset.horizon)
            train_sec = time.perf_counter() - t0
            test_pred = model.predict(dataset.test.X, dataset.scaler)
            latency = measure_single_request_latency_ms(
                lambda x, m=model: m.predict(x, dataset.scaler),
                x_single,
                runs=latency_runs,
            )
            model_results[name] = {
                "display_name": "Naive Persistence",
                "metrics": evaluate_predictions(dataset.test.Y, test_pred, dataset.test.is_peak),
                "latency_ms": latency,
                "checkpoint_mb": 0.0,
                "train_time_sec": round(train_sec, 4),
                "details": {"param_count": 0},
            }
            saved_preds[name] = test_pred

        elif name == "xgboost":
            t0 = time.perf_counter()
            xgb_model = XGBoostMultiHorizonBaseline(
                horizon=dataset.horizon,
                n_estimators=xgb_n_estimators,
                seed=seed,
            ).fit(dataset.train.X, dataset.train.Y, dataset.val.X, dataset.val.Y)
            train_sec = time.perf_counter() - t0
            ckpt_path = xgb_model.save(ckpt_dir / "xgboost_baseline.zip")
            test_pred = xgb_model.predict(dataset.test.X)
            # Load with n_jobs=1 for fair single-request CPU latency measurement
            xgb_serving = XGBoostMultiHorizonBaseline.load(ckpt_path, n_jobs=1)
            latency = measure_single_request_latency_ms(
                xgb_serving.predict, x_single, runs=latency_runs
            )
            model_results[name] = {
                "display_name": "XGBoost (Lag + Cyclical)",
                "metrics": evaluate_predictions(dataset.test.Y, test_pred, dataset.test.is_peak),
                "latency_ms": latency,
                "checkpoint_mb": _file_size_mb(ckpt_path),
                "train_time_sec": round(train_sec, 3),
                "details": {
                    "n_estimators_max": xgb_n_estimators,
                    "best_iterations": xgb_model.best_iterations,
                },
            }
            saved_preds[name] = test_pred

        elif name == "temporal_gru":
            t0 = time.perf_counter()
            set_global_seed(seed)
            gru = TemporalGRUBaseline(
                num_nodes=dataset.graph.num_nodes,
                in_features=len(dataset.feature_names),
                horizon=dataset.horizon,
            )
            gru, train_info = train_torch_model(gru, dataset, epochs=epochs, seed=seed)
            train_sec = time.perf_counter() - t0
            ckpt_path = save_torch_checkpoint(
                gru,
                dataset.scaler,
                dataset.graph.node_ids,
                ckpt_dir / "temporal_gru.pt",
                extra_meta=train_info,
            )
            test_pred = predict_torch_model(gru, dataset.test.X, dataset.scaler)
            latency = measure_single_request_latency_ms(
                lambda x, m=gru: predict_torch_model(m, x, dataset.scaler, batch_size=1),
                x_single,
                runs=latency_runs,
            )
            model_results[name] = {
                "display_name": "Temporal-Only GRU",
                "metrics": evaluate_predictions(dataset.test.Y, test_pred, dataset.test.is_peak),
                "latency_ms": latency,
                "checkpoint_mb": _file_size_mb(ckpt_path),
                "train_time_sec": round(train_sec, 3),
                "details": {**gru.config_dict(), **train_info},
            }
            saved_preds[name] = test_pred

        elif name in {"stgnn", "stgnn_identity"}:
            adj_mode = "identity" if name == "stgnn_identity" else "road"
            t0 = time.perf_counter()
            set_global_seed(seed)
            stgnn = NagpurSTGNN(
                adj=dataset.graph.get_adjacency(adj_mode),
                num_nodes=dataset.graph.num_nodes,
                in_features=len(dataset.feature_names),
                horizon=dataset.horizon,
                adj_mode=adj_mode,
            )
            stgnn, train_info = train_torch_model(stgnn, dataset, epochs=epochs, seed=seed)
            train_sec = time.perf_counter() - t0
            ckpt_name = "stgnn_identity.pt" if adj_mode == "identity" else "stgnn_road.pt"
            ckpt_path = save_torch_checkpoint(
                stgnn,
                dataset.scaler,
                dataset.graph.node_ids,
                ckpt_dir / ckpt_name,
                extra_meta=train_info,
            )
            test_pred = predict_torch_model(stgnn, dataset.test.X, dataset.scaler)
            latency = measure_single_request_latency_ms(
                lambda x, m=stgnn: predict_torch_model(m, x, dataset.scaler, batch_size=1),
                x_single,
                runs=latency_runs,
            )
            label = "STGNN (Identity I)" if adj_mode == "identity" else "STGNN (Road Graph A)"
            model_results[name] = {
                "display_name": label,
                "metrics": evaluate_predictions(dataset.test.Y, test_pred, dataset.test.is_peak),
                "latency_ms": latency,
                "checkpoint_mb": _file_size_mb(ckpt_path),
                "train_time_sec": round(train_sec, 3),
                "details": {**stgnn.config_dict(), **train_info},
            }
            saved_preds[name] = test_pred

        else:
            raise ValueError(
                f"Unknown model {name!r}; expected persistence, xgboost, temporal_gru, "
                "stgnn, or stgnn_identity"
            )

    payload: dict[str, Any] = {
        "benchmark": "nagpur_15min_congestion_forecasting",
        "seed": seed,
        "mape_floor_pct": MAPE_FLOOR,
        "graph": {
            "num_nodes": dataset.graph.num_nodes,
            "num_edges": len(dataset.graph.edges),
            "k_nn": dataset.graph.k,
            "sigma_km": round(dataset.graph.sigma_km, 4),
            "connected_components": dataset.graph.connected_components(),
        },
        "dataset": dataset.summary(),
        "models": model_results,
    }

    json_path = Path(out_json) if out_json is not None else out_dir / "benchmark_results.json"
    json_path.parent.mkdir(parents=True, exist_ok=True)
    json_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")

    # Save test targets + per-model predictions for downstream plots/CIs without retraining
    anchor_ts_sec = dataset.test.anchor_ts.as_unit("s").asi8.astype(np.int64)
    np.savez_compressed(
        out_dir / "test_predictions.npz",
        y_true=dataset.test.Y,
        is_peak=dataset.test.is_peak,
        anchor_ts_sec=anchor_ts_sec,
        node_ids=np.asarray(dataset.graph.node_ids),
        **{f"pred_{k}": v for k, v in saved_preds.items()},
    )
    return payload


def format_benchmark_table(results: dict[str, Any]) -> str:
    """Format a concise console Markdown table comparing models across 5m/10m/15m horizons."""
    ds = results["dataset"]
    header = (
        "| Model | 5m MAE / RMSE / MAPE | 10m MAE / RMSE / MAPE | "
        "15m MAE / RMSE / MAPE | Avg MAE | p50 / p95 (ms) | Ckpt (MB) |"
    )
    lines = [
        f"Dataset: {ds['data_source']} (is_live_data={ds['is_live_data']})",
        header,
        "| --- | --- | --- | --- | ---: | ---: | ---: |",
    ]
    for key, info in results["models"].items():
        bh = info["metrics"]["by_horizon"]
        ov = info["metrics"]["overall"]
        lat = info["latency_ms"]
        h5, h10, h15 = bh["5m"], bh["10m"], bh["15m"]
        lines.append(
            f"| `{key}` "
            f"| {h5['mae']:.3f} / {h5['rmse']:.3f} / {h5['mape']:.2f}% "
            f"| {h10['mae']:.3f} / {h10['rmse']:.3f} / {h10['mape']:.2f}% "
            f"| {h15['mae']:.3f} / {h15['rmse']:.3f} / {h15['mape']:.2f}% "
            f"| {ov['mae']:.3f} "
            f"| {lat['p50_ms']:.2f} / {lat['p95_ms']:.2f} "
            f"| {info['checkpoint_mb']:.3f} |"
        )
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Train & benchmark Nagpur 15-min forecasters")
    parser.add_argument(
        "--models",
        default="persistence,xgboost,temporal_gru,stgnn",
        help="Comma-separated model list",
    )
    parser.add_argument("--parquet-dir", type=Path, default=DEFAULT_PARQUET_DIR)
    parser.add_argument("--no-synthetic-fallback", action="store_true")
    parser.add_argument("--synthetic-days", type=int, default=21)
    parser.add_argument("--epochs", type=int, default=30)
    parser.add_argument("--xgb-n-estimators", type=int, default=350)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--results-dir", type=Path, default=DEFAULT_RESULTS_DIR)
    parser.add_argument("--out-json", type=Path, default=None)
    args = parser.parse_args(argv)

    selected = tuple(m.strip() for m in args.models.split(",") if m.strip())
    results = run_benchmark(
        models=selected,
        parquet_dir=args.parquet_dir,
        allow_synthetic_fallback=not args.no_synthetic_fallback,
        synthetic_days=args.synthetic_days,
        seed=args.seed,
        epochs=args.epochs,
        xgb_n_estimators=args.xgb_n_estimators,
        results_dir=args.results_dir,
        out_json=args.out_json,
    )
    print(format_benchmark_table(results))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
