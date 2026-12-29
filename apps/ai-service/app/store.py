"""Persistence for sites, weather snapshots, hazards, predictions, and SOP chunks.

Two backends share one interface:

- SQLiteStore: a local file, used when DATABASE_URL is empty and in unit tests.
- PostgresStore: expects the schema from infra/sql/001_init.sql.

The Postgres path is the production target. SQLite keeps the laptop workflow fast
without a database server. Both return the same dictionary shapes.
"""

from __future__ import annotations

import json
import math
import re
import sqlite3
import threading
import uuid
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol

import numpy as np
import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool

from app.config import Settings

VECTOR_DIM = 384

SITE_COLUMNS = "id, name, site_type, lat, lon, risk_thresholds, webhook_url, created_at, updated_at"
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
SQLITE_SOP_DOCUMENT_SELECT = """
SELECT
    d.id, d.workspace_id, w.slug AS workspace_slug, d.title, d.source_filename,
    d.mime_type, d.checksum_sha256, d.page_count, d.status, d.created_at, d.updated_at,
    (SELECT COUNT(*) FROM sop_chunks c WHERE c.document_id = d.id) AS chunk_count,
    (SELECT COUNT(*) FROM sop_chunks c WHERE c.document_id = d.id
        AND json_extract(c.metadata, '$.suspicious_instruction') = 1
    ) AS suspicious_chunk_count
FROM sop_documents d
LEFT JOIN workspaces w ON w.id = d.workspace_id
"""
POSTGRES_SOP_DOCUMENT_SELECT = """
SELECT
    d.id, d.workspace_id, w.slug AS workspace_slug, d.title, d.source_filename,
    d.mime_type, d.checksum_sha256, d.page_count, d.status, d.created_at, d.updated_at,
    (SELECT COUNT(*) FROM sop_chunks c WHERE c.document_id = d.id) AS chunk_count,
    (SELECT COUNT(*) FROM sop_chunks c WHERE c.document_id = d.id
        AND c.metadata @> '{"suspicious_instruction": true}'::jsonb
    ) AS suspicious_chunk_count
FROM sop_documents d
LEFT JOIN workspaces w ON w.id = d.workspace_id
"""
POSTGRES_REQUIRED_TABLES = (
    "workspaces",
    "monitored_sites",
    "weather_snapshots",
    "hazard_events",
    "hazard_site_impacts",
    "risk_predictions",
    "sop_documents",
    "sop_chunks",
)
_FTS_TERM_RE = re.compile(r"[^\W_]+", re.UNICODE)
# Small English stop-word set for the SQLite fallback. Postgres lets the
# 'english' text search config drop stop words itself.
_FTS_STOPWORDS = frozenset(
    """
    a an and are as at be been being but by can could did do does for from had has
    have he her here him his how i if in into is it its may me might more most must
    my no not of on only or other our own same shall she should so some such than
    that the their them then there these they this those through to too under until
    up us very was we were what when where which while who whom why will with would
    you your
    """.split()
)


class DuplicateSopDocumentError(ValueError):
    """Raised when a workspace already stores a document with this checksum."""

    def __init__(self, checksum_sha256: str) -> None:
        super().__init__(f"document with checksum {checksum_sha256} already exists")
        self.checksum_sha256 = checksum_sha256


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


def _site_hazard_from_row(row: Mapping[str, Any]) -> dict[str, Any]:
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
        "distance_km": float(row["distance_km"]),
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


def _workspace_from_row(row: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "name": row["name"],
        "slug": row["slug"],
        "created_at": _parse_ts(row["created_at"]),
        "updated_at": _parse_ts(row["updated_at"]),
    }


def _sop_document_from_row(row: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "workspace_id": str(row["workspace_id"]),
        "workspace_slug": row.get("workspace_slug"),
        "title": row["title"],
        "source_filename": row.get("source_filename"),
        "mime_type": row.get("mime_type"),
        "checksum_sha256": row["checksum_sha256"],
        "page_count": row.get("page_count"),
        "status": row["status"],
        "chunk_count": int(row.get("chunk_count") or 0),
        "suspicious_chunk_count": int(row.get("suspicious_chunk_count") or 0),
        "created_at": _parse_ts(row["created_at"]),
        "updated_at": _parse_ts(row["updated_at"]),
    }


