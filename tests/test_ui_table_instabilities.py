from __future__ import annotations

import contextlib
import copy
from dataclasses import replace

import ezdxf
import numpy as np
import pandas as pd
import pytest
import streamlit as st

import ui.tabs.table as table
from core.instability_crossing import build_instability_crossing
from core.instability_import import import_instability_dxf
from core.profile_compliance import compare_design_vs_asbuilt
from core.profile_extract import BenchParams, ExtractionResult
from core.section_cutter import SectionLine
from ui import instability_state as state
from ui.tabs.table import (
    affected_label,
    filter_instability_affected,
    ids_label,
    instability_records,
    overlap_label,
)

SQUARE = ((0.0, 0.0, 3095.0), (10.0, 0.0, 3100.0), (10.0, 10.0, 3110.0), (0.0, 10.0, 3105.0))
TOL = {"bench_height": {"neg": 1.0, "pos": 1.0}, "face_angle": {"neg": 1.0, "pos": 1.0},
       "berm_width": {"min": 7.0}}
IDS = "INES_F12_B3095_M18_M19#1"
NEUTRAL_ONE = "Hay 1 fila banco-sección no evaluable; revisa la geometría y las advertencias de las inestabilidades."
NEUTRAL_TWO = "Hay 2 filas banco-sección no evaluables; revisa la geometría y las advertencias de las inestabilidades."
FILTER_KEY = "table_filter_instability"
FILTER_LABEL = "Solo bancos con inestabilidad"
INSTABILITY_HEADERS = ["Inestab.", "IDs inestab.", "Traslape (m)"]
INSTABILITY_KEYS = {"instability_affected", "instability_ids", "instability_overlap_m"}


@pytest.fixture(autouse=True)
def _clean_session_state():
    st.session_state.clear()
    yield
    st.session_state.clear()


def bench(toe=3095.0, crest=3110.0, a=1.0, b=3.0, number=1):
    return BenchParams(number, crest, a, toe, b, crest - toe, 70.0, 8.0)


def comparisons(design, topo, name="S"):
    return compare_design_vs_asbuilt(ExtractionResult(name, "N", design),
                                     ExtractionResult(name, "N", topo), TOL)


def section(name="S", origin=(5.0, 5.0)):
    return SectionLine(name=name, origin=np.array(origin, dtype=float), azimuth=90.0, length=100.0)


def square_file(tmp_path):
    document = ezdxf.new("R2010")
    document.modelspace().add_polyline3d(SQUARE, close=True)
    path = tmp_path / "INES_F12_B3095_M18_M19.dxf"
    document.saveas(str(path))
    return import_instability_dxf(str(path))


def flat_file(tmp_path):
    document = ezdxf.new("R2010")
    document.modelspace().add_polyline3d([(0.0, 0.0, 3100.0), (10.0, 0.0, 3100.0), (10.0, 10.0, 3100.0), (0.0, 10.0, 3100.0)], close=True)
    path = tmp_path / "INES_F12_B3095_M18_M19.dxf"
    document.saveas(str(path))
    return import_instability_dxf(str(path))


def extra_rows():
    rows = comparisons([], [bench(3095.0, 3110.0, 1.0, 3.0, 1), bench(3090.0, 3100.0, 40.0, 45.0, 2)])
    assert [r["level"] for r in rows] == ["3095", "3090"]
    assert [(r["section"], r["bench_num"], r["type"]) for r in rows] == [("S", 999, "EXTRA")] * 2
    return rows


def two_section_rows():
    unaffected = comparisons([], [bench(3095.0, 3110.0, 40.0, 45.0, 1)], name="S-02")
    affected = comparisons([], [bench(3095.0, 3110.0, 1.0, 3.0, 1)], name="S-01")
    return unaffected + affected


def vertical_rows():
    return comparisons([], [bench(3095.0, 3110.0, 2.0, 2.0, 1)])


def only_flags(crossing, keep):
    return replace(crossing, bench_flags=tuple(f for f in crossing.bench_flags if f.row_index in keep))


def set_scene(files, rows, sections=None):
    state.set_instability_files(files)
    st.session_state.sections = sections if sections is not None else [section()]
    st.session_state.comparison_results = rows


class FakeST:
    def __init__(self, sort_index=0):
        self.session_state = st.session_state
        self.sort_index = sort_index
        self.frames = []
        self.checkboxes = []
        self.warnings = []
        self.infos = []

    def radio(self, label, options, horizontal=False, key=None):
        return options[self.sort_index]

    def expander(self, *args, **kwargs):
        return contextlib.nullcontext()

    def columns(self, count):
        return [self] * count

    def multiselect(self, label, options, default=None, key=None):
        return list(self.session_state.get(key, default or []))

    def checkbox(self, label, value=False, key=None):
        self.checkboxes.append(label)
        return self.session_state.get(key, value)

    def dataframe(self, data, **kwargs):
        self.frames.append(getattr(data, "data", data))

    def warning(self, message):
        self.warnings.append(message)

    def info(self, message):
        self.infos.append(message)


