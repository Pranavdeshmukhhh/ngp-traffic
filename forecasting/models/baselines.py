"""Fair non-spatial baselines: Naive Persistence, XGBoost, and Temporal-only GRU."""

from __future__ import annotations

import json
import zipfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
import torch
import torch.nn as nn

from forecasting.dataset import HORIZON_STEPS, TARGET_FEATURE_INDEX, FeatureScaler


class NaivePersistenceBaseline:
    """Predicts last observed congestion `y_hat(t + h) = congestion(t)` for all horizons."""

    def __init__(self, horizon: int = HORIZON_STEPS) -> None:
        self.horizon = horizon

    def predict(self, x_scaled: np.ndarray, scaler: FeatureScaler) -> np.ndarray:
        last_z = x_scaled[:, -1, :, TARGET_FEATURE_INDEX]
        last_cong = scaler.inverse_transform_congestion(last_z)
        preds = np.repeat(last_cong[:, None, :], self.horizon, axis=1)
        return np.clip(preds, 0.0, 100.0).astype(np.float32)


def extract_node_tabular_features(x_scaled: np.ndarray) -> np.ndarray:
    """Flatten `(B, L, N, F)` to per-node lag/cyclical `(B * N, D)` with zero spatial mixing."""
    if x_scaled.ndim != 4:
        raise ValueError(f"Expected 4D (B, L, N, F) array, got shape {x_scaled.shape}")
    bsz, lookback, num_nodes, n_feat = x_scaled.shape
    if lookback < 4:
        raise ValueError(f"Need lookback >= 4 for lag/delta features, got {lookback}")
    if n_feat < 9:
        raise ValueError(f"Expected >= 9 aligned features, got {n_feat}")

    x_bn = np.transpose(x_scaled, (0, 2, 1, 3)).astype(np.float32, copy=False)  # (B, N, L, F)
    cong_lags = x_bn[:, :, :, 0]  # (B, N, L)
    speed_lags = x_bn[:, :, -3:, 1]  # (B, N, 3)

    d1 = (cong_lags[:, :, -1] - cong_lags[:, :, -2])[..., None]
    d3 = (cong_lags[:, :, -1] - cong_lags[:, :, -4])[..., None]
    win6 = min(6, lookback)
    mean_6 = cong_lags[:, :, -win6:].mean(axis=2, keepdims=True)
    std_6 = cong_lags[:, :, -win6:].std(axis=2, keepdims=True)
    mean_all = cong_lags.mean(axis=2, keepdims=True)

    precip_last = x_bn[:, :, -1:, 2]
    precip_mean3 = x_bn[:, :, -3:, 2].mean(axis=2, keepdims=True)
    inc_last = x_bn[:, :, -1:, 3]
    inc_any3 = (x_bn[:, :, -3:, 3].max(axis=2, keepdims=True) > 0.0).astype(np.float32)

    cal_feats = x_bn[:, :, -1, 4:9]  # sin_tod, cos_tod, sin_dow, cos_dow, is_weekend
    node_onehot = np.broadcast_to(
        np.eye(num_nodes, dtype=np.float32)[None, :, :], (bsz, num_nodes, num_nodes)
    )

    feats = np.concatenate(
        [
            cong_lags,
            speed_lags,
            d1,
            d3,
            mean_6,
            std_6,
            mean_all,
            precip_last,
            precip_mean3,
            inc_last,
            inc_any3,
            cal_feats,
            node_onehot,
        ],
        axis=-1,
    )
    return feats.reshape(bsz * num_nodes, -1).astype(np.float32, copy=False)


