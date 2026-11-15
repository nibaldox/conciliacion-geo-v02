"""Profiles tab: instability band checkbox, figure wiring and figure cache.

Runs the real Streamlit tab through ``AppTest`` with real DXF geometry. The
figure cache is checked through the build spy on ``render_tab_profiles`` and
through the figures stored by the tab in ``_profile_figs``.
"""
from dataclasses import replace
from pathlib import Path

import ezdxf
import numpy as np
import pytest
from streamlit.testing.v1 import AppTest

import ui.tabs.profiles.tab as profiles_tab
from core.instability_crossing import SectionCrossing
from core.instability_import import import_instability_dxf, plan_geometry
from core.profile_compliance import compare_design_vs_asbuilt
from core.profile_extract import BenchParams, ExtractionResult
from core.section_cutter import SectionLine
from ui.state_keys import StateKey as K
from ui.tabs.profiles.figure import build_profile_figure

ROOT = Path(__file__).resolve().parents[1]
REAL_F12 = ROOT / "data-input" / "INES_F12_B3095_M18_M19.dxf"
SQUARE = ((0.0, 0.0, 3095.0), (10.0, 0.0, 3100.0), (10.0, 10.0, 3110.0), (0.0, 10.0, 3105.0))
LOW_SQUARE = ((0.0, 0.0, 3096.0), (10.0, 0.0, 3098.0), (10.0, 10.0, 3100.0), (0.0, 10.0, 3097.0))
FAR_SQUARE = tuple((x + 500.0, y + 500.0, z) for x, y, z in SQUARE)
BEYOND_VIEW = tuple((x + 100.0, y, z) for x, y, z in SQUARE)
ACROSS_VIEW_EDGE = tuple((x + 65.0, y, z) for x, y, z in SQUARE)
TOL = {"bench_height": {"neg": 1.0, "pos": 1.0}, "face_angle": {"neg": 1.0, "pos": 1.0},
       "berm_width": {"min": 7.0}}
BAND_GROUP = "instabilities"
PROFILE_DISTANCES = np.linspace(-60.0, 60.0, 121)
PROFILE_WIDGET_KEY = "_show_instabilities_profile_widget"
PROFILE_LABEL = "Mostrar inestabilidades en perfiles"
OUTSIDE_NOTE = "Inestabilidad fuera del rango visible del perfil"
CLIPPED_NOTE = "Banda de inestabilidad parcialmente recortada"
SCOPE_NOTE = "Cobertura en planta y rango Z global del polígono; no es un corte de su superficie"


class _Profile:
    def __init__(self, distances, elevations):
        self.distances = np.asarray(distances, dtype=float)
        self.elevations = np.asarray(elevations, dtype=float)


def _controls_script():
    import streamlit as st
    from ui.state import init_defaults
    from ui.tabs.profiles.state import get_profile_controls

    init_defaults()
    st.session_state["controls_out"] = get_profile_controls()


def _navigation_script():
    import streamlit as st
    from ui.state import init_defaults
    from ui.tabs.profiles.state import get_profile_controls

    init_defaults()
    if "page" not in st.session_state:
        st.session_state["page"] = "profiles"
    if st.session_state["page"] == "profiles":
        st.session_state["controls_out"] = get_profile_controls()


def _tab_script():
    from ui.state import init_defaults
    from ui.tabs.profiles.tab import render_tab_profiles

    init_defaults()
    render_tab_profiles({"grid_height": 10, "grid_ref": 0})


def _write_dxf(path, polygons):
    document = ezdxf.new("R2010")
    for vertices in polygons:
        document.modelspace().add_polyline3d(vertices, close=True)
    document.saveas(str(path))
    return path


def _file(tmp_path, polygon=SQUARE, name="INES_F12_B3095_M18_M19.dxf"):
    return import_instability_dxf(str(_write_dxf(tmp_path / name, [polygon])))


def _section(name, origin=(5.0, 5.0), length=100.0):
    return SectionLine(name=name, origin=np.array(origin, dtype=float), azimuth=90.0, length=length)


def _crossing(section="S01", d_start=1.0, d_end=4.0, z_min=3100.0, z_max=3101.0, ident="F12-1"):
    return SectionCrossing(section, ident, d_start, d_end, d_end - d_start, z_min, z_max)


def _profile_figure(crossings=(), *, show=True, section="S01"):
    return build_profile_figure(
        0, _section(section), _Profile(PROFILE_DISTANCES, 3100.0 - 0.05 * PROFILE_DISTANCES),
        _Profile(PROFILE_DISTANCES, 3099.5 - 0.05 * PROFILE_DISTANCES),
        config={"grid_height": 10, "grid_ref": 0}, show_instabilities=show, instability_crossings=list(crossings))


