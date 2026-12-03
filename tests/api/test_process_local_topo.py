"""F3.6: pipeline, perfiles y conciliado leen la topografía desde la fuente.

Sesión A (heredada): diseño y topografía subidos como mallas.
Sesión B (local): diseño subido y topografía solo como registro local más los nodos
de la etapa A guardados en ``topo_profiles`` (``cut_section_nodes`` sobre la misma
malla que A), tal como los dejaría ``PUT /topo/local/profiles``.
"""

from __future__ import annotations

import copy
import io
import math

import numpy as np
import pytest
from fastapi.testclient import TestClient

import api.database as db
import api.routers.process as process
from api.main import app
from api.topo_local_contract import CUTTER_VERSION, TpfItem
from core.section_cutter import cut_section_nodes, section_line_from_dict, section_wire

SHA = "b" * 64
NUM_TOL = 1e-6
API = "/api/v1"


def _sections() -> list[dict]:
    out = []
    for i, x in enumerate((120.0, 200.0, 280.0, 360.0)):
        out.append(
            {"name": f"S-{i + 1:02d}", "origin": [x, 250.0], "azimuth": 0.0, "length": 400.0, "sector": "Sector Test"}
        )
    out.append(
        {"name": "S-05", "origin": [250.0, 250.0], "azimuth": 90.0, "length_up": 150.0, "length_down": 120.0,
         "sector": "Sector Test"}
    )
    return out


def _stl_bytes(mesh) -> bytes:
    buf = io.BytesIO()
    mesh.export(buf, file_type="stl")
    return buf.getvalue()


def _upload(client, sid, mesh, kind):
    resp = client.post(
        f"{API}/meshes/upload",
        files={"file": (f"{kind}.stl", _stl_bytes(mesh), "application/octet-stream")},
        data={"type": kind},
        headers={"x-session-id": sid},
    )
    assert resp.status_code == 200, resp.text
    return resp.json()["mesh_id"]


def _store_profiles(sid, mesh, sections, *, skip=()):
    """Guarda los nodos de la etapa A de ``mesh`` como lo haría ``PUT /topo/local/profiles``."""
    items, names = [], {}
    for i, raw in enumerate(sections):
        if i in skip:
            continue
        sec = section_line_from_dict(raw)
        key = section_wire(sec)["section_key"]
        names[key] = sec.name
        nodes = cut_section_nodes(mesh, sec)
        if nodes.warnings:
            items.append(TpfItem(section_key=key, status="failed", warnings=list(nodes.warnings)))
        else:
            items.append(
                TpfItem(section_key=key, status="ok", warnings=[], distances=nodes.distances, elevations=nodes.elevations)
            )
    db.save_topo_profiles(sid, SHA, "section", items, CUTTER_VERSION, section_names=names)


def _register_local(sid):
    db.register_topo_local(
        sid,
        {
            "sha256": SHA,
            "filename": "topo.stl",
            "size_bytes": 1000,
            "n_vertices": 10,
            "n_faces": 10,
            "bounds": {"xmin": 0, "xmax": 500, "ymin": 0, "ymax": 500, "zmin": 3800, "zmax": 3900},
            "engine": {"kind": "wasm", "version": "0.1.0", "fp_mode": 26},
        },
    )


@pytest.fixture()
def client(api_isolated_db):
    with TestClient(app) as c:
        yield c


@pytest.fixture()
def sessions(client, pit_mesh_design, pit_mesh_asbuilt):
    """(A heredada, B local) con las mismas secciones y el mismo diseño."""
    sections = _sections()
    sid_a = db.create_session()
    sid_b = db.create_session()
    _upload(client, sid_a, pit_mesh_design, "design")
    topo_id = _upload(client, sid_a, pit_mesh_asbuilt, "topo")
    _upload(client, sid_b, pit_mesh_design, "design")
    db.save_sections(sid_a, sections)
    db.save_sections(sid_b, sections)
    _register_local(sid_b)
    # Nodos cortados sobre la malla tal como la sirve la BD a la sesión A.
    _store_profiles(sid_b, db.get_trimesh_by_id(topo_id), sections)
    return sid_a, sid_b, sections


def _h(sid):
    return {"x-session-id": sid}


def _assert_close(a, b, path="$"):
    if isinstance(a, bool) or isinstance(b, bool) or a is None or b is None:
        assert a == b, path
    elif isinstance(a, (int, float)) and isinstance(b, (int, float)):
        if math.isnan(a) or math.isnan(b):
            assert math.isnan(a) and math.isnan(b), path
        else:
            assert abs(a - b) <= NUM_TOL, f"{path}: {a} != {b}"
    elif isinstance(a, dict):
        assert isinstance(b, dict) and set(a) == set(b), f"{path}: keys {sorted(a)} != {sorted(b)}"
        for k in a:
            _assert_close(a[k], b[k], f"{path}.{k}")
    elif isinstance(a, (list, tuple)):
        assert isinstance(b, (list, tuple)) and len(a) == len(b), f"{path}: len {len(a)} != {len(b)}"
        for i, (x, y) in enumerate(zip(a, b)):
            _assert_close(x, y, f"{path}[{i}]")
    else:
        assert a == b, path


