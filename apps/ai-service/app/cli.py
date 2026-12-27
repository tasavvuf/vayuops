"""Manual inspection and ingestion CLI for the AI service tables.

Run from apps/ai-service:

    uv run python -m app.cli seed
    uv run python -m app.cli ingest-weather --hours 48
    uv run python -m app.cli ingest-hazards
    uv run python -m app.cli sites
    uv run python -m app.cli snapshots --site "Mundra Port" --limit 12
    uv run python -m app.cli hazards --max-distance-km 500
    uv run python -m app.cli predict --site "Mundra Port"
    uv run python -m app.cli predictions

The CLI reads the same Settings as the HTTP service (DATABASE_URL or the local
SQLite file), so it can inspect whatever the running service has stored.
"""

from __future__ import annotations

import argparse
import asyncio
import sys
from collections.abc import Sequence
from datetime import datetime
from typing import Any

from app.config import Settings, get_settings
from app.ingestion.http import UpstreamError
from app.ingestion.service import ingest_open_hazards, ingest_weather_for_sites
from app.ml.predictor import RiskPredictor
from app.ml.service import load_site_window, persist_prediction
from app.seed import seed_sites
from app.store import Store, create_store

CLASS_LABELS = ("nominal", "watch", "severe")


def _print_table(headers: Sequence[str], rows: Sequence[Sequence[Any]]) -> None:
    widths = [len(header) for header in headers]
    cells: list[list[str]] = []
    for row in rows:
        rendered = ["" if value is None else str(value) for value in row]
        cells.append(rendered)
        for index, value in enumerate(rendered):
            widths[index] = max(widths[index], len(value))
    line = "  ".join(header.ljust(widths[index]) for index, header in enumerate(headers))
    print(line)
    print("  ".join("-" * width for width in widths))
    for rendered in cells:
        print("  ".join(value.ljust(widths[index]) for index, value in enumerate(rendered)))


def _resolve_site(store: Store, query: str) -> dict[str, Any]:
    site = store.get_site(query)
    if site is not None:
        return site
    lowered = query.strip().lower()
    matches = [item for item in store.list_sites() if item["name"].lower() == lowered]
    if len(matches) == 1:
        return matches[0]
    raise SystemExit(f"could not find a site matching {query!r}; run `sites` to list them")


def _cmd_seed(store: Store, settings: Settings, _args: argparse.Namespace) -> int:
    count = seed_sites(store, settings.resolved_seed_sites_path())
    print(f"upserted {count} seed sites into {store.kind} store (total {store.count_sites()})")
    return 0


def _cmd_sites(store: Store, _settings: Settings, _args: argparse.Namespace) -> int:
    sites = store.list_sites()
    _print_table(
        ("id", "name", "type", "lat", "lon"),
        [
            (
                site["id"],
                site["name"],
                site["site_type"],
                f"{site['lat']:.4f}",
                f"{site['lon']:.4f}",
            )
            for site in sites
        ],
    )
    return 0


def _cmd_snapshots(store: Store, _settings: Settings, args: argparse.Namespace) -> int:
    site = _resolve_site(store, args.site)
    rows = store.list_weather_snapshots(site["id"], limit=args.limit)
    if not rows:
        print(f"no weather snapshots stored for {site['name']} ({site['id']})")
        return 0
    _print_table(
        ("observed_at", "temp_c", "wind_kmh", "gust_kmh", "precip_mm", "hpa", "vis_m", "source"),
        [
            (
                row["observed_at"].isoformat().replace("+00:00", "Z"),
                row["temp_c"],
                row["wind_kmh"],
                row["wind_gust_kmh"],
                row["precip_mm"],
                row["pressure_hpa"],
                row["visibility_m"],
                row["source"],
            )
            for row in rows
        ],
    )
    return 0


def _cmd_hazards(store: Store, _settings: Settings, args: argparse.Namespace) -> int:
    hazards = store.list_hazards(limit=args.limit, max_distance_km=args.max_distance_km)
    if not hazards:
        print("no hazards stored")
        return 0
    table = []
    for hazard in hazards:
        nearest = hazard["nearest_site"]
        table.append(
            (
                hazard["external_id"],
                hazard["category"],
                hazard["geometry"].get("type"),
                hazard["occurred_at"].isoformat().replace("+00:00", "Z"),
                None if nearest is None else nearest["site_name"],
                None if nearest is None else f"{nearest['distance_km']:.1f}",
            )
        )
    headers = ("external_id", "category", "geometry", "occurred_at", "nearest_site", "km")
    _print_table(headers, table)
    return 0


def _cmd_predictions(store: Store, _settings: Settings, args: argparse.Namespace) -> int:
    predictions = store.list_risk_predictions(limit=args.limit)
    if not predictions:
        print("no risk predictions stored")
        return 0
    _print_table(
        ("created_at", "site_id", "risk_class", "pytorch_score", "rule_score", "model_version"),
        [
            (
                row["created_at"].isoformat().replace("+00:00", "Z"),
                row["site_id"],
                row["risk_class"],
                f"{row['pytorch_score']:.4f}",
                f"{row['rule_baseline_score']:.4f}",
                row["model_version"],
            )
            for row in predictions
        ],
    )
    return 0


