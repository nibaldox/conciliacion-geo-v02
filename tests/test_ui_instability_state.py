"""Contracts for the Streamlit state and cache of bench-level instability crossings."""
from __future__ import annotations

from dataclasses import replace
from pathlib import Path

import ezdxf
import numpy as np
import pytest
import streamlit as st

import core.instability_crossing as crossing_module
import ui.state
from core.instability_import import import_instability_dxf, plan_geometry
from core.profile_compliance import compare_design_vs_asbuilt
from core.profile_extract import BenchParams, ExtractionResult
from core.section_cutter import SectionLine
from ui import instability_state as state
from ui.state_keys import StateKey as K

ROOT = Path(__file__).resolve().parents[1]
REAL_DXF = {
    "F12": ROOT / "data-input" / "INES_F12_B3095_M18_M19.dxf",
    "F9": ROOT / "data-input" / "INES_F9_B2930_M33.dxf",
}
SQUARE = ((0.0, 0.0, 3095.0), (10.0, 0.0, 3100.0), (10.0, 10.0, 3110.0), (0.0, 10.0, 3105.0))
TOL = {"bench_height": {"neg": 1.0, "pos": 1.0}, "face_angle": {"neg": 1.0, "pos": 1.0},
       "berm_width": {"min": 7.0}}


@pytest.fixture(autouse=True)
def _clean_session_state():
    st.session_state.clear()
    yield
    st.session_state.clear()


@pytest.fixture
def build_spy(monkeypatch):
    original = crossing_module.build_instability_crossing
    calls = []

    def spy(*args, **kwargs):
        calls.append(1)
        return original(*args, **kwargs)

    monkeypatch.setattr(crossing_module, "build_instability_crossing", spy)
    return calls


def write_dxf(path, polygons):
    document = ezdxf.new("R2010")
    for vertices in polygons:
        document.modelspace().add_polyline3d(vertices, close=True)
    document.saveas(str(path))
    return path


def square_file(tmp_path, name="INES_F12_B3095_M18_M19.dxf", vertices=SQUARE):
    return import_instability_dxf(str(write_dxf(tmp_path / name, [vertices])))


def bench(toe=3095.0, crest=3110.0, a=1.0, b=3.0, number=1):
    return BenchParams(number, crest, a, toe, b, crest - toe, 70.0, 8.0)


def comparisons(design, real, name="S"):
    return compare_design_vs_asbuilt(ExtractionResult(name, "N", design),
                                     ExtractionResult(name, "N", real), TOL)


def section(name="S", azimuth=90.0, origin=(5.0, 5.0), length=100.0):
    return SectionLine(name=name, origin=np.array(origin, dtype=float), azimuth=azimuth, length=length)


def scene(files, *, rows=None, sec=None):
    state.set_instability_files(files)
    st.session_state.sections = [sec if sec is not None else section()]
    st.session_state.comparison_results = rows if rows is not None else comparisons([bench()], [bench()])


class TestKeysAndDefaults:
    def test_init_defaults_seeds_instability_state(self):
        ui.state.init_defaults()

        assert st.session_state[K.INSTABILITY_FILES] == []
        assert st.session_state[K.INSTABILITY_CROSSING] is None
        assert st.session_state[K.INSTABILITY_CROSSING_TOKEN] is None
        assert st.session_state[K.SHOW_INSTABILITIES] is True

    def test_mutable_defaults_are_not_shared_with_session(self):
        ui.state.init_defaults()
        st.session_state[K.INSTABILITY_FILES].append("mutated")

        assert ui.state._DEFAULTS[K.INSTABILITY_FILES] == []
        ui.state.reset_all()
        assert st.session_state[K.INSTABILITY_FILES] == []
        assert st.session_state[K.INSTABILITY_FILES] is not ui.state._DEFAULTS[K.INSTABILITY_FILES]

    def test_reset_all_clears_files_and_crossing(self, tmp_path, build_spy):
        scene([square_file(tmp_path)])
        assert state.get_instability_crossing() is not None

        ui.state.reset_all()

        assert state.get_instability_files() == []
        assert st.session_state[K.INSTABILITY_CROSSING] is None
        assert st.session_state[K.INSTABILITY_CROSSING_TOKEN] is None
        assert st.session_state[K.SHOW_INSTABILITIES] is True


class TestGetInstabilityFiles:
    def test_absent_key_returns_empty_list(self):
        assert state.get_instability_files() == []

    def test_returns_current_files(self, tmp_path):
        original = square_file(tmp_path)
        state.set_instability_files([original])

        assert state.get_instability_files() == [original]


