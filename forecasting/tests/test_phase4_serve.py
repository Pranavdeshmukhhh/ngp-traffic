"""Phase 4 FastAPI microservice smoke, contract, ring-buffer, and city-guard tests."""

from __future__ import annotations

from pathlib import Path

import numpy as np
from fastapi.testclient import TestClient

from forecasting.dataset import FeatureScaler
from forecasting.graph import build_nagpur_graph
from forecasting.models.stgnn import NagpurSTGNN
from forecasting.serve import create_app
from forecasting.train_bench import save_torch_checkpoint


def _write_test_checkpoint(tmp_path: Path) -> Path:
    graph = build_nagpur_graph(k=3)
    model = NagpurSTGNN(adj=graph.get_adjacency("road"), num_nodes=16, in_features=9, horizon=3)
    scaler = FeatureScaler(
        mean=np.array([30.0, 0.7, 0.2], dtype=np.float64),
        std=np.array([15.0, 0.2, 1.0], dtype=np.float64),
    )
    conformal = {
        "method": "mondrian_split_conformal_90",
        "alpha": 0.10,
        "nominal_coverage": 0.90,
        "quantiles": {
            "peak": {"5m": 4.4, "10m": 5.8, "15m": 6.6},
            "off_peak": {"5m": 3.5, "10m": 4.5, "15m": 5.0},
        },
    }
    return save_torch_checkpoint(
        model,
        scaler,
        graph.node_ids,
        tmp_path / "stgnn_road.pt",
        extra_meta={"conformal": conformal},
    )


def test_health_and_forecast_endpoints_all_horizons(tmp_path: Path) -> None:
    ckpt = _write_test_checkpoint(tmp_path)
    app = create_app(checkpoint_path=ckpt, benchmark_json_path=tmp_path / "missing_bench.json")

    with TestClient(app) as client:
        h_resp = client.get("/health")
        assert h_resp.status_code == 200
        h_body = h_resp.json()
        assert h_body["status"] == "ok"
        assert h_body["model_loaded"] is True
        assert h_body["num_nodes"] == 16
        assert h_body["city"] == "nagpur"

        for horizon in (5, 10, 15):
            f_resp = client.post(f"/api/forecast?horizon={horizon}")
            assert f_resp.status_code == 200
            body = f_resp.json()
            assert body["city"] == "nagpur"
            assert body["horizon_min"] == horizon
            assert body["input_mode"] == "demo_window"
            assert body["inference_latency_ms"] >= 0.0
            assert len(body["nodes"]) == 16
            for node in body["nodes"]:
                assert 0.0 <= node["predicted_congestion_pct"] <= 100.0
                assert node["lower_pct"] <= node["predicted_congestion_pct"] <= node["upper_pct"]
                assert node["severity"] in {"clear", "moderate", "severe"}

        # Invalid horizon -> 422
        assert client.post("/api/forecast?horizon=20").status_code == 422
        # Non-Nagpur city (query or body) -> 501
        r_city_q = client.post("/api/forecast?horizon=15&city=pune")
        assert r_city_q.status_code == 501
        assert "nagpur" in r_city_q.json()["detail"].lower()

        r_city_b = client.post("/api/forecast?horizon=15", json={"city": "bengaluru"})
        assert r_city_b.status_code == 501


def test_forecast_explicit_window_and_live_snapshot_ring_buffer(tmp_path: Path) -> None:
    ckpt = _write_test_checkpoint(tmp_path)
    app = create_app(checkpoint_path=ckpt, benchmark_json_path=tmp_path / "missing_bench.json")
    graph = build_nagpur_graph(k=3)

    with TestClient(app) as client:
        # 1. Explicit 12x16x9 window inference
        win = np.full((12, 16, 9), 0.2, dtype=np.float32)
        win[:, :, 0] = 42.0  # raw congestion_pct
        win[:, :, 1] = 0.58  # speed_ratio
        r_win = client.post(
            "/api/forecast?horizon=15",
            json={"window": win.tolist(), "scaled": False},
        )
        assert r_win.status_code == 200
        b_win = r_win.json()
        assert b_win["input_mode"] == "explicit_window"
        assert b_win["bootstrap_seeded"] is False
        assert b_win["history_steps_observed"] == 12
        assert b_win["nodes"][0]["confidence"] == "high"

        # Malformed window shape -> 422
        r_bad = client.post("/api/forecast?horizon=15", json={"window": [[[1.0]]]})
        assert r_bad.status_code == 422

        # 2. Live Node.js /api/state snapshot ingestion & deduplicated ring buffer
        snap = {
            "cityId": "nagpur",
            "updatedAt": "2026-01-22T04:00:00Z",
            "staleSources": [],
            "feedHealth": {"status": "healthy", "incidentsStale": False},
            "weather": {"precipitation": 0.5, "temperatureC": 28.0},
            "incidents": [],
            "junctions": [
                {
                    "id": n["id"],
                    "name": n["name"],
                    "lat": n["lat"],
                    "lng": n["lng"],
                    "currentSpeed": 25.0,
                    "freeFlowSpeed": 50.0,
                    "congestionPct": 50.0,
                    "stale": False,
                }
                for n in graph.nodes
            ],
        }
        r_snap1 = client.post("/api/forecast?horizon=15", json={"snapshot": snap})
        assert r_snap1.status_code == 200
        b_snap1 = r_snap1.json()
        assert b_snap1["input_mode"] == "live_snapshot"
        assert b_snap1["live_junctions_present"] == 16
        assert b_snap1["history_steps_observed"] == 1
        assert b_snap1["bootstrap_seeded"] is True
        assert b_snap1["nodes"][0]["current_congestion_pct"] == 50.0

        # Same timestamp deduplicates; new timestamp advances ring buffer
        r_dup = client.post("/api/forecast?horizon=15", json={"snapshot": snap})
        assert r_dup.json()["history_steps_observed"] == 1

        snap2 = {**snap, "updatedAt": "2026-01-22T04:05:00Z"}
        r_snap2 = client.post("/api/forecast?horizon=15", json={"snapshot": snap2})
        assert r_snap2.json()["history_steps_observed"] == 2


