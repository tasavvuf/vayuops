"""Persistence for Phase 1 rows: sites, weather snapshots, hazards, predictions.

Two backends share one interface:

- SQLiteStore: a local file, used when DATABASE_URL is empty and in unit tests.
- PostgresStore: expects the schema from infra/sql/001_init.sql.

The Postgres path is the production target. SQLite keeps the laptop workflow fast
without a database server. Both return the same dictionary shapes.
"""

from __future__ import annotations

import json
import sqlite3
import threading
import uuid
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol

from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool

from app.config import Settings

SITE_COLUMNS = (
    "id, name, site_type, lat, lon, risk_thresholds, webhook_url, created_at, updated_at"
)
SNAPSHOT_COLUMNS = (
    "id, site_id, observed_at, temp_c, wind_kmh, wind_gust_kmh, precip_mm, "
    "pressure_hpa, visibility_m, weather_code, source"
)
HAZARD_SELECT = """
SELECT
    h.id, h.source, h.external_id, h.category, h.title, h.severity, h.geometry,
    h.occurred_at, h.closed_at, h.source_url, h.ingested_at,
    (SELECT i.site_id FROM hazard_site_impacts i
      WHERE i.hazard_event_id = h.id
      ORDER BY i.distance_km ASC, i.site_id ASC LIMIT 1) AS nearest_site_id,
    (SELECT s.name FROM hazard_site_impacts i
      JOIN monitored_sites s ON s.id = i.site_id
      WHERE i.hazard_event_id = h.id
      ORDER BY i.distance_km ASC, i.site_id ASC LIMIT 1) AS nearest_site_name,
    (SELECT MIN(i.distance_km) FROM hazard_site_impacts i
      WHERE i.hazard_event_id = h.id) AS nearest_distance_km
FROM hazard_events h
ORDER BY h.occurred_at DESC, h.external_id ASC
LIMIT ?
"""
PREDICTION_COLUMNS = (
    "id, site_id, model_version, pytorch_score, rule_baseline_score, risk_class, "
    "confidence, features, top_contributing_features, window_end, created_at"
)
POSTGRES_REQUIRED_TABLES = (
    "monitored_sites",
    "weather_snapshots",
    "hazard_events",
    "hazard_site_impacts",
    "risk_predictions",
)


def _now() -> datetime:
    return datetime.now(UTC)


def _to_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


def _ts(value: datetime) -> str:
    return _to_utc(value).isoformat(timespec="seconds")


def _parse_ts(value: Any) -> datetime | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return _to_utc(value)
    return _to_utc(datetime.fromisoformat(str(value)))


def _loads(value: Any, fallback: Any) -> Any:
    if value is None:
        return fallback
    if isinstance(value, (dict, list)):
        return value
    return json.loads(value)


def _site_from_row(row: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "name": row["name"],
        "site_type": row["site_type"],
        "lat": float(row["lat"]),
        "lon": float(row["lon"]),
        "risk_thresholds": _loads(row.get("risk_thresholds"), {}),
        "webhook_url": row.get("webhook_url"),
        "created_at": _parse_ts(row["created_at"]),
        "updated_at": _parse_ts(row["updated_at"]),
    }


def _snapshot_from_row(row: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "site_id": str(row["site_id"]),
        "observed_at": _parse_ts(row["observed_at"]),
        "temp_c": row.get("temp_c"),
        "wind_kmh": row.get("wind_kmh"),
        "wind_gust_kmh": row.get("wind_gust_kmh"),
        "precip_mm": row.get("precip_mm"),
        "pressure_hpa": row.get("pressure_hpa"),
        "visibility_m": row.get("visibility_m"),
        "weather_code": row.get("weather_code"),
        "source": row["source"],
    }


