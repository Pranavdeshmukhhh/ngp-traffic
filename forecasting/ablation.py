"""Spatial spillover ablation (Graph A vs Identity I, multi-seed) and 300-DPI PNG plots."""

from __future__ import annotations

import argparse
import json
import math
import time
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import Any

import matplotlib

matplotlib.use("Agg")  # Headless-safe backend for CLI and GitHub Actions CI
import matplotlib.dates as mdates
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
import torch

from forecasting.dataset import (
    DEFAULT_PARQUET_DIR,
    HORIZON_MINUTES,
    IST_TZ,
    _display_path,
    load_forecasting_dataset,
    set_global_seed,
)
from forecasting.graph import NagpurRoadGraph
from forecasting.models.stgnn import NagpurSTGNN
from forecasting.train_bench import (
    DEFAULT_BENCHMARK_JSON,
    DEFAULT_RESULTS_DIR,
    evaluate_predictions,
    predict_torch_model,
    save_torch_checkpoint,
    train_torch_model,
)

DEFAULT_ABLATION_JSON = DEFAULT_RESULTS_DIR / "ablation_results.json"


def paired_block_bootstrap_mae_diff(
    y_true: np.ndarray,
    pred_identity: np.ndarray,
    pred_road: np.ndarray,
    *,
    block_size: int = 6,
    n_boot: int = 2000,
    seed: int = 42,
) -> dict[str, Any]:
    """Paired moving-block bootstrap 95% CI on `MAE(Identity I) - MAE(Road A)` over timestamps."""
    yt = np.asarray(y_true, dtype=np.float64)
    pi = np.clip(np.asarray(pred_identity, dtype=np.float64), 0.0, 100.0)
    pr = np.clip(np.asarray(pred_road, dtype=np.float64), 0.0, 100.0)
    if not (yt.shape == pi.shape == pr.shape):
        raise ValueError(f"Mismatched shapes: {yt.shape}, {pi.shape}, {pr.shape}")

    n = int(yt.shape[0])
    if n == 0:
        raise ValueError("Cannot run paired bootstrap on empty sample slice")

    reduce_axes = tuple(range(1, yt.ndim))
    err_i = np.mean(np.abs(yt - pi), axis=reduce_axes) if reduce_axes else np.abs(yt - pi)
    err_r = np.mean(np.abs(yt - pr), axis=reduce_axes) if reduce_axes else np.abs(yt - pr)

    mae_i = float(np.mean(err_i))
    mae_r = float(np.mean(err_r))
    diff = err_i - err_r  # per-timestamp paired gain (>0 means Road A wins)
    point = float(np.mean(diff))
    pct = (point / max(1e-9, mae_i)) * 100.0

    eff_block = max(1, min(int(block_size), n))
    if n <= 1:
        ci_low, ci_high, p_val = point, point, float(point <= 0.0)
    else:
        rng = np.random.default_rng(seed)
        max_start = n - eff_block + 1
        n_blocks = int(math.ceil(n / eff_block))
        starts = rng.integers(0, max_start, size=(n_boot, n_blocks))
        offsets = np.arange(eff_block, dtype=np.int64)
        idx = (starts[:, :, None] + offsets[None, None, :]).reshape(n_boot, -1)[:, :n]
        boot_diffs = np.mean(diff[idx], axis=1)
        ci_low, ci_high = [float(v) for v in np.percentile(boot_diffs, [2.5, 97.5])]
        p_val = float(np.mean(boot_diffs <= 0.0))

    return {
        "mae_identity": round(mae_i, 4),
        "mae_road": round(mae_r, 4),
        "delta_mae": round(point, 4),
        "pct_improvement": round(pct, 2),
        "ci95_low": round(ci_low, 4),
        "ci95_high": round(ci_high, 4),
        "p_value_one_sided": round(p_val, 4),
        "significant_95": bool(ci_low > 0.0),
        "n_timestamps": n,
        "block_size": eff_block,
        "n_boot": int(n_boot),
    }


