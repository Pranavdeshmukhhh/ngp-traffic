"""Lightweight FastAPI microservice serving 5/10/15-min Nagpur STGNN forecasts."""

from __future__ import annotations

import json
import math
import os
import time
from collections import deque
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated, Any, Literal

import numpy as np
import torch
from fastapi import Body, FastAPI, HTTPException, Query
from pydantic import BaseModel, Field

from forecasting.dataset import (
    FEATURE_NAMES,
    IST_TZ,
    LOOKBACK_STEPS,
    SYNTHETIC_DATA_SOURCE,
    FeatureScaler,
    build_panel_from_dataframe,
    generate_synthetic_nagpur_telemetry,
)
from forecasting.graph import NagpurRoadGraph, build_nagpur_graph
from forecasting.models.stgnn import NagpurSTGNN
from forecasting.train_bench import DEFAULT_BENCHMARK_JSON, DEFAULT_RESULTS_DIR

DEFAULT_CHECKPOINT_PATH = DEFAULT_RESULTS_DIR / "checkpoints" / "stgnn_road.pt"
HORIZON_TO_INDEX: dict[int, int] = {5: 0, 10: 1, 15: 2}
DEFAULT_HORIZON_MAE: dict[int, float] = {5: 1.9, 10: 2.3, 15: 2.5}


class ForecastRequest(BaseModel):
    """Optional request payload supporting Node.js `/api/state` snapshots or explicit windows."""

    city: str | None = None
    window: list[list[list[float]]] | None = None
    scaled: bool = False
    snapshot: dict[str, Any] | None = None


class NodeForecast(BaseModel):
    id: str
    name: str
    lat: float
    lng: float
    road_type: str
    predicted_congestion_pct: float = Field(ge=0.0, le=100.0)
    current_congestion_pct: float = Field(ge=0.0, le=100.0)
    delta_pct: float
    lower_pct: float = Field(ge=0.0, le=100.0)
    upper_pct: float = Field(ge=0.0, le=100.0)
    severity: Literal["clear", "moderate", "severe"]
    confidence: Literal["high", "medium", "low"]


class ForecastResponse(BaseModel):
    city: str
    horizon_min: Literal[5, 10, 15]
    generated_at: str
    model: str
    adj_mode: str
    is_live_data: bool
    data_source: str
    input_mode: Literal["live_snapshot", "explicit_window", "demo_window"]
    history_steps_observed: int
    bootstrap_seeded: bool
    live_junctions_present: int
    inference_latency_ms: float
    uncertainty_mae_pct: float
    nodes: list[NodeForecast]


def _classify_severity(congestion_pct: float) -> Literal["clear", "moderate", "severe"]:
    if congestion_pct >= 60.0:
        return "severe"
    if congestion_pct >= 35.0:
        return "moderate"
    return "clear"


def _haversine_m(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    d_lat = math.radians(lat2 - lat1)
    d_lng = math.radians(lng2 - lng1)
    a = (
        math.sin(d_lat / 2.0) ** 2
        + math.cos(math.radians(lat1))
        * math.cos(math.radians(lat2))
        * math.sin(d_lng / 2.0) ** 2
    )
    a = min(1.0, max(0.0, a))
    return 6371000.0 * 2.0 * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))


def _calendar_features_ist(dt_utc: datetime) -> tuple[float, float, float, float, float]:
    ist = dt_utc.astimezone(IST_TZ)
    tod_frac = (ist.hour * 60 + ist.minute) / (24.0 * 60.0)
    dow = float(ist.weekday())
    return (
        math.sin(2.0 * math.pi * tod_frac),
        math.cos(2.0 * math.pi * tod_frac),
        math.sin(2.0 * math.pi * dow / 7.0),
        math.cos(2.0 * math.pi * dow / 7.0),
        1.0 if dow >= 5.0 else 0.0,
    )


