"""Dashboard instability layer: informative global summary and plan overlay.

The summary never changes compliance: it reads the full comparison rows,
never mutates them and renders «sin dato» / «no evaluado» instead of zeros.
"""
from __future__ import annotations

import contextlib
import copy
import re
from pathlib import Path

import numpy as np
import pytest
import streamlit as st
import trimesh

from core.instability_crossing import InstabilityCrossingResult
from core.instability_import import InstabilityFile, InstabilityPolygon, import_instability_dxf, plan_geometry
from core.profile_compliance import compare_design_vs_asbuilt
from core.profile_extract import BenchParams, ExtractionResult
from core.section_cutter import SectionLine
from ui import instability_state as state
from ui.instability_traces import INSTABILITY_LEGEND_NAME
from ui.state_keys import StateKey as K

ROOT = Path(__file__).resolve().parents[1]
F9_DXF = ROOT / "data-input" / "INES_F9_B2930_M33.dxf"
TOL = {"bench_height": {"neg": 1.0, "pos": 1.0}, "face_angle": {"neg": 1.0, "pos": 1.0},
       "berm_width": {"min": 7.0}}
SQUARE = ((0.0, 0.0, 3095.0), (10.0, 0.0, 3100.0), (10.0, 10.0, 3110.0), (0.0, 10.0, 3105.0))


class _FakeCol:
    def __init__(self, fake):
        self._fake = fake

    def __enter__(self):
        return self._fake

    def __exit__(self, *exc_info):
        return False

    def multiselect(self, *args, **kwargs):
        return []


class _FakeSt:
    def __init__(self):
        self.session_state = st.session_state
        self.texts = []
        self.markdowns = []
        self.subheaders = []
        self.infos = []
        self.warnings = []
        self.charts = []

    def subheader(self, body, **kwargs):
        self.subheaders.append(str(body))
        self.texts.append(str(body))

    def caption(self, body, **kwargs):
        self.texts.append(str(body))

    def markdown(self, body, **kwargs):
        self.markdowns.append(str(body))
        self.texts.append(str(body))

    def info(self, body, **kwargs):
        self.infos.append(str(body))
        self.texts.append(str(body))

    def warning(self, body, **kwargs):
        self.warnings.append(str(body))
        self.texts.append(str(body))

    def columns(self, spec, **kwargs):
        count = spec if isinstance(spec, int) else len(spec)
        return [_FakeCol(self) for _ in range(count)]

    def expander(self, *args, **kwargs):
        return _FakeCol(self)

    def divider(self):
        return None

    def dataframe(self, *args, **kwargs):
        return None

    def plotly_chart(self, fig, **kwargs):
        self.charts.append(fig)

    def spinner(self, *args, **kwargs):
        return contextlib.nullcontext()

    def dump(self):
        return "\n".join(self.texts)


@pytest.fixture(autouse=True)
def _clean_session_state():
    st.session_state.clear()
    yield
    st.session_state.clear()


@pytest.fixture
def fake_st(monkeypatch):
    import ui.tabs.dashboard as dashboard

    fake = _FakeSt()
    monkeypatch.setattr(dashboard, "st", fake)
    return fake


def _bench(toe=3095.0, crest=3110.0, a=1.0, b=3.0, number=1):
    return BenchParams(number, crest, a, toe, b, crest - toe, 70.0, 8.0)


def _rows(design, real, name="S"):
    return compare_design_vs_asbuilt(ExtractionResult(name, "N", design),
                                     ExtractionResult(name, "N", real), TOL)


def _two_bench_rows():
    """Row crossing the square polygon (crest 3110) and one above it (3140)."""
    benches = [_bench(), _bench(3125.0, 3140.0, number=2)]
    return _rows(benches, benches)


def _set_scores(rows, affected, unaffected):
    for row in rows:
        is_affected = row["bench_real"].crest_elevation == 3110.0
        row["bench_score"] = affected if is_affected else unaffected


def _section(name="S"):
    return SectionLine(name=name, origin=np.array([5.0, 5.0]), azimuth=90.0, length=100.0)


def _polygon(identifier="P", level=3095.0, x=0.0):
    vertices = tuple((x + dx, dy, z) for dx, dy, z in ((0, 0, 3095.0), (10, 0, 3110.0),
                                                       (10, 10, 3110.0), (0, 10, 3095.0)))
    provisional = InstabilityPolygon(identifier, "f.dxf", "L", 1, vertices, 3095.0, 3110.0, 0.0, level)
    from dataclasses import replace
    return replace(provisional, plan_area_m2=float(plan_geometry(provisional).area))


def _file(polygons, sha="a", level=3095.0):
    return InstabilityFile("f.dxf", sha, 6, None, level, None, (), tuple(polygons), (), ())


def _real_f9():
    if not F9_DXF.exists():
        pytest.skip(f"Missing {F9_DXF}")
    return import_instability_dxf(str(F9_DXF))