def _bootstrap_regime_breakdown(
    y_true: np.ndarray,
    pred_identity: np.ndarray,
    pred_road: np.ndarray,
    mask: np.ndarray | None,
    *,
    block_size: int,
    n_boot: int,
    seed: int,
) -> dict[str, Any]:
    yt = y_true if mask is None else y_true[mask]
    pi = pred_identity if mask is None else pred_identity[mask]
    pr = pred_road if mask is None else pred_road[mask]
    horizon_labels = [f"{m}m" for m in HORIZON_MINUTES[: yt.shape[1]]]

    return {
        "overall": paired_block_bootstrap_mae_diff(
            yt, pi, pr, block_size=block_size, n_boot=n_boot, seed=seed
        ),
        "by_horizon": {
            lbl: paired_block_bootstrap_mae_diff(
                yt[:, h, :],
                pi[:, h, :],
                pr[:, h, :],
                block_size=block_size,
                n_boot=n_boot,
                seed=seed + h + 1,
            )
            for h, lbl in enumerate(horizon_labels)
        },
    }


def _apply_clean_style() -> None:
    plt.rcParams.update(
        {
            "font.family": "sans-serif",
            "font.sans-serif": ["DejaVu Sans", "Arial"],
            "axes.spines.top": False,
            "axes.spines.right": False,
            "axes.edgecolor": "#CBD5E1",
            "axes.grid": True,
            "grid.color": "#E2E8F0",
            "grid.linestyle": "--",
            "grid.linewidth": 0.7,
            "axes.axisbelow": True,
        }
    )


def _provenance_subtitle(
    data_source: str, is_live_data: bool, seeds: list[int] | None = None
) -> str:
    tag = "LIVE PARQUET LOGS" if is_live_data else "SYNTHETIC NAGPUR GRAPH TELEMETRY (FALLBACK)"
    seed_str = f"  |  Seeds {seeds}" if seeds and len(seeds) > 1 else ""
    return f"Data source: {data_source} ({tag})  |  16 Nagpur Key Junctions{seed_str}"


def generate_benchmark_plot(benchmark_results: dict[str, Any], out_path: Path) -> Path:
    """Plot 4-model MAE and RMSE across 5m/10m/15m horizons (with ±std if multi-seed)."""
    _apply_clean_style()
    models = benchmark_results["models"]
    seeds = benchmark_results.get("seeds", [benchmark_results.get("seed", 42)])
    multi = len(seeds) > 1
    order = [k for k in ("persistence", "xgboost", "temporal_gru", "stgnn") if k in models]
    palette = {
        "persistence": "#94A3B8",
        "xgboost": "#D97706",
        "temporal_gru": "#2563EB",
        "stgnn": "#059669",
    }
    horizons = ["5m", "10m", "15m"]
    x = np.arange(len(horizons))
    width = 0.76 / max(1, len(order))

    fig, axes = plt.subplots(1, 2, figsize=(12.4, 5.0), dpi=300)
    for ax, metric, title in (
        (axes[0], "mae", "MAE by Forecast Horizon (Lower is Better)"),
        (axes[1], "rmse", "RMSE by Forecast Horizon (Lower is Better)"),
    ):
        for idx, key in enumerate(order):
            if multi and "multi_seed" in models[key]:
                bh = models[key]["multi_seed"]["summary"]["by_horizon"]
                vals = [bh[h][metric]["mean"] for h in horizons]
                stds = [bh[h][metric]["std"] for h in horizons]
            else:
                bh = models[key]["metrics"]["by_horizon"]
                vals = [bh[h][metric] for h in horizons]
                stds = [0.0 for _ in horizons]
            offset = (idx - (len(order) - 1) / 2.0) * width
            lat = models[key]["latency_ms"].get("p50_ms", 0.0)
            lbl = f"{models[key]['display_name']} ({lat:.2f} ms)"
            bars = ax.bar(
                x + offset,
                vals,
                width=width * 0.92,
                yerr=stds if multi else None,
                capsize=2.5 if multi else 0,
                error_kw={"elinewidth": 1.0, "ecolor": "#0F172A"},
                color=palette.get(key, "#334155"),
                label=lbl,
            )
            for bar, val, sd in zip(bars, vals, stds, strict=True):
                ax.text(
                    bar.get_x() + bar.get_width() / 2.0,
                    val + sd + 0.06,
                    f"{val:.2f}",
                    ha="center",
                    va="bottom",
                    fontsize=7.5,
                    color="#0F172A",
                )
        ax.set_xticks(x)
        ax.set_xticklabels(["+5 min", "+10 min", "+15 min"], fontsize=10)
        ax.set_ylabel(f"{metric.upper()} (Congestion % pts)", fontsize=10)
        ax.set_title(title, fontsize=11, fontweight="bold", pad=10)
        ax.set_ylim(0, max(ax.get_ylim()[1] * 1.16, 1.0))

    handles, labels = axes[0].get_legend_handles_labels()
    fig.legend(
        handles,
        labels,
        loc="lower center",
        ncol=min(4, len(order)),
        frameon=False,
        fontsize=8.3,
        bbox_to_anchor=(0.5, 0.01),
    )
    ds = benchmark_results["dataset"]
    title_suffix = " (3-Seed Mean ± SD)" if multi else ""
    fig.suptitle(
        f"Nagpur 15-Minute Congestion Forecasting Benchmark{title_suffix}",
        fontsize=13,
        fontweight="bold",
        y=0.98,
    )
    fig.text(
        0.5,
        0.915,
        _provenance_subtitle(ds["data_source"], ds["is_live_data"], seeds),
        ha="center",
        fontsize=8.4,
        color="#475569",
    )
    fig.tight_layout(rect=[0.0, 0.08, 1.0, 0.89])
    out_path.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(out_path, dpi=300)
    plt.close(fig)
    return out_path


