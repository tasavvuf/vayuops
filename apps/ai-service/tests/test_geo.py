import math

import pytest

from app.ingestion.geo import (
    distance_to_polygon_km,
    geometry_distance_km,
    haversine_km,
    normalize_ring,
    point_in_polygon,
)

SQUARE = [(0.0, 0.0), (0.0, 2.0), (2.0, 2.0), (2.0, 0.0), (0.0, 0.0)]


def test_haversine_zero_for_same_point() -> None:
    assert haversine_km(22.75, 69.68, 22.75, 69.68) == 0.0


def test_haversine_one_degree_of_latitude() -> None:
    # One degree of latitude is about 111.2 km on a sphere of radius 6371 km.
    distance = haversine_km(0.0, 0.0, 1.0, 0.0)
    assert math.isclose(distance, 111.195, rel_tol=1e-3)


def test_haversine_is_symmetric_and_matches_known_city_pair() -> None:
    mundra = (22.752955, 69.6847193)
    rotterdam = (51.9543525, 4.0197987)
    forward = haversine_km(*mundra, *rotterdam)
    backward = haversine_km(*rotterdam, *mundra)
    assert math.isclose(forward, backward, rel_tol=1e-12)
    # Mundra to Rotterdam is roughly 6,500 km great-circle.
    assert 6300 < forward < 6700


def test_mundra_to_kandla_is_about_sixty_km() -> None:
    distance = haversine_km(22.752955, 69.6847193, 23.0046565, 70.2162863)
    assert 55 < distance < 70


def test_point_in_polygon_inside_outside_and_boundary() -> None:
    assert point_in_polygon(1.0, 1.0, SQUARE)
    assert point_in_polygon(0.0, 1.0, SQUARE)
    assert point_in_polygon(2.0, 2.0, SQUARE)
    assert not point_in_polygon(2.5, 1.0, SQUARE)
    assert not point_in_polygon(-0.1, 1.0, SQUARE)


def test_point_in_concave_polygon() -> None:
    # L-shape: the notch at (1.5, 1.5) is outside.
    ring = normalize_ring([(0, 0), (2, 0), (2, 1), (1, 1), (1, 2), (0, 2), (0, 0)])
    assert point_in_polygon(0.5, 1.5, ring)
    assert point_in_polygon(1.5, 0.5, ring)
    assert not point_in_polygon(1.5, 1.5, ring)


def test_polygon_distance_zero_inside() -> None:
    assert distance_to_polygon_km(1.0, 1.0, SQUARE) == 0.0


def test_polygon_distance_to_edge() -> None:
    # One degree of latitude south of the bottom edge.
    south = distance_to_polygon_km(-1.0, 1.0, SQUARE)
    assert math.isclose(south, 110.574, rel_tol=0.02)
    # One degree of longitude west of the left edge at the equator.
    west = distance_to_polygon_km(1.0, -1.0, SQUARE)
    assert math.isclose(west, 111.320, rel_tol=0.02)


def test_polygon_distance_uses_nearest_vertex_not_centroid() -> None:
    # Site sits diagonally outside the corner at the origin.
    diagonal = distance_to_polygon_km(-0.01, -0.01, SQUARE)
    straight = 0.01 * 110.574
    assert straight < diagonal < straight * math.sqrt(2) + 0.01


def test_geometry_distance_point_uses_haversine() -> None:
    distance = geometry_distance_km(22.75, 69.68, "Point", [69.68, 22.75])
    assert distance == 0.0
    moved = geometry_distance_km(0.0, 0.0, "Point", [1.0, 0.0])
    assert math.isclose(moved, haversine_km(0.0, 0.0, 0.0, 1.0))


def test_geometry_distance_polygon_accepts_geojson_rings() -> None:
    coordinates = [[[0.0, 0.0], [0.0, 2.0], [2.0, 2.0], [2.0, 0.0], [0.0, 0.0]]]
    assert geometry_distance_km(1.0, 1.0, "Polygon", coordinates) == 0.0
    assert geometry_distance_km(-1.0, 1.0, "Polygon", coordinates) > 100


@pytest.mark.parametrize(
    ("geometry_type", "coordinates"),
    [
        ("LineString", [[0, 0], [1, 1]]),
        ("Point", [200.0, 0.0]),
        ("Point", [0.0, 95.0]),
        ("Point", [float("nan"), 0.0]),
        ("Polygon", []),
        ("Polygon", [[[0.0, 0.0], [1.0, 1.0]]]),
    ],
)
def test_invalid_geometry_raises(geometry_type: str, coordinates) -> None:
    with pytest.raises(ValueError):
        geometry_distance_km(0.0, 0.0, geometry_type, coordinates)
