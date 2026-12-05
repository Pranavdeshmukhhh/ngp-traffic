"""Tests for telemetry_logger (4 timestamps, immutable Parquet chunks, retries, heartbeat)."""

from __future__ import annotations

import json
import math
from pathlib import Path

import httpx
import pandas as pd
import pytest

from src.telemetry_logger import (
    append_to_parquet,
    distance_to_incident_meters,
    extract_junction_records,
    fetch_state_snapshot,
    fetch_with_retries,
    log_once,
    run_collector_loop,
    validate_city_id,
)


def test_polyline_incident_distance_matches_endpoint_not_midpoint() -> None:
    # ~2 km LineString at Nagpur lat; midpoint is ~1 km away, west endpoint ~30 m away.
    junction_lat, junction_lng = 21.1458, 79.0882
    incident = {
        "id": "inc-line",
        "geometry": {
            "type": "LineString",
            "coordinates": [
                [79.0882, 21.14607],
                [79.0978, 21.14607],
                [79.1074, 21.14607],
            ],
        },
    }
    dist_m = distance_to_incident_meters(junction_lat, junction_lng, incident)
    assert math.isfinite(dist_m)
    assert dist_m < 50.0


def test_extract_junction_records_preserves_four_source_timestamps() -> None:
    snapshot = {
        "cityId": "nagpur",
        "updatedAt": "2026-02-10T04:30:00Z",
        "lastSuccessAt": {
            "flow": "2026-02-10T04:29:50Z",
            "incidents": "2026-02-10T04:25:00Z",
            "weather": "2026-02-10T04:20:00Z",
        },
        "feedHealth": {
            "status": "degraded",
            "incidentsStale": False,
            "incidentsStatus": "ok",
        },
        "weather": None,
        "junctions": [
            {
                "id": "J001",
                "name": "Variety Square",
                "lat": 21.1458,
                "lng": 79.0882,
                "roadType": "major_intersection",
                "currentSpeed": 22.0,
                "freeFlowSpeed": 44.0,
                "congestionPct": 50.0,
                "confidence": 0.42,
                "lowConfidence": True,
                "stale": True,
                "ageSec": 905,
                "roadClosure": False,
                "fetchedAt": "2026-02-10T04:28:00Z",
            }
        ],
        "incidents": [],
    }

    records = extract_junction_records(snapshot, recorded_at="2026-02-10T04:31:00Z")
    assert len(records) == 1
    rec = records[0]
    assert rec["sampled_at"].isoformat() == "2026-02-10T04:31:00+00:00"
    assert rec["flow_observed_at"].isoformat() == "2026-02-10T04:28:00+00:00"
    assert rec["weather_observed_at"].isoformat() == "2026-02-10T04:20:00+00:00"
    assert rec["incident_observed_at"].isoformat() == "2026-02-10T04:25:00+00:00"
    assert rec["incidents_status"] == "ok"
    assert rec["incidents_stale"] is False
    assert rec["incidents_age_sec"] == 360
    assert rec["weather_stale"] is True
    assert rec["weather_age_sec"] == 660
    assert math.isnan(rec["weather_temp_c"])


def test_city_id_path_traversal_is_rejected(tmp_path: Path) -> None:
    for bad_city in ("../etc", "nagpur/sub", "NAGPUR", "", "a" * 33, "city..id"):
        with pytest.raises(ValueError, match="Invalid city_id"):
            validate_city_id(bad_city)
        bad_rec = {
            "city_id": bad_city,
            "junction_id": "J001",
            "sampled_at": "2026-02-10T00:00:00Z",
        }
        with pytest.raises(ValueError, match="Invalid city_id"):
            append_to_parquet([bad_rec], tmp_path)


