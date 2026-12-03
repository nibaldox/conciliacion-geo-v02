"""Tests for instability Plotly traces."""
from __future__ import annotations

import os
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace

import numpy as np
import plotly.graph_objects as go
import pytest
from shapely.geometry import Polygon

from core.instability_import import InstabilityFile, InstabilityPolygon, import_instability_dxf, plan_geometry
from tests.support import instability_dxf as synthetic
from ui.instability_traces import (
    INSTABILITY_COLOR, INSTABILITY_LEGEND_GROUP, INSTABILITY_LEGEND_NAME,
    instability_plan_traces, instability_contour_traces, add_instability_profile_band,
)


def polygon(vertices, ident="INES#1", level=3095.0):
    vertices = tuple(vertices)
    provisional = InstabilityPolygon(ident, "sample.dxf", "layer", 1, vertices,
                                    min(v[2] for v in vertices), max(v[2] for v in vertices),
                                    0.0, level)
    from dataclasses import replace
    return replace(provisional, plan_area_m2=plan_geometry(provisional).area)


def file(polygons=(), patterns=("M18", "M19")):
    return InstabilityFile("sample.dxf", "hash", 6, "F12", 3095.0, "filename",
                           patterns, tuple(polygons), (), ())


SQUARE = ((0, 0, 3095), (4, 0, 3100), (4, 4, 3110), (0, 4, 3105))
CONCAVE = ((0, 0, 1), (4, 0, 2), (4, 1, 3), (1, 1, 4), (1, 4, 5), (0, 4, 6))
LOOP = ((0, 0, 1), (4, 4, 2), (0, 4, 3), (4, 0, 4))


def mesh_area(mesh):
    n = len(mesh.x)
    area = 0.0
    for i, j, k in zip(mesh.i, mesh.j, mesh.k):
        assert len({i, j, k}) == 3
        assert all(0 <= index < n for index in (i, j, k))
        area += Polygon([(mesh.x[t], mesh.y[t]) for t in (i, j, k)]).area
    return area


def assert_finite(traces):
    for trace in traces:
        for axis in ("x", "y", "z"):
            coordinates = getattr(trace, axis, None)
            if coordinates is not None:
                assert all(value is not None and np.isfinite(value) for value in coordinates)


@pytest.mark.parametrize("files", [None, [], [file()]])
def test_empty(files):
    assert instability_plan_traces(files) == []
    assert instability_contour_traces(files) == []


@pytest.mark.parametrize("offset", [0.0, 2.5])
def test_plan_square(offset):
    outline, mesh = instability_plan_traces([file([polygon(SQUARE)])], z_offset=offset)
    assert isinstance(outline, go.Scatter3d)
    assert isinstance(mesh, go.Mesh3d)
    assert list(outline.x) == [0, 4, 4, 0, 0]
    assert list(outline.y) == [0, 0, 4, 4, 0]
    assert list(outline.z) == [p[2] + offset for p in SQUARE + SQUARE[:1]]
    assert outline.mode == "lines" and outline.line.color == INSTABILITY_COLOR and outline.line.width == 5
    assert mesh.color == INSTABILITY_COLOR and mesh.opacity == 0.35 and mesh.flatshading
    assert mesh.hoverinfo == "skip" and mesh.showlegend is False
    assert_finite([outline, mesh])


@pytest.mark.parametrize("vertices", [SQUARE, CONCAVE])
def test_mesh_coverage_and_elevation(vertices):
    poly = polygon(vertices)
    _, mesh = instability_plan_traces([file([poly])], z_offset=2.5)
    assert mesh_area(mesh) == pytest.approx(poly.plan_area_m2, abs=1e-6)
    for x, y, z in zip(mesh.x, mesh.y, mesh.z):
        assert any(np.hypot(x - vx, y - vy) < 1e-6 and z == vz + 2.5 for vx, vy, vz in vertices)
    assert_finite([mesh])


def test_repaired_self_intersection():
    poly = polygon(LOOP)
    outline, mesh = instability_plan_traces([file([poly])])
    assert isinstance(mesh, go.Mesh3d)
    assert mesh_area(mesh) == pytest.approx(plan_geometry(poly).area, abs=1e-6)
    assert_finite([outline, mesh])


