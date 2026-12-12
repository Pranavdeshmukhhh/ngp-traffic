"""Unified CPU training, multi-seed evaluation, and Mondrian conformal calibration harness."""

from __future__ import annotations

import argparse
import copy
import json
import math
import os
import time
from collections.abc import Callable
from concurrent.futures import ProcessPoolExecutor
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
CONFORMAL_ALPHA = 0.10  # Nominal 90% prediction interval coverage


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


def calibrate_mondrian_conformal(
    val_y: np.ndarray,
    val_pred: np.ndarray,
    val_is_peak: np.ndarray,
    *,
    alpha: float = CONFORMAL_ALPHA,
) -> dict[str, Any]:
    """Calibrate regime-stratified (Mondrian) split conformal quantiles on held-out validation."""
    yt = np.asarray(val_y, dtype=np.float64)
    yp = np.clip(np.asarray(val_pred, dtype=np.float64), 0.0, 100.0)
    if yt.shape != yp.shape or yt.ndim != 3:
        raise ValueError(f"Expected 3D (B, H, N) arrays, got {yt.shape} vs {yp.shape}")
    if not (0.0 < alpha < 1.0):
        raise ValueError(f"alpha must be in (0, 1), got {alpha!r}")

    peak_mask = np.asarray(val_is_peak, dtype=bool)
    horizon_labels = [f"{m}m" for m in HORIZON_MINUTES[: yt.shape[1]]]
    quantiles: dict[str, dict[str, float]] = {"peak": {}, "off_peak": {}}
    n_cal_scores: dict[str, int] = {}

    for regime, mask in (("peak", peak_mask), ("off_peak", ~peak_mask)):
        use_mask = mask if int(mask.sum()) > 0 else np.ones(len(yt), dtype=bool)
        n_cal_scores[regime] = int(use_mask.sum() * yt.shape[2])
        for h_idx, lbl in enumerate(horizon_labels):
            scores = np.abs(yt[use_mask, h_idx, :] - yp[use_mask, h_idx, :]).ravel()
            n = len(scores)
            level = min(1.0, math.ceil((n + 1) * (1.0 - alpha)) / n)
            q_val = float(np.quantile(scores, level, method="higher"))
            quantiles[regime][lbl] = round(q_val, 4)

    return {
        "method": f"mondrian_split_conformal_{int(round((1.0 - alpha) * 100))}",
        "alpha": round(float(alpha), 4),
        "nominal_coverage": round(float(1.0 - alpha), 4),
        "calibration_split": "val",
        "calibration_windows": {
            "peak": int(peak_mask.sum()),
            "off_peak": int((~peak_mask).sum()),
        },
        "calibration_scores_per_horizon": n_cal_scores,
        "quantiles": quantiles,
    }


