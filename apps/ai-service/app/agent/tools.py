"""Read-only tools the agent uses to gather incident context.

Every tool here only reads from the store. Writes and external calls belong in
the gateway after human approval, never in a context tool.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from app.store import Store

WEATHER_FIELDS: tuple[str, ...] = (
    "observed_at",
    "temp_c",
    "wind_kmh",
    "wind_gust_kmh",
    "precip_mm",
    "pressure_hpa",
    "visibility_m",
    "weather_code",
    "source",
)


class ToolInputError(ValueError):
    """Raised when a tool receives an unknown site or invalid argument."""


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        moment = value if value.tzinfo is not None else value.replace(tzinfo=UTC)
        return moment.astimezone(UTC).isoformat()
    return str(value)


def site_requires_approval(site: Mapping[str, Any]) -> bool:
    """Site policy defaults to requiring human approval for mutating actions.

    A site may set ``risk_thresholds.require_approval`` to ``false`` to skip the
    gate for that site. Any value other than boolean ``false`` keeps the gate on.
    """

    thresholds = site.get("risk_thresholds")
    if isinstance(thresholds, Mapping) and thresholds.get("require_approval") is False:
        return False
    return True


def _site_metadata(site: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": str(site["id"]),
        "name": site["name"],
        "site_type": site["site_type"],
        "lat": float(site["lat"]),
        "lon": float(site["lon"]),
        "risk_thresholds": dict(site.get("risk_thresholds") or {}),
        "requires_approval": site_requires_approval(site),
    }


def summarize_site_metadata(output: Mapping[str, Any]) -> str:
    sites = output.get("sites") or []
    if len(sites) == 1:
        site = sites[0]
        return f"{site['name']} ({site['site_type']}) at {site['lat']:.3f}, {site['lon']:.3f}"
    return f"{len(sites)} monitored sites"


def summarize_weather(output: Mapping[str, Any]) -> str:
    count = int(output.get("snapshot_count") or 0)
    if count == 0:
        return "no stored weather snapshots"
    window = output.get("window") or {}
    gust = window.get("max_gust_kmh")
    precip = window.get("total_precip_mm")
    return (
        f"{count} snapshots; latest {output.get('latest_observed_at')}; "
        f"max gust {gust} km/h; precip {precip} mm"
    )


def summarize_hazards(output: Mapping[str, Any]) -> str:
    count = int(output.get("hazard_count") or 0)
    radius = output.get("max_distance_km")
    if count == 0:
        return f"no active hazards within {radius} km"
    nearest = (output.get("hazards") or [{}])[0]
    label = "hazard" if count == 1 else "hazards"
    return (
        f"{count} {label} within {radius} km; nearest "
        f"{nearest.get('category')} at {nearest.get('distance_km')} km"
    )


@dataclass(frozen=True)
class SiteTools:
    """Read-only context tools bound to one store."""

    store: Store

    def _require_site(self, site_id: str) -> dict[str, Any]:
        site = self.store.get_site(site_id)
        if site is None:
            raise ToolInputError(f"unknown site: {site_id}")
        return site

    def list_site_metadata(self, site_id: str | None = None) -> dict[str, Any]:
        if site_id is not None:
            site = self._require_site(site_id)
            return {"site_id": site["id"], "site_count": 1, "sites": [_site_metadata(site)]}
        sites = [_site_metadata(site) for site in self.store.list_sites()]
        return {"site_id": None, "site_count": len(sites), "sites": sites}

    def get_weather_forecast(self, site_id: str, *, limit: int = 12) -> dict[str, Any]:
        site = self._require_site(site_id)
        clamped = max(1, min(int(limit), 48))
        rows = self.store.list_weather_snapshots(site_id, limit=clamped)
        if not rows:
            return {
                "site_id": site["id"],
                "site_name": site["name"],
                "snapshot_count": 0,
                "first_observed_at": None,
                "latest_observed_at": None,
                "latest": None,
                "window": {
                    "max_wind_kmh": None,
                    "max_gust_kmh": None,
                    "total_precip_mm": None,
                    "min_pressure_hpa": None,
                    "min_visibility_m": None,
                },
                "hourly": [],
                "note": "no weather snapshots stored for this site",
            }

        latest = rows[-1]
        latest_summary = {field: latest.get(field) for field in WEATHER_FIELDS}
        latest_summary["observed_at"] = _iso(latest.get("observed_at"))

        def present(field: str) -> list[float]:
            return [float(row[field]) for row in rows if row.get(field) is not None]

        gusts = present("wind_gust_kmh")
        winds = present("wind_kmh")
        precip = present("precip_mm")
        pressure = present("pressure_hpa")
        visibility = present("visibility_m")
        preview_rows = rows[-min(len(rows), 6) :]
        hourly = [
            {
                "observed_at": _iso(row.get("observed_at")),
                "temp_c": row.get("temp_c"),
                "wind_kmh": row.get("wind_kmh"),
                "wind_gust_kmh": row.get("wind_gust_kmh"),
                "precip_mm": row.get("precip_mm"),
                "pressure_hpa": row.get("pressure_hpa"),
                "visibility_m": row.get("visibility_m"),
            }
            for row in preview_rows
        ]
        return {
            "site_id": site["id"],
            "site_name": site["name"],
            "snapshot_count": len(rows),
            "first_observed_at": _iso(rows[0].get("observed_at")),
            "latest_observed_at": _iso(latest.get("observed_at")),
            "latest": latest_summary,
            "window": {
                "max_wind_kmh": max(winds) if winds else None,
                "max_gust_kmh": max(gusts) if gusts else None,
                "total_precip_mm": round(sum(precip), 2) if precip else None,
                "min_pressure_hpa": min(pressure) if pressure else None,
                "min_visibility_m": min(visibility) if visibility else None,
            },
            "hourly": hourly,
        }

    def get_nearby_hazards(
        self,
        site_id: str,
        *,
        max_distance_km: float = 500.0,
        include_closed: bool = False,
        limit: int = 10,
    ) -> dict[str, Any]:
        site = self._require_site(site_id)
        if max_distance_km < 0:
            raise ToolInputError("max_distance_km cannot be negative")
        if limit < 1:
            raise ToolInputError("limit must be at least 1")
        rows = self.store.list_site_hazards(
            site_id,
            max_distance_km=float(max_distance_km),
            include_closed=include_closed,
            limit=limit,
        )
        hazards = [
            {
                "id": row["id"],
                "source": row["source"],
                "external_id": row["external_id"],
                "category": row["category"],
                "title": row.get("title"),
                "severity": row.get("severity"),
                "occurred_at": _iso(row.get("occurred_at")),
                "closed_at": _iso(row.get("closed_at")),
                "distance_km": round(float(row["distance_km"]), 2),
                "source_url": row.get("source_url"),
            }
            for row in rows
        ]
        return {
            "site_id": site["id"],
            "site_name": site["name"],
            "max_distance_km": float(max_distance_km),
            "hazard_count": len(hazards),
            "hazards": hazards,
        }