def _run(client, sid):
    resp = client.post(f"{API}/process", headers=_h(sid))
    assert resp.status_code == 200, resp.text
    return resp.json()


def _snapshot(sid, sections):
    return {
        "results": copy.deepcopy(db.get_results(sid)),
        "extraction": {
            (s["name"], kind): copy.deepcopy(db.get_extraction(sid, s["name"], kind))
            for s in sections
            for kind in ("design", "topo")
        },
    }


# --------------------------------------------------------------- paridad A vs B


def test_pipeline_results_match_legacy_session(client, sessions):
    sid_a, sid_b, sections = sessions
    out_a, out_b = _run(client, sid_a), _run(client, sid_b)
    _assert_close(out_a, out_b)
    rows_a, rows_b = db.get_results(sid_a), db.get_results(sid_b)
    assert len(rows_a) > 0
    _assert_close(rows_a, rows_b)
    for s in sections:
        for kind in ("design", "topo"):
            _assert_close(db.get_extraction(sid_a, s["name"], kind), db.get_extraction(sid_b, s["name"], kind))
    assert db.get_process_status(sid_b)["status"] == "complete"


def test_profiles_and_reconciled_match_legacy_session(client, sessions):
    sid_a, sid_b, sections = sessions
    _run(client, sid_a)
    _run(client, sid_b)
    for i in range(len(sections)):
        pa = client.get(f"{API}/process/profiles/{i}", headers=_h(sid_a))
        pb = client.get(f"{API}/process/profiles/{i}", headers=_h(sid_b))
        assert pa.status_code == 200 and pb.status_code == 200, (pa.text, pb.text)
        _assert_close(pa.json(), pb.json())
        assert len(pb.json()["topo"]["distances"]) > 0

    benches = client.get(f"{API}/process/profiles/0", headers=_h(sid_a)).json()["benches_topo"]
    assert benches
    body = copy.deepcopy(benches)
    body[0]["crest_distance"] += 0.5
    body[0]["toe_distance"] += 0.25
    ra = client.put(f"{API}/process/results/0/reconciled", json=body, headers=_h(sid_a))
    rb = client.put(f"{API}/process/results/0/reconciled", json=body, headers=_h(sid_b))
    assert ra.status_code == 200 and rb.status_code == 200, (ra.text, rb.text)
    _assert_close(ra.json(), rb.json())
    _assert_close(db.get_results(sid_a), db.get_results(sid_b))
    _assert_close(db.get_extraction(sid_a, "S-01", "topo"), db.get_extraction(sid_b, "S-01", "topo"))


# ------------------------------------------------------- perfiles ausentes (409)


def test_process_with_missing_profiles_is_409_and_returns_to_idle(client, sessions):
    sid_a, sid_b, sections = sessions
    db.delete_topo_local(sid_b)  # borra el registro y los perfiles
    _register_local(sid_b)
    # Solo 3 de las 5 secciones tienen perfil.
    _store_profiles(sid_b, db.get_trimesh_by_id(db.get_mesh(sid_a, "topo")["id"]), sections, skip=(1, 3))

    resp = client.post(f"{API}/process", headers=_h(sid_b))
    assert resp.status_code == 409, resp.text
    assert resp.json()["detail"] == {"code": "topo_profiles_missing", "missing": ["S-02", "S-04"]}
    assert db.get_process_status(sid_b)["status"] == "idle"
    assert db.get_results(sid_b) == []
    assert all(db.get_extraction(sid_b, s["name"], k) is None for s in sections for k in ("design", "topo"))


def test_profile_with_missing_profile_is_409(client, sessions):
    sid_a, _sid_b, sections = sessions
    sid_c = db.create_session()
    mesh = db.get_trimesh_by_id(db.get_mesh(sid_a, "design")["id"])
    _upload(client, sid_c, mesh, "design")
    db.save_sections(sid_c, sections)
    _register_local(sid_c)
    resp = client.get(f"{API}/process/profiles/2", headers=_h(sid_c))
    assert resp.status_code == 409, resp.text
    assert resp.json()["detail"] == {"code": "topo_profiles_missing", "missing": ["S-03"]}


def test_reconciled_with_missing_profile_is_409_and_does_not_mutate(client, sessions):
    sid_a, sid_b, sections = sessions
    _run(client, sid_b)
    benches = client.get(f"{API}/process/profiles/0", headers=_h(sid_b)).json()["benches_topo"]
    body = copy.deepcopy(benches)
    body[0]["crest_distance"] += 1.0

    # La sección cambia de geometría (misma clave de nombre, otra clave de perfil).
    changed = copy.deepcopy(sections)
    changed[0]["azimuth"] = 5.0
    db.save_sections(sid_b, changed)

    before = _snapshot(sid_b, sections)
    assert before["extraction"][("S-01", "topo")] is not None and before["results"]
    resp = client.put(f"{API}/process/results/0/reconciled", json=body, headers=_h(sid_b))
    assert resp.status_code == 409, resp.text
    assert resp.json()["detail"] == {"code": "topo_profiles_missing", "missing": ["S-01"]}
    assert _snapshot(sid_b, sections) == before

    # Una sección con perfil vigente sigue funcionando.
    ok = client.put(f"{API}/process/results/1/reconciled", json=copy.deepcopy(
        client.get(f"{API}/process/profiles/1", headers=_h(sid_b)).json()["benches_topo"]), headers=_h(sid_b))
    assert ok.status_code == 200, ok.text


