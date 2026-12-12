"""Nagpur road-network graph builder with Gaussian distance-kernel adjacency."""

from __future__ import annotations

import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

import numpy as np

EARTH_RADIUS_KM = 6371.0
REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_NAGPUR_CONFIG = REPO_ROOT / "config" / "cities" / "nagpur.json"

AdjacencyMode = Literal["road", "identity"]


@dataclass(frozen=True)
class NagpurRoadGraph:
    """Immutable 16-node Nagpur corridor graph and normalized adjacency matrices."""

    nodes: tuple[dict[str, Any], ...]
    node_ids: tuple[str, ...]
    node_index: dict[str, int]
    dist_km: np.ndarray  # (N, N) float64 Haversine distance in km
    weighted_adj: np.ndarray  # (N, N) float32 symmetric Gaussian-kernel W (zero diagonal)
    norm_adj: np.ndarray  # (N, N) float32 D^{-1/2} (W + I) D^{-1/2}
    identity_adj: np.ndarray  # (N, N) float32 exact I_N for spatial ablation
    edges: tuple[tuple[int, int, float, float], ...]  # (u, v, dist_km, weight), u < v
    k: int
    sigma_km: float

    @property
    def num_nodes(self) -> int:
        return len(self.node_ids)

    def get_adjacency(self, mode: AdjacencyMode = "road") -> np.ndarray:
        """Return normalized road adjacency (`road`) or identity matrix (`identity`)."""
        if mode == "road":
            return self.norm_adj.copy()
        if mode == "identity":
            return self.identity_adj.copy()
        raise ValueError(f"Unsupported adjacency mode {mode!r}; expected 'road' or 'identity'")

    def neighbor_transition_matrix(self) -> np.ndarray:
        """Row-normalized off-diagonal neighbor weights P (zero diagonal) for spillover."""
        w = self.weighted_adj.astype(np.float64)
        row_sums = w.sum(axis=1, keepdims=True)
        return np.divide(w, row_sums, out=np.zeros_like(w), where=row_sums > 0.0)

    def connected_components(self) -> int:
        """Count connected components of the undirected weighted graph."""
        n = self.num_nodes
        visited = [False] * n
        components = 0
        for start in range(n):
            if visited[start]:
                continue
            components += 1
            stack = [start]
            while stack:
                u = stack.pop()
                if visited[u]:
                    continue
                visited[u] = True
                for v in np.flatnonzero(self.weighted_adj[u] > 0.0):
                    if not visited[int(v)]:
                        stack.append(int(v))
        return components


def haversine_km(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    """Great-circle distance in kilometres between two WGS84 points."""
    d_lat = math.radians(lat2 - lat1)
    d_lng = math.radians(lng2 - lng1)
    a = (
        math.sin(d_lat / 2.0) ** 2
        + math.cos(math.radians(lat1))
        * math.cos(math.radians(lat2))
        * math.sin(d_lng / 2.0) ** 2
    )
    a = min(1.0, max(0.0, a))
    return EARTH_RADIUS_KM * 2.0 * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))


def load_nagpur_key_junctions(
    config_path: Path | str = DEFAULT_NAGPUR_CONFIG,
) -> list[dict[str, Any]]:
    """Load TomTom-polled `key: true` junctions from `nagpur.json` in canonical ID order."""
    path = Path(config_path)
    if not path.exists():
        raise FileNotFoundError(f"Nagpur city config not found: {path}")

    raw = json.loads(path.read_text(encoding="utf-8"))
    key_junctions = [j for j in raw.get("junctions", []) if j.get("key") is True]
    if len(key_junctions) < 2:
        raise ValueError(f"Expected >= 2 key junctions in {path}, found {len(key_junctions)}")

    for j in key_junctions:
        if not j.get("id") or not (
            math.isfinite(float(j.get("lat", math.nan)))
            and math.isfinite(float(j.get("lng", math.nan)))
        ):
            raise ValueError(f"Invalid junction coordinate record: {j!r}")

    return sorted(key_junctions, key=lambda item: str(item["id"]))


def pairwise_distance_matrix(nodes: list[dict[str, Any]]) -> np.ndarray:
    """Compute symmetric `(N, N)` Haversine distance matrix in kilometres."""
    n = len(nodes)
    dist = np.zeros((n, n), dtype=np.float64)
    for i in range(n):
        lat_i, lng_i = float(nodes[i]["lat"]), float(nodes[i]["lng"])
        for j in range(i + 1, n):
            d = haversine_km(lat_i, lng_i, float(nodes[j]["lat"]), float(nodes[j]["lng"]))
            dist[i, j] = d
            dist[j, i] = d
    return dist