def _snapshot_to_frame(
    snapshot: dict[str, Any],
    graph: NagpurRoadGraph,
    fallback_frame: np.ndarray,
) -> tuple[np.ndarray, int, str]:
    """Extract one `(16, 9)` raw feature frame from Node.js `/api/state` JSON."""
    raw_ts = snapshot.get("updatedAt") or (snapshot.get("lastSuccessAt") or {}).get("flow")
    try:
        dt_utc = (
            datetime.fromisoformat(str(raw_ts).replace("Z", "+00:00")).astimezone(UTC)
            if raw_ts
            else datetime.now(UTC)
        )
    except ValueError:
        dt_utc = datetime.now(UTC)
    stamp_key = str(raw_ts or dt_utc.replace(second=0, microsecond=0).isoformat())

    stale_sources = set(snapshot.get("staleSources") or [])
    weather = snapshot.get("weather") or {}
    weather_stale = weather is None or "weather" in stale_sources
    precip_val = 0.0
    if not weather_stale and isinstance(weather, dict):
        raw_p = weather.get("precipitation", weather.get("weather_precip_mm", 0.0))
        try:
            precip_val = float(raw_p) if raw_p is not None and math.isfinite(float(raw_p)) else 0.0
        except (TypeError, ValueError):
            precip_val = 0.0

    feed_health = snapshot.get("feedHealth") or {}
    incidents_stale = bool(feed_health.get("incidentsStale", "incidents" in stale_sources))
    incidents = [] if incidents_stale else (snapshot.get("incidents") or [])

    junctions_by_id: dict[str, dict[str, Any]] = {}
    for item in snapshot.get("junctions") or []:
        if isinstance(item, dict) and item.get("id"):
            junctions_by_id[str(item["id"])] = item

    sin_tod, cos_tod, sin_dow, cos_dow, is_wknd = _calendar_features_ist(dt_utc)
    frame = fallback_frame.copy().astype(np.float32)
    live_count = 0

    for idx, node in enumerate(graph.nodes):
        jid = str(node["id"])
        lat, lng = float(node["lat"]), float(node["lng"])
        rec = junctions_by_id.get(jid)

        if rec is not None and not bool(rec.get("stale", False)):
            try:
                cong = float(rec.get("congestionPct", rec.get("congestion_pct", math.nan)))
                spd = float(rec.get("currentSpeed", rec.get("speed", math.nan)))
                ff = float(rec.get("freeFlowSpeed", rec.get("free_flow_speed", math.nan)))
            except (TypeError, ValueError):
                cong, spd, ff = math.nan, math.nan, math.nan
            if math.isfinite(cong):
                cong = min(100.0, max(0.0, cong))
                ratio = (
                    min(1.5, max(0.0, spd / ff))
                    if (math.isfinite(spd) and math.isfinite(ff) and ff > 0.0)
                    else max(0.0, 1.0 - cong / 100.0)
                )
                frame[idx, 0] = cong
                frame[idx, 1] = ratio
                live_count += 1

        inc_near = 0.0
        for inc in incidents:
            if not isinstance(inc, dict):
                continue
            i_lat, i_lng = inc.get("lat"), inc.get("lng")
            if i_lat is not None and i_lng is not None:
                try:
                    if _haversine_m(lat, lng, float(i_lat), float(i_lng)) <= 150.0:
                        inc_near = 1.0
                        break
                except (TypeError, ValueError):
                    continue

        frame[idx, 2] = precip_val
        frame[idx, 3] = inc_near
        frame[idx, 4] = sin_tod
        frame[idx, 5] = cos_tod
        frame[idx, 6] = sin_dow
        frame[idx, 7] = cos_dow
        frame[idx, 8] = is_wknd

    return frame, live_count, stamp_key