def _notes(fig):
    return [annotation.text for annotation in fig.layout.annotations]


def _bench(toe=3095.0, crest=3110.0):
    return BenchParams(1, crest, 1.0, toe, 3.0, crest - toe, 70.0, 8.0)


def _comparisons(*names):
    rows = []
    for name in names:
        rows += compare_design_vs_asbuilt(ExtractionResult(name, "N", [_bench()]),
                                          ExtractionResult(name, "N", [_bench()]), TOL)
    return rows


def _profiles(count):
    design = [_Profile(PROFILE_DISTANCES, 3100.0 - 0.05 * PROFILE_DISTANCES) for _ in range(count)]
    topo = [_Profile(PROFILE_DISTANCES, 3099.5 - 0.05 * PROFILE_DISTANCES) for _ in range(count)]
    return design, topo


def _tab_app(sections, comparisons, files):
    design, topo = _profiles(len(sections))
    at = AppTest.from_function(_tab_script, default_timeout=120)
    at.session_state[K.SECTIONS] = list(sections)
    at.session_state[K.PROFILES_DESIGN] = design
    at.session_state[K.PROFILES_TOPO] = topo
    at.session_state[K.COMPARISON_RESULTS] = list(comparisons)
    at.session_state[K.INSTABILITY_FILES] = list(files)
    return at


def _checkboxes(at):
    return [checkbox for checkbox in at.checkbox if checkbox.key == PROFILE_WIDGET_KEY]


def _run(at):
    at.run()
    assert not at.exception
    return at


def _set_show(at, value):
    [checkbox] = _checkboxes(at)
    checkbox.set_value(value)
    return _run(at)


def _figure(at, index=0):
    return at.session_state["_profile_figs"][index][1]


def _band_x(at, index=0):
    return [list(trace.x) for trace in _figure(at, index).data if trace.legendgroup == BAND_GROUP]


@pytest.fixture
def builds(monkeypatch):
    calls = []
    original = profiles_tab.build_profile_figure

    def spy(*args, **kwargs):
        calls.append(args[0])
        return original(*args, **kwargs)

    monkeypatch.setattr(profiles_tab, "build_profile_figure", spy)
    return calls


class TestInstabilityCheckbox:
    def test_no_checkbox_and_false_without_instability_files(self):
        at = AppTest.from_function(_controls_script, default_timeout=60)
        at.session_state[K.INSTABILITY_FILES] = []

        _run(at)

        assert _checkboxes(at) == []
        assert at.session_state["controls_out"]["show_instabilities"] is False

    def test_checkbox_checked_by_default_when_files_present(self, tmp_path):
        at = AppTest.from_function(_controls_script, default_timeout=60)
        at.session_state[K.INSTABILITY_FILES] = [_file(tmp_path)]

        _run(at)

        [checkbox] = _checkboxes(at)
        assert checkbox.label == PROFILE_LABEL
        assert checkbox.value is True
        assert at.session_state["controls_out"]["show_instabilities"] is True

    def test_unchecking_reports_false_in_controls_and_saves_preference(self, tmp_path):
        at = AppTest.from_function(_controls_script, default_timeout=60)
        at.session_state[K.INSTABILITY_FILES] = [_file(tmp_path)]
        _run(at)

        _set_show(at, False)

        assert at.session_state["controls_out"]["show_instabilities"] is False
        assert at.session_state[K.SHOW_INSTABILITIES] is False

    def test_initial_value_comes_from_saved_preference(self, tmp_path):
        at = AppTest.from_function(_controls_script, default_timeout=60)
        at.session_state[K.INSTABILITY_FILES] = [_file(tmp_path)]
        at.session_state[K.SHOW_INSTABILITIES] = False

        _run(at)

        [checkbox] = _checkboxes(at)
        assert checkbox.value is False
        assert at.session_state["controls_out"]["show_instabilities"] is False

    def test_preference_survives_navigation_away_and_back(self, tmp_path):
        at = AppTest.from_function(_navigation_script, default_timeout=60)
        at.session_state[K.INSTABILITY_FILES] = [_file(tmp_path)]
        _run(at)
        _set_show(at, False)

        at.session_state["page"] = "other"
        _run(at)
        assert _checkboxes(at) == []
        assert at.session_state[K.SHOW_INSTABILITIES] is False

        at.session_state["page"] = "profiles"
        _run(at)
        [checkbox] = _checkboxes(at)
        assert checkbox.value is False
        assert at.session_state["controls_out"]["show_instabilities"] is False

    def test_preference_survives_files_removed_and_restored(self, tmp_path):
        at = AppTest.from_function(_controls_script, default_timeout=60)
        at.session_state[K.INSTABILITY_FILES] = [_file(tmp_path)]
        _run(at)
        _set_show(at, False)

        at.session_state[K.INSTABILITY_FILES] = []
        _run(at)
        assert _checkboxes(at) == []
        assert at.session_state[K.SHOW_INSTABILITIES] is False

        at.session_state[K.INSTABILITY_FILES] = [_file(tmp_path)]
        _run(at)
        [checkbox] = _checkboxes(at)
        assert checkbox.value is False
        assert at.session_state["controls_out"]["show_instabilities"] is False

    def test_preference_defaults_on_after_navigation_when_never_changed(self, tmp_path):
        at = AppTest.from_function(_navigation_script, default_timeout=60)
        at.session_state[K.INSTABILITY_FILES] = [_file(tmp_path)]
        _run(at)

        at.session_state["page"] = "other"
        _run(at)
        at.session_state["page"] = "profiles"
        _run(at)

        [checkbox] = _checkboxes(at)
        assert checkbox.value is True
        assert at.session_state["controls_out"]["show_instabilities"] is True


