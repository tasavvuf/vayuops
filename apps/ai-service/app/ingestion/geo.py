"""Spherical and planar helpers for EONET geometry and site distances.

GeoJSON and EONET coordinates are [lon, lat] in degrees. Site records use lat, lon
as separate floats. Polygon holes are ignored because EONET hazard footprints are
single exterior rings.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from typing import Any

EARTH_RADIUS_KM = 6371.0088
_KM_PER_DEG_LAT = 110.574
_KM_PER_DEG_LON_EQUATOR = 111.320

Ring = list[tuple[float, float]]


def _as_lon_lat(pair: Sequence[Any]) -> tuple[float, float]:
    if len(pair) != 2:
        raise ValueError(f"coordinate needs 2 values, got {len(pair)}")
    lon = float(pair[0])
    lat = float(pair[1])
    if not math.isfinite(lon) or not math.isfinite(lat):
        raise ValueError("coordinate contains a non-finite number")
    if not -180.0 <= lon <= 180.0:
        raise ValueError(f"longitude out of range: {lon}")
    if not -90.0 <= lat <= 90.0:
        raise ValueError(f"latitude out of range: {lat}")
    return lon, lat


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great-circle distance in kilometers between two WGS84 points."""

    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    dphi = phi2 - phi1
    dlambda = math.radians(lon2 - lon1)
    a = math.sin(dphi / 2) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlambda / 2) ** 2
    return 2 * EARTH_RADIUS_KM * math.asin(min(1.0, math.sqrt(a)))


def normalize_ring(coordinates: Sequence[Sequence[Any]]) -> Ring:
    ring: Ring = [_as_lon_lat(point) for point in coordinates]
    if len(ring) < 3:
        raise ValueError("polygon ring needs at least 3 points")
    if ring[0] != ring[-1]:
        ring.append(ring[0])
    return ring


def _point_on_segment(
    px: float,
    py: float,
    ax: float,
    ay: float,
    bx: float,
    by: float,
) -> bool:
    cross = (px - ax) * (by - ay) - (py - ay) * (bx - ax)
    scale = max(1.0, abs(bx - ax) + abs(by - ay))
    if abs(cross) > 1e-12 * scale:
        return False
    return (
        min(ax, bx) - 1e-12 <= px <= max(ax, bx) + 1e-12
        and min(ay, by) - 1e-12 <= py <= max(ay, by) + 1e-12
    )


def point_in_polygon(lon: float, lat: float, ring: Ring) -> bool:
    """Even-odd ray cast. Points on the boundary count as inside."""

    inside = False
    n = len(ring)
    for i in range(n):
        x1, y1 = ring[i]
        x2, y2 = ring[(i + 1) % n]
        if _point_on_segment(lon, lat, x1, y1, x2, y2):
            return True
        if (y1 > lat) != (y2 > lat):
            x_intersect = x1 + (lat - y1) * (x2 - x1) / (y2 - y1)
            if lon < x_intersect:
                inside = not inside
    return inside


def _point_segment_distance_km(
    px: float,
    py: float,
    ax: float,
    ay: float,
    bx: float,
    by: float,
) -> float:
    dx = bx - ax
    dy = by - ay
    length_sq = dx * dx + dy * dy
    if length_sq == 0.0:
        return math.hypot(px - ax, py - ay)
    t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / length_sq))
    return math.hypot(px - (ax + t * dx), py - (ay + t * dy))


def distance_to_polygon_km(lat: float, lon: float, ring: Ring) -> float:
    """Distance from a site to a polygon; zero when the site is inside.

    Edge distances are measured in a local equirectangular plane centered on the
    site. That is accurate to well under one percent at the scale of a hazard
    footprint, and far cheaper than solving spherical point-to-arc distance.
    """

    if len(ring) < 3:
        raise ValueError("polygon ring needs at least 3 points")
    if point_in_polygon(lon, lat, ring):
        return 0.0

    km_per_lon = _KM_PER_DEG_LON_EQUATOR * max(0.01, math.cos(math.radians(lat)))
    local = [((px - lon) * km_per_lon, (py - lat) * _KM_PER_DEG_LAT) for px, py in ring]

    best = math.inf
    n = len(local)
    for i in range(n):
        ax, ay = local[i]
        bx, by = local[(i + 1) % n]
        distance = _point_segment_distance_km(0.0, 0.0, ax, ay, bx, by)
        if distance < best:
            best = distance
    return best


def normalize_point(coordinates: Any) -> list[float]:
    """Validate a GeoJSON Point coordinate and return [lon, lat] floats."""

    if not isinstance(coordinates, Sequence) or isinstance(coordinates, (str, bytes)):
        raise ValueError("Point coordinates must be a [lon, lat] pair")
    lon, lat = _as_lon_lat(coordinates)
    return [lon, lat]


def normalize_polygon(coordinates: Any) -> list[list[list[float]]]:
    """Validate a GeoJSON Polygon and return its closed exterior ring.

    Holes and extra rings are dropped. Output shape is [[[lon, lat], ...]].
    """

    if (
        not isinstance(coordinates, Sequence)
        or isinstance(coordinates, (str, bytes))
        or len(coordinates) == 0
    ):
        raise ValueError("Polygon coordinates must contain at least one ring")
    exterior = coordinates[0]
    if not isinstance(exterior, Sequence) or isinstance(exterior, (str, bytes)):
        raise ValueError("Polygon exterior ring must be a list of points")
    ring = normalize_ring(exterior)
    return [[[lon, lat] for lon, lat in ring]]


def geometry_distance_km(
    lat: float,
    lon: float,
    geometry_type: str,
    coordinates: Any,
) -> float:
    """Distance in km from a site to an EONET/GeoJSON Point or Polygon."""

    if geometry_type == "Point":
        plon, plat = normalize_point(coordinates)
        return haversine_km(lat, lon, plat, plon)

    if geometry_type == "Polygon":
        exterior = normalize_polygon(coordinates)[0]
        ring: Ring = [(point[0], point[1]) for point in exterior]
        return distance_to_polygon_km(lat, lon, ring)

    raise ValueError(f"unsupported geometry type: {geometry_type}")
