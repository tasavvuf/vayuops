"""Pydantic schemas for the VayuOps AI service HTTP API."""

from __future__ import annotations

import math
from datetime import datetime
from typing import Any, Literal
from urllib.parse import urlparse

from pydantic import BaseModel, ConfigDict, Field, field_validator


class SiteOut(BaseModel):
    id: str
    name: str
    site_type: str
    lat: float
    lon: float
    risk_thresholds: dict[str, Any]
    webhook_url: str | None = None
    created_at: datetime
    updated_at: datetime


class SiteSeedResponse(BaseModel):
    upserted: int
    total_sites: int


class SiteCreate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    name: str = Field(min_length=1, max_length=120)
    site_type: str = Field(min_length=1, max_length=60)
    lat: float = Field(ge=-90.0, le=90.0, allow_inf_nan=False)
    lon: float = Field(ge=-180.0, le=180.0, allow_inf_nan=False)
    risk_thresholds: dict[str, float] = Field(default_factory=dict, max_length=32)
    webhook_url: str | None = Field(default=None, max_length=2000)

    @field_validator("risk_thresholds")
    @classmethod
    def _check_thresholds(cls, value: dict[str, float]) -> dict[str, float]:
        for key, number in value.items():
            if not key or len(key) > 64:
                raise ValueError("threshold keys must be 1 to 64 characters")
            if not math.isfinite(number) or number < 0:
                raise ValueError(f"threshold {key!r} must be a finite non-negative number")
        return value

    @field_validator("webhook_url")
    @classmethod
    def _check_webhook_url(cls, value: str | None) -> str | None:
        if value is None:
            return None
        parsed = urlparse(value)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise ValueError("webhook_url must be an http or https URL")
        return value


class WeatherSnapshotOut(BaseModel):
    id: str
    site_id: str
    observed_at: datetime
    temp_c: float | None = None
    wind_kmh: float | None = None
    wind_gust_kmh: float | None = None
    precip_mm: float | None = None
    pressure_hpa: float | None = None
    visibility_m: float | None = None
    weather_code: int | None = None
    source: str


class IngestWeatherRequest(BaseModel):
    site_ids: list[str] | None = Field(
        default=None,
        description="Limit ingestion to these site ids. Defaults to every monitored site.",
    )
    hours: int = Field(
        default=48,
        ge=1,
        le=96,
        description="How many forecast hours ahead to store, starting at the current UTC hour.",
    )
    past_days: int = Field(
        default=1,
        ge=0,
        le=2,
        description="Recent days included before today so trailing-hour features are available.",
    )


class SiteIngestResult(BaseModel):
    site_id: str
    site_name: str
    fetched: int = 0
    upserted: int = 0
    first_observed_at: datetime | None = None
    last_observed_at: datetime | None = None
    error: str | None = None


class IngestWeatherResponse(BaseModel):
    source: Literal["open_meteo"] = "open_meteo"
    sites_attempted: int
    sites_succeeded: int
    snapshots_upserted: int
    results: list[SiteIngestResult]


class NearestSiteOut(BaseModel):
    site_id: str
    site_name: str
    distance_km: float


class HazardOut(BaseModel):
    id: str
    source: str
    external_id: str
    category: str
    title: str | None = None
    severity: int | None = None
    geometry: dict[str, Any]
    occurred_at: datetime
    closed_at: datetime | None = None
    source_url: str | None = None
    ingested_at: datetime | None = None
    nearest_site: NearestSiteOut | None = None


class IngestHazardsRequest(BaseModel):
    limit: int = Field(
        default=200,
        ge=1,
        le=500,
        description="Maximum number of open EONET v3 events to request.",
    )


class IngestHazardsResponse(BaseModel):
    source: Literal["nasa_eonet"] = "nasa_eonet"
    fetched: int
    parsed: int
    upserted: int
    skipped: int
    site_impacts: int
    hazards: list[HazardOut]


class TopContributingFeatureOut(BaseModel):
    feature: str
    value: float
    contribution: float
    direction: Literal["increases_risk", "decreases_risk"]


class RiskPredictionOut(BaseModel):
    model_config = ConfigDict(extra="ignore")

    id: str
    site_id: str
    model_version: str
    pytorch_score: float
    rule_baseline_score: float
    risk_class: int
    confidence: float | None = None
    features: dict[str, Any] = Field(default_factory=dict)
    top_contributing_features: list[TopContributingFeatureOut] = Field(default_factory=list)
    window_end: datetime | None = None
    created_at: datetime