def _sop_hit_from_row(row: Mapping[str, Any]) -> dict[str, Any]:
    metadata = _loads(row.get("metadata"), {})
    if not isinstance(metadata, dict):
        metadata = {}
    score = row.get("score")
    return {
        "chunk_id": str(row["chunk_id"]),
        "document_id": str(row["document_id"]),
        "document_title": row["document_title"],
        "page_num": row.get("page_num"),
        "heading_path": row.get("heading_path"),
        "content": row["content"],
        "metadata": metadata,
        "score": None if score is None else float(score),
    }


def _looks_like_uuid(value: str) -> bool:
    try:
        uuid.UUID(str(value))
    except (ValueError, TypeError, AttributeError):
        return False
    return True


def _pack_vector(values: Sequence[float]) -> bytes:
    array = np.asarray(values, dtype=np.float32)
    if array.ndim != 1 or array.shape[0] != VECTOR_DIM:
        raise ValueError(f"embedding must have {VECTOR_DIM} values")
    if not np.isfinite(array).all():
        raise ValueError("embedding contains non-finite values")
    return array.tobytes()


def _vector_literal(values: Sequence[float]) -> str:
    vector = [float(value) for value in values]
    if len(vector) != VECTOR_DIM:
        raise ValueError(f"embedding must have {VECTOR_DIM} values")
    if not all(math.isfinite(value) for value in vector):
        raise ValueError("embedding contains non-finite values")
    return "[" + ",".join(f"{value:.8f}" for value in vector) + "]"


