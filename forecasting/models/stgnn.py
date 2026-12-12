"""Lightweight CPU-runnable Spatio-Temporal Graph Neural Network for Nagpur traffic."""

from __future__ import annotations

from typing import Any

import numpy as np
import torch
import torch.nn as nn

from forecasting.dataset import HORIZON_STEPS, TARGET_FEATURE_INDEX


class CausalTempConv1d(nn.Module):
    """Gated causal 1D temporal convolution (GLU) preserving sequence length without lookahead."""

    def __init__(self, channels: int, kernel_size: int = 3, dropout: float = 0.1) -> None:
        super().__init__()
        self.pad = kernel_size - 1
        self.conv = nn.Conv1d(channels, channels * 2, kernel_size=kernel_size)
        self.norm = nn.LayerNorm(channels)
        self.dropout = nn.Dropout(dropout)

    def forward(self, h: torch.Tensor) -> torch.Tensor:
        # h: (B, L, N, C) -> apply causal 1D conv along L independently per node
        bsz, lookback, num_nodes, channels = h.shape
        x = h.permute(0, 2, 3, 1).reshape(bsz * num_nodes, channels, lookback)
        x = nn.functional.pad(x, (self.pad, 0))
        conv_out = self.conv(x)
        p, q = torch.chunk(conv_out, 2, dim=1)
        gated = p * torch.sigmoid(q)
        gated = gated.reshape(bsz, num_nodes, channels, lookback).permute(0, 3, 1, 2)
        return self.norm(h + self.dropout(gated))


class GatedGraphConv(nn.Module):
    """Regime-aware gated spatial Graph Convolution over fixed normalized adjacency `A_hat`.

    When `adj = I_N` (identity ablation), `A_hat @ H == H`, reducing strictly to an ego-node
    transformation with identical parameter count and zero cross-node message passing.
    """

    def __init__(self, channels: int, dropout: float = 0.1) -> None:
        super().__init__()
        self.msg_proj = nn.Linear(channels, channels)
        self.gate_proj = nn.Linear(channels * 2, channels)
        self.norm = nn.LayerNorm(channels)
        self.dropout = nn.Dropout(dropout)

    def forward(self, h: torch.Tensor, adj: torch.Tensor) -> torch.Tensor:
        # h: (B, L, N, C), adj: (N, N)
        agg = torch.einsum("ij,btjc->btic", adj, h)
        msg = nn.functional.gelu(self.msg_proj(agg))
        gate = torch.sigmoid(self.gate_proj(torch.cat([h, agg], dim=-1)))
        return self.norm(h + self.dropout(gate * msg))


class STBlock(nn.Module):
    """Residual Spatio-Temporal block: Causal Gated 1D-Conv -> multi-hop Gated Graph Conv."""

    def __init__(
        self,
        channels: int,
        kernel_size: int = 3,
        spatial_hops: int = 2,
        dropout: float = 0.1,
    ) -> None:
        super().__init__()
        self.temporal = CausalTempConv1d(channels, kernel_size=kernel_size, dropout=dropout)
        self.spatial_layers = nn.ModuleList(
            [GatedGraphConv(channels, dropout=dropout) for _ in range(spatial_hops)]
        )

    def forward(self, h: torch.Tensor, adj: torch.Tensor) -> torch.Tensor:
        h = self.temporal(h)
        for sp in self.spatial_layers:
            h = sp(h, adj)
        return h


class NagpurSTGNN(nn.Module):
    """Spatio-Temporal GNN (Causal 1D-Conv + 2-hop Gated GCN + 64-dim GRU + residual head)."""

    def __init__(
        self,
        adj: np.ndarray | torch.Tensor,
        *,
        num_nodes: int = 16,
        in_features: int = 9,
        horizon: int = HORIZON_STEPS,
        node_emb_dim: int = 8,
        hidden_dim: int = 32,
        gru_hidden_dim: int = 64,
        num_blocks: int = 1,
        spatial_hops: int = 2,
        kernel_size: int = 3,
        dropout: float = 0.1,
        adj_mode: str = "road",
    ) -> None:
        super().__init__()
        adj_t = torch.as_tensor(adj, dtype=torch.float32)
        if adj_t.shape != (num_nodes, num_nodes):
            raise ValueError(f"Expected adj shape ({num_nodes}, {num_nodes}), got {adj_t.shape}")

        self.num_nodes = num_nodes
        self.in_features = in_features
        self.horizon = horizon
        self.node_emb_dim = node_emb_dim
        self.hidden_dim = hidden_dim
        self.gru_hidden_dim = gru_hidden_dim
        self.num_blocks = num_blocks
        self.spatial_hops = spatial_hops
        self.kernel_size = kernel_size
        self.dropout = dropout
        self.adj_mode = adj_mode

        self.register_buffer("adj", adj_t)
        self.node_emb = nn.Embedding(num_nodes, node_emb_dim)
        self.in_proj = nn.Linear(in_features + node_emb_dim, hidden_dim)
        self.blocks = nn.ModuleList(
            [
                STBlock(
                    hidden_dim,
                    kernel_size=kernel_size,
                    spatial_hops=spatial_hops,
                    dropout=dropout,
                )
                for _ in range(num_blocks)
            ]
        )
        self.gru = nn.GRU(hidden_dim, gru_hidden_dim, num_layers=1, batch_first=True)
        fused_dim = gru_hidden_dim + hidden_dim
        self.head = nn.Sequential(
            nn.Dropout(dropout),
            nn.Linear(fused_dim, gru_hidden_dim),
            nn.GELU(),
            nn.Linear(gru_hidden_dim, horizon),
        )

    def config_dict(self) -> dict[str, Any]:
        return {
            "num_nodes": self.num_nodes,
            "in_features": self.in_features,
            "horizon": self.horizon,
            "node_emb_dim": self.node_emb_dim,
            "hidden_dim": self.hidden_dim,
            "gru_hidden_dim": self.gru_hidden_dim,
            "num_blocks": self.num_blocks,
            "spatial_hops": self.spatial_hops,
            "kernel_size": self.kernel_size,
            "dropout": self.dropout,
            "adj_mode": self.adj_mode,
        }

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        """Map `(B, L, N, F)` standardized window -> `(B, H, N)` standardized congestion."""
        bsz, lookback, num_nodes, _ = x.shape
        node_ids = torch.arange(num_nodes, device=x.device)
        emb = self.node_emb(node_ids).view(1, 1, num_nodes, self.node_emb_dim)
        emb = emb.expand(bsz, lookback, -1, -1)

        h = nn.functional.gelu(self.in_proj(torch.cat([x, emb], dim=-1)))
        adj = self.adj
        assert isinstance(adj, torch.Tensor)
        for block in self.blocks:
            h = block(h, adj)

        # Temporal GRU aggregation (64-dim capacity parity with TemporalGRUBaseline)
        h_seq = h.permute(0, 2, 1, 3).reshape(bsz * num_nodes, lookback, self.hidden_dim)
        gru_out, _ = self.gru(h_seq)
        last_gru = gru_out[:, -1, :].reshape(bsz, num_nodes, self.gru_hidden_dim)
        last_st = h[:, -1, :, :]  # (B, N, hidden_dim)

        fused = torch.cat([last_gru, last_st], dim=-1)  # (B, N, gru_hidden_dim + hidden_dim)
        delta = self.head(fused).permute(0, 2, 1)  # (B, H, N)
        anchor = x[:, -1:, :, TARGET_FEATURE_INDEX]
        return anchor + delta
