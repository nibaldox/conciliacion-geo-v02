"""Exports over stored local-topography profiles (F3.7, C5/C8/C13, M-05).

Parity: a legacy session (server topo mesh) and a local session (profiles from
``cut_section_nodes`` + plan grid saved with ``api.database``) must feed the
Excel, Word, PDF, images and DXF exports the same geometry. Missing profiles
answer 409 ``topo_profiles_missing`` before anything is built.
"""
from __future__ import annotations

import io
import json
import sys
import types
import zipfile
from pathlib import Path
from typing import Any, Dict, List, Optional

import ezdxf
import numpy as np
import openpyxl
import pytest
import trimesh
from fastapi.testclient import TestClient

import api.database as db
import api.routers.export as export_router
from api.main import app
from api.routers.process import _section_from_dict
from api.topo_local_contract import (
    CUTTER_VERSION,
    PlanGrid,
    TopoLocalRegister,
    TpfItem,
    plan_grid_key,
)
from core import load_mesh
from core.report_surface import (
    PlanSurface,
    PlanSurfacePoints,
    plan_grid_spec,
    plan_surface_from_mesh,
    sections_bounds,
)
from core.section_cutter import configured_section_lines, cut_section_nodes, section_wire

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures" / "topo_local"
SHA = "c" * 64
BASE = "/api/v1/export"
TOLERANCES = {
    "bench_height": {"neg": 1.0, "pos": 1.5},
    "face_angle": {"neg": 5.0, "pos": 5.0},
    "berm_width": {"min": 6.0},
    "inter_ramp_angle": {"neg": 3.0, "pos": 2.0},
    "overall_angle": {"neg": 2.0, "pos": 2.0},
}


# ---------------------------------------------------------------- fixtures


@pytest.fixture(autouse=True)
def isolated_db(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "test.db")
    db.init_db()
    yield


@pytest.fixture()
def client():
    return TestClient(app)


@pytest.fixture(scope="module")
def sections() -> List[Dict[str, Any]]:
    raw = json.loads((FIXTURES / "sections_small.json").read_text())
    for index, section in enumerate(raw):
        section["sector"] = "Norte" if index % 2 == 0 else "Sur"
    return raw


@pytest.fixture()
def stl_files(tmp_path):
    """Topography (``pit_small``) and a design surface 8 m above it, as ``.stl`` files."""
    topo = tmp_path / "pit.stl"
    topo.write_bytes((FIXTURES / "pit_small.stlbin").read_bytes())
    mesh = load_mesh(str(topo))
    design = trimesh.Trimesh(
        vertices=np.asarray(mesh.vertices) + np.array([0.0, 0.0, 8.0]),
        faces=np.asarray(mesh.faces),
        process=False,
    )
    design_path = tmp_path / "design.stl"
    design.export(str(design_path), file_type="stl")
    return design_path, topo


def _save_mesh(sid: str, kind: str, path: Path) -> None:
    mesh = load_mesh(str(path))
    b = mesh.bounds
    db.save_mesh(
        sid, kind, path.name, data=path.read_bytes(),
        n_vertices=len(mesh.vertices), n_faces=len(mesh.faces),
        bounds={"xmin": b[0][0], "ymin": b[0][1], "zmin": b[0][2],
                "xmax": b[1][0], "ymax": b[1][1], "zmax": b[1][2]},
    )


def _bench(number: int, top: float) -> Dict[str, Any]:
    return {
        "bench_number": number, "crest_elevation": top, "crest_distance": 10.0 + number,
        "toe_elevation": top - 15.0, "toe_distance": 15.0 + number, "bench_height": 15.0,
        "face_angle": 70.0, "berm_width": 9.0, "is_ramp": False, "spill_width": 0.0,
        "spill_start_distance": 0.0, "spill_start_elevation": 0.0, "effective_berm_width": 9.0,
    }