def build_gaussian_knn_adjacency(
    dist_km: np.ndarray,
    *,
    k: int = 3,
    sigma_km: float | None = None,
) -> tuple[np.ndarray, float]:
    """Build symmetric k-NN weighted adjacency `W_ij = exp(-d_ij^2 / sigma^2)` (zero diagonal).

    Default `sigma_km` follows DCRNN/STGNN convention: standard deviation of all off-diagonal
    pairwise distances so outer highway nodes (e.g. J005 Hingna T-Point at 3.06 km) retain
    non-vanishing edge weights.
    """
    d = np.asarray(dist_km, dtype=np.float64)
    if d.ndim != 2 or d.shape[0] != d.shape[1]:
        raise ValueError(f"dist_km must be square 2D array, got shape {d.shape}")
    n = d.shape[0]
    if n < 2 or not (1 <= k < n):
        raise ValueError(f"Invalid k={k} for N={n} nodes (require 1 <= k < N)")
    if np.any(d < 0.0) or not np.all(np.isfinite(d)):
        raise ValueError("dist_km must contain finite non-negative distances")

    mask = np.zeros((n, n), dtype=bool)
    for i in range(n):
        order = np.argsort(np.where(np.arange(n) == i, np.inf, d[i]))
        nbrs = order[:k]
        mask[i, nbrs] = True
        mask[nbrs, i] = True

    if sigma_km is None:
        off_diag = d[~np.eye(n, dtype=bool)]
        sigma = float(np.std(off_diag))
        sigma = max(sigma, 1e-6)
    else:
        sigma = float(sigma_km)
        if not math.isfinite(sigma) or sigma <= 0.0:
            raise ValueError(f"sigma_km must be positive and finite, got {sigma_km!r}")

    w = np.zeros((n, n), dtype=np.float64)
    w[mask] = np.exp(-((d[mask] / sigma) ** 2))
    np.fill_diagonal(w, 0.0)
    w = 0.5 * (w + w.T)
    return w.astype(np.float32), sigma


def symmetric_normalize(adj: np.ndarray, *, add_self_loops: bool = True) -> np.ndarray:
    """Compute symmetric GCN normalization `D^{-1/2} (A + I) D^{-1/2}`."""
    a = np.asarray(adj, dtype=np.float64)
    if a.ndim != 2 or a.shape[0] != a.shape[1]:
        raise ValueError(f"adj must be square 2D array, got shape {a.shape}")
    if np.any(a < 0.0) or not np.all(np.isfinite(a)):
        raise ValueError("adj must contain finite non-negative weights")

    n = a.shape[0]
    a_tilde = a + np.eye(n, dtype=np.float64) if add_self_loops else a.copy()
    deg = a_tilde.sum(axis=1)
    d_inv_sqrt = np.zeros_like(deg)
    np.power(deg, -0.5, out=d_inv_sqrt, where=deg > 0.0)
    a_hat = (d_inv_sqrt[:, None] * a_tilde) * d_inv_sqrt[None, :]
    a_hat = 0.5 * (a_hat + a_hat.T)
    return a_hat.astype(np.float32)


def build_nagpur_graph(
    *,
    config_path: Path | str = DEFAULT_NAGPUR_CONFIG,
    k: int = 3,
    sigma_km: float | None = None,
) -> NagpurRoadGraph:
    """Construct the 16-node Nagpur road graph from `config/cities/nagpur.json`."""
    nodes = load_nagpur_key_junctions(config_path)
    node_ids = tuple(str(j["id"]) for j in nodes)
    node_index = {jid: idx for idx, jid in enumerate(node_ids)}
    dist_km = pairwise_distance_matrix(nodes)
    weighted_adj, sigma = build_gaussian_knn_adjacency(dist_km, k=k, sigma_km=sigma_km)
    norm_adj = symmetric_normalize(weighted_adj, add_self_loops=True)
    identity_adj = np.eye(len(nodes), dtype=np.float32)

    edges: list[tuple[int, int, float, float]] = []
    for u in range(len(nodes)):
        for v in range(u + 1, len(nodes)):
            if weighted_adj[u, v] > 0.0:
                edges.append((u, v, float(dist_km[u, v]), float(weighted_adj[u, v])))

    return NagpurRoadGraph(
        nodes=tuple(nodes),
        node_ids=node_ids,
        node_index=node_index,
        dist_km=dist_km,
        weighted_adj=weighted_adj,
        norm_adj=norm_adj,
        identity_adj=identity_adj,
        edges=tuple(edges),
        k=k,
        sigma_km=sigma,
    )