def generate_ablation_plot(ablation_results: dict[str, Any], out_path: Path) -> Path:
    """Plot Road Graph A vs Identity I MAE and paired block-bootstrap 95% CIs."""
    _apply_clean_style()
    boot = ablation_results["paired_bootstrap_mae_diff"]
    seeds = ablation_results.get("seeds", [ablation_results.get("seed", 42)])
    multi_summary = (ablation_results.get("multi_seed") or {}).get("summary")

    regimes = [
        ("overall", "Overall", boot["overall"]["overall"]),
        ("peak", "Peak Hours\n(IST Rush)", boot["peak"]["overall"]),
        ("peak_15m", "Peak +15m\n(Spillover)", boot["peak"]["by_horizon"]["15m"]),
        ("offpeak", "Off-Peak", boot["offpeak"]["overall"]),
    ]

    mae_id = [entry["mae_identity"] for _, _, entry in regimes]
    mae_rd = [entry["mae_road"] for _, _, entry in regimes]
    deltas = [entry["delta_mae"] for _, _, entry in regimes]
    ci_lows = [entry["ci95_low"] for _, _, entry in regimes]
    ci_highs = [entry["ci95_high"] for _, _, entry in regimes]
    x = np.arange(len(regimes))

    fig, axes = plt.subplots(1, 2, figsize=(12.8, 5.0), dpi=300)

    # Panel A: Grouped MAE comparison
    w = 0.35
    b1 = axes[0].bar(
        x - w / 2, mae_id, width=w, color="#64748B", label="STGNN (Identity I — No Graph)"
    )
    b2 = axes[0].bar(
        x + w / 2, mae_rd, width=w, color="#059669", label="STGNN (Road Graph A)"
    )
    for bars in (b1, b2):
        for bar in bars:
            v = bar.get_height()
            axes[0].text(
                bar.get_x() + bar.get_width() / 2.0,
                v + 0.04,
                f"{v:.3f}",
                ha="center",
                va="bottom",
                fontsize=7.8,
            )
    axes[0].set_xticks(x)
    axes[0].set_xticklabels([lbl for _, lbl, _ in regimes], fontsize=9.0)
    axes[0].set_ylabel("Mean Absolute Error (Congestion % pts)", fontsize=10)
    axes[0].set_title(
        "STGNN MAE: Road Graph A vs. Identity I", fontsize=11, fontweight="bold", pad=10
    )
    axes[0].set_ylim(0, max(mae_id + mae_rd) * 1.22)
    axes[0].legend(frameon=False, fontsize=8.4, loc="upper right")

    # Panel B: Paired Block-Bootstrap 95% CI on Delta MAE = MAE(I) - MAE(A)
    y_pos = np.arange(len(regimes))
    err_lo = [max(0.0, d - lo) for d, lo in zip(deltas, ci_lows, strict=True)]
    err_hi = [max(0.0, hi - d) for d, hi in zip(deltas, ci_highs, strict=True)]
    colors = ["#059669" if lo > 0.0 else "#64748B" for lo in ci_lows]

    axes[1].axvline(
        0.0, color="#DC2626", linestyle="--", linewidth=1.1, label="No Spatial Gain (0.0)"
    )
    for i in range(len(regimes)):
        axes[1].errorbar(
            deltas[i],
            y_pos[i],
            xerr=[[err_lo[i]], [err_hi[i]]],
            fmt="o",
            color=colors[i],
            ecolor=colors[i],
            elinewidth=2.2,
            capsize=5,
            markersize=6.5,
        )
        axes[1].text(
            ci_highs[i] + 0.008,
            y_pos[i],
            f"{deltas[i]:+.3f} [{ci_lows[i]:+.3f}, {ci_highs[i]:+.3f}]",
            va="center",
            fontsize=8.0,
            color="#0F172A",
        )
    axes[1].set_yticks(y_pos)
    axes[1].set_yticklabels([lbl for _, lbl, _ in regimes], fontsize=9.0)
    axes[1].invert_yaxis()
    axes[1].set_xlabel(
        "Paired ΔMAE = MAE(Identity I) − MAE(Road A)  [+ favours Graph A]", fontsize=9.2
    )
    ci_subtitle = (
        "Spatial Spillover Gain (3-Seed Mean Pred, Block-Boot 95% CI)"
        if multi_summary
        else "Spatial Spillover Gain (Paired Block-Bootstrap 95% CI)"
    )
    axes[1].set_title(ci_subtitle, fontsize=10.5, fontweight="bold", pad=10)
    x_min = min(-0.04, min(ci_lows) - 0.03)
    x_max = max(0.14, max(ci_highs) + 0.16)
    axes[1].set_xlim(x_min, x_max)
    axes[1].legend(frameon=False, fontsize=8.4, loc="lower right")

    ds = ablation_results["dataset"]
    fig.suptitle(
        "Spatial Spillover Ablation: Peak vs. Off-Peak Regimes",
        fontsize=13,
        fontweight="bold",
        y=0.98,
    )
    fig.text(
        0.5,
        0.915,
        _provenance_subtitle(ds["data_source"], ds["is_live_data"], seeds),
        ha="center",
        fontsize=8.4,
        color="#475569",
    )
    fig.tight_layout(rect=[0.0, 0.02, 1.0, 0.89])
    out_path.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(out_path, dpi=300)
    plt.close(fig)
    return out_path