def render(monkeypatch, sort_index=0):
    fake = FakeST(sort_index)
    monkeypatch.setattr(table, "st", fake)
    table.render_tab_table()
    return fake


class TestPureHelpers:
    def test_flags_join_by_original_position_for_duplicate_extra_rows(self, tmp_path):
        rows = extra_rows()

        crossing = build_instability_crossing([section()], rows, [square_file(tmp_path)])
        records = instability_records(rows, crossing)

        assert [r["instability_affected"] for r in records] == [True, False]
        assert [r["instability_ids"] for r in records] == [IDS, ""]
        assert records[0]["instability_overlap_m"] == pytest.approx(2.0)
        assert records[1]["instability_overlap_m"] is None

    def test_inputs_are_not_mutated(self, tmp_path):
        rows = extra_rows()
        snapshot = copy.deepcopy(rows)
        crossing = build_instability_crossing([section()], rows, [square_file(tmp_path)])
        flags_before = crossing.bench_flags

        records = instability_records(rows, crossing)

        assert rows == snapshot
        assert all(not (INSTABILITY_KEYS & set(row)) for row in rows)
        assert crossing.bench_flags is flags_before
        assert all(record is not row for record, row in zip(records, rows))

    def test_no_crossing_gives_none_never_false(self):
        records = instability_records(extra_rows(), None)

        assert [r["instability_affected"] for r in records] == [None, None]
        assert [r["instability_ids"] for r in records] == [None, None]
        assert [r["instability_overlap_m"] for r in records] == [None, None]

    def test_row_without_flag_is_none_not_false(self, tmp_path):
        rows = extra_rows()
        crossing = build_instability_crossing([section()], rows, [square_file(tmp_path)])

        records = instability_records(rows, only_flags(crossing, {0}))

        assert records[0]["instability_affected"] is True
        assert records[1]["instability_affected"] is None

    def test_zero_overlap_of_vertical_bench_is_kept(self, tmp_path):
        rows = vertical_rows()
        crossing = build_instability_crossing([section()], rows, [square_file(tmp_path)])

        records = instability_records(rows, crossing)

        assert records[0]["instability_affected"] is True
        assert records[0]["instability_overlap_m"] == 0.0
        assert overlap_label(records[0]["instability_overlap_m"]) == "0.00"

    def test_filter_keeps_only_affected_rows(self, tmp_path):
        rows = extra_rows()
        crossing = build_instability_crossing([section()], rows, [square_file(tmp_path)])

        kept = filter_instability_affected(instability_records(rows, crossing))

        assert [r["level"] for r in kept] == ["3095"]

    def test_filter_drops_rows_without_flag(self, tmp_path):
        rows = extra_rows()
        crossing = build_instability_crossing([section()], rows, [square_file(tmp_path)])

        kept = filter_instability_affected(instability_records(rows, only_flags(crossing, {0})))
        dropped = filter_instability_affected(instability_records(rows, only_flags(crossing, {1})))

        assert [r["level"] for r in kept] == ["3095"]
        assert dropped == []

    @pytest.mark.parametrize("value, expected", [(True, "Sí"), (False, "No"), (None, "—")])
    def test_affected_label(self, value, expected):
        assert affected_label(value) == expected

    def test_overlap_label(self):
        assert overlap_label(0.0) == "0.00"
        assert overlap_label(2.0) == "2.00"
        assert overlap_label(None) == "—"
        assert overlap_label(float("nan")) == "—"

    def test_ids_label(self):
        assert ids_label(IDS) == IDS
        assert ids_label("") == ""
        assert ids_label(None) == "—"