def _cmd_ingest_weather(store: Store, settings: Settings, args: argparse.Namespace) -> int:
    site_ids: list[str] | None = None
    if args.site:
        site_ids = [_resolve_site(store, query)["id"] for query in args.site]
    result = asyncio.run(
        ingest_weather_for_sites(
            store,
            settings,
            site_ids=site_ids,
            hours=args.hours,
            past_days=args.past_days,
        )
    )
    if result.sites_attempted == 0:
        print("no sites configured; run `python -m app.cli seed` first", file=sys.stderr)
        return 1
    for item in result.results:
        status = "failed" if item.error else "ok"
        print(f"{status:6} {item.site_name}: upserted={item.upserted} {item.error or ''}".rstrip())
    print(
        f"{result.sites_succeeded}/{result.sites_attempted} sites ok, "
        f"{result.snapshots_upserted} snapshots upserted"
    )
    return 0 if result.sites_succeeded == result.sites_attempted else 2


def _cmd_ingest_hazards(store: Store, settings: Settings, args: argparse.Namespace) -> int:
    result = asyncio.run(ingest_open_hazards(store, settings, limit=args.limit))
    print(
        f"fetched={result.fetched} parsed={result.parsed} upserted={result.upserted} "
        f"skipped={result.skipped} site_impacts={result.site_impacts}"
    )
    return 0


def _parse_now(value: str | None) -> datetime | None:
    if value is None:
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    return datetime.fromisoformat(text)


def _cmd_predict(store: Store, settings: Settings, args: argparse.Namespace) -> int:
    model_dir = settings.resolved_model_dir()
    if not RiskPredictor.artifacts_exist(model_dir):
        print(
            f"risk model artifacts not found in {model_dir}; "
            "run experiments/train_risk_model.py first",
            file=sys.stderr,
        )
        return 1
    site = _resolve_site(store, args.site)
    predictor = RiskPredictor.from_artifacts(model_dir)
    try:
        rows, origin = asyncio.run(
            load_site_window(store, settings, site, now=_parse_now(args.now))
        )
    except (UpstreamError, ValueError) as exc:
        print(f"could not load weather window: {exc}", file=sys.stderr)
        return 2
    try:
        result = predictor.predict(rows, thresholds=site["risk_thresholds"])
    except ValueError as exc:
        print(f"could not score window: {exc}", file=sys.stderr)
        return 2

    prediction_id = persist_prediction(store, site["id"], result)
    window_end = result["window_end"].isoformat().replace("+00:00", "Z")
    risk_class = int(result["risk_class"])
    print(f"site: {site['name']} ({site['id']})")
    print(f"window_end: {window_end}  source: {origin}")
    print(
        f"risk_class: {CLASS_LABELS[risk_class]} ({risk_class})  "
        f"pytorch_score: {result['pytorch_score']:.4f}  "
        f"confidence: {result['confidence']:.4f}  "
        f"rule_baseline: {result['rule_baseline_score']:.4f}"
    )
    print("top features:")
    for item in result["top_contributing_features"]:
        print(
            f"  {item['feature']} = {item['value']:.3f}  "
            f"({item['contribution']:+.4f}, {item['direction']})"
        )
    print(f"stored prediction {prediction_id}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="python -m app.cli", description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    seed = sub.add_parser("seed", help="Upsert the seed sites from sample_data/seed_sites.json")
    seed.set_defaults(func=_cmd_seed)

    sites = sub.add_parser("sites", help="List monitored sites")
    sites.set_defaults(func=_cmd_sites)

    snapshots = sub.add_parser("snapshots", help="Show stored weather snapshots for a site")
    snapshots.add_argument("--site", required=True, help="Site id or exact site name")
    snapshots.add_argument("--limit", type=int, default=24)
    snapshots.set_defaults(func=_cmd_snapshots)

    hazards = sub.add_parser("hazards", help="List stored hazard events")
    hazards.add_argument("--limit", type=int, default=50)
    hazards.add_argument("--max-distance-km", type=float, default=None)
    hazards.set_defaults(func=_cmd_hazards)

    predictions = sub.add_parser("predictions", help="List stored risk predictions")
    predictions.add_argument("--limit", type=int, default=20)
    predictions.set_defaults(func=_cmd_predictions)

    weather = sub.add_parser("ingest-weather", help="Fetch live Open-Meteo forecasts")
    weather.add_argument("--site", action="append", help="Site id or exact name; repeatable")
    weather.add_argument("--hours", type=int, default=48)
    weather.add_argument("--past-days", type=int, default=1)
    weather.set_defaults(func=_cmd_ingest_weather)

    eonet = sub.add_parser("ingest-hazards", help="Fetch open NASA EONET v3 events")
    eonet.add_argument("--limit", type=int, default=200)
    eonet.set_defaults(func=_cmd_ingest_hazards)

    predict = sub.add_parser(
        "predict",
        help="Score a site's trailing 18h window using stored snapshots or a live fetch",
    )
    predict.add_argument("--site", required=True, help="Site id or exact site name")
    predict.add_argument(
        "--now",
        default=None,
        help="Score as of this ISO-8601 UTC hour instead of the current clock hour",
    )
    predict.set_defaults(func=_cmd_predict)

    return parser


def main(argv: Sequence[str] | None = None, settings: Settings | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)
    cfg = settings or get_settings()
    store = create_store(cfg)
    try:
        return int(args.func(store, cfg, args) or 0)
    finally:
        store.close()


if __name__ == "__main__":
    raise SystemExit(main())