def _scene(files, rows=None, sections=None):
    state.set_instability_files(files)
    st.session_state.sections = sections if sections is not None else [_section()]
    st.session_state.comparison_results = rows if rows is not None else _two_bench_rows()


def _card_value(fake, label):
    pattern = re.compile(r">([^<>]*)</div><div[^>]*>" + re.escape(label) + "</div>")
    for html in fake.markdowns:
        match = pattern.search(html)
        if match:
            return match.group(1)
    raise AssertionError(f"card {label!r} not rendered")


def _plan_inputs(files):
    state.set_instability_files(files)
    st.session_state.sections = [_section()]
    st.session_state.mesh_topo = trimesh.creation.box(extents=[10.0, 10.0, 5.0])
    st.session_state.decimated_mesh_topo = None


class TestSummaryBlock:
    def test_no_files_renders_no_block(self, fake_st):
        import ui.tabs.dashboard as dashboard

        rows = _two_bench_rows()
        dashboard._render_instability_summary(rows)

        assert fake_st.texts == []

    def test_real_f9_cards_match_builder_totals(self, fake_st):
        import ui.tabs.dashboard as dashboard

        imported = _real_f9()
        rows = _two_bench_rows()
        _scene([imported], rows=rows)
        dashboard._render_instability_summary(st.session_state.comparison_results)

        total_area = sum(p.plan_area_m2 for p in imported.polygons)
        assert fake_st.subheaders == ["🪨 Resumen global de inestabilidades"]
        assert _card_value(fake_st, "Archivos") == "1"
        assert _card_value(fake_st, "Polígonos") == str(len(imported.polygons))
        assert _card_value(fake_st, "Área en planta (suma de huellas)") == f"{total_area:.1f} m²"
        assert "Informativo: no modifica el cumplimiento" in fake_st.dump()

    def test_affected_and_unaffected_means_use_full_rows(self, fake_st):
        import ui.tabs.dashboard as dashboard

        rows = _two_bench_rows()
        _set_scores(rows, affected=40.0, unaffected=90.0)
        _scene([_file([_polygon()])], rows=rows)
        dashboard._render_instability_summary(st.session_state.comparison_results)

        assert _card_value(fake_st, "Filas banco-sección afectadas / evaluadas") == "1 de 2"
        assert _card_value(fake_st, "Score medio afectados") == "40.0"
        assert _card_value(fake_st, "Score medio no afectados") == "90.0"
        assert _card_value(fake_st, "Secciones cruzadas") == "1"

    def test_affected_rows_are_explained_as_bench_section_rows(self, fake_st):
        import ui.tabs.dashboard as dashboard

        _scene([_file([_polygon()])])
        dashboard._render_instability_summary(st.session_state.comparison_results)

        out = fake_st.dump()
        assert "incluye geometría de diseño cuando falta banco real" in out
        assert "no equivale al total de bancos físicos" in out
        assert "Bancos afectados" not in out

    def test_missing_scores_render_dash_never_zero(self, fake_st):
        import ui.tabs.dashboard as dashboard

        rows = _two_bench_rows()
        _set_scores(rows, affected=None, unaffected=None)
        _scene([_file([_polygon()])], rows=rows)
        dashboard._render_instability_summary(st.session_state.comparison_results)

        assert _card_value(fake_st, "Score medio afectados") == "—"
        assert _card_value(fake_st, "Score medio no afectados") == "—"

    def test_measured_zero_score_stays_zero(self, fake_st):
        import ui.tabs.dashboard as dashboard

        rows = _two_bench_rows()
        _set_scores(rows, affected=0.0, unaffected=None)
        _scene([_file([_polygon()])], rows=rows)
        dashboard._render_instability_summary(st.session_state.comparison_results)

        assert _card_value(fake_st, "Score medio afectados") == "0.0"
        assert _card_value(fake_st, "Score medio no afectados") == "—"

    def test_unsampled_ids_and_spanish_warnings(self, fake_st):
        import ui.tabs.dashboard as dashboard

        rows = _two_bench_rows()
        rows.append({"section": "S"})
        far = _polygon("FAR#1", x=500.0)
        near = _polygon("NEAR#1", level=3100.0)
        _scene([_file([near, far])], rows=rows)
        dashboard._render_instability_summary(st.session_state.comparison_results)

        out = fake_st.dump()
        assert "FAR#1" in out and "Sin secciones" in out
        warning_text = " ".join(fake_st.warnings)
        assert "no muestreada" in warning_text
        assert "sin geometría" in warning_text
        assert "discrepancia" in warning_text

    @pytest.mark.parametrize("rows_value", [None, []])
    def test_files_without_analysis_show_not_evaluated_not_zero(self, fake_st, rows_value):
        import ui.tabs.dashboard as dashboard

        state.set_instability_files([_file([_polygon()])])
        st.session_state.sections = [_section()]
        st.session_state.comparison_results = rows_value
        dashboard._render_instability_summary(rows_value)

        assert any("no evaluado" in message for message in fake_st.infos)
        assert not any("Score medio" in html for html in fake_st.markdowns)

    def test_files_without_polygons_show_not_evaluated(self, fake_st):
        import ui.tabs.dashboard as dashboard

        _scene([_file([])])
        dashboard._render_instability_summary(st.session_state.comparison_results)

        assert any("no evaluado" in message for message in fake_st.infos)
        assert not any("Score medio" in html for html in fake_st.markdowns)

    def test_summary_does_not_mutate_comparisons(self, fake_st):
        import ui.tabs.dashboard as dashboard

        rows = _two_bench_rows()
        _scene([_file([_polygon()])], rows=rows)
        before = copy.deepcopy(rows)
        dashboard._render_instability_summary(rows)

        assert rows == before
        assert st.session_state.comparison_results is rows

    @pytest.mark.parametrize("code, phrase", [
        ("FLAT_INSTABILITY_GEOMETRY", "no permiten evaluar la afectación vertical"),
        ("UNEVALUABLE_FLAT_FOOTPRINT", "no evaluable"),
    ])
    def test_flat_footprint_warnings_are_spanish_and_hide_raw_codes(self, fake_st, monkeypatch, code, phrase):
        import ui.tabs.dashboard as dashboard

        _scene([_file([_polygon()])])
        result = InstabilityCrossingResult("AVAILABLE", (), (), (), (code,), "fingerprint")
        monkeypatch.setattr(state, "get_instability_crossing", lambda: result)
        dashboard._render_instability_summary(st.session_state.comparison_results)

        assert any(phrase in warning for warning in fake_st.warnings)
        assert code not in fake_st.dump()

    def test_missing_bench_geometry_warning_is_kept(self, fake_st):
        import ui.tabs.dashboard as dashboard

        rows = _two_bench_rows()
        rows.append({"section": "S"})
        _scene([_file([_polygon()])], rows=rows)
        dashboard._render_instability_summary(st.session_state.comparison_results)

        assert any("sin geometría de banco" in warning for warning in fake_st.warnings)

    def test_summary_stays_visible_when_profile_preference_is_off(self, fake_st):
        import ui.tabs.dashboard as dashboard

        st.session_state[K.SHOW_INSTABILITIES] = False
        _scene([_file([_polygon()])])
        dashboard._render_instability_summary(st.session_state.comparison_results)

        assert fake_st.subheaders == ["🪨 Resumen global de inestabilidades"]