def _row(name: str, sector: str, bench: int) -> Dict[str, Any]:
    return {
        "section": name, "sector": sector, "bench_num": bench, "bench_num_topo": bench,
        "level": 3600.0 - 15.0 * bench, "type": "MATCH",
        "height_design": 15.0, "height_real": 15.0, "height_dev": 0.0, "height_status": "CUMPLE",
        "angle_design": 70.0, "angle_real": 70.0, "angle_dev": 0.0, "angle_status": "CUMPLE",
        "berm_design": 9.0, "berm_real": 9.0, "berm_dev": 0.0, "berm_status": "CUMPLE",
        "berm_min": 6.0, "delta_crest": 0.1, "delta_toe": 0.2,
    }


def _seed_analysis(sid: str, sections: List[Dict[str, Any]]) -> None:
    db.save_sections(sid, sections)
    db.save_settings(sid, {"tolerances": TOLERANCES})
    rows = []
    for sec in sections:
        rows.append(_row(sec["name"], sec["sector"], 1))
        for kind in ("design", "topo"):
            db.save_extraction(sid, sec["name"], kind, {
                "section_name": sec["name"], "sector": sec["sector"], "benches": [_bench(1, 3640.0)],
                "inter_ramp_angle": 45.0, "overall_angle": 45.0,
            })
    db.save_results(sid, rows)


def make_legacy_session(sections, stl_files) -> str:
    design, topo = stl_files
    sid = db.create_session()
    _save_mesh(sid, "design", design)
    _save_mesh(sid, "topo", topo)
    _seed_analysis(sid, sections)
    return sid


def _register(sid: str, topo: Path, filename: str = "mi_topo.stl") -> None:
    mesh = load_mesh(str(topo))
    b = mesh.bounds
    db.register_topo_local(sid, TopoLocalRegister.model_validate({
        "sha256": SHA, "filename": filename, "size_bytes": topo.stat().st_size,
        "n_vertices": len(mesh.vertices), "n_faces": len(mesh.faces),
        "bounds": {"xmin": b[0][0], "ymin": b[0][1], "zmin": b[0][2],
                   "xmax": b[1][0], "ymax": b[1][1], "zmax": b[1][2]},
        "engine": {"kind": "wasm", "version": "0.1.0", "fp_mode": 26},
    }))


def _profile_items(topo: Path, sections, skip: tuple[str, ...] = ()) -> List[TpfItem]:
    mesh = load_mesh(str(topo))
    items = []
    for raw in sections:
        if raw["name"] in skip:
            continue
        sec = _section_from_dict(raw)
        nodes = cut_section_nodes(mesh, sec)
        key = section_wire(sec)["section_key"]
        if nodes.warnings:
            items.append(TpfItem(key, "failed", list(nodes.warnings)))
        else:
            items.append(TpfItem(key, "ok", [], nodes.distances, nodes.elevations))
    return items


def _grid_for(topo: Path, sections, *, key: Optional[str] = None) -> PlanGrid:
    mesh = load_mesh(str(topo))
    spec = plan_grid_spec(sections_bounds(configured_section_lines(sections)))
    surface = plan_surface_from_mesh(mesh, bounds=spec.bounds)
    assert surface.z.shape == (spec.ny, spec.nx)
    return PlanGrid(
        SHA, key or plan_grid_key(SHA, spec.x0, spec.y0, spec.cell_m, spec.nx, spec.ny),
        spec.x0, spec.y0, spec.cell_m, spec.nx, spec.ny, surface.z.astype(np.float32),
    )


def make_local_session(
    sections, stl_files, *, skip: tuple[str, ...] = (), grid: bool = True, grid_key: Optional[str] = None,
    filename: str = "mi_topo.stl",
) -> str:
    design, topo = stl_files
    sid = db.create_session()
    _save_mesh(sid, "design", design)
    _register(sid, topo, filename)  # first: a new fingerprint drops results and extractions
    _seed_analysis(sid, sections)
    db.save_topo_profiles(sid, SHA, "section", _profile_items(topo, sections, skip), CUTTER_VERSION)
    if grid:
        db.save_plan_grid(sid, _grid_for(topo, sections, key=grid_key))
    return sid