class TestInstabilityBandInProfilesTab:
    def test_square_band_is_limited_to_each_sections_own_crossing(self, tmp_path, builds):
        at = _tab_app([_section("S01"), _section("S02", origin=(2.0, 5.0))],
                      _comparisons("S01", "S02"), [_file(tmp_path)])

        _run(at)

        first, second = _band_x(at, 0), _band_x(at, 1)
        assert len(first) == 1 and len(second) == 1
        assert first[0] == pytest.approx([-5.0, 5.0, 5.0, -5.0, -5.0])
        assert second[0] == pytest.approx([-2.0, 8.0, 8.0, -2.0, -2.0])

    def test_real_dxf_band_is_drawn_on_crossed_section_only(self, builds):
        if not REAL_F12.exists():
            pytest.skip(f"DXF real ausente: {REAL_F12}")
        instability = import_instability_dxf(str(REAL_F12))
        point = plan_geometry(instability.polygons[0]).representative_point()
        crossed = _section("S01", origin=(point.x, point.y))
        far = _section("S02", origin=(point.x + 5000.0, point.y + 5000.0))
        at = _tab_app([crossed, far], _comparisons("S01", "S02"), [instability])

        _run(at)

        assert len(_band_x(at, 0)) >= 1
        assert _band_x(at, 1) == []

    def test_toggling_checkbox_adds_and_removes_band(self, tmp_path, builds):
        at = _tab_app([_section("S01")], _comparisons("S01"), [_file(tmp_path)])
        _run(at)
        assert len(_band_x(at)) == 1
        built = len(builds)

        _set_show(at, False)
        assert _band_x(at) == []
        assert len(builds) == built + 1

        _set_show(at, True)
        assert len(_band_x(at)) == 1

    def test_identical_rerun_reuses_cached_figure(self, tmp_path, builds):
        at = _tab_app([_section("S01")], _comparisons("S01"), [_file(tmp_path)])
        _run(at)
        built = len(builds)

        _run(at)

        assert len(builds) == built
        assert len(_band_x(at)) == 1

    def test_replacing_files_invalidates_cached_figure(self, tmp_path, builds):
        at = _tab_app([_section("S01")], _comparisons("S01"), [_file(tmp_path)])
        _run(at)
        built = len(builds)

        at.session_state[K.INSTABILITY_FILES] = [_file(tmp_path, FAR_SQUARE, "INES_F9_B2930_M33.dxf")]
        _run(at)

        assert _band_x(at) == []
        assert len(builds) == built + 1

    def test_same_crossing_with_changed_file_identity_invalidates_cached_figure(self, tmp_path, builds):
        original = _file(tmp_path)
        at = _tab_app([_section("S01")], _comparisons("S01"), [original])
        _run(at)
        built = len(builds)

        at.session_state[K.INSTABILITY_FILES] = [replace(original, sha256="0" * 64)]
        _run(at)

        assert len(_band_x(at)) == 1
        assert len(builds) == built + 1

    def test_moving_section_in_place_invalidates_cache_with_same_profiles(self, tmp_path, builds):
        at = _tab_app([_section("S01")], _comparisons("S01"), [_file(tmp_path)])
        _run(at)
        assert len(_band_x(at)) == 1
        built = len(builds)

        at.session_state[K.SECTIONS][0].origin = np.array([500.0, 500.0])
        _run(at)

        assert _band_x(at) == []
        assert len(builds) == built + 1

    def test_without_crossing_result_flag_on_renders_like_flag_off(self, tmp_path):
        files = [_file(tmp_path)]
        on = _run(_tab_app([_section("S01")], [], files))
        off = _run(_tab_app([_section("S01")], [], files))
        _set_show(off, False)

        assert _band_x(on) == []
        assert _figure(on).to_json() == _figure(off).to_json()