class ForecastService:
    """In-memory CPU inference service holding loaded NagpurSTGNN weights and ring buffer."""

    def __init__(
        self,
        checkpoint_path: Path | str = DEFAULT_CHECKPOINT_PATH,
        benchmark_json_path: Path | str = DEFAULT_BENCHMARK_JSON,
    ) -> None:
        self.checkpoint_path = Path(checkpoint_path)
        self.benchmark_json_path = Path(benchmark_json_path)
        self.graph: NagpurRoadGraph = build_nagpur_graph()
        self.model: NagpurSTGNN | None = None
        self.scaler: FeatureScaler | None = None
        self.adj_mode: str = "road"
        self.is_live_data: bool = False
        self.data_source: str = SYNTHETIC_DATA_SOURCE
        self.checkpoint_mb: float = 0.0
        self.horizon_mae: dict[int, float] = dict(DEFAULT_HORIZON_MAE)
        self._demo_raw_window: np.ndarray | None = None
        self._ring: deque[tuple[str, np.ndarray]] = deque(maxlen=LOOKBACK_STEPS)

    def load(self) -> None:
        """Load NagpurSTGNN checkpoint safely (`weights_only=True`) and benchmark metadata."""
        torch.set_num_threads(min(4, os.cpu_count() or 4))
        if not self.checkpoint_path.exists():
            self.model = None
            return

        blob = torch.load(self.checkpoint_path, map_location="cpu", weights_only=True)
        cfg = dict(blob["config"])
        state_dict = blob["state_dict"]
        model = NagpurSTGNN(adj=state_dict["adj"], **cfg)
        model.load_state_dict(state_dict)
        model.eval()

        self.model = model
        self.scaler = FeatureScaler.from_dict(blob["scaler"])
        self.adj_mode = str(cfg.get("adj_mode", "road"))
        self.checkpoint_mb = round(self.checkpoint_path.stat().st_size / (1024.0 * 1024.0), 4)

        if self.benchmark_json_path.exists():
            try:
                bench = json.loads(self.benchmark_json_path.read_text(encoding="utf-8"))
                ds = bench.get("dataset", {})
                self.is_live_data = bool(ds.get("is_live_data", False))
                self.data_source = str(ds.get("data_source", SYNTHETIC_DATA_SOURCE))
                stgnn_bh = bench.get("models", {}).get("stgnn", {}).get("metrics", {}).get(
                    "by_horizon", {}
                )
                for h_min in (5, 10, 15):
                    mae_val = stgnn_bh.get(f"{h_min}m", {}).get("mae")
                    if isinstance(mae_val, (int, float)) and math.isfinite(mae_val):
                        self.horizon_mae[h_min] = round(float(mae_val), 2)
            except (OSError, ValueError, KeyError):
                pass

    def _get_demo_raw_window(self) -> np.ndarray:
        if self._demo_raw_window is None:
            raw_df = generate_synthetic_nagpur_telemetry(self.graph, days=3, seed=42)
            panel = build_panel_from_dataframe(
                raw_df,
                self.graph,
                is_live_data=False,
                data_source=SYNTHETIC_DATA_SOURCE,
                provenance_note="serve demo window",
            )
            # Pick last finite 12-step window
            for end in range(len(panel.timestamps), LOOKBACK_STEPS - 1, -1):
                win = panel.features[end - LOOKBACK_STEPS : end]
                if np.all(np.isfinite(win)):
                    self._demo_raw_window = win.astype(np.float32)
                    break
            if self._demo_raw_window is None:
                self._demo_raw_window = np.zeros(
                    (LOOKBACK_STEPS, self.graph.num_nodes, len(FEATURE_NAMES)), dtype=np.float32
                )
        return self._demo_raw_window

    def health(self) -> dict[str, Any]:
        loaded = self.model is not None and self.scaler is not None
        return {
            "status": "ok" if loaded else "degraded",
            "model_loaded": loaded,
            "model_name": "NagpurSTGNN",
            "adj_mode": self.adj_mode,
            "city": "nagpur",
            "num_nodes": self.graph.num_nodes,
            "horizons_min": [5, 10, 15],
            "is_live_data": self.is_live_data,
            "data_source": self.data_source,
            "checkpoint_mb": self.checkpoint_mb,
            "history_steps_buffered": len(self._ring),
        }

    def forecast(
        self,
        *,
        horizon: Literal[5, 10, 15],
        req: ForecastRequest | None = None,
    ) -> ForecastResponse:
        if self.model is None or self.scaler is None:
            raise HTTPException(
                status_code=503,
                detail=(
                    f"STGNN checkpoint not loaded ({self.checkpoint_path}). "
                    "Run `python -m forecasting.train_bench` first."
                ),
            )

        demo_win = self._get_demo_raw_window()
        input_mode: Literal["live_snapshot", "explicit_window", "demo_window"] = "demo_window"
        history_steps_observed = 0
        bootstrap_seeded = True
        live_junctions_present = 0

        if req is not None and req.window is not None:
            arr = np.asarray(req.window, dtype=np.float32)
            expected = (LOOKBACK_STEPS, self.graph.num_nodes, len(FEATURE_NAMES))
            if arr.shape != expected or not np.all(np.isfinite(arr)):
                raise HTTPException(
                    status_code=422,
                    detail=f"window must be finite array of shape {expected}, got {arr.shape}",
                )
            x_scaled = arr[None, ...] if req.scaled else self.scaler.transform(arr)[None, ...]
            current_cong = (
                self.scaler.inverse_transform_congestion(arr[-1, :, 0])
                if req.scaled
                else arr[-1, :, 0]
            )
            input_mode = "explicit_window"
            history_steps_observed = LOOKBACK_STEPS
            bootstrap_seeded = False
            live_junctions_present = self.graph.num_nodes

        elif req is not None and req.snapshot is not None:
            fallback_frame = self._ring[-1][1] if self._ring else demo_win[-1]
            frame, live_count, stamp_key = _snapshot_to_frame(
                req.snapshot, self.graph, fallback_frame
            )
            live_junctions_present = live_count
            if live_count > 0:
                if not self._ring or self._ring[-1][0] != stamp_key:
                    self._ring.append((stamp_key, frame))
                else:
                    self._ring[-1] = (stamp_key, frame)

            if self._ring:
                frames = [f for _, f in self._ring]
                history_steps_observed = len(frames)
                bootstrap_seeded = history_steps_observed < LOOKBACK_STEPS
                if bootstrap_seeded:
                    pad = [frames[0]] * (LOOKBACK_STEPS - history_steps_observed)
                    raw_win = np.stack(pad + frames, axis=0)
                else:
                    raw_win = np.stack(frames, axis=0)
                input_mode = "live_snapshot"
            else:
                raw_win = demo_win
                input_mode = "demo_window"
                history_steps_observed = 0
                bootstrap_seeded = True

            x_scaled = self.scaler.transform(raw_win)[None, ...]
            current_cong = raw_win[-1, :, 0]

        else:
            x_scaled = self.scaler.transform(demo_win)[None, ...]
            current_cong = demo_win[-1, :, 0]

        t0 = time.perf_counter()
        with torch.inference_mode():
            pred_z = self.model(torch.from_numpy(x_scaled)).cpu().numpy()
        latency_ms = (time.perf_counter() - t0) * 1000.0

        pred_all = np.clip(
            self.scaler.inverse_transform_congestion(pred_z)[0], 0.0, 100.0
        )  # (3, 16)
        h_idx = HORIZON_TO_INDEX[horizon]
        pred_h = pred_all[h_idx]
        mae_band = self.horizon_mae.get(horizon, 2.5)

        node_conf: Literal["high", "medium", "low"]
        if input_mode == "demo_window":
            node_conf = "low"
        elif bootstrap_seeded or live_junctions_present < self.graph.num_nodes:
            node_conf = "medium"
        else:
            node_conf = "high"

        nodes_out: list[NodeForecast] = []
        for idx, node in enumerate(self.graph.nodes):
            p_val = round(float(pred_h[idx]), 1)
            c_val = round(float(np.clip(current_cong[idx], 0.0, 100.0)), 1)
            nodes_out.append(
                NodeForecast(
                    id=str(node["id"]),
                    name=str(node["name"]),
                    lat=float(node["lat"]),
                    lng=float(node["lng"]),
                    road_type=str(node.get("roadType", "major_intersection")),
                    predicted_congestion_pct=p_val,
                    current_congestion_pct=c_val,
                    delta_pct=round(p_val - c_val, 1),
                    lower_pct=round(max(0.0, p_val - mae_band), 1),
                    upper_pct=round(min(100.0, p_val + mae_band), 1),
                    severity=_classify_severity(p_val),
                    confidence=node_conf,
                )
            )

        return ForecastResponse(
            city="nagpur",
            horizon_min=horizon,
            generated_at=datetime.now(UTC).isoformat(),
            model="NagpurSTGNN",
            adj_mode=self.adj_mode,
            is_live_data=self.is_live_data,
            data_source=self.data_source,
            input_mode=input_mode,
            history_steps_observed=history_steps_observed,
            bootstrap_seeded=bootstrap_seeded,
            live_junctions_present=live_junctions_present,
            inference_latency_ms=round(latency_ms, 3),
            uncertainty_mae_pct=mae_band,
            nodes=nodes_out,
        )


