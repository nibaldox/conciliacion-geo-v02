"""User-controlled free text in the Excel/Word reports (review R27 F68B-03).

Formulas must stay inert text and XML-illegal control characters must not break the export.
"""
from __future__ import annotations

import io
import json
from pathlib import Path

import pytest
from docx import Document
from openpyxl import load_workbook

from core.report_data import ReportFilters, build_report_data
from core.report_text import clean_text, formula_like
from core.web_excel_report import build_excel_report
from core.web_word_report import build_word_report

FIXTURE = Path(__file__).parent / "fixtures" / "report_parity.json"
EVIL = '=HYPERLINK("http://evil","x").stl'
CONTROL = "S\x00-\x01\x08\x0b\x0c\x0e\x1f9"
CONTROL_CLEAN = "S-9"


def _fixture() -> dict:
    return json.loads(FIXTURE.read_text(encoding="utf-8"))


def _data(meta=None, section_name=None, sector=None, holes=None):
    fx = _fixture()
    rows = [dict(row) for row in fx["rows"]]
    for row in rows:
        if section_name is not None:
            row["section"] = section_name
        if sector is not None:
            row["sector"] = sector
    base_meta = {"project": "Proyecto Prueba", "author": "Autora", "generated_at": "2026-11-14T10:00:00"}
    base_meta.update(meta or {})
    kwargs = {"blast": {"holes": holes, "tolerance": 1.0}} if holes else {}
    return build_report_data(
        rows, {"tolerances": fx["tolerances"]}, ReportFilters(), base_meta, **kwargs
    )


def _book(data):
    return load_workbook(io.BytesIO(build_excel_report(data).getvalue()))


def _cells(wb):
    return [cell for ws in wb.worksheets for row in ws.iter_rows() for cell in row]


def _hole(**extra):
    hole = {
        "id_pozo": "P-1", "Nombre_Malla_Original": "M1", "Blast": "B1", "fecha_tronadura": "2026-01-02",
        "Nombre_Fase": "8", "Kilos_Cargados_real": 500.0, "Tipo_Explosivo": "Pirex",
        "pf_g_per_ton": 90.0, "pf_voronoi_bench_g_per_ton": 100.0, "pf_voronoi_bench_status": "VALID",
        "Z_collar": 3125.0, "Z_toe": 3109.0, "bench_height_m": 15.0, "Len": 15.0,
    }
    hole.update(extra)
    return hole


def test_clean_text_strips_only_xml_illegal_characters():
    assert clean_text(CONTROL) == CONTROL_CLEAN
    assert clean_text("Sección ñ\tA\nB\r") == "Sección ñ\tA\nB\r"
    assert clean_text("a\ud800b\ufffe\uffff") == "ab"
    assert clean_text(12.5) == 12.5
    assert clean_text(None) is None


@pytest.mark.parametrize(
    "text,expected",
    [("=1+1", True), ("+1", True), ("-1", True), ("@SUM(A1)", True), ("\t=1", True), ("\r=1", True),
     ("S-01", False), ("Topo_v2.stl", False), ("", False)],
)
def test_formula_like(text, expected):
    assert formula_like(text) is expected


def test_excel_formula_in_filename_stays_inert_text_and_visible():
    wb = _book(_data(meta={"topo_filename": EVIL, "design_filename": "+cmd|' /C calc'!A0"}))
    cells = [cell for cell in _cells(wb) if cell.value == EVIL]
    assert cells, "the filename must remain visible as the same text"
    assert all(cell.data_type == "s" for cell in cells)
    assert not any(cell.data_type == "f" for cell in _cells(wb))
    raw = build_excel_report(_data(meta={"topo_filename": EVIL})).getvalue()
    import zipfile
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        for name in archive.namelist():
            if name.startswith("xl/worksheets/sheet"):
                assert b"<f>" not in archive.read(name)


def test_excel_formula_in_section_sector_and_hole_fields_is_inert():
    holes = [_hole(Nombre_Malla_Original=EVIL, Blast="@x", Tipo_Explosivo="-ANFO", label_pozo="=1+1")]
    wb = _book(_data(section_name="=SEC()", sector="+Norte", holes=holes))
    assert not any(cell.data_type == "f" for cell in _cells(wb))
    values = {cell.value for cell in _cells(wb)}
    assert {"=SEC()", "+Norte", EVIL, "@x", "-ANFO", "=1+1"} <= values


def test_excel_numeric_cells_and_generated_text_are_untouched():
    wb = _book(_data())
    bench = wb["Bancos"]
    assert any(isinstance(cell.value, (int, float)) and cell.data_type == "n" for row in bench.iter_rows() for cell in row)
    assert not any(cell.quotePrefix for cell in _cells(wb))


def test_excel_export_with_control_characters_does_not_fail():
    holes = [_hole(Nombre_Malla_Original=CONTROL, label_pozo=CONTROL)]
    data = _data(
        meta={"topo_filename": CONTROL + ".stl", "project": CONTROL, "author": CONTROL},
        section_name=CONTROL, sector=CONTROL, holes=holes,
    )
    values = {cell.value for cell in _cells(_book(data))}
    assert CONTROL_CLEAN + ".stl" in values
    assert CONTROL_CLEAN in values


def test_word_export_with_control_characters_does_not_fail():
    holes = [_hole(Nombre_Malla_Original=CONTROL, label_pozo=CONTROL)]
    data = _data(
        meta={
            "topo_filename": CONTROL + ".stl", "design_filename": CONTROL, "project": CONTROL,
            "author": CONTROL, "operation": CONTROL, "phase": CONTROL, "revision": CONTROL,
            "reviewed_by": CONTROL, "approved_by": CONTROL,
        },
        section_name=CONTROL, sector=CONTROL, holes=holes,
    )
    doc = Document(io.BytesIO(build_word_report(data).getvalue()))
    text = "\n".join(
        [p.text for p in doc.paragraphs]
        + [cell.text for table in doc.tables for row in table.rows for cell in row.cells]
    )
    assert CONTROL_CLEAN + ".stl" in text
    assert "\x00" not in text and "\x0b" not in text


def test_word_filename_with_formula_text_is_unchanged():
    data = _data(meta={"topo_filename": EVIL})
    doc = Document(io.BytesIO(build_word_report(data).getvalue()))
    cells = [cell.text for table in doc.tables for row in table.rows for cell in row.cells]
    assert EVIL in cells


def test_normal_names_are_written_identically():
    wb = _book(_data(meta={"topo_filename": "Topo_2026-11.stl", "design_filename": "Diseño v2.dxf"}))
    values = {cell.value for cell in _cells(wb)}
    assert {"Topo_2026-11.stl", "Diseño v2.dxf"} <= values
    assert not any(cell.quotePrefix for cell in _cells(wb))