def _sqlite_fts_query(query: str) -> str | None:
    """Turn free text or codes like CRANE-L2 / 55 km/h into an FTS5 OR query."""

    terms: list[str] = []
    seen: set[str] = set()
    for term in _FTS_TERM_RE.findall(query.lower()):
        if len(term) < 2 or term in _FTS_STOPWORDS or term in seen:
            continue
        seen.add(term)
        terms.append(term)
    if not terms:
        return None
    return " OR ".join(f'"{term}"' for term in terms)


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

    def list_site_hazards(
        self,
        site_id: str,
        *,
        max_distance_km: float = 500.0,
        include_closed: bool = False,
        limit: int = 20,
    ) -> list[dict[str, Any]]: ...

    def insert_risk_prediction(self, prediction: Mapping[str, Any]) -> str: ...

    def list_risk_predictions(
        self,
        *,
        site_id: str | None = None,
        limit: int = 20,
    ) -> list[dict[str, Any]]: ...

    def ensure_workspace(self, slug: str, name: str) -> dict[str, Any]: ...

    def get_workspace(self, workspace_id: str) -> dict[str, Any] | None: ...

    def get_workspace_by_slug(self, slug: str) -> dict[str, Any] | None: ...

    def ensure_default_workspace(self) -> dict[str, Any]: ...

    def get_sop_document_by_checksum(
        self, workspace_id: str, checksum_sha256: str
    ) -> dict[str, Any] | None: ...

    def insert_sop_document(
        self,
        document: Mapping[str, Any],
        chunks: Sequence[Mapping[str, Any]],
    ) -> dict[str, Any]: ...

    def list_sop_documents(
        self, *, workspace_id: str, limit: int = 100
    ) -> list[dict[str, Any]]: ...

    def dense_search_sop_chunks(
        self,
        *,
        workspace_id: str,
        query_embedding: Sequence[float],
        limit: int = 20,
    ) -> list[dict[str, Any]]: ...

    def lexical_search_sop_chunks(
        self,
        *,
        workspace_id: str,
        query: str,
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

                CREATE TABLE IF NOT EXISTS workspaces (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    slug TEXT NOT NULL UNIQUE,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS sop_documents (
                    id TEXT PRIMARY KEY,
                    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
                    title TEXT NOT NULL,
                    source_filename TEXT,
                    mime_type TEXT,
                    checksum_sha256 TEXT NOT NULL,
                    page_count INTEGER,
                    status TEXT NOT NULL DEFAULT 'ready'
                        CHECK (status IN ('pending', 'processing', 'ready', 'failed')),
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    UNIQUE (workspace_id, checksum_sha256)
                );
                CREATE INDEX IF NOT EXISTS idx_sop_documents_workspace
                    ON sop_documents (workspace_id);

                CREATE TABLE IF NOT EXISTS sop_chunks (
                    id TEXT PRIMARY KEY,
                    document_id TEXT NOT NULL
                        REFERENCES sop_documents(id) ON DELETE CASCADE,
                    chunk_index INTEGER NOT NULL,
                    page_num INTEGER,
                    heading_path TEXT,
                    content TEXT NOT NULL,
                    token_count INTEGER,
                    embedding BLOB,
                    metadata TEXT NOT NULL DEFAULT '{}',
                    created_at TEXT NOT NULL,
                    UNIQUE (document_id, chunk_index)
                );
                CREATE INDEX IF NOT EXISTS idx_sop_chunks_document
                    ON sop_chunks (document_id, chunk_index);

                CREATE VIRTUAL TABLE IF NOT EXISTS sop_chunks_fts USING fts5(
                    chunk_id UNINDEXED,
                    document_id UNINDEXED,
                    workspace_id UNINDEXED,
                    heading_path,
                    content,
                    tokenize='porter unicode61'
                );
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

    def list_site_hazards(
        self,
        site_id: str,
        *,
        max_distance_km: float = 500.0,
        include_closed: bool = False,
        limit: int = 20,
    ) -> list[dict[str, Any]]:
        clamped = max(1, min(int(limit), 200))
        active_clause = "" if include_closed else "AND h.closed_at IS NULL"
        with self._lock:
            rows = self._conn.execute(
                f"""
                SELECT
                    h.id, h.source, h.external_id, h.category, h.title, h.severity,
                    h.geometry, h.occurred_at, h.closed_at, h.source_url, h.ingested_at,
                    i.distance_km
                FROM hazard_site_impacts i
                JOIN hazard_events h ON h.id = i.hazard_event_id
                WHERE i.site_id = ? AND i.distance_km <= ? {active_clause}
                ORDER BY h.occurred_at DESC, i.distance_km ASC, h.external_id ASC
                LIMIT ?
                """,
                (str(site_id), float(max_distance_km), clamped),
            ).fetchall()
        return [_site_hazard_from_row(dict(row)) for row in rows]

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

    # -- workspaces and SOP knowledge base ---------------------------------

    def ensure_workspace(self, slug: str, name: str) -> dict[str, Any]:
        cleaned_slug = slug.strip().lower()
        if not cleaned_slug:
            raise ValueError("workspace slug cannot be empty")
        cleaned_name = name.strip() or cleaned_slug
        now = _ts(_now())
        with self._lock, self._conn:
            self._conn.execute(
                """
                INSERT INTO workspaces (id, name, slug, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(slug) DO NOTHING
                """,
                (str(uuid.uuid4()), cleaned_name, cleaned_slug, now, now),
            )
            row = self._conn.execute(
                "SELECT id, name, slug, created_at, updated_at FROM workspaces WHERE slug = ?",
                (cleaned_slug,),
            ).fetchone()
        if row is None:
            raise RuntimeError(f"workspace {cleaned_slug} could not be created")
        return _workspace_from_row(dict(row))

    def get_workspace(self, workspace_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT id, name, slug, created_at, updated_at FROM workspaces WHERE id = ?",
                (workspace_id,),
            ).fetchone()
        return None if row is None else _workspace_from_row(dict(row))

    def get_workspace_by_slug(self, slug: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT id, name, slug, created_at, updated_at FROM workspaces WHERE slug = ?",
                (slug.strip().lower(),),
            ).fetchone()
        return None if row is None else _workspace_from_row(dict(row))

    def ensure_default_workspace(self) -> dict[str, Any]:
        return self.ensure_workspace("default", "Default Workspace")

    def get_sop_document_by_checksum(
        self, workspace_id: str, checksum_sha256: str
    ) -> dict[str, Any] | None:
        query = f"{SQLITE_SOP_DOCUMENT_SELECT} WHERE d.workspace_id = ? AND d.checksum_sha256 = ?"
        with self._lock:
            row = self._conn.execute(query, (workspace_id, checksum_sha256)).fetchone()
        return None if row is None else _sop_document_from_row(dict(row))

    def insert_sop_document(
        self,
        document: Mapping[str, Any],
        chunks: Sequence[Mapping[str, Any]],
    ) -> dict[str, Any]:
        if not chunks:
            raise ValueError("a SOP document needs at least one chunk")
        workspace_id = str(document["workspace_id"])
        checksum = str(document["checksum_sha256"])
        document_id = str(document.get("id") or uuid.uuid4())
        now = _ts(_now())
        try:
            with self._lock, self._conn:
                self._conn.execute(
                    """
                    INSERT INTO sop_documents
                        (id, workspace_id, title, source_filename, mime_type,
                         checksum_sha256, page_count, status, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        document_id,
                        workspace_id,
                        document["title"],
                        document.get("source_filename"),
                        document.get("mime_type"),
                        checksum,
                        document.get("page_count"),
                        document.get("status") or "ready",
                        now,
                        now,
                    ),
                )
                for chunk in chunks:
                    chunk_id = str(chunk.get("id") or uuid.uuid4())
                    metadata = dict(chunk.get("metadata") or {})
                    self._conn.execute(
                        """
                        INSERT INTO sop_chunks
                            (id, document_id, chunk_index, page_num, heading_path,
                             content, token_count, embedding, metadata, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            chunk_id,
                            document_id,
                            int(chunk["chunk_index"]),
                            chunk.get("page_num"),
                            chunk.get("heading_path"),
                            chunk["content"],
                            chunk.get("token_count"),
                            _pack_vector(chunk["embedding"]),
                            json.dumps(metadata, sort_keys=True),
                            now,
                        ),
                    )
                    self._conn.execute(
                        """
                        INSERT INTO sop_chunks_fts
                            (chunk_id, document_id, workspace_id, heading_path, content)
                        VALUES (?, ?, ?, ?, ?)
                        """,
                        (
                            chunk_id,
                            document_id,
                            workspace_id,
                            chunk.get("heading_path") or "",
                            chunk["content"],
                        ),
                    )
        except sqlite3.IntegrityError as exc:
            if "checksum" in str(exc).lower() or "workspace_id" in str(exc).lower():
                raise DuplicateSopDocumentError(checksum) from exc
            raise
        stored = self.get_sop_document_by_checksum(workspace_id, checksum)
        if stored is None:
            raise RuntimeError("inserted SOP document could not be read back")
        return stored

    def list_sop_documents(self, *, workspace_id: str, limit: int = 100) -> list[dict[str, Any]]:
        clamped = max(1, min(int(limit), 200))
        query = (
            f"{SQLITE_SOP_DOCUMENT_SELECT} WHERE d.workspace_id = ? "
            "ORDER BY d.created_at DESC, d.id DESC LIMIT ?"
        )
        with self._lock:
            rows = self._conn.execute(query, (workspace_id, clamped)).fetchall()
        return [_sop_document_from_row(dict(row)) for row in rows]

    def dense_search_sop_chunks(
        self,
        *,
        workspace_id: str,
        query_embedding: Sequence[float],
        limit: int = 20,
    ) -> list[dict[str, Any]]:
        if len(query_embedding) != VECTOR_DIM:
            raise ValueError(f"embedding must have {VECTOR_DIM} values")
        query_vector = np.asarray(query_embedding, dtype=np.float32)
        if not np.isfinite(query_vector).all():
            raise ValueError("embedding contains non-finite values")
        query_norm = float(np.linalg.norm(query_vector))
        clamped = max(1, min(int(limit), 200))
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT c.id AS chunk_id, c.document_id, d.title AS document_title,
                       c.page_num, c.heading_path, c.content, c.metadata, c.embedding
                FROM sop_chunks c
                JOIN sop_documents d ON d.id = c.document_id
                WHERE d.workspace_id = ? AND d.status = 'ready'
                  AND c.embedding IS NOT NULL
                """,
                (workspace_id,),
            ).fetchall()
        scored: list[tuple[float, dict[str, Any]]] = []
        for row in rows:
            record = dict(row)
            blob = record.pop("embedding")
            vector = np.frombuffer(blob, dtype=np.float32)
            if vector.shape[0] != VECTOR_DIM:
                continue
            denominator = query_norm * float(np.linalg.norm(vector))
            similarity = float(np.dot(query_vector, vector)) / denominator if denominator else 0.0
            record["score"] = similarity
            scored.append((similarity, record))
        scored.sort(key=lambda item: (-item[0], str(item[1]["chunk_id"])))
        return [_sop_hit_from_row(record) for _, record in scored[:clamped]]

    def lexical_search_sop_chunks(
        self,
        *,
        workspace_id: str,
        query: str,
        limit: int = 20,
    ) -> list[dict[str, Any]]:
        fts_query = _sqlite_fts_query(query)
        if fts_query is None:
            return []
        clamped = max(1, min(int(limit), 200))
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT sop_chunks_fts.chunk_id AS chunk_id, c.document_id,
                       d.title AS document_title, c.page_num, c.heading_path,
                       c.content, c.metadata,
                       -bm25(sop_chunks_fts, 0.0, 0.0, 0.0, 3.0, 1.0) AS score
                FROM sop_chunks_fts
                JOIN sop_chunks c ON c.id = sop_chunks_fts.chunk_id
                JOIN sop_documents d ON d.id = c.document_id
                WHERE sop_chunks_fts MATCH ?
                  AND sop_chunks_fts.workspace_id = ?
                  AND d.workspace_id = ?
                  AND d.status = 'ready'
                ORDER BY score DESC, sop_chunks_fts.chunk_id ASC
                LIMIT ?
                """,
                (fts_query, workspace_id, workspace_id, clamped),
            ).fetchall()
        return [_sop_hit_from_row(dict(row)) for row in rows]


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
                columns = ", ".join(
                    f"to_regclass('public.{name}') AS {name}" for name in POSTGRES_REQUIRED_TABLES
                )
                row = conn.execute(f"SELECT {columns}").fetchone()
        except Exception:
            self.close()
            raise
        missing = [
            name for name in POSTGRES_REQUIRED_TABLES if row is None or row.get(name) is None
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

    def list_site_hazards(
        self,
        site_id: str,
        *,
        max_distance_km: float = 500.0,
        include_closed: bool = False,
        limit: int = 20,
    ) -> list[dict[str, Any]]:
        clamped = max(1, min(int(limit), 200))
        active_clause = "" if include_closed else "AND h.closed_at IS NULL"
        self._ensure_open()
        with self._pool.connection() as conn:
            rows = conn.execute(
                _pg(
                    f"""
                    SELECT
                        h.id, h.source, h.external_id, h.category, h.title, h.severity,
                        h.geometry, h.occurred_at, h.closed_at, h.source_url, h.ingested_at,
                        i.distance_km
                    FROM hazard_site_impacts i
                    JOIN hazard_events h ON h.id = i.hazard_event_id
                    WHERE i.site_id = %s AND i.distance_km <= %s {active_clause}
                    ORDER BY h.occurred_at DESC, i.distance_km ASC, h.external_id ASC
                    LIMIT %s
                    """
                ),
                (str(site_id), float(max_distance_km), clamped),
            ).fetchall()
        return [_site_hazard_from_row(dict(row)) for row in rows]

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

    # -- workspaces and SOP knowledge base ---------------------------------

    def ensure_workspace(self, slug: str, name: str) -> dict[str, Any]:
        cleaned_slug = slug.strip().lower()
        if not cleaned_slug:
            raise ValueError("workspace slug cannot be empty")
        cleaned_name = name.strip() or cleaned_slug
        self._ensure_open()
        with self._pool.connection() as conn:
            row = conn.execute(
                """
                INSERT INTO workspaces (name, slug)
                VALUES (%s, %s)
                ON CONFLICT (slug) DO NOTHING
                RETURNING id, name, slug, created_at, updated_at
                """,
                (cleaned_name, cleaned_slug),
            ).fetchone()
            if row is None:
                row = conn.execute(
                    """
                    SELECT id, name, slug, created_at, updated_at
                    FROM workspaces WHERE slug = %s
                    """,
                    (cleaned_slug,),
                ).fetchone()
        if row is None:
            raise RuntimeError(f"workspace {cleaned_slug} could not be created")
        return _workspace_from_row(dict(row))

    def get_workspace(self, workspace_id: str) -> dict[str, Any] | None:
        if not _looks_like_uuid(workspace_id):
            return None
        self._ensure_open()
        with self._pool.connection() as conn:
            row = conn.execute(
                """
                SELECT id, name, slug, created_at, updated_at
                FROM workspaces WHERE id = %s
                """,
                (workspace_id,),
            ).fetchone()
        return None if row is None else _workspace_from_row(dict(row))

    def get_workspace_by_slug(self, slug: str) -> dict[str, Any] | None:
        self._ensure_open()
        with self._pool.connection() as conn:
            row = conn.execute(
                """
                SELECT id, name, slug, created_at, updated_at
                FROM workspaces WHERE slug = %s
                """,
                (slug.strip().lower(),),
            ).fetchone()
        return None if row is None else _workspace_from_row(dict(row))

    def ensure_default_workspace(self) -> dict[str, Any]:
        return self.ensure_workspace("default", "Default Workspace")

    def get_sop_document_by_checksum(
        self, workspace_id: str, checksum_sha256: str
    ) -> dict[str, Any] | None:
        if not _looks_like_uuid(workspace_id):
            return None
        self._ensure_open()
        with self._pool.connection() as conn:
            row = conn.execute(
                f"""{POSTGRES_SOP_DOCUMENT_SELECT}
                WHERE d.workspace_id = %s AND d.checksum_sha256 = %s
                """,
                (workspace_id, checksum_sha256),
            ).fetchone()
        return None if row is None else _sop_document_from_row(dict(row))

    def insert_sop_document(
        self,
        document: Mapping[str, Any],
        chunks: Sequence[Mapping[str, Any]],
    ) -> dict[str, Any]:
        if not chunks:
            raise ValueError("a SOP document needs at least one chunk")
        workspace_id = str(document["workspace_id"])
        checksum = str(document["checksum_sha256"])
        document_id = str(document.get("id") or uuid.uuid4())
        self._ensure_open()
        try:
            with self._pool.connection() as conn:
                conn.execute(
                    """
                    INSERT INTO sop_documents
                        (id, workspace_id, title, source_filename, mime_type,
                         checksum_sha256, page_count, status)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
                    """,
                    (
                        document_id,
                        workspace_id,
                        document["title"],
                        document.get("source_filename"),
                        document.get("mime_type"),
                        checksum,
                        document.get("page_count"),
                        document.get("status") or "ready",
                    ),
                )
                for chunk in chunks:
                    conn.execute(
                        """
                        INSERT INTO sop_chunks
                            (id, document_id, chunk_index, page_num, heading_path,
                             content, token_count, embedding, metadata)
                        VALUES (%s, %s, %s, %s, %s, %s, %s, %s::vector, %s)
                        """,
                        (
                            str(chunk.get("id") or uuid.uuid4()),
                            document_id,
                            int(chunk["chunk_index"]),
                            chunk.get("page_num"),
                            chunk.get("heading_path"),
                            chunk["content"],
                            chunk.get("token_count"),
                            _vector_literal(chunk["embedding"]),
                            Jsonb(dict(chunk.get("metadata") or {})),
                        ),
                    )
        except psycopg.errors.UniqueViolation as exc:
            constraint = getattr(getattr(exc, "diag", None), "constraint_name", "") or ""
            if "checksum" in constraint or "checksum" in str(exc).lower():
                raise DuplicateSopDocumentError(checksum) from exc
            raise
        stored = self.get_sop_document_by_checksum(workspace_id, checksum)
        if stored is None:
            raise RuntimeError("inserted SOP document could not be read back")
        return stored

    def list_sop_documents(self, *, workspace_id: str, limit: int = 100) -> list[dict[str, Any]]:
        if not _looks_like_uuid(workspace_id):
            return []
        clamped = max(1, min(int(limit), 200))
        self._ensure_open()
        with self._pool.connection() as conn:
            rows = conn.execute(
                f"""{POSTGRES_SOP_DOCUMENT_SELECT}
                WHERE d.workspace_id = %s
                ORDER BY d.created_at DESC, d.id DESC
                LIMIT %s
                """,
                (workspace_id, clamped),
            ).fetchall()
        return [_sop_document_from_row(dict(row)) for row in rows]

    def dense_search_sop_chunks(
        self,
        *,
        workspace_id: str,
        query_embedding: Sequence[float],
        limit: int = 20,
    ) -> list[dict[str, Any]]:
        if not _looks_like_uuid(workspace_id):
            return []
        vector = _vector_literal(query_embedding)
        clamped = max(1, min(int(limit), 200))
        self._ensure_open()
        with self._pool.connection() as conn:
            rows = conn.execute(
                """
                SELECT c.id AS chunk_id, c.document_id,
                       d.title AS document_title, c.page_num, c.heading_path,
                       c.content, c.metadata,
                       1 - (c.embedding <=> %s::vector) AS score
                FROM sop_chunks c
                JOIN sop_documents d ON d.id = c.document_id
                WHERE d.workspace_id = %s
                  AND d.status = 'ready'
                  AND c.embedding IS NOT NULL
                ORDER BY c.embedding <=> %s::vector ASC, c.id ASC
                LIMIT %s
                """,
                (vector, workspace_id, vector, clamped),
            ).fetchall()
        return [_sop_hit_from_row(dict(row)) for row in rows]

    def lexical_search_sop_chunks(
        self,
        *,
        workspace_id: str,
        query: str,
        limit: int = 20,
    ) -> list[dict[str, Any]]:
        if not _looks_like_uuid(workspace_id):
            return []
        if not query.strip():
            return []
        clamped = max(1, min(int(limit), 200))
        self._ensure_open()
        with self._pool.connection() as conn:
            rows = conn.execute(
                """
                SELECT c.id AS chunk_id, c.document_id,
                       d.title AS document_title, c.page_num, c.heading_path,
                       c.content, c.metadata,
                       ts_rank_cd(c.content_tsv, q.query) AS score
                FROM sop_chunks c
                JOIN sop_documents d ON d.id = c.document_id
                CROSS JOIN LATERAL (
                    SELECT websearch_to_tsquery('english', %s) AS query
                ) q
                WHERE d.workspace_id = %s
                  AND d.status = 'ready'
                  AND c.content_tsv @@ q.query
                ORDER BY score DESC, c.id ASC
                LIMIT %s
                """,
                (query, workspace_id, clamped),
            ).fetchall()
        return [_sop_hit_from_row(dict(row)) for row in rows]


def create_store(settings: Settings) -> Store:
    """Open the configured store and check that its schema is usable."""

    if settings.database_url:
        store: Store = PostgresStore(settings.database_url)
    else:
        store = SQLiteStore(settings.resolved_local_db_path())
    store.ensure_schema()
    return store