def _capture_report(monkeypatch, attr: str = "build_word_report") -> Dict[str, Any]:
    captured: Dict[str, Any] = {}

    def builder(data):
        captured["data"] = data
        return io.BytesIO(b"report")

    monkeypatch.setattr(export_router, attr, builder)
    return captured


def _get(client: TestClient, route: str, sid: str, **params):
    return client.get(f"{BASE}/{route}", headers={"x-session-id": sid}, params=params)


def _same_profile(a, b) -> None:
    assert len(a[0]) == len(b[0])
    np.testing.assert_allclose(np.asarray(a[0]), np.asarray(b[0]), rtol=0, atol=1e-9)
    np.testing.assert_allclose(np.asarray(a[1]), np.asarray(b[1]), rtol=0, atol=1e-9)


# ------------------------------------------------------------------- parity


def test_report_data_geometry_matches_the_legacy_session(client, monkeypatch, sections, stl_files):
    legacy = make_legacy_session(sections, stl_files)
    local = make_local_session(sections, stl_files)
    captured = _capture_report(monkeypatch)

    assert _get(client, "word", legacy).status_code == 200
    expected = captured["data"]
    assert _get(client, "word", local).status_code == 200
    actual = captured["data"]

    assert [g["section_name"] for g in actual.section_geometry] == [
        g["section_name"] for g in expected.section_geometry
    ]
    assert len(actual.section_geometry) == len(sections)
    cut_ok = 0
    for want, got in zip(expected.section_geometry, actual.section_geometry):
        _same_profile(want["profile_d"], got["profile_d"])
        _same_profile(want["profile_t"], got["profile_t"])
        cut_ok += len(got["profile_t"][0]) > 0
    assert 0 < cut_ok < len(sections)  # the fixture mixes cut and rejected sections
    assert [r.section for r in actual.rows] == [r.section for r in expected.rows]


@pytest.mark.parametrize("route, attr", [("word", "build_word_report"), ("pdf", "build_pdf_report")])
def test_local_session_has_plan_surface_but_no_mesh(client, monkeypatch, sections, stl_files, route, attr):
    legacy = make_legacy_session(sections, stl_files)
    local = make_local_session(sections, stl_files)
    captured = _capture_report(monkeypatch, attr)

    assert _get(client, route, legacy).status_code == 200
    legacy_inputs = captured["data"].plan_inputs
    assert legacy_inputs["mesh_topo"] is not None and "plan_surface" not in legacy_inputs

    assert _get(client, route, local).status_code == 200
    inputs = captured["data"].plan_inputs
    assert inputs["mesh_topo"] is None
    surface = inputs["plan_surface"]
    assert isinstance(surface, PlanSurface)

    spec = plan_grid_spec(sections_bounds(configured_section_lines(sections)))
    reference = plan_surface_from_mesh(load_mesh(str(stl_files[1])), bounds=spec.bounds)
    assert surface.z.shape == reference.z.shape and surface.cell_m == reference.cell_m
    np.testing.assert_array_equal(np.isnan(surface.z), np.isnan(reference.z))
    finite = np.isfinite(reference.z)
    np.testing.assert_allclose(surface.z[finite], reference.z[finite], rtol=0, atol=1e-3)
    assert [s.name for s in inputs["sections"]] == [s["name"] for s in sections]


def test_report_meta_takes_the_topo_name_from_the_local_record(client, monkeypatch, sections, stl_files):
    legacy = make_legacy_session(sections, stl_files)
    local = make_local_session(sections, stl_files)
    captured = _capture_report(monkeypatch)

    _get(client, "word", legacy)
    assert captured["data"].meta["topo_filename"] == "pit.stl"
    _get(client, "word", local)
    assert captured["data"].meta["topo_filename"] == "mi_topo.stl"
    assert captured["data"].meta["design_filename"] == "design.stl"


# ------------------------------------------------------------ legacy writers