class WeatherObservationIn(BaseModel):
    """One hourly observation supplied directly to ``POST /ml/predict``."""

    observed_at: datetime
    temp_c: float | None = None
    wind_kmh: float | None = None
    wind_gust_kmh: float | None = None
    precip_mm: float | None = None
    pressure_hpa: float | None = None
    visibility_m: float | None = None
    weather_code: int | None = None


class PredictRequest(BaseModel):
    site_id: str | None = Field(
        default=None,
        description="Monitored site id. Required unless an explicit window is supplied.",
    )
    window: list[WeatherObservationIn] | None = Field(
        default=None,
        min_length=1,
        description=(
            "Explicit hourly rows, oldest first. When omitted, the service reads stored "
            "snapshots for site_id and falls back to a live Open-Meteo fetch."
        ),
    )


class PredictResponse(BaseModel):
    id: str | None = Field(
        default=None,
        description="Stored prediction id; null when scored without a site_id.",
    )
    site_id: str | None = None
    model_version: str
    pytorch_score: float = Field(ge=0.0, le=1.0)
    rule_baseline_score: float = Field(ge=0.0, le=1.0)
    risk_class: int = Field(ge=0, le=2)
    confidence: float = Field(ge=0.0, le=1.0)
    probabilities: list[float]
    features: dict[str, float | None] = Field(default_factory=dict)
    top_contributing_features: list[TopContributingFeatureOut] = Field(default_factory=list)
    window_end: datetime
    created_at: datetime


class HealthResponse(BaseModel):
    status: Literal["ok"] = "ok"
    service: str = "vayuops-ai-service"
    version: str
    store: Literal["postgres", "sqlite"]
    model_loaded: bool


class RagDocumentOut(BaseModel):
    id: str
    workspace_id: str
    workspace_slug: str | None = None
    title: str
    source_filename: str | None = None
    mime_type: str | None = None
    checksum_sha256: str
    page_count: int | None = None
    status: str
    chunk_count: int = 0
    suspicious_chunk_count: int = 0
    created_at: datetime
    updated_at: datetime


class RagIngestResponse(BaseModel):
    document: RagDocumentOut
    deduplicated: bool = Field(
        description="True when the same PDF bytes already exist in this workspace."
    )
    chunks_created: int


class RagCitationOut(BaseModel):
    chunk_id: str
    document_id: str
    document_title: str
    page_num: int | None = None
    heading_path: str | None = None
    excerpt: str
    dense_rank: int | None = None
    lexical_rank: int | None = None
    rrf_score: float | None = None
    dense_score: float | None = None
    lexical_score: float | None = None
    retrieval_score: float | None = None
    rerank_score: float | None = None
    source_verified: bool = Field(
        description=(
            "False when stored or freshly detected instruction-like patterns appear "
            "in the chunk. True only means no pattern matched, never that the text is trusted."
        )
    )
    injection_flags: list[str] = Field(default_factory=list)


class RagSearchRequest(BaseModel):
    query: str = Field(min_length=1, max_length=2000)
    mode: Literal["dense", "lexical", "hybrid"] = "hybrid"
    workspace: str = Field(default="default", min_length=1, max_length=64)
    limit: int = Field(default=5, ge=1, le=20)
    use_reranker: bool = Field(
        default=False,
        description=(
            "Opt in to the cross-encoder reranker. Off by default because it "
            "loads a second transformer model into RAM."
        ),
    )

    @field_validator("query")
    @classmethod
    def _query_not_blank(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("query cannot be blank")
        return cleaned

    @field_validator("workspace")
    @classmethod
    def _normalize_workspace(cls, value: str) -> str:
        return value.strip().lower()


class RagSearchResponse(BaseModel):
    query: str
    mode: Literal["dense", "lexical", "hybrid"]
    workspace: str
    workspace_id: str
    limit: int
    use_reranker: bool
    reranked: bool
    citations: list[RagCitationOut]
    untrusted_context: str
    dense_candidates: int | None = None
    lexical_candidates: int | None = None
    latency_ms: float
    embedding_model: str | None = None
    reranker_model: str | None = None