def generate_trace_plot(
    predictions_npz: Path,
    graph: NagpurRoadGraph,
    *,
    data_source: str,
    is_live_data: bool,
    out_path: Path,
    conformal_quantiles: dict[str, dict[str, float]] | None = None,
    junction_ids: tuple[str, str] = ("J001", "J002"),
) -> Path:
    """Plot 24-hour 15-min forecast trace at two Nagpur junctions with 90% conformal band."""
    _apply_clean_style()
    blob = np.load(predictions_npz, allow_pickle=False)
    y_true = blob["y_true"]  # (B, 3, 16)
    is_peak = blob["is_peak"].astype(bool)
    if "anchor_ts_sec" in blob:
        anchor_ts = pd.to_datetime(blob["anchor_ts_sec"], unit="s", utc=True).tz_convert(IST_TZ)
    else:
        anchor_ts = pd.to_datetime(blob["anchor_ts_ns"], unit="ns", utc=True).tz_convert(IST_TZ)

    peak_indices = np.flatnonzero(is_peak)
    start_i = max(0, int(peak_indices[0]) - 60) if len(peak_indices) > 0 else 0
    end_i = min(len(anchor_ts), start_i + 288)
    ts_slice = anchor_ts[start_i:end_i]
    peak_slice = is_peak[start_i:end_i]

    fig, axes = plt.subplots(len(junction_ids), 1, figsize=(12.4, 6.4), dpi=300, sharex=True)
    if len(junction_ids) == 1:
        axes = [axes]

    series_spec = [
        ("pred_persistence", "Persistence (+15m)", "#94A3B8", ":", 1.15),
        ("pred_temporal_gru", "Temporal GRU (+15m)", "#2563EB", "--", 1.25),
        ("pred_stgnn", "STGNN Road Graph (+15m)", "#059669", "-", 1.7),
    ]
    h_idx = y_true.shape[1] - 1  # +15 min horizon

    q_peak_15 = (
        float(conformal_quantiles["peak"]["15m"])
        if conformal_quantiles and "peak" in conformal_quantiles
        else None
    )
    q_off_15 = (
        float(conformal_quantiles["off_peak"]["15m"])
        if conformal_quantiles and "off_peak" in conformal_quantiles
        else None
    )

    for ax, jid in zip(axes, junction_ids, strict=True):
        n_idx = graph.node_index[jid]
        jname = graph.nodes[n_idx]["name"]
        ax.plot(
            ts_slice,
            y_true[start_i:end_i, h_idx, n_idx],
            color="#0F172A",
            linewidth=1.7,
            label="Ground Truth (+15m)",
        )
        for key, label, color, ls, lw in series_spec:
            if key in blob:
                y_model = blob[key][start_i:end_i, h_idx, n_idx]
                ax.plot(
                    ts_slice,
                    y_model,
                    color=color,
                    linestyle=ls,
                    linewidth=lw,
                    alpha=0.92,
                    label=label,
                )
                if key == "pred_stgnn" and q_peak_15 is not None and q_off_15 is not None:
                    hw = np.where(peak_slice, q_peak_15, q_off_15)
                    ax.fill_between(
                        ts_slice,
                        np.clip(y_model - hw, 0.0, 100.0),
                        np.clip(y_model + hw, 0.0, 100.0),
                        color="#10B981",
                        alpha=0.18,
                        label="Mondrian 90% PI",
                    )

        ax.fill_between(
            ts_slice,
            0,
            100,
            where=peak_slice,
            color="#FEF3C7",
            alpha=0.40,
            label="IST Peak Hours",
        )
        ax.set_ylabel("Congestion (%)", fontsize=9.5)
        ax.set_title(
            f"{jid} — {jname} (+15 min Horizon Forecast)", fontsize=10.5, fontweight="bold"
        )
        ax.set_ylim(0, 100)

    axes[0].legend(frameon=False, ncol=6, fontsize=7.8, loc="upper left")
    axes[-1].xaxis.set_major_formatter(mdates.DateFormatter("%d %b %H:%M", tz=IST_TZ))
    axes[-1].set_xlabel("Time (IST — Asia/Kolkata)", fontsize=9.5)
    fig.suptitle(
        "Nagpur 15-Minute Ahead Congestion Forecast Trace & 90% Conformal Band",
        fontsize=13,
        fontweight="bold",
        y=0.98,
    )
    fig.text(
        0.5,
        0.925,
        _provenance_subtitle(data_source, is_live_data),
        ha="center",
        fontsize=8.4,
        color="#475569",
    )
    fig.tight_layout(rect=[0.0, 0.01, 1.0, 0.90])
    out_path.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(out_path, dpi=300)
    plt.close(fig)
    return out_path


