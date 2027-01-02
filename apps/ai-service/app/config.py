"""Runtime settings for the VayuOps AI service."""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path
from typing import Literal

from pydantic import field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

SERVICE_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = SERVICE_ROOT.parent.parent


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=(".env", str(REPO_ROOT / ".env")),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    database_url: str | None = None
    local_db_path: Path | None = None
    seed_sites_path: Path | None = None
    model_dir: Path | None = None

    ingest_timeout_seconds: float = 20.0
    ingest_max_retries: int = 3
    http_backoff_base_seconds: float = 0.5

    open_meteo_forecast_url: str = "https://api.open-meteo.com/v1/forecast"
    open_meteo_historical_url: str = "https://historical-forecast-api.open-meteo.com/v1/forecast"
    eonet_events_url: str = "https://eonet.gsfc.nasa.gov/api/v3/events"

    # SOP ingestion and hybrid retrieval. Gemini is the default hosted
    # embedder so the Render free instance never imports torch or downloads
    # model weights. MiniLM stays available behind the optional train extra.
    rag_embedding_provider: Literal["gemini", "minilm"] = "gemini"
    rag_embedding_model: str = "gemini-embedding-001"
    rag_embedding_dimension: int = 384
    rag_embedding_cache_dir: Path | None = None
    rag_embedding_batch_size: int = 32
    rag_embedding_device: str = "cpu"
    rag_embedding_max_retries: int = 3
    rag_embedding_backoff_base_seconds: float = 0.5
    rag_embedding_cache_size: int = 256
    rag_max_upload_mb: int = 10
    rag_max_pdf_pages: int = 60
    rag_chunk_size_tokens: int = 450
    rag_chunk_overlap_tokens: int = 60
    rag_rrf_k: int = 60
    rag_candidate_limit: int = 20
    rag_dense_weight: float = 1.0
    rag_lexical_weight: float = 1.0
    # Optional cross-encoder reranker. Disabled per request unless
    # use_reranker=true; loading a second transformer is a deliberate RAM cost.
    rag_reranker_model: str = "cross-encoder/ms-marco-MiniLM-L-6-v2"
    rag_reranker_batch_size: int = 16

    # LangGraph agent and hosted LLM settings. No local LLM runs on this laptop;
    # model ids come from env so provider retirements do not need a code change.
    llm_primary_model: str = "gemini-3.8-flash"
    llm_fallback_model: str = "gpt-5.4-mini"
    gemini_api_key: str | None = None
    openai_api_key: str | None = None
    llm_timeout_seconds: float = 30.0
    llm_max_output_tokens: int = 1500
    llm_temperature: float = 0.1
    agent_rag_limit: int = 5
    # Minimum dense cosine similarity of the best retrieved chunk. Below this
    # the agent marks insufficient_sop_evidence and does not draft policy,
    # unless the top lexical hit covers at least the lexical coverage fraction
    # below (short code/number queries can score low on the dense side).
    #
    # Gemini embeddings score out-of-domain queries around 0.58-0.69 and
    # on-topic queries from 0.70 up on the current 45-case eval. The threshold
    # was 0.40 under MiniLM because its cosine scale is wider. This gap is
    # narrow (0.685 to 0.698), so re-check it whenever the embedding model or
    # corpus changes.
    agent_abstention_min_dense_score: float = 0.69
    agent_abstention_min_lexical_coverage: float = 0.30
    # Strict LangGraph msgpack serialization; keep enabled outside debugging.
    langgraph_strict_msgpack: bool = True
    # Optional override for the local SQLite checkpointer file.
    checkpoint_db_path: Path | None = None

    auto_seed_sites: bool = True
    log_level: str = "INFO"

    @field_validator("database_url", mode="before")
    @classmethod
    def _blank_database_url_is_none(cls, value: object) -> object:
        if isinstance(value, str) and not value.strip():
            return None
        return value

    @field_validator("gemini_api_key", "openai_api_key", mode="before")
    @classmethod
    def _blank_api_key_is_none(cls, value: object) -> object:
        if isinstance(value, str) and not value.strip():
            return None
        return value

    @field_validator("llm_primary_model", "llm_fallback_model", "rag_embedding_model")
    @classmethod
    def _model_name_not_blank(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("model name cannot be blank")
        return cleaned

    @field_validator(
        "local_db_path",
        "seed_sites_path",
        "model_dir",
        "rag_embedding_cache_dir",
        "checkpoint_db_path",
        mode="before",
    )
    @classmethod
    def _blank_path_is_none(cls, value: object) -> object:
        if isinstance(value, str) and not value.strip():
            return None
        return value

    @property
    def store_kind(self) -> Literal["postgres", "sqlite"]:
        return "postgres" if self.database_url else "sqlite"

    def resolved_local_db_path(self) -> Path:
        return self.local_db_path or SERVICE_ROOT / "data" / "vayuops.db"

    def resolved_seed_sites_path(self) -> Path:
        return self.seed_sites_path or REPO_ROOT / "sample_data" / "seed_sites.json"

    def resolved_model_dir(self) -> Path:
        return self.model_dir or SERVICE_ROOT / "artifacts"

    def resolved_embedding_cache_dir(self) -> Path:
        return self.rag_embedding_cache_dir or SERVICE_ROOT / "data" / "huggingface"

    def resolved_checkpoint_db_path(self) -> Path:
        return self.checkpoint_db_path or self.resolved_local_db_path().with_suffix(
            ".checkpoints.sqlite"
        )


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