def _hazard_from_row(row: Mapping[str, Any]) -> dict[str, Any]:
    nearest: dict[str, Any] | None = None
    if row.get("nearest_site_id") is not None and row.get("nearest_distance_km") is not None:
        nearest = {
            "site_id": str(row["nearest_site_id"]),
            "site_name": row.get("nearest_site_name"),
            "distance_km": float(row["nearest_distance_km"]),
        }
    return {
        "id": str(row["id"]),
        "source": row["source"],
        "external_id": row["external_id"],
        "category": row["category"],
        "title": row.get("title"),
        "severity": row.get("severity"),
        "geometry": _loads(row.get("geometry"), {}),
        "occurred_at": _parse_ts(row["occurred_at"]),
        "closed_at": _parse_ts(row.get("closed_at")),
        "source_url": row.get("source_url"),
        "ingested_at": _parse_ts(row.get("ingested_at")),
        "nearest_site": nearest,
    }


def _prediction_from_row(row: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "site_id": str(row["site_id"]),
        "model_version": row["model_version"],
        "pytorch_score": float(row["pytorch_score"]),
        "rule_baseline_score": float(row["rule_baseline_score"]),
        "risk_class": int(row["risk_class"]),
        "confidence": None if row.get("confidence") is None else float(row["confidence"]),
        "features": _loads(row.get("features"), {}),
        "top_contributing_features": _loads(row.get("top_contributing_features"), []),
        "window_end": _parse_ts(row.get("window_end")),
        "created_at": _parse_ts(row["created_at"]),
    }


def _validate_site_payload(site: Mapping[str, Any]) -> None:
    for field in ("name", "site_type", "lat", "lon"):
        if site.get(field) is None:
            raise ValueError(f"site.{field} is required")


class Store(Protocol):
    kind: str

    def ensure_schema(self) -> None: ...

    def close(self) -> None: ...

    def upsert_site(self, site: Mapping[str, Any]) -> dict[str, Any]: ...

    def list_sites(self) -> list[dict[str, Any]]: ...

    def get_site(self, site_id: str) -> dict[str, Any] | None: ...

    def count_sites(self) -> int: ...

    def upsert_weather_snapshots(
        self,
        site_id: str,
        rows: Sequence[Mapping[str, Any]],
        *,
        source: str = "open_meteo",
    ) -> int: ...

    def list_weather_snapshots(
        self,
        site_id: str,
        *,
        limit: int = 24,
        start: datetime | None = None,
        end: datetime | None = None,
    ) -> list[dict[str, Any]]: ...

    def upsert_hazard(
        self,
        hazard: Mapping[str, Any],
        site_distances: Mapping[str, float],
    ) -> str: ...

    def list_hazards(
        self,
        *,
        limit: int = 50,
        max_distance_km: float | None = None,
    ) -> list[dict[str, Any]]: ...

    def insert_risk_prediction(self, prediction: Mapping[str, Any]) -> str: ...

    def list_risk_predictions(
        self,
        *,
        site_id: str | None = None,
        limit: int = 20,
    ) -> list[dict[str, Any]]: ...