def test_missing_checkpoint_returns_degraded_health_and_503_forecast(tmp_path: Path) -> None:
    app = create_app(checkpoint_path=tmp_path / "nonexistent.pt")
    with TestClient(app) as client:
        h = client.get("/health")
        assert h.status_code == 200
        assert h.json()["status"] == "degraded"
        assert h.json()["model_loaded"] is False

        f = client.post("/api/forecast?horizon=15")
        assert f.status_code == 503


def test_mondrian_conformal_regime_switching_peak_vs_offpeak(tmp_path: Path) -> None:
    ckpt = _write_test_checkpoint(tmp_path)
    app = create_app(checkpoint_path=ckpt, benchmark_json_path=tmp_path / "missing_bench.json")

    with TestClient(app) as client:
        # 2026-01-22 (Thursday) 04:30 UTC == 10:00 IST (weekday morning peak 08:30-11:30)
        r_peak = client.post(
            "/api/forecast?horizon=15",
            json={"timestamp": "2026-01-22T04:30:00Z"},
        )
        assert r_peak.status_code == 200
        bp = r_peak.json()
        assert bp["regime"] == "peak"
        assert bp["calibration_method"] == "mondrian_split_conformal_90"
        assert bp["nominal_coverage"] == 0.9
        assert bp["interval_half_width_pct"] == 6.6

        # 2026-01-22 20:30 UTC == 2026-01-23 02:00 IST (overnight off-peak)
        r_off = client.post(
            "/api/forecast?horizon=15",
            json={"timestamp": "2026-01-22T20:30:00Z"},
        )
        assert r_off.status_code == 200
        bo = r_off.json()
        assert bo["regime"] == "off_peak"
        assert bo["interval_half_width_pct"] == 5.0
        assert bp["interval_half_width_pct"] > bo["interval_half_width_pct"]

        # Verify node interval clamping matches the Mondrian half-width
        node = bp["nodes"][0]
        expected_lo = round(max(0.0, node["predicted_congestion_pct"] - 6.6), 1)
        expected_hi = round(min(100.0, node["predicted_congestion_pct"] + 6.6), 1)
        assert node["lower_pct"] == expected_lo
        assert node["upper_pct"] == expected_hi


def test_prometheus_metrics_endpoint_tracks_requests_latency_ring_and_staleness(
    tmp_path: Path,
) -> None:
    ckpt = _write_test_checkpoint(tmp_path)
    app = create_app(checkpoint_path=ckpt, benchmark_json_path=tmp_path / "missing_bench.json")
    graph = build_nagpur_graph(k=3)

    with TestClient(app) as client:
        # 4 of 16 junctions stale -> stale_input_ratio == 0.25
        snap = {
            "cityId": "nagpur",
            "updatedAt": "2026-01-22T04:30:00Z",
            "staleSources": [],
            "feedHealth": {"status": "degraded", "incidentsStale": False},
            "weather": {"precipitation": 0.0, "temperatureC": 27.0},
            "incidents": [],
            "junctions": [
                {
                    "id": n["id"],
                    "name": n["name"],
                    "lat": n["lat"],
                    "lng": n["lng"],
                    "currentSpeed": 30.0,
                    "freeFlowSpeed": 50.0,
                    "congestionPct": 40.0,
                    "stale": idx < 4,
                }
                for idx, n in enumerate(graph.nodes)
            ],
        }
        assert client.post("/api/forecast?horizon=15", json={"snapshot": snap}).status_code == 200
        assert client.post("/api/forecast?horizon=99").status_code == 422
        assert client.post("/api/forecast?horizon=15&city=pune").status_code == 501

        m_resp = client.get("/metrics")
        assert m_resp.status_code == 200
        assert m_resp.headers["content-type"].startswith("text/plain; version=0.0.4")
        body = m_resp.text

        assert 'forecast_requests_total{horizon="15",city="nagpur",status="200"} 1' in body
        assert 'forecast_requests_total{horizon="invalid",city="nagpur",status="422"} 1' in body
        assert 'forecast_requests_total{horizon="15",city="unsupported",status="501"} 1' in body
        assert "forecast_inference_latency_ms_last " in body
        assert "forecast_inference_latency_ms_avg " in body
        assert "forecast_ring_buffer_depth 1" in body
        assert "forecast_bootstrap_seeded_total 1" in body
        assert "forecast_stale_input_ratio 0.2500" in body