class TestInstabilityToken:
    def test_empty_without_files(self):
        assert state.instability_token() == ""
        state.set_instability_files([])
        assert state.instability_token() == ""

    def test_equal_content_gives_equal_token_across_objects(self, tmp_path):
        path = write_dxf(tmp_path / "INES_F12_B3095_M18_M19.dxf", [SQUARE])
        first = import_instability_dxf(str(path))
        second = import_instability_dxf(str(path))
        assert first is not second

        state.set_instability_files([first])
        token = state.instability_token()
        state.set_instability_files([second])

        assert len(token) == 64
        assert state.instability_token() == token

    @pytest.mark.parametrize("change", [
        lambda f: replace(f, sha256="0" * 64),
        lambda f: replace(f, source_file="OTRO.dxf"),
        lambda f: replace(f, declared_bench_level=3100.0),
        lambda f: replace(f, declared_units=4),
        lambda f: replace(f, polygons=(replace(
            f.polygons[0], vertices=((0.0, 0.0, 3096.0),) + f.polygons[0].vertices[1:]),)),
    ])
    def test_token_changes_with_relevant_content(self, tmp_path, change):
        original = square_file(tmp_path)
        state.set_instability_files([original])
        before = state.instability_token()

        state.set_instability_files([change(original)])

        assert state.instability_token() != before

    def test_numpy_scalars_match_python_and_nan_is_hashed(self, tmp_path):
        base = square_file(tmp_path)
        state.set_instability_files([base])
        token = state.instability_token()

        state.set_instability_files([replace(base, declared_bench_level=np.float64(3095.0),
                                             declared_units=np.int64(6))])
        assert state.instability_token() == token

        state.set_instability_files([replace(base, declared_bench_level=float("nan"))])
        assert len(state.instability_token()) == 64
        assert state.instability_token() != token


class TestSetInstabilityFiles:
    def test_replaces_files_without_mutating_received_list(self, tmp_path):
        first = square_file(tmp_path)
        second = square_file(tmp_path, name="INES_F9_B2930_M33.dxf")
        incoming = [first]

        state.set_instability_files(incoming)
        assert st.session_state[K.INSTABILITY_FILES] is not incoming
        assert incoming == [first]

        state.set_instability_files([second])
        assert state.get_instability_files() == [second]
        assert incoming == [first]

    def test_does_not_touch_meshes_comparison_or_step(self, tmp_path):
        mesh_design, mesh_topo, sec = object(), object(), section()
        st.session_state.mesh_design = mesh_design
        st.session_state.mesh_topo = mesh_topo
        st.session_state.sections = [sec]
        st.session_state.comparison_results = ["cmp"]
        st.session_state.processed_sections = ["proc"]
        st.session_state.step = 4

        state.set_instability_files([square_file(tmp_path)])

        assert st.session_state.mesh_design is mesh_design
        assert st.session_state.mesh_topo is mesh_topo
        assert st.session_state.sections[0] is sec
        assert st.session_state.comparison_results == ["cmp"]
        assert st.session_state.processed_sections == ["proc"]
        assert st.session_state.step == 4

    def test_invalidates_crossing_and_visual_caches(self, tmp_path):
        st.session_state[K.INSTABILITY_CROSSING] = "stale"
        st.session_state[K.INSTABILITY_CROSSING_TOKEN] = "stale"
        st.session_state["_profile_figs"] = {0: "fig"}
        st.session_state["_3d_fig"] = ("key", "fig")
        st.session_state["_contour_fig"] = ("key", "fig")

        state.set_instability_files([square_file(tmp_path)])

        assert st.session_state[K.INSTABILITY_CROSSING] is None
        assert st.session_state[K.INSTABILITY_CROSSING_TOKEN] is None
        assert st.session_state["_profile_figs"] == {}
        assert st.session_state["_3d_fig"] is None
        assert st.session_state["_contour_fig"] is None


