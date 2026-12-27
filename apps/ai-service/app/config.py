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
    open_meteo_historical_url: str = (
        "https://historical-forecast-api.open-meteo.com/v1/forecast"
    )
    eonet_events_url: str = "https://eonet.gsfc.nasa.gov/api/v3/events"

    auto_seed_sites: bool = True
    log_level: str = "INFO"

    @field_validator("database_url", mode="before")
    @classmethod
    def _blank_database_url_is_none(cls, value: object) -> object:
        if isinstance(value, str) and not value.strip():
            return None
        return value

    @field_validator("local_db_path", "seed_sites_path", "model_dir", mode="before")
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


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