class TestCoverageNotes:
    def test_band_fully_beyond_visible_range_gets_outside_notice(self):
        notes = _notes(_profile_figure([_crossing(d_start=200.0, d_end=210.0)]))

        assert OUTSIDE_NOTE in notes
        assert CLIPPED_NOTE not in notes

    def test_band_crossing_visible_horizontal_edge_gets_clipped_notice(self):
        edge = _profile_figure().layout.xaxis.range[1]

        notes = _notes(_profile_figure([_crossing(d_start=edge - 3.0, d_end=edge + 20.0)]))

        assert CLIPPED_NOTE in notes
        assert OUTSIDE_NOTE not in notes

    def test_band_crossing_visible_top_edge_gets_clipped_notice(self):
        top = _profile_figure().layout.yaxis.range[1]

        notes = _notes(_profile_figure([_crossing(z_min=top - 1.0, z_max=top + 10.0)]))

        assert CLIPPED_NOTE in notes
        assert OUTSIDE_NOTE not in notes

    def test_band_above_visible_range_gets_outside_notice(self):
        top = _profile_figure().layout.yaxis.range[1]

        notes = _notes(_profile_figure([_crossing(z_min=top + 50.0, z_max=top + 60.0)]))

        assert OUTSIDE_NOTE in notes
        assert CLIPPED_NOTE not in notes

    def test_band_inside_visible_range_has_only_scope_note(self):
        fig = _profile_figure([_crossing(d_start=-5.0, d_end=5.0, z_min=3099.0, z_max=3101.0)])

        assert _notes(fig) == [SCOPE_NOTE]

    def test_far_band_keeps_profile_axes_ranges(self):
        base = _profile_figure()

        fig = _profile_figure([_crossing(d_start=200.0, d_end=210.0, z_min=3300.0, z_max=3310.0)])

        assert fig.layout.xaxis.range == base.layout.xaxis.range
        assert fig.layout.yaxis.range == base.layout.yaxis.range

    def test_band_of_another_section_gives_no_notice_and_no_band(self):
        fig = _profile_figure([_crossing("S02", d_start=200.0, d_end=210.0)])

        assert _notes(fig) == []
        assert [trace for trace in fig.data if trace.legendgroup == BAND_GROUP] == []

    def test_scope_note_only_when_band_is_drawn(self):
        assert _notes(_profile_figure([_crossing()], show=False)) == []
        assert _notes(_profile_figure([], show=True)) == []
        assert SCOPE_NOTE in _notes(_profile_figure([_crossing()]))

    def test_outside_and_clipped_bands_both_get_their_notice(self):
        edge = _profile_figure().layout.xaxis.range[1]

        notes = _notes(_profile_figure([
            _crossing(d_start=200.0, d_end=210.0, ident="A"),
            _crossing(d_start=edge - 3.0, d_end=edge + 20.0, ident="B"),
        ]))

        assert OUTSIDE_NOTE in notes and CLIPPED_NOTE in notes


class TestCoverageNoticesInRenderedTab:
    def test_band_beyond_view_is_flagged_in_rendered_figure(self, tmp_path):
        at = _run(_tab_app([_section("S01", length=300.0)], _comparisons("S01"),
                           [_file(tmp_path, BEYOND_VIEW)]))

        notes = _notes(_figure(at))
        assert OUTSIDE_NOTE in notes and SCOPE_NOTE in notes

    def test_band_across_view_edge_is_flagged_as_clipped(self, tmp_path):
        at = _run(_tab_app([_section("S01", length=300.0)], _comparisons("S01"),
                           [_file(tmp_path, ACROSS_VIEW_EDGE)]))

        assert CLIPPED_NOTE in _notes(_figure(at))

    def test_band_inside_view_has_only_scope_note(self, tmp_path):
        at = _run(_tab_app([_section("S01")], _comparisons("S01"), [_file(tmp_path, LOW_SQUARE)]))

        assert _notes(_figure(at)) == [SCOPE_NOTE]

    def test_out_of_view_band_keeps_axes_of_run_without_bands(self, tmp_path):
        with_band = _run(_tab_app([_section("S01", length=300.0)], _comparisons("S01"),
                                  [_file(tmp_path, BEYOND_VIEW)]))
        without = _run(_tab_app([_section("S01", length=300.0)], _comparisons("S01"), []))

        assert _figure(with_band).layout.xaxis.range == _figure(without).layout.xaxis.range
        assert _figure(with_band).layout.yaxis.range == _figure(without).layout.yaxis.range
