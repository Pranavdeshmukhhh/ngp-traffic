"""Resilient telemetry collector writing immutable Hive-partitioned Parquet chunks."""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
import time
import uuid
from collections import defaultdict
from collections.abc import Callable
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx
import pyarrow as pa
import pyarrow.parquet as pq

EARTH_RADIUS_M = 6371000.0
NEARBY_INCIDENT_RADIUS_M = 150.0
CITY_ID_RE = re.compile(r"^[a-z0-9_-]{1,32}$")
ANALYTICS_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_PARQUET_DIR = ANALYTICS_ROOT / "data" / "parquet"

# Keep `city` and `date` solely as Hive partition folders
# (`city=<city>/date=YYYY-MM-DD/part-*.parquet`) to avoid duplicate-column collisions.
TELEMETRY_SCHEMA = pa.schema(
    [
        ("sampled_at", pa.timestamp("us", tz="UTC")),
        ("flow_observed_at", pa.timestamp("us", tz="UTC")),
        ("weather_observed_at", pa.timestamp("us", tz="UTC")),
        ("incident_observed_at", pa.timestamp("us", tz="UTC")),
        ("city_id", pa.string()),
        ("junction_id", pa.string()),
        ("junction_name", pa.string()),
        ("lat", pa.float64()),
        ("lng", pa.float64()),
        ("road_type", pa.string()),
        ("speed", pa.float64()),
        ("free_flow_speed", pa.float64()),
        ("congestion_pct", pa.float64()),
        ("confidence", pa.float64()),
        ("low_confidence", pa.bool_()),
        ("stale", pa.bool_()),
        ("age_sec", pa.int64()),
        ("road_closure", pa.bool_()),
        ("feed_health_status", pa.string()),
        ("incidents_stale", pa.bool_()),
        ("incidents_age_sec", pa.int64()),
        ("incidents_status", pa.string()),
        ("weather_stale", pa.bool_()),
        ("weather_age_sec", pa.int64()),
        ("weather_temp_c", pa.float64()),
        ("weather_precip_mm", pa.float64()),
        ("weather_code", pa.int64()),
        ("weather_condition", pa.string()),
        ("min_incident_dist_m", pa.float64()),
        ("nearby_incident_count", pa.int64()),
        ("incident_within_150m", pa.bool_()),
    ]
)


@dataclass
class CollectorStats:
    """Operational counters for the resilient polling loop."""

    cycles: int = 0
    successes: int = 0
    transient_errors: int = 0
    heartbeats_sent: int = 0
    heartbeat_errors: int = 0
    rows_written: int = 0


def _is_finite(val: Any) -> bool:
    try:
        return val is not None and math.isfinite(float(val))
    except (TypeError, ValueError):
        return False


def haversine_meters(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    """Compute great-circle distance in meters between two WGS84 coordinates."""
    d_lat = math.radians(lat2 - lat1)
    d_lng = math.radians(lng2 - lng1)
    a = (
        math.sin(d_lat / 2.0) ** 2
        + math.cos(math.radians(lat1))
        * math.cos(math.radians(lat2))
        * math.sin(d_lng / 2.0) ** 2
    )
    a = min(1.0, max(0.0, a))
    return EARTH_RADIUS_M * 2.0 * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))


def point_to_segment_distance_meters(
    lat: float,
    lng: float,
    a_lat: float,
    a_lng: float,
    b_lat: float,
    b_lng: float,
) -> float:
    """Shortest distance in meters from `(lat, lng)` to segment `A -> B`."""
    if not all(_is_finite(v) for v in (lat, lng, a_lat, a_lng, b_lat, b_lng)):
        return math.inf

    cos_lat = math.cos(math.radians(lat))
    ax = (a_lng - lng) * cos_lat
    ay = a_lat - lat
    bx = (b_lng - lng) * cos_lat
    by = b_lat - lat

    dx = bx - ax
    dy = by - ay
    len_sq = dx * dx + dy * dy
    if len_sq == 0.0:
        return haversine_meters(lat, lng, a_lat, a_lng)

    t = max(0.0, min(1.0, -(ax * dx + ay * dy) / len_sq))
    closest_lat = a_lat + t * (b_lat - a_lat)
    closest_lng = a_lng + t * (b_lng - a_lng)
    return haversine_meters(lat, lng, closest_lat, closest_lng)