class TestRenderer:
    def test_without_files_no_columns_no_checkbox_no_crossing(self, monkeypatch):
        set_scene([], extra_rows())

        def unexpected():
            raise AssertionError("crossing must not run without instability files")

        monkeypatch.setattr(table, "get_instability_crossing", unexpected)
        fake = render(monkeypatch)

        frame = fake.frames[0]
        assert not set(INSTABILITY_HEADERS) & set(frame.columns)
        assert fake.checkboxes == []
        assert fake.warnings == []
        assert len(frame) == 2

    def test_files_add_instability_columns_with_flags_on_their_rows(self, tmp_path, monkeypatch):
        set_scene([square_file(tmp_path)], extra_rows())

        fake = render(monkeypatch)

        frame = fake.frames[0]
        assert list(frame.columns[-3:]) == INSTABILITY_HEADERS
        assert frame["Nivel"].tolist() == ["3095", "3090"]
        assert frame["Inestab."].tolist() == ["Sí", "No"]
        assert frame["IDs inestab."].tolist() == [IDS, ""]
        assert frame["Traslape (m)"].tolist() == ["2.00", "—"]
        assert fake.checkboxes == [FILTER_LABEL]
        assert fake.warnings == []

    @pytest.mark.parametrize("sort_index", [0, 1])
    def test_sorting_reorders_rows_and_flags_follow_their_rows(self, tmp_path, monkeypatch, sort_index):
        sections = [section("S-01"), section("S-02", origin=(50.0, 50.0))]
        set_scene([square_file(tmp_path)], two_section_rows(), sections)

        frame = render(monkeypatch, sort_index).frames[0]

        assert frame["Sección"].tolist() == ["S-01", "S-02"]
        assert frame["Inestab."].tolist() == ["Sí", "No"]
        assert frame["Traslape (m)"].tolist() == ["2.00", "—"]

    def test_checkbox_filters_alongside_current_filters(self, tmp_path, monkeypatch):
        set_scene([square_file(tmp_path)], extra_rows())
        st.session_state[FILTER_KEY] = True

        frame = render(monkeypatch).frames[0]
        assert frame["Nivel"].tolist() == ["3095"]
        assert frame["Inestab."].tolist() == ["Sí"]

        st.session_state["table_filter_level"] = ["3090"]
        empty = render(monkeypatch).frames[0]
        assert len(empty) == 0
        assert list(empty.columns[-3:]) == INSTABILITY_HEADERS

    def test_missing_flag_shows_dash_not_no_and_warns(self, tmp_path, monkeypatch):
        set_scene([square_file(tmp_path)], extra_rows())
        real = state.get_instability_crossing()
        monkeypatch.setattr(table, "get_instability_crossing", lambda: only_flags(real, {0}))

        fake = render(monkeypatch)

        frame = fake.frames[0]
        assert frame["Inestab."].tolist() == ["Sí", "—"]
        assert frame["Traslape (m)"].tolist() == ["2.00", "—"]
        assert fake.warnings == [NEUTRAL_ONE]

    def test_flat_footprint_rows_share_neutral_warning(self, tmp_path, monkeypatch):
        rows = comparisons([], [bench(3095.0, 3110.0, 1.0, 3.0, 1), bench(3090.0, 3100.0, 1.0, 3.0, 2)])
        set_scene([flat_file(tmp_path)], rows)

        fake = render(monkeypatch)

        frame = fake.frames[0]
        assert frame["Inestab."].tolist() == ["—", "—"]
        assert fake.warnings == [NEUTRAL_TWO]

    def test_row_without_geometry_shares_neutral_warning(self, tmp_path, monkeypatch):
        rows = extra_rows() + [{"section": "S", "bench_num": 7, "type": "MATCH", "level": "3080"}]
        set_scene([square_file(tmp_path)], rows)

        fake = render(monkeypatch)

        frame = fake.frames[0]
        assert frame["Inestab."].tolist() == ["Sí", "No", "—"]
        assert fake.warnings == [NEUTRAL_ONE]

    def test_zero_overlap_displays_zero_not_dash(self, tmp_path, monkeypatch):
        set_scene([square_file(tmp_path)], vertical_rows())

        fake = render(monkeypatch)

        frame = fake.frames[0]
        assert frame["Inestab."].tolist() == ["Sí"]
        assert frame["Traslape (m)"].tolist() == ["0.00"]
        assert frame["IDs inestab."].tolist() == [IDS]
        assert fake.warnings == []

    def test_emptied_files_drop_stale_filter_and_columns(self, tmp_path, monkeypatch):
        set_scene([square_file(tmp_path)], extra_rows())
        st.session_state[FILTER_KEY] = True
        assert render(monkeypatch).frames[0]["Nivel"].tolist() == ["3095"]

        state.set_instability_files([])
        fake = render(monkeypatch)

        frame = fake.frames[0]
        assert len(frame) == 2
        assert not set(INSTABILITY_HEADERS) & set(frame.columns)
        assert fake.checkboxes == []
        assert FILTER_KEY not in st.session_state

        state.set_instability_files([square_file(tmp_path)])
        assert len(render(monkeypatch).frames[0]) == 2

    def test_official_results_are_not_enriched_or_replaced(self, tmp_path, monkeypatch):
        rows = extra_rows()
        set_scene([square_file(tmp_path)], rows)
        snapshot = copy.deepcopy(rows)
        st.session_state[FILTER_KEY] = True

        render(monkeypatch, sort_index=1)

        assert st.session_state.comparison_results is rows
        assert rows == snapshot
        assert all(not (INSTABILITY_KEYS & set(row)) for row in rows)