@dataclass
class XGBoostMultiHorizonBaseline:
    """Direct multi-horizon XGBoost regressor operating independently per junction."""

    horizon: int = HORIZON_STEPS
    n_estimators: int = 350
    max_depth: int = 6
    learning_rate: float = 0.05
    subsample: float = 0.8
    colsample_bytree: float = 0.8
    reg_lambda: float = 1.0
    early_stopping_rounds: int = 25
    seed: int = 42
    n_jobs: int = 4
    models: list[Any] = field(default_factory=list)
    best_iterations: list[int] = field(default_factory=list)

    def fit(
        self,
        train_x: np.ndarray,
        train_y: np.ndarray,
        val_x: np.ndarray,
        val_y: np.ndarray,
    ) -> XGBoostMultiHorizonBaseline:
        import xgboost as xgb

        x_tr = extract_node_tabular_features(train_x)
        x_va = extract_node_tabular_features(val_x)
        self.models = []
        self.best_iterations = []

        for h in range(self.horizon):
            y_tr = train_y[:, h, :].reshape(-1).astype(np.float32)
            y_va = val_y[:, h, :].reshape(-1).astype(np.float32)
            reg = xgb.XGBRegressor(
                n_estimators=self.n_estimators,
                max_depth=self.max_depth,
                learning_rate=self.learning_rate,
                subsample=self.subsample,
                colsample_bytree=self.colsample_bytree,
                reg_lambda=self.reg_lambda,
                tree_method="hist",
                objective="reg:squarederror",
                eval_metric="mae",
                early_stopping_rounds=self.early_stopping_rounds,
                random_state=self.seed + h,
                n_jobs=self.n_jobs,
            )
            reg.fit(x_tr, y_tr, eval_set=[(x_va, y_va)], verbose=False)
            self.models.append(reg)
            best_it = getattr(reg, "best_iteration", None)
            self.best_iterations.append(int(best_it) if best_it is not None else -1)
        return self

    def predict(self, x_scaled: np.ndarray) -> np.ndarray:
        if len(self.models) != self.horizon:
            raise RuntimeError("XGBoostMultiHorizonBaseline must be fitted or loaded first")
        bsz, _, num_nodes, _ = x_scaled.shape
        x_tab = extract_node_tabular_features(x_scaled)
        preds = np.empty((bsz, self.horizon, num_nodes), dtype=np.float32)
        for h, reg in enumerate(self.models):
            best_it = self.best_iterations[h] if h < len(self.best_iterations) else -1
            it_range = (0, best_it + 1) if best_it >= 0 else (0, 0)
            raw = reg.get_booster().inplace_predict(x_tab, iteration_range=it_range)
            preds[:, h, :] = np.asarray(raw, dtype=np.float32).reshape(bsz, num_nodes)
        return np.clip(preds, 0.0, 100.0)

    def save(self, path: Path | str) -> Path:
        """Save all horizon boosters in pickle-free UBJ format inside a single zip archive."""
        out_path = Path(path)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        meta = {
            "horizon": self.horizon,
            "n_estimators": self.n_estimators,
            "max_depth": self.max_depth,
            "learning_rate": self.learning_rate,
            "subsample": self.subsample,
            "colsample_bytree": self.colsample_bytree,
            "reg_lambda": self.reg_lambda,
            "early_stopping_rounds": self.early_stopping_rounds,
            "seed": self.seed,
            "best_iterations": self.best_iterations,
        }
        with zipfile.ZipFile(out_path, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("meta.json", json.dumps(meta, indent=2))
            for h, reg in enumerate(self.models):
                zf.writestr(f"h{h}.ubj", bytes(reg.get_booster().save_raw("ubj")))
        return out_path

    @classmethod
    def load(cls, path: Path | str, *, n_jobs: int = 1) -> XGBoostMultiHorizonBaseline:
        import xgboost as xgb

        with zipfile.ZipFile(Path(path), mode="r") as zf:
            meta = json.loads(zf.read("meta.json").decode("utf-8"))
            inst = cls(
                horizon=int(meta["horizon"]),
                n_estimators=int(meta["n_estimators"]),
                max_depth=int(meta["max_depth"]),
                learning_rate=float(meta["learning_rate"]),
                subsample=float(meta["subsample"]),
                colsample_bytree=float(meta["colsample_bytree"]),
                reg_lambda=float(meta["reg_lambda"]),
                early_stopping_rounds=int(meta["early_stopping_rounds"]),
                seed=int(meta["seed"]),
                n_jobs=n_jobs,
                best_iterations=[int(i) for i in meta.get("best_iterations", [])],
            )
            models: list[Any] = []
            for h in range(inst.horizon):
                reg = xgb.XGBRegressor(n_jobs=n_jobs)
                booster = xgb.Booster({"nthread": n_jobs})
                booster.load_model(bytearray(zf.read(f"h{h}.ubj")))
                reg._Booster = booster
                models.append(reg)
            inst.models = models
        return inst


class TemporalGRUBaseline(nn.Module):
    """Per-node temporal GRU forecasting baseline with zero spatial message passing."""

    def __init__(
        self,
        *,
        num_nodes: int = 16,
        in_features: int = 9,
        horizon: int = HORIZON_STEPS,
        node_emb_dim: int = 8,
        hidden_dim: int = 64,
        num_layers: int = 1,
        dropout: float = 0.1,
    ) -> None:
        super().__init__()
        self.num_nodes = num_nodes
        self.in_features = in_features
        self.horizon = horizon
        self.node_emb_dim = node_emb_dim
        self.hidden_dim = hidden_dim
        self.num_layers = num_layers
        self.dropout = dropout

        self.node_emb = nn.Embedding(num_nodes, node_emb_dim)
        self.gru = nn.GRU(
            input_size=in_features + node_emb_dim,
            hidden_size=hidden_dim,
            num_layers=num_layers,
            batch_first=True,
            dropout=dropout if num_layers > 1 else 0.0,
        )
        self.head = nn.Sequential(
            nn.Dropout(dropout),
            nn.Linear(hidden_dim, hidden_dim // 2),
            nn.ReLU(),
            nn.Linear(hidden_dim // 2, horizon),
        )

    def config_dict(self) -> dict[str, Any]:
        return {
            "num_nodes": self.num_nodes,
            "in_features": self.in_features,
            "horizon": self.horizon,
            "node_emb_dim": self.node_emb_dim,
            "hidden_dim": self.hidden_dim,
            "num_layers": self.num_layers,
            "dropout": self.dropout,
        }

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        """Map `(B, L, N, F)` standardized window -> `(B, H, N)` standardized congestion."""
        bsz, lookback, num_nodes, n_feat = x.shape
        x_bn = x.permute(0, 2, 1, 3).reshape(bsz * num_nodes, lookback, n_feat)
        node_ids = torch.arange(num_nodes, device=x.device).repeat(bsz)
        emb = self.node_emb(node_ids).unsqueeze(1).expand(-1, lookback, -1)
        gru_out, _ = self.gru(torch.cat([x_bn, emb], dim=-1))
        delta = self.head(gru_out[:, -1, :]).reshape(bsz, num_nodes, self.horizon).permute(0, 2, 1)
        anchor = x[:, -1:, :, TARGET_FEATURE_INDEX]
        return anchor + delta