def test_multiple_files_legend_order_and_contours():
    files = [file([polygon(SQUARE, "one"), polygon(CONCAVE, "two")]), file([polygon(SQUARE, "three")])]
    traces = instability_plan_traces(iter(files))
    assert len(traces) == 6
    assert all(isinstance(t, go.Scatter3d if i % 2 == 0 else go.Mesh3d) for i, t in enumerate(traces))
    assert [t.showlegend for t in traces] == [True, False, False, False, False, False]
    contours = instability_contour_traces(files)
    assert len(contours) == 3
    assert [t.showlegend for t in contours] == [True, False, False]
    for trace in traces + contours:
        assert trace.name == INSTABILITY_LEGEND_NAME and trace.legendgroup == INSTABILITY_LEGEND_GROUP
    for contour in contours:
        assert isinstance(contour, go.Scatter) and contour.mode == "lines" and contour.fill == "toself"
        assert contour.x[0] == contour.x[-1] and contour.y[0] == contour.y[-1]
        assert contour.line.color == INSTABILITY_COLOR and contour.line.width == 2
        assert contour.fillcolor.replace(" ", "") == "rgba(216,27,96,0.25)"
    assert_finite(traces + contours)


@pytest.mark.parametrize("builder", [instability_plan_traces, instability_contour_traces])
def test_hover(builder):
    hover = builder([file([polygon(SQUARE)])])[0].hovertemplate
    assert all(value in hover for value in ("<b>INES#1</b>", "Banco: 3095", "Mallas: M18, M19", "Área en planta: 16.0 m²", "Cota: 3095.0 a 3110.0 m", "<extra></extra>"))
    hover = builder([file([polygon(SQUARE, level=None)], patterns=())])[0].hovertemplate
    assert "Banco: sin dato" in hover and "Mallas: sin dato" in hover


def crossing(start=1.0, end=13.3):
    return SimpleNamespace(section="A", instability_id="INES#1", d_start=start, d_end=end,
                           length_m=12.3, z_min=3095.0, z_max=3110.0)


def test_profile_bands():
    fig = go.Figure(go.Scatter(x=[1, 2], y=[3, 4]))
    fig.update_layout(title="Original")
    old_trace = fig.data[0].to_plotly_json()
    layout = fig.layout.to_plotly_json()
    for empty in (None, []):
        assert add_instability_profile_band(fig, empty) is None
        assert len(fig.data) == 1
    assert add_instability_profile_band(fig, [crossing(float("nan")), crossing(), crossing(2, 5)]) is None
    assert len(fig.data) == 3
    assert fig.data[0].to_plotly_json() == old_trace and fig.layout.to_plotly_json() == layout
    for trace, x in zip(fig.data[1:], ([1, 13.3, 13.3, 1, 1], [2, 5, 5, 2, 2])):
        assert list(trace.x) == x and list(trace.y) == [3095, 3095, 3110, 3110, 3095]
        assert trace.mode == "lines" and trace.fill == "toself"
        assert trace.fillcolor.replace(" ", "") == "rgba(216,27,96,0.18)"
        assert trace.line.color == INSTABILITY_COLOR and trace.line.width == 1 and trace.line.dash == "dot"
        assert trace.name == INSTABILITY_LEGEND_NAME and trace.legendgroup == INSTABILITY_LEGEND_GROUP
        assert all(s in trace.hovertemplate for s in ("<b>INES#1</b>", "Tramo en la sección: 12.3 m", "Cota: 3095.0 a 3110.0 m"))
    assert [t.showlegend for t in fig.data[1:]] == [True, False]
    assert_finite(fig.data)


def test_no_streamlit_import():
    root = Path(__file__).resolve().parents[1]
    env = dict(os.environ, PYTHONPATH=str(root))
    subprocess.run([sys.executable, "-c", "import sys; import ui.instability_traces; assert 'streamlit' not in sys.modules"], cwd=root, env=env, check=True)


@pytest.mark.parametrize("source", synthetic.SOURCES)
def test_real_dxf(source):
    path = synthetic.source_path(source, "F9")
    imported = import_instability_dxf(str(path))
    traces = instability_plan_traces([imported])
    assert len(imported.polygons) == 5 and len(traces) == 10
    for poly, mesh in zip(imported.polygons, traces[1::2]):
        assert isinstance(mesh, go.Mesh3d)
        assert mesh_area(mesh) == pytest.approx(poly.plan_area_m2, abs=1e-3)
    assert_finite(traces)