def _run_ablation_one_seed(args: dict[str, Any]) -> dict[str, Any]:
    """Top-level picklable worker executing paired Road A vs Identity I for one seed."""
    model_seed = int(args["model_seed"])
    canonical_seed = int(args["canonical_seed"])
    is_canonical = model_seed == canonical_seed
    epochs = int(args["epochs"])
    patience = int(args["patience"])
    block_size = int(args["block_size"])
    n_boot = int(args["n_boot"])
    reuse_road = bool(args["reuse_road_checkpoint"])
    ckpt_dir = Path(args["ckpt_dir"])

    dataset = load_forecasting_dataset(
        parquet_dir=args["parquet_dir"],
        allow_synthetic_fallback=bool(args["allow_synthetic_fallback"]),
        synthetic_days=int(args["synthetic_days"]),
        seed=int(args["data_seed"]),
    )

    trained: dict[str, Any] = {}
    preds: dict[str, np.ndarray] = {}
    for adj_mode in ("road", "identity"):
        t0 = time.perf_counter()
        set_global_seed(model_seed)
        model = NagpurSTGNN(
            adj=dataset.graph.get_adjacency(adj_mode),
            num_nodes=dataset.graph.num_nodes,
            in_features=len(dataset.feature_names),
            horizon=dataset.horizon,
            adj_mode=adj_mode,
        )
        ckpt_name = (
            f"stgnn_{adj_mode}.pt"
            if is_canonical
            else f"stgnn_{adj_mode}_s{model_seed}.pt"
        )
        ckpt_path = ckpt_dir / ckpt_name
        reused = False
        if adj_mode == "road" and reuse_road and ckpt_path.exists():
            blob = torch.load(ckpt_path, map_location="cpu", weights_only=True)
            meta = blob.get("meta", {})
            if (
                blob.get("config") == model.config_dict()
                and meta.get("seed") == model_seed
                and meta.get("max_epochs") == epochs
            ):
                model.load_state_dict(blob["state_dict"])
                model.eval()
                train_info = dict(meta)
                reused = True

        if not reused:
            model, train_info = train_torch_model(
                model, dataset, epochs=epochs, patience=patience, seed=model_seed
            )
            save_torch_checkpoint(
                model,
                dataset.scaler,
                dataset.graph.node_ids,
                ckpt_path,
                extra_meta=train_info,
            )

        train_sec = time.perf_counter() - t0
        test_pred = predict_torch_model(model, dataset.test.X, dataset.scaler)
        preds[adj_mode] = test_pred
        trained[adj_mode] = {
            "metrics": evaluate_predictions(dataset.test.Y, test_pred, dataset.test.is_peak),
            "train_time_sec": round(train_sec, 3),
            "reused_checkpoint": reused,
            "details": {**model.config_dict(), **train_info},
        }

    peak_mask = dataset.test.is_peak
    paired_boot = {
        "overall": _bootstrap_regime_breakdown(
            dataset.test.Y,
            preds["identity"],
            preds["road"],
            None,
            block_size=block_size,
            n_boot=n_boot,
            seed=model_seed,
        ),
        "peak": _bootstrap_regime_breakdown(
            dataset.test.Y,
            preds["identity"],
            preds["road"],
            peak_mask,
            block_size=block_size,
            n_boot=n_boot,
            seed=model_seed + 100,
        ),
        "offpeak": _bootstrap_regime_breakdown(
            dataset.test.Y,
            preds["identity"],
            preds["road"],
            ~peak_mask,
            block_size=block_size,
            n_boot=n_boot,
            seed=model_seed + 200,
        ),
    }

    return {
        "seed": model_seed,
        "models": trained,
        "preds": preds,
        "paired_bootstrap": paired_boot,
    }