# ------------------------------------- 404 sin extracción antes de fuente y escritura


def _bench_body() -> list[dict]:
    return [
        {
            "bench_number": 1, "crest_elevation": 3900.0, "crest_distance": 10.0, "toe_elevation": 3885.0,
            "toe_distance": 15.0, "bench_height": 15.0, "face_angle": 70.0, "berm_width": 9.0, "is_ramp": False,
        }
    ]


def test_reconciled_local_without_extraction_or_profiles_is_404(client, pit_mesh_design):
    sid = db.create_session()
    _upload(client, sid, pit_mesh_design, "design")
    db.save_sections(sid, _sections())
    _register_local(sid)  # registro local sin perfiles ni extracción

    resp = client.put(f"{API}/process/results/0/reconciled", json=_bench_body(), headers=_h(sid))
    assert resp.status_code == 404, resp.text
    assert resp.json()["detail"] == "No extraction data for section S-01"
    assert db.get_extraction(sid, "S-01", "topo") is None
    assert db.get_results(sid) == []


def test_reconciled_legacy_without_extraction_is_404_before_loading_meshes(
    client, pit_mesh_design, pit_mesh_asbuilt, monkeypatch
):
    sid = db.create_session()
    _upload(client, sid, pit_mesh_design, "design")
    _upload(client, sid, pit_mesh_asbuilt, "topo")
    db.save_sections(sid, _sections())

    loaded: list[str] = []
    real = process._load_mesh_from_db

    def spy(session_id, mesh_type):
        loaded.append(mesh_type)
        return real(session_id, mesh_type)

    monkeypatch.setattr(process, "_load_mesh_from_db", spy)
    resp = client.put(f"{API}/process/results/0/reconciled", json=_bench_body(), headers=_h(sid))
    assert resp.status_code == 404, resp.text
    assert resp.json()["detail"] == "No extraction data for section S-01"
    assert loaded == []  # ni la malla topo ni la de diseño se leen antes del 404
    assert db.get_extraction(sid, "S-01", "topo") is None
    assert db.get_results(sid) == []


# ----------------------------------------------- compatibilidad con el camino heredado


def test_reconciled_without_any_topo_keeps_degraded_legacy_behaviour(client, pit_mesh_design):
    sid = db.create_session()
    _upload(client, sid, pit_mesh_design, "design")
    sections = _sections()[:1]
    db.save_sections(sid, sections)
    bench = {
        "bench_number": 1, "crest_elevation": 3900.0, "crest_distance": 10.0, "toe_elevation": 3885.0,
        "toe_distance": 15.0, "bench_height": 15.0, "face_angle": 70.0, "berm_width": 9.0, "is_ramp": False,
    }
    db.save_extraction(sid, "S-01", "topo", {"section_name": "S-01", "sector": "Sector Test", "benches": [bench]})
    resp = client.put(f"{API}/process/results/0/reconciled", json=[bench], headers=_h(sid))
    assert resp.status_code == 200, resp.text


def test_mesh_path_uses_patched_cutter_of_process_module(client, sessions, monkeypatch):
    sid_a, _sid_b, _sections_ = sessions
    calls = []
    real = process.cut_mesh_with_section_diagnostics

    def spy(mesh, sec):
        calls.append(sec.name)
        return real(mesh, sec)

    monkeypatch.setattr(process, "cut_mesh_with_section_diagnostics", spy)
    resp = client.get(f"{API}/process/profiles/0", headers=_h(sid_a))
    assert resp.status_code == 200, resp.text
    assert calls == ["S-01", "S-01"]  # diseño y topografía


# ---------------------------------------------------------- _section_from_dict


def test_section_from_dict_delegates_to_core_helper(monkeypatch):
    sentinel = object()
    seen = []
    monkeypatch.setattr(process, "section_line_from_dict", lambda d: seen.append(d) or sentinel)
    raw = _sections()[0]
    assert process._section_from_dict(raw) is sentinel
    assert seen == [raw]


def test_section_from_dict_equals_helper_result():
    for raw in _sections():
        a, b = process._section_from_dict(raw), section_line_from_dict(raw)
        assert (a.name, a.azimuth, a.length, a.sector, a.length_up, a.length_down) == (
            b.name, b.azimuth, b.length, b.sector, b.length_up, b.length_down)
        assert np.array_equal(a.origin, b.origin)