def test_legacy_plan_receives_plan_surface_points(client, monkeypatch, sections, stl_files):
    legacy = make_legacy_session(sections, stl_files)
    local = make_local_session(sections, stl_files)
    monkeypatch.setattr(export_router, "build_word_report", None)
    seen: Dict[str, Any] = {}

    def fake_word(comparisons, all_data, path, project_info, **kwargs):
        seen["kwargs"] = kwargs
        Path(path).write_bytes(b"docx")

    monkeypatch.setattr(export_router, "generate_word_report", fake_word)

    assert _get(client, "word", legacy).status_code == 200
    assert isinstance(seen["kwargs"]["mesh_topo"], trimesh.Trimesh)

    assert _get(client, "word", local).status_code == 200
    points = seen["kwargs"]["mesh_topo"]
    assert isinstance(points, PlanSurfacePoints)
    assert points.vertices.ndim == 2 and points.vertices.shape[1] == 3
    assert np.isfinite(points.vertices).all()
    spec = plan_grid_spec(sections_bounds(configured_section_lines(sections)))
    reference = plan_surface_from_mesh(load_mesh(str(stl_files[1])), bounds=spec.bounds)
    assert len(points.vertices) == int(np.isfinite(reference.z).sum())


def test_legacy_plan_has_no_points_without_a_current_grid(client, monkeypatch, sections, stl_files):
    no_grid = make_local_session(sections, stl_files, grid=False)
    stale = make_local_session(sections, stl_files, grid_key="f" * 32)
    monkeypatch.setattr(export_router, "build_word_report", None)
    seen: Dict[str, Any] = {}

    def fake_word(comparisons, all_data, path, project_info, **kwargs):
        seen["kwargs"] = kwargs
        Path(path).write_bytes(b"docx")

    monkeypatch.setattr(export_router, "generate_word_report", fake_word)
    for sid in (no_grid, stale):
        seen.clear()
        assert _get(client, "word", sid).status_code == 200
        assert seen["kwargs"]["mesh_topo"] is None

    captured = _capture_report(monkeypatch)
    for sid in (no_grid, stale):
        assert _get(client, "word", sid).status_code == 200
        assert "plan_surface" not in captured["data"].plan_inputs
        assert captured["data"].plan_inputs["mesh_topo"] is None


# ------------------------------------------------------------------ DXF / zip


def _dxf_entities(response) -> List[Any]:
    assert response.status_code == 200, response.text
    path = Path(export_router.tempfile.gettempdir()) / "parity_probe.dxf"
    path.write_bytes(response.content)
    try:
        doc = ezdxf.readfile(str(path))
    finally:
        path.unlink(missing_ok=True)
    out = []
    for entity in doc.modelspace():
        if entity.dxftype() == "POLYLINE":
            out.append((entity.dxf.layer, np.array([tuple(p) for p in entity.points()], dtype=float)))
        elif entity.dxftype() == "TEXT":
            out.append((entity.dxf.layer, entity.dxf.text, tuple(entity.dxf.insert)))
    return out


def test_dxf_matches_the_legacy_session(client, sections, stl_files):
    legacy = make_legacy_session(sections, stl_files)
    local = make_local_session(sections, stl_files)

    expected = _dxf_entities(_get(client, "dxf", legacy))
    actual = _dxf_entities(_get(client, "dxf", local))

    assert len(actual) == len(expected) > 0
    for want, got in zip(expected, actual):
        assert want[0] == got[0]
        if isinstance(want[1], np.ndarray):
            assert want[1].shape == got[1].shape
            np.testing.assert_allclose(got[1], want[1], rtol=0, atol=1e-9)
        else:
            assert want[1] == got[1]
            np.testing.assert_allclose(got[2], want[2], rtol=0, atol=1e-9)


def test_images_zip_has_the_same_members_as_the_legacy_session(client, sections, stl_files):
    legacy = make_legacy_session(sections, stl_files)
    local = make_local_session(sections, stl_files)

    want = _get(client, "images", legacy)
    got = _get(client, "images", local)

    assert want.status_code == 200 and got.status_code == 200, got.text
    assert zipfile.ZipFile(io.BytesIO(got.content)).namelist() == zipfile.ZipFile(
        io.BytesIO(want.content)
    ).namelist()