def _sanitize_coord_list(raw_coords: Any) -> list[tuple[float, float]]:
    if not isinstance(raw_coords, list):
        return []
    valid: list[tuple[float, float]] = []
    for pt in raw_coords:
        if isinstance(pt, (list, tuple)) and len(pt) >= 2:
            if _is_finite(pt[0]) and _is_finite(pt[1]):
                valid.append((float(pt[0]), float(pt[1])))
    return valid


def _point_to_linestring_distance_meters(lat: float, lng: float, coords: Any) -> float:
    pts = _sanitize_coord_list(coords)
    if not pts:
        return math.inf
    if len(pts) == 1:
        return haversine_meters(lat, lng, pts[0][1], pts[0][0])

    min_dist = math.inf
    for (a_lng, a_lat), (b_lng, b_lat) in zip(pts, pts[1:], strict=False):
        d = point_to_segment_distance_meters(lat, lng, a_lat, a_lng, b_lat, b_lng)
        if d < min_dist:
            min_dist = d
    return min_dist


def distance_to_incident_meters(lat: float, lng: float, incident: dict[str, Any]) -> float:
    """Compute shortest distance in meters from `(lat, lng)` to an incident geometry."""
    if not isinstance(incident, dict) or not _is_finite(lat) or not _is_finite(lng):
        return math.inf

    geom = incident.get("geometry")
    if isinstance(geom, dict):
        geom_type = geom.get("type")
        coords = geom.get("coordinates")
        if geom_type == "Point" and isinstance(coords, (list, tuple)) and len(coords) >= 2:
            if _is_finite(coords[0]) and _is_finite(coords[1]):
                return haversine_meters(lat, lng, float(coords[1]), float(coords[0]))
        elif geom_type == "LineString":
            return _point_to_linestring_distance_meters(lat, lng, coords)
        elif geom_type == "MultiLineString" and isinstance(coords, list):
            min_dist = math.inf
            for line in coords:
                d = _point_to_linestring_distance_meters(lat, lng, line)
                if d < min_dist:
                    min_dist = d
            return min_dist

    if _is_finite(incident.get("lat")) and _is_finite(incident.get("lng")):
        return haversine_meters(lat, lng, float(incident["lat"]), float(incident["lng"]))
    return math.inf


def _parse_utc_timestamp(raw: str | None) -> datetime:
    if raw:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
        return dt.astimezone(UTC)
    return datetime.now(UTC)