def evaluate_mondrian_conformal(
    test_y: np.ndarray,
    test_pred: np.ndarray,
    test_is_peak: np.ndarray,
    quantiles: dict[str, dict[str, float]],
) -> dict[str, Any]:
    """Evaluate empirical coverage and mean clamped interval width on untouched test split."""
    yt = np.asarray(test_y, dtype=np.float64)
    yp = np.clip(np.asarray(test_pred, dtype=np.float64), 0.0, 100.0)
    peak_mask = np.asarray(test_is_peak, dtype=bool)
    horizon_labels = [f"{m}m" for m in HORIZON_MINUTES[: yt.shape[1]]]

    q_arr = np.empty((yt.shape[0], yt.shape[1], 1), dtype=np.float64)
    for h_idx, lbl in enumerate(horizon_labels):
        q_p = float(quantiles["peak"][lbl])
        q_o = float(quantiles["off_peak"][lbl])
        q_arr[:, h_idx, 0] = np.where(peak_mask, q_p, q_o)

    lo = np.clip(yp - q_arr, 0.0, 100.0)
    hi = np.clip(yp + q_arr, 0.0, 100.0)
    covered = (yt >= lo) & (yt <= hi)
    widths = hi - lo

    def _summarize(mask: np.ndarray | None) -> dict[str, Any]:
        c_sub = covered if mask is None else covered[mask]
        w_sub = widths if mask is None else widths[mask]
        if c_sub.size == 0:
            return {"samples": 0, "coverage": None, "mean_width_pct": None, "by_horizon": {}}
        return {
            "samples": int(c_sub.shape[0]),
            "coverage": round(float(np.mean(c_sub)), 4),
            "mean_width_pct": round(float(np.mean(w_sub)), 4),
            "by_horizon": {
                lbl: {
                    "coverage": round(float(np.mean(c_sub[:, h, :])), 4),
                    "mean_width_pct": round(float(np.mean(w_sub[:, h, :])), 4),
                }
                for h, lbl in enumerate(horizon_labels)
            },
        }

    return {
        "overall": _summarize(None),
        "peak": _summarize(peak_mask),
        "off_peak": _summarize(~peak_mask),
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
    epochs: int = 45,
    batch_size: int = 128,
    lr: float = 2e-3,
    eta_min: float = 1e-4,
    weight_decay: float = 1e-4,
    patience: int = 10,
    grad_clip: float = 1.0,
    seed: int = 42,
) -> tuple[nn.Module, dict[str, Any]]:
    """Train a PyTorch forecaster on CPU with L1 loss, CosineAnnealingLR, and val early stopping."""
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
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(
        optimizer, T_max=max(1, epochs), eta_min=eta_min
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
        scheduler.step()

        val_pred = predict_torch_model(model, dataset.val.X, dataset.scaler)
        val_mae = compute_regression_metrics(dataset.val.Y, val_pred)["mae"]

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
        "scheduler": "CosineAnnealingLR",
        "patience": int(patience),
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
    """Persist PyTorch model weights + scaler/conformal metadata safely (weights_only-loadable)."""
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


def _mean_std_metrics(metrics_list: list[dict[str, float]]) -> dict[str, dict[str, float]]:
    out: dict[str, dict[str, float]] = {}
    for k in ("mae", "rmse", "mape"):
        vals = np.array([m[k] for m in metrics_list], dtype=np.float64)
        out[k] = {
            "mean": round(float(np.mean(vals)), 4),
            "std": round(float(np.std(vals, ddof=0)), 4),
        }
    return out


def _aggregate_multiseed_metrics(per_seed: dict[str, dict[str, Any]]) -> dict[str, Any]:
    entries = list(per_seed.values())
    horizons = list(entries[0]["by_horizon"].keys())
    return {
        "overall": _mean_std_metrics([e["overall"] for e in entries]),
        "by_horizon": {
            h: _mean_std_metrics([e["by_horizon"][h] for e in entries]) for h in horizons
        },
        "regimes": {
            reg: {
                "overall": _mean_std_metrics([e["regimes"][reg]["overall"] for e in entries])
                if all(e["regimes"][reg]["overall"] for e in entries)
                else {},
                "by_horizon": {
                    h: _mean_std_metrics([e["regimes"][reg]["by_horizon"][h] for e in entries])
                    for h in horizons
                }
                if all(e["regimes"][reg]["by_horizon"] for e in entries)
                else {},
            }
            for reg in ("peak", "offpeak")
        },
    }


def _train_eval_one_seed(args: dict[str, Any]) -> dict[str, Any]:
    """Top-level picklable worker executing all requested models for a single seed."""
    model_seed = int(args["model_seed"])
    canonical_seed = int(args["canonical_seed"])
    is_canonical = model_seed == canonical_seed
    models: tuple[str, ...] = tuple(args["models"])
    epochs = int(args["epochs"])
    patience = int(args["patience"])
    xgb_n_estimators = int(args["xgb_n_estimators"])
    latency_runs = int(args["latency_runs"])
    ckpt_dir = Path(args["ckpt_dir"])

    dataset = load_forecasting_dataset(
        parquet_dir=args["parquet_dir"],
        allow_synthetic_fallback=bool(args["allow_synthetic_fallback"]),
        synthetic_days=int(args["synthetic_days"]),
        seed=int(args["data_seed"]),
    )
    x_single = dataset.test.X[0:1].copy()

    results_for_seed: dict[str, Any] = {}
    preds_for_seed: dict[str, np.ndarray] = {}
    conformal_for_seed: dict[str, Any] | None = None

    for name in models:
        if name == "persistence":
            t0 = time.perf_counter()
            model = NaivePersistenceBaseline(horizon=dataset.horizon)
            train_sec = time.perf_counter() - t0
            test_pred = model.predict(dataset.test.X, dataset.scaler)
            latency = (
                measure_single_request_latency_ms(
                    lambda x, m=model: m.predict(x, dataset.scaler),
                    x_single,
                    runs=latency_runs,
                )
                if is_canonical
                else {}
            )
            results_for_seed[name] = {
                "display_name": "Naive Persistence",
                "metrics": evaluate_predictions(dataset.test.Y, test_pred, dataset.test.is_peak),
                "latency_ms": latency,
                "checkpoint_mb": 0.0,
                "train_time_sec": round(train_sec, 4),
                "details": {"param_count": 0, "seed": model_seed},
            }
            if is_canonical:
                preds_for_seed[name] = test_pred

        elif name == "xgboost":
            t0 = time.perf_counter()
            xgb_model = XGBoostMultiHorizonBaseline(
                horizon=dataset.horizon,
                n_estimators=xgb_n_estimators,
                seed=model_seed,
            ).fit(dataset.train.X, dataset.train.Y, dataset.val.X, dataset.val.Y)
            train_sec = time.perf_counter() - t0
            ckpt_path = (
                xgb_model.save(ckpt_dir / "xgboost_baseline.zip") if is_canonical else None
            )
            test_pred = xgb_model.predict(dataset.test.X)
            latency = {}
            if is_canonical and ckpt_path is not None:
                xgb_serving = XGBoostMultiHorizonBaseline.load(ckpt_path, n_jobs=1)
                latency = measure_single_request_latency_ms(
                    xgb_serving.predict, x_single, runs=latency_runs
                )
            results_for_seed[name] = {
                "display_name": "XGBoost (Lag + Cyclical)",
                "metrics": evaluate_predictions(dataset.test.Y, test_pred, dataset.test.is_peak),
                "latency_ms": latency,
                "checkpoint_mb": _file_size_mb(ckpt_path),
                "train_time_sec": round(train_sec, 3),
                "details": {
                    "n_estimators_max": xgb_n_estimators,
                    "best_iterations": xgb_model.best_iterations,
                    "seed": model_seed,
                },
            }
            if is_canonical:
                preds_for_seed[name] = test_pred

        elif name == "temporal_gru":
            t0 = time.perf_counter()
            set_global_seed(model_seed)
            gru = TemporalGRUBaseline(
                num_nodes=dataset.graph.num_nodes,
                in_features=len(dataset.feature_names),
                horizon=dataset.horizon,
            )
            gru, train_info = train_torch_model(
                gru, dataset, epochs=epochs, patience=patience, seed=model_seed
            )
            train_sec = time.perf_counter() - t0
            ckpt_path = (
                save_torch_checkpoint(
                    gru,
                    dataset.scaler,
                    dataset.graph.node_ids,
                    ckpt_dir / "temporal_gru.pt",
                    extra_meta=train_info,
                )
                if is_canonical
                else None
            )
            test_pred = predict_torch_model(gru, dataset.test.X, dataset.scaler)
            latency = (
                measure_single_request_latency_ms(
                    lambda x, m=gru: predict_torch_model(m, x, dataset.scaler, batch_size=1),
                    x_single,
                    runs=latency_runs,
                )
                if is_canonical
                else {}
            )
            results_for_seed[name] = {
                "display_name": "Temporal-Only GRU",
                "metrics": evaluate_predictions(dataset.test.Y, test_pred, dataset.test.is_peak),
                "latency_ms": latency,
                "checkpoint_mb": _file_size_mb(ckpt_path),
                "train_time_sec": round(train_sec, 3),
                "details": {**gru.config_dict(), **train_info},
            }
            if is_canonical:
                preds_for_seed[name] = test_pred

        elif name in {"stgnn", "stgnn_identity"}:
            adj_mode = "identity" if name == "stgnn_identity" else "road"
            t0 = time.perf_counter()
            set_global_seed(model_seed)
            stgnn = NagpurSTGNN(
                adj=dataset.graph.get_adjacency(adj_mode),
                num_nodes=dataset.graph.num_nodes,
                in_features=len(dataset.feature_names),
                horizon=dataset.horizon,
                adj_mode=adj_mode,
            )
            stgnn, train_info = train_torch_model(
                stgnn, dataset, epochs=epochs, patience=patience, seed=model_seed
            )
            train_sec = time.perf_counter() - t0
            val_pred = predict_torch_model(stgnn, dataset.val.X, dataset.scaler)
            test_pred = predict_torch_model(stgnn, dataset.test.X, dataset.scaler)

            extra_meta = dict(train_info)
            if name == "stgnn":
                cal = calibrate_mondrian_conformal(
                    dataset.val.Y, val_pred, dataset.val.is_peak, alpha=CONFORMAL_ALPHA
                )
                cov = evaluate_mondrian_conformal(
                    dataset.test.Y, test_pred, dataset.test.is_peak, cal["quantiles"]
                )
                conformal_for_seed = {**cal, "test_empirical_coverage": cov}
                extra_meta["conformal"] = conformal_for_seed

            # Save canonical stgnn_road.pt (seed 42) + per-seed ckpt for ablation reuse
            ckpt_name = (
                f"stgnn_{adj_mode}.pt"
                if is_canonical
                else f"stgnn_{adj_mode}_s{model_seed}.pt"
            )
            ckpt_path = save_torch_checkpoint(
                stgnn,
                dataset.scaler,
                dataset.graph.node_ids,
                ckpt_dir / ckpt_name,
                extra_meta=extra_meta,
            )
            latency = (
                measure_single_request_latency_ms(
                    lambda x, m=stgnn: predict_torch_model(m, x, dataset.scaler, batch_size=1),
                    x_single,
                    runs=latency_runs,
                )
                if is_canonical
                else {}
            )
            label = "STGNN (Identity I)" if adj_mode == "identity" else "STGNN (Road Graph A)"
            results_for_seed[name] = {
                "display_name": label,
                "metrics": evaluate_predictions(dataset.test.Y, test_pred, dataset.test.is_peak),
                "latency_ms": latency,
                "checkpoint_mb": _file_size_mb(ckpt_path),
                "train_time_sec": round(train_sec, 3),
                "details": {**stgnn.config_dict(), **train_info},
            }
            if is_canonical:
                preds_for_seed[name] = test_pred

        else:
            raise ValueError(
                f"Unknown model {name!r}; expected persistence, xgboost, temporal_gru, "
                "stgnn, or stgnn_identity"
            )

    return {
        "seed": model_seed,
        "models": results_for_seed,
        "preds": preds_for_seed,
        "conformal": conformal_for_seed,
    }


def run_benchmark(
    *,
    models: tuple[str, ...] = ("persistence", "xgboost", "temporal_gru", "stgnn"),
    parquet_dir: Path | str | None = DEFAULT_PARQUET_DIR,
    allow_synthetic_fallback: bool = True,
    synthetic_days: int = 21,
    seed: int = 42,
    seeds: tuple[int, ...] | None = None,
    epochs: int = 45,
    patience: int = 10,
    xgb_n_estimators: int = 350,
    latency_runs: int = 100,
    workers: int = 1,
    results_dir: Path | str = DEFAULT_RESULTS_DIR,
    out_json: Path | str | None = None,
) -> dict[str, Any]:
    """Train and fairly evaluate selected models across 1 or more seeds on identical test split."""
    seed_tuple = tuple(seeds) if seeds else (seed,)
    canonical_seed = seed_tuple[0]
    data_seed = canonical_seed

    set_global_seed(canonical_seed)
    dataset = load_forecasting_dataset(
        parquet_dir=parquet_dir,
        allow_synthetic_fallback=allow_synthetic_fallback,
        synthetic_days=synthetic_days,
        seed=data_seed,
    )

    out_dir = Path(results_dir)
    ckpt_dir = out_dir / "checkpoints"
    ckpt_dir.mkdir(parents=True, exist_ok=True)

    tasks = [
        {
            "model_seed": s,
            "canonical_seed": canonical_seed,
            "data_seed": data_seed,
            "models": models,
            "parquet_dir": str(parquet_dir) if parquet_dir is not None else None,
            "allow_synthetic_fallback": allow_synthetic_fallback,
            "synthetic_days": synthetic_days,
            "epochs": epochs,
            "patience": patience,
            "xgb_n_estimators": xgb_n_estimators,
            "latency_runs": latency_runs,
            "ckpt_dir": str(ckpt_dir),
        }
        for s in seed_tuple
    ]

    max_workers = max(1, min(int(workers), len(tasks)))
    if max_workers > 1:
        with ProcessPoolExecutor(max_workers=max_workers) as pool:
            seed_outputs = list(pool.map(_train_eval_one_seed, tasks))
    else:
        seed_outputs = [_train_eval_one_seed(t) for t in tasks]

    by_seed = {out["seed"]: out for out in seed_outputs}
    canonical_out = by_seed[canonical_seed]

    model_results: dict[str, Any] = {}
    for name in models:
        base_entry = dict(canonical_out["models"][name])
        per_seed_metrics = {str(s): by_seed[s]["models"][name]["metrics"] for s in seed_tuple}
        base_entry["multi_seed"] = {
            "seeds": list(seed_tuple),
            "per_seed": per_seed_metrics,
            "summary": _aggregate_multiseed_metrics(per_seed_metrics),
        }
        model_results[name] = base_entry

    conformal_block: dict[str, Any] | None = None
    if canonical_out.get("conformal") is not None:
        conformal_block = dict(canonical_out["conformal"])
        if len(seed_tuple) > 1:
            per_seed_cov = {
                str(s): by_seed[s]["conformal"]["test_empirical_coverage"]
                for s in seed_tuple
                if by_seed[s].get("conformal") is not None
            }
            conformal_block["multi_seed_coverage"] = {
                reg: {
                    "coverage_mean": round(
                        float(np.mean([v[reg]["coverage"] for v in per_seed_cov.values()])), 4
                    ),
                    "coverage_std": round(
                        float(np.std([v[reg]["coverage"] for v in per_seed_cov.values()])), 4
                    ),
                    "mean_width_mean": round(
                        float(np.mean([v[reg]["mean_width_pct"] for v in per_seed_cov.values()])), 4
                    ),
                }
                for reg in ("overall", "peak", "off_peak")
            }

    payload: dict[str, Any] = {
        "benchmark": "nagpur_15min_congestion_forecasting",
        "seed": canonical_seed,
        "seeds": list(seed_tuple),
        "data_seed": data_seed,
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
    if conformal_block is not None:
        payload["conformal_calibration"] = conformal_block

    json_path = Path(out_json) if out_json is not None else out_dir / "benchmark_results.json"
    json_path.parent.mkdir(parents=True, exist_ok=True)
    json_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")

    # Save canonical seed test targets + per-model predictions for trace plots
    anchor_ts_sec = dataset.test.anchor_ts.as_unit("s").asi8.astype(np.int64)
    np.savez_compressed(
        out_dir / "test_predictions.npz",
        y_true=dataset.test.Y,
        is_peak=dataset.test.is_peak,
        anchor_ts_sec=anchor_ts_sec,
        node_ids=np.asarray(dataset.graph.node_ids),
        **{f"pred_{k}": v for k, v in canonical_out["preds"].items()},
    )
    return payload


def format_benchmark_table(results: dict[str, Any]) -> str:
    """Format a concise console Markdown table comparing models (mean ± std if multi-seed)."""
    ds = results["dataset"]
    seeds = results.get("seeds", [results["seed"]])
    multi = len(seeds) > 1
    header = (
        "| Model | 5m MAE | 10m MAE | 15m MAE | Avg MAE (Peak) | "
        "p50 / p95 (ms) | Ckpt (MB) |"
    )
    lines = [
        f"Dataset: {ds['data_source']} (is_live_data={ds['is_live_data']}, seeds={seeds})",
        header,
        "| --- | --- | --- | --- | --- | ---: | ---: |",
    ]
    for key, info in results["models"].items():
        lat = info["latency_ms"]
        if multi and "multi_seed" in info:
            sm = info["multi_seed"]["summary"]
            bh = sm["by_horizon"]
            ov = sm["overall"]["mae"]
            pk = sm["regimes"]["peak"]["overall"].get("mae", ov)
            c5 = f"{bh['5m']['mae']['mean']:.3f}±{bh['5m']['mae']['std']:.3f}"
            c10 = f"{bh['10m']['mae']['mean']:.3f}±{bh['10m']['mae']['std']:.3f}"
            c15 = f"{bh['15m']['mae']['mean']:.3f}±{bh['15m']['mae']['std']:.3f}"
            cov = f"{ov['mean']:.3f}±{ov['std']:.3f} ({pk['mean']:.3f})"
        else:
            bh = info["metrics"]["by_horizon"]
            ov = info["metrics"]["overall"]["mae"]
            pk = info["metrics"]["regimes"]["peak"]["overall"].get("mae", ov)
            c5 = f"{bh['5m']['mae']:.3f}"
            c10 = f"{bh['10m']['mae']:.3f}"
            c15 = f"{bh['15m']['mae']:.3f}"
            cov = f"{ov:.3f} ({pk:.3f})"
        lines.append(
            f"| `{key}` | {c5} | {c10} | {c15} | {cov} "
            f"| {lat.get('p50_ms', 0.0):.2f} / {lat.get('p95_ms', 0.0):.2f} "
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
    parser.add_argument("--epochs", type=int, default=45)
    parser.add_argument("--patience", type=int, default=10)
    parser.add_argument("--xgb-n-estimators", type=int, default=350)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument(
        "--seeds",
        type=int,
        nargs="+",
        default=None,
        help="Optional list of model seeds for mean ± std reporting (e.g. --seeds 42 43 44)",
    )
    parser.add_argument("--workers", type=int, default=1, help="Parallel seed workers (1-3)")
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
        seeds=tuple(args.seeds) if args.seeds else None,
        epochs=args.epochs,
        patience=args.patience,
        xgb_n_estimators=args.xgb_n_estimators,
        workers=args.workers,
        results_dir=args.results_dir,
        out_json=args.out_json,
    )
    print(format_benchmark_table(results))
    if "conformal_calibration" in results:
        cc = results["conformal_calibration"]
        cov = cc["test_empirical_coverage"]
        ov_c, pk_c, op_c = cov["overall"], cov["peak"], cov["off_peak"]
        print(
            "\nMondrian 90% Conformal Test Coverage: "
            f"Overall={ov_c['coverage']:.1%} (w={ov_c['mean_width_pct']:.2f}%), "
            f"Peak={pk_c['coverage']:.1%} (w={pk_c['mean_width_pct']:.2f}%), "
            f"Off-Peak={op_c['coverage']:.1%} (w={op_c['mean_width_pct']:.2f}%)"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
