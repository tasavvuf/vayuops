#!/usr/bin/env python3
"""Fetch 2022+ historical hourly forecasts for the seed sites.

Writes one JSON file per site into ``experiments/data/`` (gitignored). Each file
holds the site metadata plus the validated hourly bundle from Open-Meteo's
historical forecast API. Training reads these files; CI never needs the network.

Run from anywhere after syncing the Python service:

    uv run --project apps/ai-service python experiments/fetch_historical_dataset.py
"""

from __future__ import annotations

import argparse
import asyncio
import json
import re
import sys
import time
from datetime import UTC, date, datetime
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "apps" / "ai-service"))

import httpx  # noqa: E402
from app.config import Settings  # noqa: E402
from app.ingestion.open_meteo import fetch_historical_forecast  # noqa: E402
from app.seed import load_seed_sites  # noqa: E402

DEFAULT_START = date(2022, 1, 1)
DEFAULT_END = date(2024, 12, 31)
DEFAULT_DATA_DIR = REPO_ROOT / "experiments" / "data"
DEFAULT_SEED_FILE = REPO_ROOT / "sample_data" / "seed_sites.json"


def slugify(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")


def _parse_date(value: str) -> date:
    return date.fromisoformat(value)


async def _fetch_one(
    client: httpx.AsyncClient,
    site: dict,
    *,
    start: date,
    end: date,
    data_dir: Path,
    settings: Settings,
    semaphore: asyncio.Semaphore,
    force: bool,
) -> tuple[str, Path, bool]:
    slug = slugify(site["name"])
    path = data_dir / f"{slug}.json"
    if path.exists() and not force:
        return site["name"], path, False

    async with semaphore:
        started = time.perf_counter()
        bundle = await fetch_historical_forecast(
            client,
            latitude=site["lat"],
            longitude=site["lon"],
            start_date=start,
            end_date=end,
            settings=settings,
        )
        elapsed = time.perf_counter() - started

    payload = {
        "site": {
            "name": site["name"],
            "site_type": site["site_type"],
            "lat": site["lat"],
            "lon": site["lon"],
            "risk_thresholds": site["risk_thresholds"],
        },
        "source": bundle.source,
        "fetched_at": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
        "start_date": start.isoformat(),
        "end_date": end.isoformat(),
        "hourly_rows": len(bundle.hourly),
        "bundle": bundle.model_dump(mode="json"),
    }
    data_dir.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_suffix(".json.tmp")
    tmp_path.write_text(json.dumps(payload) + "\n", encoding="utf-8")
    tmp_path.replace(path)
    print(
        f"{site['name']}: {len(bundle.hourly)} hourly rows in {elapsed:.1f}s -> {path.name}",
        flush=True,
    )
    return site["name"], path, True


async def fetch_all(
    *,
    start: date,
    end: date,
    data_dir: Path,
    seed_file: Path,
    force: bool,
    concurrency: int,
    only: list[str] | None = None,
) -> int:
    sites = load_seed_sites(seed_file)
    if only:
        wanted = {name.lower() for name in only}
        sites = [site for site in sites if site["name"].lower() in wanted]
        if not sites:
            raise SystemExit(f"no seed sites match --site {only}")
    if concurrency < 1:
        raise ValueError("concurrency must be at least 1")

    settings = Settings(_env_file=None)
    semaphore = asyncio.Semaphore(concurrency)
    async with httpx.AsyncClient(timeout=settings.ingest_timeout_seconds) as client:
        results = await asyncio.gather(
            *[
                _fetch_one(
                    client,
                    site,
                    start=start,
                    end=end,
                    data_dir=data_dir,
                    settings=settings,
                    semaphore=semaphore,
                    force=force,
                )
                for site in sites
            ]
        )

    fetched = sum(1 for _, _, wrote in results if wrote)
    skipped = len(results) - fetched
    print(f"done: {fetched} fetched, {skipped} already on disk ({data_dir})")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--start", type=_parse_date, default=DEFAULT_START)
    parser.add_argument("--end", type=_parse_date, default=DEFAULT_END)
    parser.add_argument("--data-dir", type=Path, default=DEFAULT_DATA_DIR)
    parser.add_argument("--seed-file", type=Path, default=DEFAULT_SEED_FILE)
    parser.add_argument("--site", action="append", help="Limit to these exact site names")
    parser.add_argument("--force", action="store_true", help="Refetch files that already exist")
    parser.add_argument("--concurrency", type=int, default=3)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return asyncio.run(
        fetch_all(
            start=args.start,
            end=args.end,
            data_dir=args.data_dir,
            seed_file=args.seed_file,
            force=args.force,
            concurrency=args.concurrency,
            only=args.site,
        )
    )


if __name__ == "__main__":
    raise SystemExit(main())