def _parse_optional_utc_timestamp(raw: Any) -> datetime | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    dt = datetime.fromisoformat(raw.strip().replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def _normalize_endpoint_url(api_url: str, endpoint_path: str) -> str:
    parsed = urlparse(api_url)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ValueError(f"Unsupported API URL scheme or host: {api_url!r}")
    base = f"{parsed.scheme}://{parsed.netloc}{parsed.path}".rstrip("/")
    for suffix in ("/api/state", "/api/collector/heartbeat"):
        if base.endswith(suffix):
            base = base[: -len(suffix)]
            break
    return f"{base}{endpoint_path}"


def fetch_state_snapshot(
    api_url: str,
    *,
    city: str | None = None,
    collector_keepalive: bool = False,
    collector_token: str | None = None,
    timeout: float = 10.0,
    client: httpx.Client | None = None,
) -> dict[str, Any]:
    """Fetch JSON telemetry snapshot from Node.js `GET /api/state`."""
    url = _normalize_endpoint_url(api_url, "/api/state")
    params: dict[str, str] = {}
    if city:
        params["city"] = city
    if collector_keepalive:
        params["collector"] = "1"
    headers = {"Authorization": f"Bearer {collector_token}"} if collector_token else {}

    if client is not None:
        resp = client.get(url, params=params or None, headers=headers, timeout=timeout)
    else:
        with httpx.Client(timeout=timeout) as owned_client:
            resp = owned_client.get(url, params=params or None, headers=headers)
    resp.raise_for_status()

    payload = resp.json()
    if not isinstance(payload, dict):
        raise ValueError("Expected JSON object from /api/state")
    return payload


def send_collector_heartbeat(
    api_url: str,
    *,
    collector_token: str | None = None,
    timeout: float = 10.0,
    client: httpx.Client | None = None,
) -> dict[str, Any]:
    """Send keepalive signal to `POST /api/collector/heartbeat`."""
    url = _normalize_endpoint_url(api_url, "/api/collector/heartbeat")
    headers = {"Authorization": f"Bearer {collector_token}"} if collector_token else {}
    if client is not None:
        resp = client.post(url, headers=headers, timeout=timeout)
    else:
        with httpx.Client(timeout=timeout) as owned_client:
            resp = owned_client.post(url, headers=headers)
    resp.raise_for_status()
    payload = resp.json()
    if not isinstance(payload, dict):
        raise ValueError("Expected JSON object from /api/collector/heartbeat")
    return payload


def fetch_with_retries(
    fn: Callable[[], Any],
    *,
    max_attempts: int = 3,
    base_delay_sec: float = 1.0,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> Any:
    """Execute `fn()` with bounded retries and exponential backoff on transient failures."""
    attempts = max(1, int(max_attempts))
    last_exc: Exception | None = None
    for attempt in range(attempts):
        try:
            return fn()
        except (httpx.HTTPError, OSError, ValueError) as exc:
            last_exc = exc
            if attempt + 1 >= attempts:
                break
            sleep_fn(base_delay_sec * (2**attempt))
    assert last_exc is not None
    raise last_exc


def load_snapshot_file(path: Path) -> dict[str, Any]:
    """Load and validate a JSON telemetry snapshot from disk."""
    payload = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(payload, dict):
        raise ValueError(f"Expected JSON object in {path}")
    return payload


def _pick(mapping: dict[str, Any], *keys: str, default: Any = None) -> Any:
    for key in keys:
        if key in mapping and mapping[key] is not None:
            return mapping[key]
    return default


def extract_junction_records(
    snapshot: dict[str, Any],
    *,
    recorded_at: str | None = None,
) -> list[dict[str, Any]]:
    """Flatten `/api/state` JSON into typed records with source-accurate UTC timestamps."""
    sampled_at = _parse_utc_timestamp(recorded_at) if recorded_at else datetime.now(UTC)
    last_success = snapshot.get("lastSuccessAt") or {}

    city_id = str(snapshot.get("cityId") or snapshot.get("city") or "nagpur")
    feed_health = snapshot.get("feedHealth") or {}
    default_health = "stale" if snapshot.get("stale") else "healthy"
    feed_health_status = str(feed_health.get("status") or default_health)
    stale_sources = set(snapshot.get("staleSources") or [])
    incidents_stale = bool(feed_health.get("incidentsStale", "incidents" in stale_sources or True))
    incidents_status = str(feed_health.get("incidentsStatus") or "unpolled")

    weather = snapshot.get("weather") or {}
    weather_temp = _pick(weather, "temperatureC", "temperature_c", default=math.nan)
    weather_precip = _pick(weather, "precipitation", "weather_precip_mm", default=0.0)
    weather_code = _pick(weather, "weatherCode", "weather_code", default=-1)
    weather_condition = str(_pick(weather, "condition", "weather_condition", default="unknown"))

    weather_observed_at = _parse_optional_utc_timestamp(
        _pick(weather, "updatedAt") or last_success.get("weather")
    )
    incident_observed_at = _parse_optional_utc_timestamp(last_success.get("incidents"))
    fallback_flow_observed_at = _parse_optional_utc_timestamp(
        last_success.get("flow") or snapshot.get("updatedAt")
    )

    weather_stale = bool(
        snapshot.get("weather") is None
        or "weather" in stale_sources
        or weather_observed_at is None
    )
    weather_age_sec = (
        max(0, int((sampled_at - weather_observed_at).total_seconds()))
        if weather_observed_at is not None
        else -1
    )
    incidents_age_sec = (
        max(0, int((sampled_at - incident_observed_at).total_seconds()))
        if incident_observed_at is not None
        else -1
    )

    incidents = snapshot.get("incidents") or []
    junctions = snapshot.get("junctions") or []

    records: list[dict[str, Any]] = []
    for j in junctions:
        if not isinstance(j, dict):
            continue
        jid = j.get("id")
        if not jid:
            continue

        flow_observed_at = (
            _parse_optional_utc_timestamp(_pick(j, "fetchedAt", "flowObservedAt"))
            or fallback_flow_observed_at
        )

        lat = float(j.get("lat", math.nan))
        lng = float(j.get("lng", math.nan))
        dists = [
            d
            for d in (distance_to_incident_meters(lat, lng, inc) for inc in incidents)
            if math.isfinite(d)
        ]
        min_dist = min(dists) if dists else math.nan
        nearby_count = sum(1 for d in dists if d <= NEARBY_INCIDENT_RADIUS_M)

        speed = float(_pick(j, "currentSpeed", "speed", default=math.nan))
        free_flow = float(_pick(j, "freeFlowSpeed", "free_flow_speed", default=math.nan))
        congestion = float(_pick(j, "congestionPct", "congestion_pct", default=0.0))
        confidence = float(_pick(j, "confidence", default=0.0))

        records.append(
            {
                "sampled_at": sampled_at,
                "flow_observed_at": flow_observed_at,
                "weather_observed_at": weather_observed_at,
                "incident_observed_at": incident_observed_at,
                "city_id": city_id,
                "junction_id": str(jid),
                "junction_name": str(_pick(j, "name", "junction_name", default=jid)),
                "lat": lat,
                "lng": lng,
                "road_type": str(_pick(j, "roadType", "road_type", default="unknown")),
                "speed": speed,
                "free_flow_speed": free_flow,
                "congestion_pct": congestion,
                "confidence": confidence,
                "low_confidence": bool(
                    _pick(j, "lowConfidence", "low_confidence", default=confidence < 0.5)
                ),
                "stale": bool(j.get("stale", False)),
                "age_sec": int(_pick(j, "ageSec", "age_sec", default=0)),
                "road_closure": bool(_pick(j, "roadClosure", "road_closure", default=False)),
                "feed_health_status": feed_health_status,
                "incidents_stale": incidents_stale,
                "incidents_age_sec": int(incidents_age_sec),
                "incidents_status": incidents_status,
                "weather_stale": weather_stale,
                "weather_age_sec": int(weather_age_sec),
                "weather_temp_c": float(weather_temp),
                "weather_precip_mm": float(weather_precip),
                "weather_code": int(weather_code),
                "weather_condition": weather_condition,
                "min_incident_dist_m": float(min_dist),
                "nearby_incident_count": int(nearby_count),
                "incident_within_150m": bool(nearby_count > 0),
            }
        )
    return records


def _coerce_utc(val: Any) -> datetime | None:
    if val is None:
        return None
    if isinstance(val, str):
        return _parse_optional_utc_timestamp(val)
    if isinstance(val, datetime):
        return val.replace(tzinfo=UTC) if val.tzinfo is None else val.astimezone(UTC)
    return None


def validate_city_id(city_id: Any) -> str:
    """Validate `city_id` against `^[a-z0-9_-]{1,32}$` to block Parquet path traversal."""
    val = str(city_id or "")
    if not CITY_ID_RE.fullmatch(val):
        raise ValueError(f"Invalid city_id {city_id!r}; expected ^[a-z0-9_-]{{1,32}}$")
    return val


def append_to_parquet(records: list[dict[str, Any]], parquet_root: Path) -> list[Path]:
    """Write immutable unique chunk files under `city=<city>/date=<YYYY-MM-DD>/part-*.parquet`."""
    if not records:
        return []

    root = Path(parquet_root).resolve()
    grouped: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
    for rec in records:
        city_id = validate_city_id(rec.get("city_id"))
        sampled = _coerce_utc(rec.get("sampled_at")) or datetime.now(UTC)
        flow_obs = _coerce_utc(rec.get("flow_observed_at"))
        weather_obs = _coerce_utc(rec.get("weather_observed_at"))
        incident_obs = _coerce_utc(rec.get("incident_observed_at"))
        normalized = {
            **rec,
            "city_id": city_id,
            "sampled_at": sampled,
            "flow_observed_at": flow_obs,
            "weather_observed_at": weather_obs,
            "incident_observed_at": incident_obs,
        }
        part_dt = flow_obs or sampled
        grouped[(city_id, part_dt.strftime("%Y-%m-%d"))].append(normalized)

    written: list[Path] = []
    for (city_id, date_str), group_rows in sorted(grouped.items()):
        part_dir = (root / f"city={city_id}" / f"date={date_str}").resolve()
        if not part_dir.is_relative_to(root):
            raise ValueError(f"Unsafe Parquet partition directory escaped root: {part_dir}")
        part_dir.mkdir(parents=True, exist_ok=True)
        chunk_stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
        chunk_id = uuid.uuid4().hex[:8]
        target_path = part_dir / f"part-{chunk_stamp}-{chunk_id}.parquet"
        tmp_path = part_dir / f".part-{chunk_stamp}-{chunk_id}.{os.getpid()}.tmp"

        ordered = sorted(
            group_rows,
            key=lambda r: (
                r["flow_observed_at"] or r["sampled_at"],
                r["city_id"],
                r["junction_id"],
            ),
        )
        table = pa.Table.from_pylist(ordered, schema=TELEMETRY_SCHEMA)
        try:
            pq.write_table(table, tmp_path, compression="snappy")
            os.replace(tmp_path, target_path)
        finally:
            if tmp_path.exists():
                tmp_path.unlink(missing_ok=True)
        written.append(target_path)

    return written


def log_once(
    *,
    api_url: str | None = None,
    snapshot_file: Path | None = None,
    city: str | None = None,
    out_dir: Path = DEFAULT_PARQUET_DIR,
    collector_keepalive: bool = False,
    collector_token: str | None = None,
    max_retries: int = 3,
    retry_delay_sec: float = 1.0,
    client: httpx.Client | None = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> list[Path]:
    """Fetch one snapshot (API with retries or JSON file) and write immutable Parquet chunks."""
    if snapshot_file is not None:
        snapshot = load_snapshot_file(snapshot_file)
    elif api_url is not None:
        snapshot = fetch_with_retries(
            lambda: fetch_state_snapshot(
                api_url,
                city=city,
                collector_keepalive=collector_keepalive,
                collector_token=collector_token,
                client=client,
            ),
            max_attempts=max_retries,
            base_delay_sec=retry_delay_sec,
            sleep_fn=sleep_fn,
        )
    else:
        raise ValueError("Provide either api_url or snapshot_file")

    records = extract_junction_records(snapshot)
    return append_to_parquet(records, out_dir)


def run_collector_loop(
    *,
    api_url: str | None = None,
    snapshot_file: Path | None = None,
    city: str | None = None,
    out_dir: Path = DEFAULT_PARQUET_DIR,
    interval_sec: float = 300.0,
    max_cycles: int | None = None,
    send_heartbeat: bool = True,
    collector_token: str | None = None,
    max_retries: int = 3,
    retry_delay_sec: float = 1.0,
    client: httpx.Client | None = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> CollectorStats:
    """Continuously poll with heartbeat, exponential backoff retries, and crash resilience."""
    stats = CollectorStats()

    while max_cycles is None or stats.cycles < max_cycles:
        stats.cycles += 1
        if api_url is not None and send_heartbeat:
            try:
                fetch_with_retries(
                    lambda: send_collector_heartbeat(
                        api_url,
                        collector_token=collector_token,
                        client=client,
                    ),
                    max_attempts=2,
                    base_delay_sec=retry_delay_sec,
                    sleep_fn=sleep_fn,
                )
                stats.heartbeats_sent += 1
            except (httpx.HTTPError, OSError, ValueError) as exc:
                stats.heartbeat_errors += 1
                print(
                    json.dumps(
                        {
                            "level": "warn",
                            "component": "telemetry_logger",
                            "event": "heartbeat_failed",
                            "error": str(exc),
                            "stats": asdict(stats),
                        }
                    ),
                    file=sys.stderr,
                )

        try:
            paths = log_once(
                api_url=api_url,
                snapshot_file=snapshot_file,
                city=city,
                out_dir=out_dir,
                collector_keepalive=send_heartbeat,
                collector_token=collector_token,
                max_retries=max_retries,
                retry_delay_sec=retry_delay_sec,
                client=client,
                sleep_fn=sleep_fn,
            )
            stats.successes += 1
            if paths:
                stats.rows_written += sum(pq.read_metadata(p).num_rows for p in paths)
            print(
                f"Logged snapshot to {len(paths)} partition(s): {[str(p) for p in paths]}",
                flush=True,
            )
        except (httpx.HTTPError, OSError, ValueError) as exc:
            stats.transient_errors += 1
            print(
                json.dumps(
                    {
                        "level": "error",
                        "component": "telemetry_logger",
                        "event": "poll_failed",
                        "error": str(exc),
                        "stats": asdict(stats),
                    }
                ),
                file=sys.stderr,
                flush=True,
            )

        if snapshot_file is not None:
            break
        if max_cycles is not None and stats.cycles >= max_cycles:
            break
        sleep_fn(max(1.0, interval_sec))

    return stats


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Log ngp-traffic /api/state telemetry to Parquet")
    source_group = parser.add_mutually_exclusive_group(required=True)
    source_group.add_argument("--api-url", help="Base URL or /api/state endpoint (http/https)")
    source_group.add_argument("--snapshot-file", type=Path, help="Path to saved /api/state JSON")
    parser.add_argument("--city", default=None, help="Optional city query parameter (e.g. nagpur)")
    parser.add_argument(
        "--out-dir", type=Path, default=DEFAULT_PARQUET_DIR, help="Parquet root dir"
    )
    parser.add_argument("--interval-sec", type=float, default=300.0, help="Poll interval seconds")
    parser.add_argument("--once", action="store_true", help="Log a single snapshot and exit")
    parser.add_argument(
        "--max-cycles", type=int, default=None, help="Stop cleanly after N poll cycles"
    )
    parser.add_argument("--max-retries", type=int, default=3, help="Retries per HTTP cycle")
    parser.add_argument(
        "--collector-token",
        default=os.environ.get("COLLECTOR_TOKEN", ""),
        help="Optional bearer token matching COLLECTOR_TOKEN on the server",
    )
    parser.add_argument(
        "--no-heartbeat", action="store_true", help="Disable POST /api/collector/heartbeat"
    )
    args = parser.parse_args(argv)

    cycles = 1 if (args.once or args.snapshot_file is not None) else args.max_cycles
    stats = run_collector_loop(
        api_url=args.api_url,
        snapshot_file=args.snapshot_file,
        city=args.city,
        out_dir=args.out_dir,
        interval_sec=args.interval_sec,
        max_cycles=cycles,
        send_heartbeat=not args.no_heartbeat,
        collector_token=args.collector_token or None,
        max_retries=args.max_retries,
    )
    if args.once and stats.successes == 0:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