class TestRenderTabOrder:
    STEPS = ["_render_global_kpi", "_render_instability_summary", "_render_proposal_kpi",
             "_render_achievement_kpi", "_render_parameter_breakdown",
             "_render_sector_compliance_map", "_render_plan_view", "_render_deviation_histograms"]

    def test_summary_follows_global_kpi_and_gets_full_results(self, fake_st, monkeypatch):
        import ui.tabs.dashboard as dashboard

        rows = _two_bench_rows()
        st.session_state.comparison_results = rows
        calls = []

        def recorder(name):
            def _record(*args, **kwargs):
                calls.append((name, args[0]))
            return _record

        for name in self.STEPS:
            monkeypatch.setattr(dashboard, name, recorder(name))
        monkeypatch.setattr(dashboard, "_ensure_filter_values",
                            lambda: {"sectors": [], "levels": [], "sections": [], "benches": []})
        monkeypatch.setattr(dashboard, "collect_active_filters_from_session_state", lambda prefix: {})
        monkeypatch.setattr(dashboard, "apply_comparison_filters", lambda results, active: list(results)[:1])

        dashboard.render_tab_dashboard({})

        assert [name for name, _ in calls] == self.STEPS
        arguments = dict(calls)
        assert len(arguments["_render_global_kpi"]) == 1
        assert len(arguments["_render_instability_summary"]) == len(rows)
        assert arguments["_render_instability_summary"][0] is rows[0]


class TestPlanOverlayWiring:
    def test_plan_view_draws_real_f9_instabilities_from_session(self, fake_st):
        import ui.tabs.dashboard as dashboard

        imported = _real_f9()
        _plan_inputs([imported])
        dashboard._render_plan_view([], {})

        names = [t.name for t in fake_st.charts[0].data if t.name == INSTABILITY_LEGEND_NAME]
        assert len(names) == 2 * len(imported.polygons)

    def test_plan_view_without_files_has_no_instability_trace(self, fake_st):
        import ui.tabs.dashboard as dashboard

        _plan_inputs([])
        dashboard._render_plan_view([], {})

        assert not any(t.name == INSTABILITY_LEGEND_NAME for t in fake_st.charts[0].data)

    def test_plan_view_draws_instabilities_even_when_profile_preference_is_off(self, fake_st):
        import ui.tabs.dashboard as dashboard

        imported = _real_f9()
        _plan_inputs([imported])
        st.session_state[K.SHOW_INSTABILITIES] = False
        dashboard._render_plan_view([], {})

        names = [t.name for t in fake_st.charts[0].data if t.name == INSTABILITY_LEGEND_NAME]
        assert len(names) == 2 * len(imported.polygons)
