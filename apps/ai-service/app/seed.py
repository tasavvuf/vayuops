"""Seed operational sites from sample_data/seed_sites.json."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.config import Settings
from app.store import Store


class SeedSite(BaseModel):
    model_config = ConfigDict(extra="ignore")

    name: str = Field(min_length=1)
    site_type: str = Field(min_length=1)
    lat: float = Field(ge=-90.0, le=90.0)
    lon: float = Field(ge=-180.0, le=180.0)
    risk_thresholds: dict[str, float] = Field(default_factory=dict)
    webhook_url: str | None = None


class SeedFile(BaseModel):
    model_config = ConfigDict(extra="ignore")

    sites: list[SeedSite]

    @model_validator(mode="after")
    def _unique_names(self) -> SeedFile:
        if not self.sites:
            raise ValueError("seed file has no sites")
        names = [site.name for site in self.sites]
        if len(names) != len(set(names)):
            raise ValueError("seed file has duplicate site names")
        return self


def load_seed_sites(path: Path) -> list[dict[str, Any]]:
    """Read and validate the seed JSON, returning store-ready site dicts."""

    raw = json.loads(path.read_text(encoding="utf-8"))
    parsed = SeedFile.model_validate(raw)
    return [site.model_dump() for site in parsed.sites]


def seed_sites(store: Store, path: Path) -> int:
    """Upsert every seed site by name. Safe to run repeatedly."""

    sites = load_seed_sites(path)
    for site in sites:
        store.upsert_site(site)
    return len(sites)


def ensure_seed_sites(store: Store, settings: Settings) -> int:
    """Insert seed sites only when the store has none. Returns rows written."""

    if store.count_sites() > 0:
        return 0
    return seed_sites(store, settings.resolved_seed_sites_path())
