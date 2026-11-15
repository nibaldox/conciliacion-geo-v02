"""Tests for the instability layers of the step1 3D and contour figures.

The layers come from ``ui.instability_traces`` and are attached to the cached
figures built by ``ui.step1_upload``. The DXF token is part of both cache keys,
so a changed file rebuilds both figures even when the surface meshes are the
same object. The builders run for real against a fake Streamlit runtime (same
approach as ``test_ui_step1_decimation_cache``); the figures and the session
caches are inspected directly.
"""
import contextlib
import dataclasses
import functools
import importlib
import inspect
import sys
from pathlib import Path

import numpy as np
import plotly.graph_objects as go
import pytest
import trimesh

import ui.step1_upload as step1
from core.instability_import import InstabilityFile, InstabilityPolygon, import_instability_dxf, plan_geometry
from ui.instability_state import set_instability_files
from ui.instability_traces import INSTABILITY_LEGEND_NAME
from ui.state_keys import StateKey as K

ROOT = Path(__file__).resolve().parents[1]
REAL_DXF = ROOT / "data-input" / "INES_F9_B2930_M33.dxf"
SQUARE = ((0.0, 0.0, 3095.0), (10.0, 0.0, 3100.0), (10.0, 10.0, 3110.0), (0.0, 10.0, 3105.0))
BASE_3D = ["Diseño", "Topografía Real"]
BASE_CONTOUR = ["Diseño"]


# ---------------------------------------------------------------------------
# Fake Streamlit runtime
# ---------------------------------------------------------------------------

class _FakeCacheResource:
    def __init__(self):
        self.entries = {}

    def __call__(self, func=None, **kwargs):
        if func is None:
            return self._wrap
        return self._wrap(func)

    def _wrap(self, func):
        @functools.wraps(func)
        def wrapper(*args, **kw):
            params = list(inspect.signature(func).parameters)
            public = tuple((params[i], value) for i, value in enumerate(args)
                           if i < len(params) and not params[i].startswith("_"))
            key = (public, tuple(sorted(kw.items())))
            if key not in self.entries:
                self.entries[key] = func(*args, **kw)
            return self.entries[key]
        return wrapper

    def clear(self):
        self.entries.clear()


class _FakeSession(dict):
    def __getattr__(self, name):
        try:
            return self[name]
        except KeyError:
            raise AttributeError(name) from None

    def __setattr__(self, name, value):
        self[name] = value


class _FakeStreamlit:
    def __init__(self):
        self.session_state = _FakeSession()
        self.cache_resource = _FakeCacheResource()
        self.cache_data = _FakeCacheResource()

    @contextlib.contextmanager
    def spinner(self, text=""):
        yield

    def fragment(self, func):
        return func

    def error(self, msg):
        pass

    def rerun(self):
        pass


class _Upload:
    def __init__(self, name, data):
        self.name = name
        self.size = len(data)
        self._data = data

    def read(self):
        return self._data


def _fake_contours(_mesh, grid_size=500):
    xi = np.linspace(0.0, 10.0, 3)
    yi = np.linspace(0.0, 10.0, 3)
    zig = np.array([[3095.0, 3100.0, 3105.0], [3096.0, 3101.0, 3106.0], [3097.0, 3102.0, 3107.0]])
    return xi, yi, None, None, zig


@pytest.fixture
def mod(monkeypatch):
    fake = _FakeStreamlit()
    monkeypatch.setitem(sys.modules, "streamlit", fake)
    import ui.instability_state as instability_state
    import ui.state as ui_state
    for module in (instability_state, ui_state):
        monkeypatch.setattr(module, "st", fake)
    reloaded = importlib.reload(step1)
    meshes = [trimesh.creation.box(extents=[10.0, 10.0, 5.0]),
              trimesh.creation.icosphere(subdivisions=2, radius=7.0)]
    monkeypatch.setattr(reloaded, "load_mesh", lambda path: meshes.pop(0))
    monkeypatch.setattr(reloaded, "decimate_mesh", lambda mesh, target_faces=None: mesh)
    monkeypatch.setattr(reloaded, "mesh_to_contour_data", _fake_contours)
    fake.session_state.sections = []
    reloaded._load_meshes(_Upload("design.stl", b"design-bytes"), _Upload("topo.stl", b"topo-bytes"))
    return reloaded


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def polygon(vertices=SQUARE, ident="INES#1", level=3095.0):
    provisional = InstabilityPolygon(ident, "INES_F12_B3095_M18_M19.dxf", "layer", 1, tuple(vertices),
                                     min(v[2] for v in vertices), max(v[2] for v in vertices), 0.0, level)
    return dataclasses.replace(provisional, plan_area_m2=plan_geometry(provisional).area)