def test_immutable_parquet_chunks_across_cities_and_dates(tmp_path: Path) -> None:
    snap_ngp_d1 = {
        "cityId": "nagpur",
        "updatedAt": "2026-02-10T04:30:00Z",
        "lastSuccessAt": {"flow": "2026-02-10T04:30:00Z"},
        "feedHealth": {"status": "healthy"},
        "weather": {
            "temperatureC": 27,
            "precipitation": 0.0,
            "weatherCode": 0,
            "condition": "Clear",
            "updatedAt": "2026-02-10T04:15:00Z",
        },
        "junctions": [
            {
                "id": "J001",
                "name": "Variety Square",
                "lat": 21.1458,
                "lng": 79.0882,
                "currentSpeed": 30.0,
                "freeFlowSpeed": 45.0,
                "congestionPct": 33.3,
                "confidence": 0.9,
                "stale": False,
                "fetchedAt": "2026-02-10T04:30:00Z",
            }
        ],
        "incidents": [],
    }
    snap_pune_d1 = {
        **snap_ngp_d1,
        "cityId": "pune",
        "junctions": [
            {**snap_ngp_d1["junctions"][0], "name": "Shivajinagar", "congestionPct": 41.0}
        ],
    }

    p1 = append_to_parquet(
        extract_junction_records(snap_ngp_d1, recorded_at="2026-02-10T04:30:10Z"), tmp_path
    )
    p2 = append_to_parquet(
        extract_junction_records(snap_ngp_d1, recorded_at="2026-02-10T04:31:10Z"), tmp_path
    )
    p3 = append_to_parquet(
        extract_junction_records(snap_pune_d1, recorded_at="2026-02-10T04:30:10Z"), tmp_path
    )

    assert p1[0].parent == tmp_path / "city=nagpur" / "date=2026-02-10"
    assert p1[0] != p2[0]
    assert p3[0].parent == tmp_path / "city=pune" / "date=2026-02-10"

    loaded = pd.read_parquet(tmp_path)
    assert len(loaded) == 3
    assert set(loaded["city_id"].astype(str)) == {"nagpur", "pune"}


def test_retries_heartbeat_and_non_crashing_collector_loop(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="Unsupported API URL"):
        fetch_state_snapshot("file:///etc/passwd")

    attempts = {"count": 0}

    def flaky() -> str:
        attempts["count"] += 1
        if attempts["count"] < 3:
            raise httpx.ConnectTimeout("timeout")
        return "ok"

    sleeps: list[float] = []
    res = fetch_with_retries(flaky, max_attempts=3, base_delay_sec=0.5, sleep_fn=sleeps.append)
    assert res == "ok"
    assert sleeps == [0.5, 1.0]

    cycle = {"n": 0}
    heartbeats = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/collector/heartbeat":
            heartbeats["n"] += 1
            return httpx.Response(200, json={"ok": True})
        assert request.url.path == "/api/state"
        assert request.url.params.get("collector") == "1"
        cycle["n"] += 1
        if cycle["n"] <= 3:
            return httpx.Response(503, text="upstream busy")
        return httpx.Response(
            200,
            json={
                "cityId": "nagpur",
                "updatedAt": "2026-02-12T06:00:00Z",
                "lastSuccessAt": {"flow": "2026-02-12T06:00:00Z"},
                "feedHealth": {"status": "healthy"},
                "weather": {"temperatureC": 29, "precipitation": 1.2, "weatherCode": 61},
                "junctions": [
                    {
                        "id": "J001",
                        "name": "Variety Square",
                        "lat": 21.1458,
                        "lng": 79.0882,
                        "currentSpeed": 25.0,
                        "freeFlowSpeed": 45.0,
                        "congestionPct": 44.4,
                        "confidence": 0.85,
                        "stale": False,
                        "fetchedAt": "2026-02-12T06:00:00Z",
                    }
                ],
                "incidents": [],
            },
        )

    client = httpx.Client(transport=httpx.MockTransport(handler))
    # Cycle 1 fails all 3 retries with 503 -> transient error logged, loop does NOT crash!
    # Cycle 2 succeeds and writes Parquet.
    stats = run_collector_loop(
        api_url="http://localhost:3000",
        city="nagpur",
        out_dir=tmp_path,
        interval_sec=1.0,
        max_cycles=2,
        max_retries=2,
        retry_delay_sec=0.0,
        client=client,
        sleep_fn=lambda _s: None,
    )
    assert stats.cycles == 2
    assert stats.heartbeats_sent == 2
    assert stats.transient_errors == 1
    assert stats.successes == 1
    assert stats.rows_written == 1

    snap_file = tmp_path / "snap.json"
    snap_file.write_text(
        json.dumps(
            {
                "cityId": "nagpur",
                "updatedAt": "2026-02-13T06:00:00Z",
                "lastSuccessAt": {"flow": "2026-02-13T06:00:00Z"},
                "junctions": [
                    {
                        "id": "J001",
                        "name": "Variety Square",
                        "lat": 21.1458,
                        "lng": 79.0882,
                        "currentSpeed": 25.0,
                        "freeFlowSpeed": 45.0,
                        "congestionPct": 44.4,
                        "confidence": 0.85,
                        "stale": False,
                        "fetchedAt": "2026-02-13T06:00:00Z",
                    }
                ],
                "incidents": [],
            }
        ),
        encoding="utf-8",
    )
    out_snap = tmp_path / "snap_pq"
    assert len(log_once(snapshot_file=snap_file, out_dir=out_snap)) == 1