class SQLiteStore:
    """Phase 1 local store. Schema mirrors the Postgres tables used by this service."""

    kind = "sqlite"

    def __init__(self, path: Path | str) -> None:
        self.path = str(path)
        if self.path != ":memory:":
            Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(self.path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA foreign_keys = ON")
        self.ensure_schema()

    def ensure_schema(self) -> None:
        with self._lock, self._conn:
            self._conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS monitored_sites (
                    id TEXT PRIMARY KEY,
                    workspace_id TEXT,
                    name TEXT NOT NULL UNIQUE,
                    site_type TEXT NOT NULL,
                    lat REAL NOT NULL,
                    lon REAL NOT NULL,
                    risk_thresholds TEXT NOT NULL DEFAULT '{}',
                    webhook_url TEXT,
                    webhook_secret_encrypted TEXT,
                    active INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS weather_snapshots (
                    id TEXT PRIMARY KEY,
                    site_id TEXT NOT NULL REFERENCES monitored_sites(id) ON DELETE CASCADE,
                    observed_at TEXT NOT NULL,
                    temp_c REAL,
                    wind_kmh REAL,
                    wind_gust_kmh REAL,
                    precip_mm REAL,
                    pressure_hpa REAL,
                    visibility_m REAL,
                    weather_code INTEGER,
                    source TEXT NOT NULL DEFAULT 'open_meteo',
                    raw_json TEXT NOT NULL DEFAULT '{}',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    UNIQUE (site_id, observed_at, source)
                );
                CREATE INDEX IF NOT EXISTS idx_weather_snapshots_site_time
                    ON weather_snapshots (site_id, observed_at);

                CREATE TABLE IF NOT EXISTS hazard_events (
                    id TEXT PRIMARY KEY,
                    source TEXT NOT NULL,
                    external_id TEXT NOT NULL UNIQUE,
                    category TEXT NOT NULL,
                    title TEXT,
                    severity INTEGER,
                    geometry TEXT NOT NULL DEFAULT '{}',
                    occurred_at TEXT NOT NULL,
                    closed_at TEXT,
                    source_url TEXT,
                    raw_payload TEXT NOT NULL DEFAULT '{}',
                    ingested_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_hazard_events_occurred_at
                    ON hazard_events (occurred_at);

                CREATE TABLE IF NOT EXISTS hazard_site_impacts (
                    hazard_event_id TEXT NOT NULL
                        REFERENCES hazard_events(id) ON DELETE CASCADE,
                    site_id TEXT NOT NULL REFERENCES monitored_sites(id) ON DELETE CASCADE,
                    distance_km REAL NOT NULL,
                    updated_at TEXT NOT NULL,
                    PRIMARY KEY (hazard_event_id, site_id)
                );
                CREATE INDEX IF NOT EXISTS idx_hazard_site_impacts_site
                    ON hazard_site_impacts (site_id, distance_km);

                CREATE TABLE IF NOT EXISTS risk_predictions (
                    id TEXT PRIMARY KEY,
                    site_id TEXT NOT NULL REFERENCES monitored_sites(id) ON DELETE CASCADE,
                    model_version TEXT NOT NULL,
                    pytorch_score REAL NOT NULL,
                    rule_baseline_score REAL NOT NULL,
                    risk_class INTEGER NOT NULL,
                    confidence REAL,
                    features TEXT NOT NULL DEFAULT '{}',
                    top_contributing_features TEXT NOT NULL DEFAULT '[]',
                    window_end TEXT,
                    created_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_risk_predictions_site_created
                    ON risk_predictions (site_id, created_at);
                """
            )

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    def upsert_site(self, site: Mapping[str, Any]) -> dict[str, Any]:
        _validate_site_payload(site)
        now = _ts(_now())
        with self._lock, self._conn:
            row = self._conn.execute(
                f"""
                INSERT INTO monitored_sites
                    (id, name, site_type, lat, lon, risk_thresholds, webhook_url,
                     created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(name) DO UPDATE SET
                    site_type = excluded.site_type,
                    lat = excluded.lat,
                    lon = excluded.lon,
                    risk_thresholds = excluded.risk_thresholds,
                    webhook_url = excluded.webhook_url,
                    updated_at = excluded.updated_at
                RETURNING {SITE_COLUMNS}
                """,
                (
                    str(site.get("id") or uuid.uuid4()),
                    site["name"],
                    site["site_type"],
                    float(site["lat"]),
                    float(site["lon"]),
                    json.dumps(site.get("risk_thresholds") or {}),
                    site.get("webhook_url"),
                    now,
                    now,
                ),
            ).fetchone()
        return _site_from_row(dict(row))

    def list_sites(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                f"SELECT {SITE_COLUMNS} FROM monitored_sites ORDER BY name ASC"
            ).fetchall()
        return [_site_from_row(dict(row)) for row in rows]

    def get_site(self, site_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                f"SELECT {SITE_COLUMNS} FROM monitored_sites WHERE id = ?",
                (site_id,),
            ).fetchone()
        return _site_from_row(dict(row)) if row is not None else None

    def count_sites(self) -> int:
        with self._lock:
            row = self._conn.execute("SELECT COUNT(*) AS n FROM monitored_sites").fetchone()
        return int(row["n"])

    def upsert_weather_snapshots(
        self,
        site_id: str,
        rows: Sequence[Mapping[str, Any]],
        *,
        source: str = "open_meteo",
    ) -> int:
        if not rows:
            return 0
        now = _ts(_now())
        params = []
        for row in rows:
            observed_at = row.get("observed_at")
            if not isinstance(observed_at, datetime):
                observed_at = datetime.fromisoformat(str(observed_at))
            raw = row.get("raw")
            params.append(
                (
                    str(uuid.uuid4()),
                    site_id,
                    _ts(observed_at),
                    row.get("temp_c"),
                    row.get("wind_kmh"),
                    row.get("wind_gust_kmh"),
                    row.get("precip_mm"),
                    row.get("pressure_hpa"),
                    row.get("visibility_m"),
                    row.get("weather_code"),
                    source,
                    json.dumps(raw if raw is not None else {}),
                    now,
                    now,
                )
            )
        with self._lock, self._conn:
            self._conn.executemany(
                """
                INSERT INTO weather_snapshots
                    (id, site_id, observed_at, temp_c, wind_kmh, wind_gust_kmh,
                     precip_mm, pressure_hpa, visibility_m, weather_code, source,
                     raw_json, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(site_id, observed_at, source) DO UPDATE SET
                    temp_c = excluded.temp_c,
                    wind_kmh = excluded.wind_kmh,
                    wind_gust_kmh = excluded.wind_gust_kmh,
                    precip_mm = excluded.precip_mm,
                    pressure_hpa = excluded.pressure_hpa,
                    visibility_m = excluded.visibility_m,
                    weather_code = excluded.weather_code,
                    raw_json = excluded.raw_json,
                    updated_at = excluded.updated_at
                """,
                params,
            )
        return len(params)

    def list_weather_snapshots(
        self,
        site_id: str,
        *,
        limit: int = 24,
        start: datetime | None = None,
        end: datetime | None = None,
    ) -> list[dict[str, Any]]:
        clauses = ["site_id = ?"]
        params: list[Any] = [site_id]
        if start is not None:
            clauses.append("observed_at >= ?")
            params.append(_ts(start))
        if end is not None:
            clauses.append("observed_at <= ?")
            params.append(_ts(end))
        params.append(max(1, min(int(limit), 2000)))
        where = " AND ".join(clauses)
        with self._lock:
            rows = self._conn.execute(
                f"""
                SELECT {SNAPSHOT_COLUMNS} FROM (
                    SELECT {SNAPSHOT_COLUMNS} FROM weather_snapshots
                    WHERE {where}
                    ORDER BY observed_at DESC
                    LIMIT ?
                ) ORDER BY observed_at ASC
                """,
                params,
            ).fetchall()
        return [_snapshot_from_row(dict(row)) for row in rows]

    def upsert_hazard(
        self,
        hazard: Mapping[str, Any],
        site_distances: Mapping[str, float],
    ) -> str:
        now = _ts(_now())
        occurred_at = hazard.get("occurred_at")
        if not isinstance(occurred_at, datetime):
            occurred_at = datetime.fromisoformat(str(occurred_at))
        closed_at = hazard.get("closed_at")
        if closed_at is not None and not isinstance(closed_at, datetime):
            closed_at = datetime.fromisoformat(str(closed_at))
        with self._lock, self._conn:
            row = self._conn.execute(
                """
                INSERT INTO hazard_events
                    (id, source, external_id, category, title, severity, geometry,
                     occurred_at, closed_at, source_url, raw_payload, ingested_at,
                     updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(external_id) DO UPDATE SET
                    source = excluded.source,
                    category = excluded.category,
                    title = excluded.title,
                    severity = excluded.severity,
                    geometry = excluded.geometry,
                    occurred_at = excluded.occurred_at,
                    closed_at = excluded.closed_at,
                    source_url = excluded.source_url,
                    raw_payload = excluded.raw_payload,
                    updated_at = excluded.updated_at
                RETURNING id
                """,
                (
                    str(uuid.uuid4()),
                    hazard.get("source", "nasa_eonet"),
                    hazard["external_id"],
                    hazard["category"],
                    hazard.get("title"),
                    hazard.get("severity"),
                    json.dumps(hazard.get("geometry") or {}),
                    _ts(occurred_at),
                    None if closed_at is None else _ts(closed_at),
                    hazard.get("source_url"),
                    json.dumps(hazard.get("raw_payload") or {}),
                    now,
                    now,
                ),
            ).fetchone()
            hazard_id = str(row["id"])
            self._conn.execute(
                "DELETE FROM hazard_site_impacts WHERE hazard_event_id = ?",
                (hazard_id,),
            )
            if site_distances:
                self._conn.executemany(
                    """
                    INSERT INTO hazard_site_impacts
                        (hazard_event_id, site_id, distance_km, updated_at)
                    VALUES (?, ?, ?, ?)
                    """,
                    [
                        (hazard_id, str(site_id), float(distance), now)
                        for site_id, distance in site_distances.items()
                    ],
                )
        return hazard_id

    def list_hazards(
        self,
        *,
        limit: int = 50,
        max_distance_km: float | None = None,
    ) -> list[dict[str, Any]]:
        clamped = max(1, min(int(limit), 500))
        with self._lock:
            rows = self._conn.execute(HAZARD_SELECT, (clamped,)).fetchall()
        hazards = [_hazard_from_row(dict(row)) for row in rows]
        if max_distance_km is not None:
            hazards = [
                hazard
                for hazard in hazards
                if hazard["nearest_site"] is not None
                and hazard["nearest_site"]["distance_km"] <= max_distance_km
            ]
        return hazards

    def insert_risk_prediction(self, prediction: Mapping[str, Any]) -> str:
        prediction_id = str(uuid.uuid4())
        window_end = prediction.get("window_end")
        if window_end is not None and not isinstance(window_end, datetime):
            window_end = datetime.fromisoformat(str(window_end))
        with self._lock, self._conn:
            self._conn.execute(
                """
                INSERT INTO risk_predictions
                    (id, site_id, model_version, pytorch_score, rule_baseline_score,
                     risk_class, confidence, features, top_contributing_features,
                     window_end, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    prediction_id,
                    prediction["site_id"],
                    prediction["model_version"],
                    float(prediction["pytorch_score"]),
                    float(prediction["rule_baseline_score"]),
                    int(prediction["risk_class"]),
                    prediction.get("confidence"),
                    json.dumps(prediction.get("features") or {}),
                    json.dumps(prediction.get("top_contributing_features") or []),
                    None if window_end is None else _ts(window_end),
                    _ts(_now()),
                ),
            )
        return prediction_id

    def list_risk_predictions(
        self,
        *,
        site_id: str | None = None,
        limit: int = 20,
    ) -> list[dict[str, Any]]:
        clamped = max(1, min(int(limit), 200))
        with self._lock:
            if site_id:
                rows = self._conn.execute(
                    f"""
                    SELECT {PREDICTION_COLUMNS} FROM risk_predictions
                    WHERE site_id = ? ORDER BY created_at DESC, id DESC LIMIT ?
                    """,
                    (site_id, clamped),
                ).fetchall()
            else:
                rows = self._conn.execute(
                    f"""
                    SELECT {PREDICTION_COLUMNS} FROM risk_predictions
                    ORDER BY created_at DESC, id DESC LIMIT ?
                    """,
                    (clamped,),
                ).fetchall()
        return [_prediction_from_row(dict(row)) for row in rows]


def _pg(sql: str) -> str:
    """Convert the shared ? placeholders to psycopg's %s."""

    return sql.replace("?", "%s")


class PostgresStore:
    """Postgres backend. The schema is managed by infra/sql/001_init.sql."""

    kind = "postgres"

    def __init__(self, dsn: str, *, max_pool_size: int = 5) -> None:
        self._dsn = dsn
        self._pool = ConnectionPool(
            conninfo=dsn,
            min_size=1,
            max_size=max_pool_size,
            open=False,
            kwargs={"row_factory": dict_row},
        )
        self._opened = False

    def _ensure_open(self) -> None:
        if not self._opened:
            self._pool.open(wait=True, timeout=15)
            self._opened = True

    def ensure_schema(self) -> None:
        self._ensure_open()
        try:
            with self._pool.connection() as conn:
                row = conn.execute(
                    """
                    SELECT
                        to_regclass('public.monitored_sites') AS monitored_sites,
                        to_regclass('public.weather_snapshots') AS weather_snapshots,
                        to_regclass('public.hazard_events') AS hazard_events,
                        to_regclass('public.hazard_site_impacts') AS hazard_site_impacts,
                        to_regclass('public.risk_predictions') AS risk_predictions
                    """
                ).fetchone()
        except Exception:
            self.close()
            raise
        missing = [
            name
            for name in POSTGRES_REQUIRED_TABLES
            if row is None or row.get(name) is None
        ]
        if missing:
            self.close()
            raise RuntimeError(
                "Postgres schema is missing tables: "
                + ", ".join(missing)
                + ". Apply infra/sql/001_init.sql with psql first."
            )

    def close(self) -> None:
        self._pool.close()
        self._opened = False

    def upsert_site(self, site: Mapping[str, Any]) -> dict[str, Any]:
        _validate_site_payload(site)
        now = _now()
        self._ensure_open()
        with self._pool.connection() as conn:
            row = conn.execute(
                f"""
                INSERT INTO monitored_sites
                    (id, name, site_type, lat, lon, risk_thresholds, webhook_url,
                     created_at, updated_at)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
                ON CONFLICT (name) DO UPDATE SET
                    site_type = EXCLUDED.site_type,
                    lat = EXCLUDED.lat,
                    lon = EXCLUDED.lon,
                    risk_thresholds = EXCLUDED.risk_thresholds,
                    webhook_url = EXCLUDED.webhook_url,
                    updated_at = EXCLUDED.updated_at
                RETURNING {SITE_COLUMNS}
                """,
                (
                    str(site.get("id") or uuid.uuid4()),
                    site["name"],
                    site["site_type"],
                    float(site["lat"]),
                    float(site["lon"]),
                    Jsonb(site.get("risk_thresholds") or {}),
                    site.get("webhook_url"),
                    now,
                    now,
                ),
            ).fetchone()
        return _site_from_row(dict(row))

    def list_sites(self) -> list[dict[str, Any]]:
        self._ensure_open()
        with self._pool.connection() as conn:
            rows = conn.execute(
                f"SELECT {SITE_COLUMNS} FROM monitored_sites ORDER BY name ASC"
            ).fetchall()
        return [_site_from_row(dict(row)) for row in rows]

    def get_site(self, site_id: str) -> dict[str, Any] | None:
        self._ensure_open()
        with self._pool.connection() as conn:
            row = conn.execute(
                f"SELECT {SITE_COLUMNS} FROM monitored_sites WHERE id = %s",
                (site_id,),
            ).fetchone()
        return _site_from_row(dict(row)) if row is not None else None

    def count_sites(self) -> int:
        self._ensure_open()
        with self._pool.connection() as conn:
            row = conn.execute("SELECT COUNT(*) AS n FROM monitored_sites").fetchone()
        return int(row["n"])

    def upsert_weather_snapshots(
        self,
        site_id: str,
        rows: Sequence[Mapping[str, Any]],
        *,
        source: str = "open_meteo",
    ) -> int:
        if not rows:
            return 0
        now = _now()
        params = []
        for row in rows:
            observed_at = row.get("observed_at")
            if not isinstance(observed_at, datetime):
                observed_at = datetime.fromisoformat(str(observed_at))
            raw = row.get("raw")
            params.append(
                (
                    str(uuid.uuid4()),
                    site_id,
                    observed_at,
                    row.get("temp_c"),
                    row.get("wind_kmh"),
                    row.get("wind_gust_kmh"),
                    row.get("precip_mm"),
                    row.get("pressure_hpa"),
                    row.get("visibility_m"),
                    row.get("weather_code"),
                    source,
                    Jsonb(raw if raw is not None else {}),
                    now,
                    now,
                )
            )
        self._ensure_open()
        with self._pool.connection() as conn:
            with conn.transaction(), conn.cursor() as cur:
                cur.executemany(
                    """
                    INSERT INTO weather_snapshots
                        (id, site_id, observed_at, temp_c, wind_kmh, wind_gust_kmh,
                         precip_mm, pressure_hpa, visibility_m, weather_code, source,
                         raw_json, created_at, updated_at)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                    ON CONFLICT (site_id, observed_at, source) DO UPDATE SET
                        temp_c = EXCLUDED.temp_c,
                        wind_kmh = EXCLUDED.wind_kmh,
                        wind_gust_kmh = EXCLUDED.wind_gust_kmh,
                        precip_mm = EXCLUDED.precip_mm,
                        pressure_hpa = EXCLUDED.pressure_hpa,
                        visibility_m = EXCLUDED.visibility_m,
                        weather_code = EXCLUDED.weather_code,
                        raw_json = EXCLUDED.raw_json,
                        updated_at = EXCLUDED.updated_at
                    """,
                    params,
                )
        return len(params)

    def list_weather_snapshots(
        self,
        site_id: str,
        *,
        limit: int = 24,
        start: datetime | None = None,
        end: datetime | None = None,
    ) -> list[dict[str, Any]]:
        clauses = ["site_id = %s"]
        params: list[Any] = [site_id]
        if start is not None:
            clauses.append("observed_at >= %s")
            params.append(start)
        if end is not None:
            clauses.append("observed_at <= %s")
            params.append(end)
        params.append(max(1, min(int(limit), 2000)))
        where = " AND ".join(clauses)
        self._ensure_open()
        with self._pool.connection() as conn:
            rows = conn.execute(
                f"""
                SELECT {SNAPSHOT_COLUMNS} FROM (
                    SELECT {SNAPSHOT_COLUMNS} FROM weather_snapshots
                    WHERE {where}
                    ORDER BY observed_at DESC
                    LIMIT %s
                ) recent ORDER BY observed_at ASC
                """,
                params,
            ).fetchall()
        return [_snapshot_from_row(dict(row)) for row in rows]

    def upsert_hazard(
        self,
        hazard: Mapping[str, Any],
        site_distances: Mapping[str, float],
    ) -> str:
        now = _now()
        occurred_at = hazard.get("occurred_at")
        if not isinstance(occurred_at, datetime):
            occurred_at = datetime.fromisoformat(str(occurred_at))
        closed_at = hazard.get("closed_at")
        if closed_at is not None and not isinstance(closed_at, datetime):
            closed_at = datetime.fromisoformat(str(closed_at))
        self._ensure_open()
        with self._pool.connection() as conn:
            with conn.transaction():
                row = conn.execute(
                    """
                    INSERT INTO hazard_events
                        (id, source, external_id, category, title, severity, geometry,
                         occurred_at, closed_at, source_url, raw_payload, ingested_at,
                         updated_at)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                    ON CONFLICT (external_id) DO UPDATE SET
                        source = EXCLUDED.source,
                        category = EXCLUDED.category,
                        title = EXCLUDED.title,
                        severity = EXCLUDED.severity,
                        geometry = EXCLUDED.geometry,
                        occurred_at = EXCLUDED.occurred_at,
                        closed_at = EXCLUDED.closed_at,
                        source_url = EXCLUDED.source_url,
                        raw_payload = EXCLUDED.raw_payload,
                        updated_at = EXCLUDED.updated_at
                    RETURNING id
                    """,
                    (
                        str(uuid.uuid4()),
                        hazard.get("source", "nasa_eonet"),
                        hazard["external_id"],
                        hazard["category"],
                        hazard.get("title"),
                        hazard.get("severity"),
                        Jsonb(hazard.get("geometry") or {}),
                        occurred_at,
                        closed_at,
                        hazard.get("source_url"),
                        Jsonb(hazard.get("raw_payload") or {}),
                        now,
                        now,
                    ),
                ).fetchone()
                hazard_id = str(row["id"])
                conn.execute(
                    "DELETE FROM hazard_site_impacts WHERE hazard_event_id = %s",
                    (hazard_id,),
                )
                if site_distances:
                    with conn.cursor() as cur:
                        cur.executemany(
                            """
                            INSERT INTO hazard_site_impacts
                                (hazard_event_id, site_id, distance_km, updated_at)
                            VALUES (%s, %s, %s, %s)
                            """,
                            [
                                (hazard_id, str(site_id), float(distance), now)
                                for site_id, distance in site_distances.items()
                            ],
                        )
        return hazard_id

    def list_hazards(
        self,
        *,
        limit: int = 50,
        max_distance_km: float | None = None,
    ) -> list[dict[str, Any]]:
        clamped = max(1, min(int(limit), 500))
        self._ensure_open()
        with self._pool.connection() as conn:
            rows = conn.execute(_pg(HAZARD_SELECT), (clamped,)).fetchall()
        hazards = [_hazard_from_row(dict(row)) for row in rows]
        if max_distance_km is not None:
            hazards = [
                hazard
                for hazard in hazards
                if hazard["nearest_site"] is not None
                and hazard["nearest_site"]["distance_km"] <= max_distance_km
            ]
        return hazards

    def insert_risk_prediction(self, prediction: Mapping[str, Any]) -> str:
        prediction_id = str(uuid.uuid4())
        window_end = prediction.get("window_end")
        if window_end is not None and not isinstance(window_end, datetime):
            window_end = datetime.fromisoformat(str(window_end))
        self._ensure_open()
        with self._pool.connection() as conn:
            conn.execute(
                """
                INSERT INTO risk_predictions
                    (id, site_id, model_version, pytorch_score, rule_baseline_score,
                     risk_class, confidence, features, top_contributing_features,
                     window_end, created_at)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    prediction_id,
                    prediction["site_id"],
                    prediction["model_version"],
                    float(prediction["pytorch_score"]),
                    float(prediction["rule_baseline_score"]),
                    int(prediction["risk_class"]),
                    prediction.get("confidence"),
                    Jsonb(prediction.get("features") or {}),
                    Jsonb(prediction.get("top_contributing_features") or []),
                    window_end,
                    _now(),
                ),
            )
        return prediction_id

    def list_risk_predictions(
        self,
        *,
        site_id: str | None = None,
        limit: int = 20,
    ) -> list[dict[str, Any]]:
        clamped = max(1, min(int(limit), 200))
        self._ensure_open()
        with self._pool.connection() as conn:
            if site_id:
                rows = conn.execute(
                    f"""
                    SELECT {PREDICTION_COLUMNS} FROM risk_predictions
                    WHERE site_id = %s ORDER BY created_at DESC, id DESC LIMIT %s
                    """,
                    (site_id, clamped),
                ).fetchall()
            else:
                rows = conn.execute(
                    f"""
                    SELECT {PREDICTION_COLUMNS} FROM risk_predictions
                    ORDER BY created_at DESC, id DESC LIMIT %s
                    """,
                    (clamped,),
                ).fetchall()
        return [_prediction_from_row(dict(row)) for row in rows]


def create_store(settings: Settings) -> Store:
    """Open the configured store and check that its schema is usable."""

    if settings.database_url:
        store: Store = PostgresStore(settings.database_url)
    else:
        store = SQLiteStore(settings.resolved_local_db_path())
    store.ensure_schema()
    return store