def instability_file(vertices=SQUARE, *, sha="a" * 64, level=3095.0):
    return InstabilityFile("INES_F12_B3095_M18_M19.dxf", sha, 6, "F12", level, "filename",
                           ("M18", "M19"), (polygon(vertices, level=level),), (), ())


def build(mod):
    mod._build_or_get_3d_figure()
    mod._build_or_get_contour_figure({})
    ss = mod.st.session_state
    return ss["_3d_fig"], ss["_contour_fig"]


def names(fig):
    return [trace.name for trace in fig.data if trace.name != INSTABILITY_LEGEND_NAME]


def layers(fig):
    return [trace for trace in fig.data if trace.name == INSTABILITY_LEGEND_NAME]


def set_files_directly(mod, files):
    mod.st.session_state[K.INSTABILITY_FILES] = list(files)


# ---------------------------------------------------------------------------
# No files: base figures only, cache stable
# ---------------------------------------------------------------------------

class TestWithoutFiles:
    def test_figures_have_no_instability_layers(self, mod):
        (_, fig3d), (_, figc) = build(mod)

        assert layers(fig3d) == []
        assert layers(figc) == []
        assert names(fig3d) == BASE_3D
        assert names(figc) == BASE_CONTOUR

    def test_cache_is_reused_without_files(self, mod):
        first3d, firstc = build(mod)
        second3d, secondc = build(mod)

        assert second3d is first3d
        assert secondc is firstc


# ---------------------------------------------------------------------------
# One applied file: 3D outline + fill and 2D outline with grouped legend
# ---------------------------------------------------------------------------

class TestApplyFile:
    def test_apply_adds_3d_and_contour_layers_on_top_of_base(self, mod):
        set_instability_files([instability_file()])

        (_, fig3d), (_, figc) = build(mod)

        assert names(fig3d) == BASE_3D
        assert names(figc) == BASE_CONTOUR
        outline, fill = layers(fig3d)
        assert isinstance(outline, go.Scatter3d) and outline.mode == "lines"
        assert isinstance(fill, go.Mesh3d) and fill.opacity == 0.35
        assert list(outline.x) == [0.0, 10.0, 10.0, 0.0, 0.0]
        assert list(outline.z) == [3095.0, 3100.0, 3110.0, 3105.0, 3095.0]
        contour, = layers(figc)
        assert isinstance(contour, go.Scatter) and contour.fill == "toself"
        assert list(contour.x) == [0.0, 10.0, 10.0, 0.0, 0.0]

    def test_layers_share_one_legend_entry_per_figure(self, mod):
        set_instability_files([instability_file()])

        (_, fig3d), (_, figc) = build(mod)

        assert [trace.showlegend for trace in layers(fig3d)] == [True, False]
        assert [trace.showlegend for trace in layers(figc)] == [True]
        assert {trace.legendgroup for trace in layers(fig3d) + layers(figc)} == {"instabilities"}

    def test_real_dxf_probe_adds_one_layer_set_per_polygon(self, mod):
        if not REAL_DXF.exists():
            pytest.skip(f"Missing {REAL_DXF}")
        imported = import_instability_dxf(str(REAL_DXF))
        set_instability_files([imported])

        (_, fig3d), (_, figc) = build(mod)

        assert names(fig3d) == BASE_3D and names(figc) == BASE_CONTOUR
        polygons = len(imported.polygons)
        assert len(layers(fig3d)) == 2 * polygons
        assert sum(isinstance(t, go.Mesh3d) for t in layers(fig3d)) == polygons
        assert len(layers(figc)) == polygons


# ---------------------------------------------------------------------------
# Token invalidation: both figures rebuild, meshes are not replaced
# ---------------------------------------------------------------------------

def _changed_sha(file):
    return dataclasses.replace(file, sha256="b" * 64)


def _changed_bench(file):
    level = 3100.0
    polygons = tuple(dataclasses.replace(p, declared_bench_level=level) for p in file.polygons)
    return dataclasses.replace(file, declared_bench_level=level, polygons=polygons)