def create_app(
    *,
    checkpoint_path: Path | str | None = None,
    benchmark_json_path: Path | str | None = None,
) -> FastAPI:
    """Build the FastAPI application with lifespan model initialization."""
    ckpt = (
        Path(checkpoint_path)
        if checkpoint_path is not None
        else Path(os.environ.get("STGNN_CHECKPOINT_PATH", str(DEFAULT_CHECKPOINT_PATH)))
    )
    bench = (
        Path(benchmark_json_path)
        if benchmark_json_path is not None
        else Path(os.environ.get("BENCHMARK_JSON_PATH", str(DEFAULT_BENCHMARK_JSON)))
    )
    service = ForecastService(checkpoint_path=ckpt, benchmark_json_path=bench)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        service.load()
        yield

    app = FastAPI(
        title="Nagpur 15-Minute Congestion Forecasting Service",
        version="0.1.0",
        lifespan=lifespan,
    )
    app.state.forecast_service = service

    @app.get("/health")
    def get_health() -> dict[str, Any]:
        return service.health()

    @app.post("/api/forecast", response_model=ForecastResponse)
    def post_forecast(
        horizon: Annotated[
            int, Query(description="Forecast horizon in minutes (5, 10, or 15)")
        ] = 15,
        city: Annotated[str, Query(description="City ID (currently nagpur only)")] = "nagpur",
        payload: Annotated[ForecastRequest | None, Body()] = None,
    ) -> ForecastResponse:
        if horizon not in HORIZON_TO_INDEX:
            raise HTTPException(
                status_code=422,
                detail=f"horizon must be one of 5, 10, or 15 minutes (received {horizon!r}).",
            )
        requested_city = (payload.city if payload and payload.city else city).strip().lower()
        if requested_city != "nagpur":
            raise HTTPException(
                status_code=501,
                detail=(
                    f"15-minute STGNN forecasting is currently supported for 'nagpur' only "
                    f"(received city={requested_city!r})."
                ),
            )
        h_lit: Literal[5, 10, 15] = 5 if horizon == 5 else (10 if horizon == 10 else 15)
        return service.forecast(horizon=h_lit, req=payload)

    return app


app = create_app()


if __name__ == "__main__":
    import uvicorn

    port = int(os.environ.get("FORECAST_PORT", "8000"))
    host = os.environ.get("FORECAST_HOST", "127.0.0.1")
    uvicorn.run("forecasting.serve:app", host=host, port=port, reload=False)
