"""Tests for section crossings of instability polygons."""

from __future__ import annotations

from dataclasses import FrozenInstanceError
from math import sqrt
from pathlib import Path

import numpy as np
import pytest
from shapely.geometry import LineString, Polygon

from core.instability_crossing import SectionCrossing, cross_sections_with_instabilities
from core.instability_import import InstabilityPolygon, import_instability_dxf, plan_geometry
from core.section_cutter import SectionLine, azimuth_to_direction


def polygon(points, identifier="P"):
    vertices = tuple((float(x), float(y), float(z)) for x, y, z in points)
    return InstabilityPolygon(identifier, "test.dxf", "layer", 1, vertices,
                              min(v[2] for v in vertices), max(v[2] for v in vertices),
                              Polygon([(x, y) for x, y, _ in vertices]).area, None)


def rectangle(identifier="P", x=0, y=0):
    return polygon([(x, y, 3), (x + 20, y, 4), (x + 20, y + 10, 5), (x, y + 10, 6)], identifier)


def section(name="S", origin=(10, 5), azimuth=90, length=100, **kwargs):
    return SectionLine(name, np.asarray(origin, dtype=float), azimuth, length, **kwargs)


def distances(result):
    return [(crossing.d_start, crossing.d_end) for crossing in result]


def test_rectangle_east_and_metadata():
    result = cross_sections_with_instabilities([section()], [rectangle()])
    assert len(result) == 1
    crossing = result[0]
    assert (crossing.section, crossing.instability_id) == ("S", "P")
    assert crossing.d_start == pytest.approx(-10, abs=1e-9)
    assert crossing.d_end == pytest.approx(10, abs=1e-9)
    assert crossing.length_m == pytest.approx(20, abs=1e-9)
    assert (crossing.z_min, crossing.z_max) == (3, 6)


@pytest.mark.parametrize("azimuth,expected", [(0, 5), (225, 5 * sqrt(2))])
def test_rectangle_other_azimuths(azimuth, expected):
    result = cross_sections_with_instabilities([section(azimuth=azimuth)], [rectangle()])
    assert len(result) == 1
    assert result[0].d_start == pytest.approx(-expected, abs=1e-9)
    assert result[0].d_end == pytest.approx(expected, abs=1e-9)
    assert result[0].length_m == pytest.approx(2 * expected, abs=1e-9)


def test_miss():
    assert cross_sections_with_instabilities([section(origin=(10, 20))], [rectangle()]) == ()


def test_concave_polygon_has_two_ordered_crossings():
    shape = polygon([(0, 0, 0), (10, 0, 0), (10, 10, 0), (7, 10, 0),
                     (7, 3, 0), (3, 3, 0), (3, 10, 0), (0, 10, 0)])
    result = cross_sections_with_instabilities([section(origin=(5, 5))], [shape])
    assert len(result) == 2
    assert distances(result) == pytest.approx([(-5, -2), (2, 5)], abs=1e-9)


def test_asymmetric_section_clips():
    result = cross_sections_with_instabilities([section(length_up=4, length_down=20)], [rectangle()])
    assert distances(result) == pytest.approx([(-10, 4)], abs=1e-9)


def test_length_only_clips_symmetrically():
    result = cross_sections_with_instabilities([section(length=8)], [rectangle()])
    assert distances(result) == pytest.approx([(-4, 4)], abs=1e-9)


def test_corner_touch_is_not_a_crossing():
    result = cross_sections_with_instabilities([section(origin=(0, 0), azimuth=315)], [rectangle()])
    assert result == ()


def test_large_coordinates():
    result = cross_sections_with_instabilities([section(origin=(92110, 21105))], [rectangle(x=92100, y=21100)])
    assert distances(result) == pytest.approx([(-10, 10)], abs=1e-6)


def test_order_is_section_then_polygon_then_distance():
    sections = [section(name="second"), section(name="first")]
    polygons = [rectangle("B"), rectangle("A")]
    result = cross_sections_with_instabilities(sections, polygons)
    assert [(r.section, r.instability_id) for r in result] == [
        ("second", "B"), ("second", "A"), ("first", "B"), ("first", "A")]


def test_empty_and_invalid_inputs():
    assert cross_sections_with_instabilities(None, None) == ()
    assert cross_sections_with_instabilities([], [rectangle()]) == ()
    assert cross_sections_with_instabilities([section()], []) == ()
    invalid = [section(name="nan", azimuth=float("nan")), section(name="short", origin=(1,)),
               section(name="bad_length", length=float("inf")), section(name="zero", length=0)]
    result = cross_sections_with_instabilities(invalid + [section()], [rectangle()])
    assert len(result) == 1
    assert result[0].section == "S"