class TestGetInstabilityCrossing:
    def test_none_without_files(self):
        st.session_state.comparison_results = comparisons([bench()], [bench()])
        assert state.get_instability_crossing() is None

    @pytest.mark.parametrize("rows_value", [None, []])
    def test_none_without_comparisons(self, tmp_path, rows_value):
        state.set_instability_files([square_file(tmp_path)])
        st.session_state.comparison_results = rows_value
        assert state.get_instability_crossing() is None

    def test_none_clears_stale_result_and_token(self):
        st.session_state[K.INSTABILITY_CROSSING] = "stale"
        st.session_state[K.INSTABILITY_CROSSING_TOKEN] = "stale"

        assert state.get_instability_crossing() is None
        assert st.session_state[K.INSTABILITY_CROSSING] is None
        assert st.session_state[K.INSTABILITY_CROSSING_TOKEN] is None

    def test_identical_rerun_reuses_object_and_builds_once(self, tmp_path, build_spy):
        scene([square_file(tmp_path)])

        first = state.get_instability_crossing()
        second = state.get_instability_crossing()

        assert first is not None and first.status == "AVAILABLE"
        assert second is first
        assert len(build_spy) == 1

    def test_section_azimuth_changed_in_place_invalidates(self, tmp_path, build_spy):
        sec = section(azimuth=90.0)
        scene([square_file(tmp_path)], sec=sec)
        first = state.get_instability_crossing()

        sec.azimuth = 45.0
        second = state.get_instability_crossing()

        assert second is not first
        assert len(build_spy) == 2
        assert state.get_instability_crossing() is second
        assert len(build_spy) == 2

    def test_bench_attribute_changed_in_place_invalidates(self, tmp_path, build_spy):
        rows = comparisons([bench()], [bench()])
        scene([square_file(tmp_path)], rows=rows)
        first = state.get_instability_crossing()

        rows[0]["bench_real"].crest_distance = 0.5
        second = state.get_instability_crossing()

        assert second is not first
        assert len(build_spy) == 2

    def test_bench_score_is_not_part_of_the_cache_key(self, tmp_path, build_spy):
        rows = comparisons([bench()], [bench()])
        scene([square_file(tmp_path)], rows=rows)
        first = state.get_instability_crossing()

        rows[0]["bench_score"] = 12.3

        assert state.get_instability_crossing() is first
        assert len(build_spy) == 1

    def test_processed_sections_empty_list_takes_precedence(self, tmp_path):
        scene([square_file(tmp_path)])
        st.session_state.processed_sections = []

        result = state.get_instability_crossing()

        assert result.status == "AVAILABLE"
        assert result.crossings == ()

    def test_processed_sections_none_falls_back_to_sections(self, tmp_path):
        scene([square_file(tmp_path)])
        st.session_state.processed_sections = None

        assert len(state.get_instability_crossing().crossings) == 1

    def test_sections_used_without_processed_sections(self, tmp_path):
        scene([square_file(tmp_path)])

        assert len(state.get_instability_crossing().crossings) == 1

    def test_two_extra_rows_keep_distinct_row_index(self, tmp_path):
        rows = comparisons([bench()], [bench(3125.0, 3140.0), bench(3150.0, 3165.0)])
        scene([square_file(tmp_path)], rows=rows)

        result = state.get_instability_crossing()

        extras = [flag for flag in result.bench_flags if flag.row_type == "EXTRA"]
        assert len(extras) == 2
        assert all(flag.bench_num == 999 for flag in extras)
        assert len({flag.row_index for flag in extras}) == 2
        assert len(result.bench_flags) == len(rows) == 3

    def test_non_finite_and_numpy_bench_values_are_cached(self, tmp_path, build_spy):
        rows = comparisons([bench()], [bench()])
        rows[0]["bench_real"].crest_distance = float("nan")
        rows[0]["bench_real"].toe_elevation = np.float64(3095.0)
        scene([square_file(tmp_path)], rows=rows)

        first = state.get_instability_crossing()

        assert "ROW_WITHOUT_BENCH_GEOMETRY" in first.warnings
        assert state.get_instability_crossing() is first
        assert len(build_spy) == 1

    def test_invalidate_keeps_files_and_clears_crossing(self, tmp_path, build_spy):
        original = square_file(tmp_path)
        scene([original])
        state.get_instability_crossing()

        ui.state.invalidate_analysis_results()

        assert state.get_instability_files() == [original]
        assert st.session_state[K.INSTABILITY_CROSSING] is None
        assert st.session_state[K.INSTABILITY_CROSSING_TOKEN] is None
        assert state.get_instability_crossing() is None

        st.session_state.comparison_results = comparisons([bench()], [bench()])
        assert state.get_instability_crossing() is not None
        assert len(build_spy) == 2


@pytest.mark.parametrize("label", sorted(REAL_DXF))
def test_real_dxf_crossing_through_state(label, build_spy):
    path = REAL_DXF[label]
    if not path.exists():
        pytest.skip(f"DXF real ausente: {path}")
    file = import_instability_dxf(str(path))
    polygon = file.polygons[0]
    point = plan_geometry(polygon).representative_point()
    sec = SectionLine(name="S", origin=np.array([point.x, point.y]), azimuth=90.0, length=200.0)
    rows = comparisons([bench(toe=polygon.z_min, crest=polygon.z_max, a=-10.0, b=10.0)],
                       [bench(toe=polygon.z_min, crest=polygon.z_max, a=-10.0, b=10.0)])
    scene([file], rows=rows, sec=sec)

    result = state.get_instability_crossing()

    assert result.status == "AVAILABLE"
    assert len(result.crossings) >= 1
    assert result.bench_flags[0].affected is True
    assert state.get_instability_crossing() is result
    assert len(build_spy) == 1