def _changed_vertices(file):
    shifted = tuple((x + 1.0, y, z) for x, y, z in SQUARE)
    return dataclasses.replace(file, polygons=(polygon(shifted),))


class TestTokenInvalidation:
    @pytest.mark.parametrize("change", [_changed_sha, _changed_bench, _changed_vertices],
                             ids=["sha", "bench", "vertices"])
    def test_changed_file_rebuilds_both_figures_keeping_meshes(self, mod, change):
        ss = mod.st.session_state
        set_files_directly(mod, [instability_file()])
        old3d, oldc = build(mod)
        design, topo = ss.mesh_design, ss.mesh_topo
        decimated = ss.decimated_mesh_design

        set_files_directly(mod, [change(instability_file())])
        (_, new3d), (_, newc) = build(mod)

        assert new3d is not old3d[1]
        assert newc is not oldc[1]
        assert ss.mesh_design is design and ss.mesh_topo is topo
        assert ss.decimated_mesh_design is decimated
        assert names(new3d) == BASE_3D and names(newc) == BASE_CONTOUR
        assert len(layers(new3d)) == 2 and len(layers(newc)) == 1

    def test_bench_change_is_visible_in_layer_hover(self, mod):
        set_files_directly(mod, [instability_file()])
        build(mod)

        set_files_directly(mod, [_changed_bench(instability_file())])
        (_, fig3d), (_, figc) = build(mod)

        assert "Banco: 3100" in layers(fig3d)[0].hovertemplate
        assert "Banco: 3100" in layers(figc)[0].hovertemplate

    def test_vertex_change_is_visible_in_layer_coordinates(self, mod):
        set_files_directly(mod, [instability_file()])
        build(mod)

        set_files_directly(mod, [_changed_vertices(instability_file())])
        (_, fig3d), (_, figc) = build(mod)

        assert list(layers(fig3d)[0].x) == [1.0, 11.0, 11.0, 1.0, 1.0]
        assert list(layers(figc)[0].x) == [1.0, 11.0, 11.0, 1.0, 1.0]

    def test_rerun_after_change_does_not_duplicate_layers(self, mod):
        set_files_directly(mod, [instability_file()])
        build(mod)
        set_files_directly(mod, [_changed_sha(instability_file())])
        build(mod)

        (_, fig3d), (_, figc) = build(mod)

        assert len(layers(fig3d)) == 2 and len(layers(figc)) == 1
        assert names(fig3d) == BASE_3D and names(figc) == BASE_CONTOUR


class TestRemoval:
    def test_removing_files_removes_layers_from_both_figures(self, mod):
        ss = mod.st.session_state
        set_files_directly(mod, [instability_file()])
        old3d, oldc = build(mod)
        assert layers(old3d[1]) and layers(oldc[1])

        set_files_directly(mod, [])
        (_, fig3d), (_, figc) = build(mod)

        assert fig3d is not old3d[1] and figc is not oldc[1]
        assert layers(fig3d) == [] and layers(figc) == []
        assert names(fig3d) == BASE_3D and names(figc) == BASE_CONTOUR

    def test_rerun_without_change_reuses_figures(self, mod):
        set_files_directly(mod, [instability_file()])
        first3d, firstc = build(mod)

        second3d, secondc = build(mod)
        third3d, thirdc = build(mod)

        assert second3d is first3d and third3d is first3d
        assert secondc is firstc and thirdc is firstc
        assert len(layers(first3d[1])) == 2 and len(layers(firstc[1])) == 1


class TestVisibility:
    def test_layers_are_drawn_even_when_profile_preference_is_off(self, mod):
        set_files_directly(mod, [instability_file()])
        mod.st.session_state[K.SHOW_INSTABILITIES] = False

        (_, fig3d), (_, figc) = build(mod)

        assert len(layers(fig3d)) == 2 and len(layers(figc)) == 1
        assert names(fig3d) == BASE_3D and names(figc) == BASE_CONTOUR

    def test_profile_preference_does_not_rebuild_step1_figures(self, mod):
        set_files_directly(mod, [instability_file()])
        first3d, firstc = build(mod)

        mod.st.session_state[K.SHOW_INSTABILITIES] = False
        second3d, secondc = build(mod)

        assert second3d is first3d and secondc is firstc