def run_ablation(
    *,
    parquet_dir: Path | str | None = DEFAULT_PARQUET_DIR,
    allow_synthetic_fallback: bool = True,
    synthetic_days: int = 21,
    seed: int = 42,
    seeds: tuple[int, ...] | None = None,
    epochs: int = 45,
    patience: int = 10,
    block_size: int = 6,
    n_boot: int = 2000,
    workers: int = 1,
    results_dir: Path | str = DEFAULT_RESULTS_DIR,
    out_json: Path | str | None = None,
    generate_plots: bool = True,
    reuse_road_checkpoint: bool = False,
) -> dict[str, Any]:
    """Compare STGNN(Road Graph A) vs STGNN(Identity I) across 1+ seeds with bootstrap 95% CIs."""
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
            "parquet_dir": str(parquet_dir) if parquet_dir is not None else None,
            "allow_synthetic_fallback": allow_synthetic_fallback,
            "synthetic_days": synthetic_days,
            "epochs": epochs,
            "patience": patience,
            "block_size": block_size,
            "n_boot": n_boot,
            "reuse_road_checkpoint": reuse_road_checkpoint,
            "ckpt_dir": str(ckpt_dir),
        }
        for s in seed_tuple
    ]

    max_workers = max(1, min(int(workers), len(tasks)))
    if max_workers > 1:
        with ProcessPoolExecutor(max_workers=max_workers) as pool:
            seed_outputs = list(pool.map(_run_ablation_one_seed, tasks))
    else:
        seed_outputs = [_run_ablation_one_seed(t) for t in tasks]

    by_seed = {out["seed"]: out for out in seed_outputs}
    canonical = by_seed[canonical_seed]

    # When multi-seed, compute mean-prediction paired bootstrap + mean±std across seeds
    if len(seed_tuple) > 1:
        mean_pred_road = np.mean([by_seed[s]["preds"]["road"] for s in seed_tuple], axis=0)
        mean_pred_ident = np.mean([by_seed[s]["preds"]["identity"] for s in seed_tuple], axis=0)
        peak_mask = dataset.test.is_peak
        paired_boot_primary = {
            "overall": _bootstrap_regime_breakdown(
                dataset.test.Y,
                mean_pred_ident,
                mean_pred_road,
                None,
                block_size=block_size,
                n_boot=n_boot,
                seed=canonical_seed,
            ),
            "peak": _bootstrap_regime_breakdown(
                dataset.test.Y,
                mean_pred_ident,
                mean_pred_road,
                peak_mask,
                block_size=block_size,
                n_boot=n_boot,
                seed=canonical_seed + 100,
            ),
            "offpeak": _bootstrap_regime_breakdown(
                dataset.test.Y,
                mean_pred_ident,
                mean_pred_road,
                ~peak_mask,
                block_size=block_size,
                n_boot=n_boot,
                seed=canonical_seed + 200,
            ),
        }
    else:
        paired_boot_primary = canonical["paired_bootstrap"]

    def _agg_seed_delta(regime_key: str, horizon_key: str | None = None) -> dict[str, float]:
        vals_r, vals_i, vals_d = [], [], []
        for s in seed_tuple:
            node = (
                by_seed[s]["paired_bootstrap"][regime_key]["overall"]
                if horizon_key is None
                else by_seed[s]["paired_bootstrap"][regime_key]["by_horizon"][horizon_key]
            )
            vals_r.append(node["mae_road"])
            vals_i.append(node["mae_identity"])
            vals_d.append(node["delta_mae"])
        return {
            "mae_road_mean": round(float(np.mean(vals_r)), 4),
            "mae_road_std": round(float(np.std(vals_r, ddof=0)), 4),
            "mae_identity_mean": round(float(np.mean(vals_i)), 4),
            "mae_identity_std": round(float(np.std(vals_i, ddof=0)), 4),
            "delta_mae_mean": round(float(np.mean(vals_d)), 4),
            "delta_mae_std": round(float(np.std(vals_d, ddof=0)), 4),
        }

    multi_seed_block = {
        "seeds": list(seed_tuple),
        "per_seed": {
            str(s): {
                "paired_bootstrap_mae_diff": by_seed[s]["paired_bootstrap"],
                "road_best_epoch": by_seed[s]["models"]["road"]["details"]["best_epoch"],
                "identity_best_epoch": by_seed[s]["models"]["identity"]["details"]["best_epoch"],
            }
            for s in seed_tuple
        },
        "summary": {
            "overall": _agg_seed_delta("overall"),
            "peak": _agg_seed_delta("peak"),
            "peak_5m": _agg_seed_delta("peak", "5m"),
            "peak_10m": _agg_seed_delta("peak", "10m"),
            "peak_15m": _agg_seed_delta("peak", "15m"),
            "offpeak": _agg_seed_delta("offpeak"),
        },
    }

    payload: dict[str, Any] = {
        "ablation": "spatial_spillover_road_graph_vs_identity",
        "seed": canonical_seed,
        "seeds": list(seed_tuple),
        "data_seed": data_seed,
        "param_count_parity": (
            canonical["models"]["road"]["details"]["param_count"]
            == canonical["models"]["identity"]["details"]["param_count"]
        ),
        "dataset": dataset.summary(),
        "models": canonical["models"],
        "paired_bootstrap_mae_diff": paired_boot_primary,
        "multi_seed": multi_seed_block,
        "peak_vs_offpeak_delta_gap": round(
            paired_boot_primary["peak"]["overall"]["delta_mae"]
            - paired_boot_primary["offpeak"]["overall"]["delta_mae"],
            4,
        ),
    }

    json_path = Path(out_json) if out_json is not None else out_dir / "ablation_results.json"
    json_path.parent.mkdir(parents=True, exist_ok=True)
    json_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")

    generated_charts: list[str] = []
    if generate_plots:
        ablation_png = generate_ablation_plot(
            payload, out_dir / "spatial_ablation_peak_vs_offpeak.png"
        )
        generated_charts.append(_display_path(ablation_png))

        bench_json = out_dir / "benchmark_results.json"
        conformal_quantiles: dict[str, dict[str, float]] | None = None
        if bench_json.exists():
            bench_data = json.loads(bench_json.read_text(encoding="utf-8"))
            conformal_quantiles = (bench_data.get("conformal_calibration") or {}).get("quantiles")
            bench_png = generate_benchmark_plot(
                bench_data, out_dir / "benchmark_horizon_comparison.png"
            )
            generated_charts.append(_display_path(bench_png))

        preds_npz = out_dir / "test_predictions.npz"
        if preds_npz.exists():
            trace_png = generate_trace_plot(
                preds_npz,
                dataset.graph,
                data_source=dataset.data_source,
                is_live_data=dataset.is_live_data,
                conformal_quantiles=conformal_quantiles,
                out_path=out_dir / "nagpur_forecast_sample_trace.png",
            )
            generated_charts.append(_display_path(trace_png))

    payload["charts"] = generated_charts
    json_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    return payload