def test_excel_and_pdf_build_over_local_profiles(client, monkeypatch, sections, stl_files):
    local = make_local_session(sections, stl_files)
    excel: Dict[str, Any] = {}

    def build_excel_report(data):
        excel["data"] = data
        return io.BytesIO(b"xlsx")

    module = types.ModuleType("core.web_excel_report")
    module.build_excel_report = build_excel_report
    monkeypatch.setitem(sys.modules, "core.web_excel_report", module)
    pdf = _capture_report(monkeypatch, "build_pdf_report")

    assert _get(client, "excel", local).status_code == 200
    assert _get(client, "pdf", local).status_code == 200
    for data in (excel["data"], pdf["data"]):
        assert len(data.section_geometry) == len(sections)


def _workbook_cells(response) -> Dict[str, List[List[Any]]]:
    assert response.status_code == 200, response.text
    book = openpyxl.load_workbook(io.BytesIO(response.content))
    return {ws.title: [list(row) for row in ws.iter_rows(values_only=True)] for ws in book.worksheets}


def test_real_excel_matches_the_legacy_workbook_cell_by_cell(client, sections, stl_files):
    """W3-05: the REAL ``build_excel_report`` over local profiles equals the legacy workbook.

    Only the generation date differs; the topo filename is the same on both sides.
    """
    legacy = make_legacy_session(sections, stl_files)
    local = make_local_session(sections, stl_files, filename="pit.stl")
    params = {"project": "Proyecto", "author": "Autor", "operation": "Op", "phase": "F1"}

    want = _workbook_cells(_get(client, "excel", legacy, **params))
    got = _workbook_cells(_get(client, "excel", local, **params))

    assert list(got) == list(want) and len(want) > 0
    masked = 0
    for title in want:
        assert len(got[title]) == len(want[title]), title
        for r, (want_row, got_row) in enumerate(zip(want[title], got[title]), start=1):
            if want_row and want_row[0] == "Fecha de generación":
                want_row, got_row = want_row[:1], got_row[:1]  # the only cell that may differ
                masked += 1
            assert got_row == want_row, (title, r)
    assert masked == 1
    assert sum(1 for rows in want.values() for row in rows for v in row if v is not None) > 100


@pytest.mark.parametrize("route, magic", [("word", b"PK"), ("pdf", b"%PDF")])
@pytest.mark.parametrize("variant", ["no_grid", "stale_grid"])
def test_real_report_builds_without_a_current_grid(client, sections, stl_files, route, magic, variant):
    """W3-05: the real Word/PDF writers answer 200 when the plan has no usable grid."""
    sid = make_local_session(
        sections, stl_files, grid=variant == "stale_grid", grid_key="f" * 32 if variant == "stale_grid" else None
    )

    response = _get(client, route, sid)

    assert response.status_code == 200, response.text
    assert response.content.startswith(magic) and len(response.content) > 1000


# ------------------------------------------------------------- 409 on missing


MISSING = ("R-02", "E-01")


@pytest.mark.parametrize("route", ["excel", "word", "pdf", "images", "dxf"])
def test_missing_profiles_answer_409_with_the_names(client, monkeypatch, sections, stl_files, route):
    local = make_local_session(sections, stl_files, skip=MISSING)
    called: List[Any] = []
    for attr in ("build_word_report", "build_pdf_report"):
        monkeypatch.setattr(export_router, attr, lambda data: called.append(data))
    module = types.ModuleType("core.web_excel_report")
    module.build_excel_report = lambda data: called.append(data)
    monkeypatch.setitem(sys.modules, "core.web_excel_report", module)
    monkeypatch.setattr(export_router, "build_images_zip", lambda data: called.append(data))

    response = _get(client, route, local)

    assert response.status_code == 409, response.text
    assert response.json()["detail"] == {"code": "topo_profiles_missing", "missing": list(MISSING)}
    assert called == []