def test_self_intersecting_ring_uses_repaired_geometry():
    shape = polygon([(0, 0, 0), (10, 10, 0), (0, 10, 0), (10, 0, 0)])
    assert not Polygon([(x, y) for x, y, _ in shape.vertices]).is_valid
    trace = section(origin=(5, 2), length=30)
    result = cross_sections_with_instabilities([trace], [shape])
    expected = LineString([(-10, 2), (20, 2)]).intersection(plan_geometry(shape)).length
    assert len(result) >= 1
    assert sum(c.length_m for c in result) == pytest.approx(expected, abs=1e-6)


def test_crossing_is_frozen():
    crossing = SectionCrossing("S", "P", 0, 1, 1, 0, 2)
    with pytest.raises(FrozenInstanceError):
        crossing.d_start = 2


def test_real_dxf_polygon():
    path = Path(__file__).resolve().parents[1] / "data-input" / "INES_F12_B3095_M18_M19.dxf"
    if not path.exists():
        pytest.skip("real DXF file not present")
    shape = import_instability_dxf(str(path)).polygons[2]
    geometry = plan_geometry(shape)
    point = geometry.representative_point()
    trace = section(origin=(point.x, point.y), azimuth=30, length=400)
    result = cross_sections_with_instabilities([trace], [shape])
    direction = azimuth_to_direction(trace.azimuth)
    segment = LineString([trace.origin[:2] - 200 * direction, trace.origin[:2] + 200 * direction])
    assert any(c.instability_id == shape.instability_id and c.d_start < 0 < c.d_end for c in result)
    assert sum(c.length_m for c in result) == pytest.approx(segment.intersection(geometry).length, abs=1e-6)


def spy_plan_geometry(monkeypatch):
    calls = []

    def spy(polygon):
        calls.append(polygon)
        return plan_geometry(polygon)

    monkeypatch.setattr("core.instability_crossing.plan_geometry", spy)
    return calls


def test_geometry_is_planned_once_per_polygon_per_call(monkeypatch):
    calls = spy_plan_geometry(monkeypatch)
    sections = [section(name=f"S{i}", origin=(10 + i, 5)) for i in range(5)]
    polygons = [rectangle("A"), rectangle("B", x=30)]
    result = cross_sections_with_instabilities(sections, polygons)
    assert len(result) == 10
    assert len(calls) == 2
    assert all(call is polygon for call, polygon in zip(calls, polygons))


def test_geometry_is_not_reused_across_calls(monkeypatch):
    calls = spy_plan_geometry(monkeypatch)
    sections = [section(name="S1"), section(name="S2", origin=(12, 5))]
    polygons = [rectangle("A"), rectangle("B", x=30)]
    cross_sections_with_instabilities(sections, polygons)
    cross_sections_with_instabilities(sections, polygons)
    assert len(calls) == 4


def test_no_geometry_is_planned_without_valid_sections_or_polygons(monkeypatch):
    calls = spy_plan_geometry(monkeypatch)
    polygons = [rectangle("A"), rectangle("B", x=30)]
    invalid = [section(name="nan", azimuth=float("nan")), section(name="short", origin=(1,)),
               section(name="zero", length=0)]
    assert cross_sections_with_instabilities(None, polygons) == ()
    assert cross_sections_with_instabilities(None, None) == ()
    assert cross_sections_with_instabilities([], polygons) == ()
    assert cross_sections_with_instabilities(iter(()), polygons) == ()
    assert cross_sections_with_instabilities(invalid, polygons) == ()
    assert cross_sections_with_instabilities(invalid, []) == ()
    assert cross_sections_with_instabilities([section()], None) == ()
    assert cross_sections_with_instabilities([section()], []) == ()
    assert calls == []


def test_invalid_sections_do_not_add_repairs(monkeypatch):
    calls = spy_plan_geometry(monkeypatch)
    invalid = [section(name="nan", azimuth=float("nan")), section(name="zero", length=0)]
    polygons = [rectangle("A"), rectangle("B", x=30)]
    result = cross_sections_with_instabilities(invalid + [section()], polygons)
    assert [(c.section, c.instability_id) for c in result] == [("S", "A"), ("S", "B")]
    assert len(calls) == 2


def test_generator_inputs_match_list_inputs():
    polygons = [rectangle("A"), rectangle("B", x=30)]
    expected = cross_sections_with_instabilities([section(name=f"S{i}", origin=(10 + i, 5)) for i in range(3)],
                                                 polygons)
    sections = (section(name=f"S{i}", origin=(10 + i, 5)) for i in range(3))
    result = cross_sections_with_instabilities(sections, (polygon for polygon in polygons))
    assert result == expected
    assert len(result) == 6