def format_ablation_table(results: dict[str, Any]) -> str:
    """Format a concise console summary of Road Graph A vs Identity I paired bootstrap CIs."""
    ds = results["dataset"]
    boot = results["paired_bootstrap_mae_diff"]
    seeds = results.get("seeds", [results["seed"]])
    header = (
        "| Regime | Samples | Identity I MAE | Road A MAE | "
        "ΔMAE (I − A) [95% Block-Boot CI] | % Gain | Sig (95%) |"
    )
    lines = [
        f"Ablation Dataset: {ds['data_source']} (is_live_data={ds['is_live_data']}, seeds={seeds})",
        header,
        "| --- | ---: | ---: | ---: | --- | ---: | :---: |",
    ]
    rows = [
        ("Overall", boot["overall"]["overall"]),
        ("Peak (IST)", boot["peak"]["overall"]),
        ("Peak +5m", boot["peak"]["by_horizon"]["5m"]),
        ("Peak +10m", boot["peak"]["by_horizon"]["10m"]),
        ("Peak +15m", boot["peak"]["by_horizon"]["15m"]),
        ("Off-Peak", boot["offpeak"]["overall"]),
    ]
    for label, b in rows:
        lines.append(
            f"| {label} | {b['n_timestamps']} | {b['mae_identity']:.4f} | {b['mae_road']:.4f} "
            f"| {b['delta_mae']:+.4f} [{b['ci95_low']:+.4f}, {b['ci95_high']:+.4f}] "
            f"| {b['pct_improvement']:+.2f}% | {'YES' if b['significant_95'] else 'no'} |"
        )
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run STGNN Spatial Spillover Ablation & Plots")
    parser.add_argument("--parquet-dir", type=Path, default=DEFAULT_PARQUET_DIR)
    parser.add_argument("--no-synthetic-fallback", action="store_true")
    parser.add_argument("--synthetic-days", type=int, default=21)
    parser.add_argument("--epochs", type=int, default=45)
    parser.add_argument("--patience", type=int, default=10)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--seeds", type=int, nargs="+", default=None)
    parser.add_argument("--workers", type=int, default=1)
    parser.add_argument("--block-size", type=int, default=6)
    parser.add_argument("--n-boot", type=int, default=2000)
    parser.add_argument("--results-dir", type=Path, default=DEFAULT_RESULTS_DIR)
    parser.add_argument("--out-json", type=Path, default=None)
    parser.add_argument("--no-plots", action="store_true")
    parser.add_argument("--reuse-road-ckpt", action="store_true")
    args = parser.parse_args(argv)

    res = run_ablation(
        parquet_dir=args.parquet_dir,
        allow_synthetic_fallback=not args.no_synthetic_fallback,
        synthetic_days=args.synthetic_days,
        seed=args.seed,
        seeds=tuple(args.seeds) if args.seeds else None,
        epochs=args.epochs,
        patience=args.patience,
        block_size=args.block_size,
        n_boot=args.n_boot,
        workers=args.workers,
        results_dir=args.results_dir,
        out_json=args.out_json,
        generate_plots=not args.no_plots,
        reuse_road_checkpoint=args.reuse_road_ckpt,
    )
    print(format_ablation_table(res))
    if res.get("charts"):
        print("Charts saved:", ", ".join(res["charts"]))
    return 0


__all__ = [
    "DEFAULT_ABLATION_JSON",
    "DEFAULT_BENCHMARK_JSON",
    "format_ablation_table",
    "generate_ablation_plot",
    "generate_benchmark_plot",
    "generate_trace_plot",
    "paired_block_bootstrap_mae_diff",
    "run_ablation",
]


if __name__ == "__main__":
    raise SystemExit(main())