def test_only_selected_sections_need_profiles(client, monkeypatch, sections, stl_files):
    local = make_local_session(sections, stl_files, skip=MISSING)
    _capture_report(monkeypatch)

    response = _get(client, "word", local, filters=json.dumps({"section": ["R-01"]}))

    assert response.status_code == 200, response.text


def test_profiles_of_another_cutter_version_count_as_missing(client, sections, stl_files):
    design, topo = stl_files
    sid = db.create_session()
    _save_mesh(sid, "design", design)
    _register(sid, topo)
    _seed_analysis(sid, sections)
    db.save_topo_profiles(sid, SHA, "section", _profile_items(topo, sections), "old-cutter-0")

    response = _get(client, "dxf", sid)

    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "topo_profiles_missing"
    assert response.json()["detail"]["missing"][0] == sections[0]["name"]


# -------------------------------------------------------- unchanged contracts


def test_no_topography_at_all_keeps_the_400(client, sections, stl_files):
    design, _ = stl_files
    sid = db.create_session()
    _save_mesh(sid, "design", design)
    _seed_analysis(sid, sections)

    for route in ("word", "pdf", "dxf"):
        response = _get(client, route, sid)
        assert response.status_code == 400, (route, response.text)
        assert response.json()["detail"] == "topo mesh not uploaded"


def test_server_mesh_keeps_using_the_patchable_loader(client, monkeypatch, sections, stl_files):
    """Legacy sessions still go through ``_load_mesh_from_db`` and ``core.cut_both_surfaces``."""
    import core

    legacy = make_legacy_session(sections, stl_files)
    loads: List[str] = []
    cuts: List[Any] = []
    original = export_router._load_mesh_from_db

    monkeypatch.setattr(export_router, "_load_mesh_from_db",
                        lambda sid, kind: (loads.append(kind), original(sid, kind))[1])
    real_cut = core.cut_both_surfaces
    monkeypatch.setattr(core, "cut_both_surfaces",
                        lambda md, mt, sec: (cuts.append(sec.name), real_cut(md, mt, sec))[1])
    _capture_report(monkeypatch)

    assert _get(client, "word", legacy).status_code == 200
    assert loads == ["design", "topo"]
    assert cuts == [s["name"] for s in sections]


def test_excel_without_design_mesh_still_builds_without_geometry(client, monkeypatch, sections, stl_files):
    _, topo = stl_files
    sid = db.create_session()
    _register(sid, topo)
    _seed_analysis(sid, sections)
    db.save_topo_profiles(sid, SHA, "section", _profile_items(topo, sections), CUTTER_VERSION)
    seen: Dict[str, Any] = {}

    def build_excel_report(data):
        seen["data"] = data
        return io.BytesIO(b"xlsx")

    module = types.ModuleType("core.web_excel_report")
    module.build_excel_report = build_excel_report
    monkeypatch.setitem(sys.modules, "core.web_excel_report", module)

    assert _get(client, "excel", sid).status_code == 200
    assert seen["data"].section_geometry == ()
    assert seen["data"].meta["topo_filename"] == "mi_topo.stl"


def test_legacy_plan_draws_contours_from_plan_surface_points(client, monkeypatch, sections, stl_files):
    """The legacy plan view contours the grid nodes just like the mesh vertices."""
    import matplotlib.axes

    from core.report_generator import create_plan_view_image

    local = make_local_session(sections, stl_files)
    captured = _capture_report(monkeypatch)
    assert _get(client, "word", local).status_code == 200
    data = captured["data"]
    points = export_router._legacy_report_inputs(local, data, export_router.ExportFilters())["kwargs"]["mesh_topo"]
    assert isinstance(points, PlanSurfacePoints)

    contours: List[Any] = []
    original = matplotlib.axes.Axes.contour
    monkeypatch.setattr(
        matplotlib.axes.Axes, "contour",
        lambda self, *a, **k: (contours.append(1), original(self, *a, **k))[1],
    )
    image = create_plan_view_image(
        data.plan_inputs["comparisons"], data.plan_inputs["sections"], mesh_topo=points, grid_ref=3600.0
    )
    assert image is not None and contours
