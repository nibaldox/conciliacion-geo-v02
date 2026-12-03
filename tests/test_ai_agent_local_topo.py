"""F3.11: las herramientas del agente IA funcionan con topografía local.

Sesión local = diseño subido + registro ``topo_local`` + nodos de la etapa A guardados
en ``topo_profiles`` (``cut_section_nodes`` sobre la malla as-built del fixture), tal
como los dejaría ``PUT /topo/local/profiles``. Los handlers se llaman directamente.
"""

from __future__ import annotations

import io

import pytest
import trimesh
from fastapi import HTTPException

import api.ai_agent_write_handlers as write_handlers
import api.database as db
from api.ai_agent_handlers import get_mesh_info, get_profile, get_workflow_state, list_meshes
from api.ai_agent_write_handlers import run_reconciliation
from api.topo_local_contract import CUTTER_VERSION, TpfItem
from core.ai_v2.agent.models import MeshIdArgs, NoArgs, RunReconciliationArgs, SectionIdArgs
from core.section_cutter import cut_section_nodes, section_line_from_dict, section_wire

SHA = "c" * 64
LOCAL_ID = f"local:{SHA}"
SID = "agent-local"


def _sections() -> list[dict]:
    return [
        {"name": f"S-{i + 1:02d}", "origin": [x, 250.0], "azimuth": 0.0, "length": 400.0, "sector": "Sector Test"}
        for i, x in enumerate((120.0, 200.0, 280.0))
    ]


def _save_design(session_id: str, mesh: trimesh.Trimesh) -> str:
    buf = io.BytesIO()
    mesh.export(buf, file_type="stl")
    return db.save_mesh(
        session_id,
        "design",
        "design.stl",
        data=buf.getvalue(),
        n_vertices=len(mesh.vertices),
        n_faces=len(mesh.faces),
    )


def _register_local(session_id: str) -> None:
    db.register_topo_local(
        session_id,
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


def _store_profiles(session_id: str, topo_mesh: trimesh.Trimesh, sections: list[dict], *, skip=()) -> None:
    items, names = [], {}
    for i, raw in enumerate(sections):
        if i in skip:
            continue
        sec = section_line_from_dict(raw)
        key = section_wire(sec)["section_key"]
        names[key] = sec.name
        nodes = cut_section_nodes(topo_mesh, sec)
        if nodes.warnings:
            items.append(TpfItem(section_key=key, status="failed", warnings=list(nodes.warnings)))
        else:
            items.append(
                TpfItem(section_key=key, status="ok", warnings=[], distances=nodes.distances, elevations=nodes.elevations)
            )
    db.save_topo_profiles(session_id, SHA, "section", items, CUTTER_VERSION, section_names=names)


@pytest.fixture()
def local_session(api_isolated_db, pit_mesh_design, pit_mesh_asbuilt):
    sections = _sections()
    db.get_or_create_session(SID)
    _save_design(SID, pit_mesh_design)
    db.save_sections(SID, sections)
    _register_local(SID)
    _store_profiles(SID, pit_mesh_asbuilt, sections)
    return SID, sections, pit_mesh_asbuilt


@pytest.fixture()
def local_session_no_profiles(api_isolated_db, pit_mesh_design):
    db.get_or_create_session(SID)
    _save_design(SID, pit_mesh_design)
    db.save_sections(SID, _sections())
    _register_local(SID)
    return SID


# --- estado y listado de mallas ---------------------------------------------------------


@pytest.mark.asyncio
async def test_workflow_state_sees_local_topo(local_session):
    sid, _, _ = local_session
    state = await get_workflow_state(sid, NoArgs())
    assert state["has_design_mesh"] is True
    assert state["has_topo_mesh"] is True
    assert state["topo_mesh_id"] == LOCAL_ID
    assert state["ready_for_reconciliation"] is True


@pytest.mark.asyncio
async def test_list_meshes_includes_local_row(local_session):
    sid, _, _ = local_session
    out = await list_meshes(sid, NoArgs())
    assert out["n_meshes"] == 2
    topo = next(m for m in out["meshes"] if m["type"] == "topo")
    assert topo["id"] == LOCAL_ID
    assert topo["filename"] == "topo.stl"
    assert topo["n_faces"] == 10


@pytest.mark.asyncio
async def test_get_mesh_info_local_id(local_session):
    sid, _, _ = local_session
    out = await get_mesh_info(sid, MeshIdArgs(mesh_id=LOCAL_ID))
    assert out["found"] is True
    assert out["type"] == "topo"
    assert out["id"] == LOCAL_ID


@pytest.mark.asyncio
async def test_state_without_any_topo_unchanged(api_isolated_db, pit_mesh_design):
    db.get_or_create_session(SID)
    _save_design(SID, pit_mesh_design)
    state = await get_workflow_state(SID, NoArgs())
    assert state["has_topo_mesh"] is False
    assert state["topo_mesh_id"] is None
    assert state["ready_for_reconciliation"] is False


# --- get_profile ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_get_profile_from_stored_profiles(local_session):
    sid, _, _ = local_session
    out = await get_profile(sid, SectionIdArgs(section_id="0"))
    assert out["found"] is True
    assert out["n_points_topo"] > 0
    assert out["n_points_design"] > 0


@pytest.mark.asyncio
async def test_get_profile_missing_profiles_is_structured(local_session_no_profiles):
    out = await get_profile(local_session_no_profiles, SectionIdArgs(section_id="1"))
    assert out["found"] is False
    assert out["error"] == "topo_profiles_missing"
    assert out["missing"] == ["S-02"]
    assert out["section_id"] == "1"
    assert "Traceback" not in repr(out)


@pytest.mark.asyncio
async def test_get_profile_other_http_error_keeps_profile_unavailable(local_session, monkeypatch):
    sid, _, _ = local_session

    def _boom(session_id, section):
        raise HTTPException(400, "mesh missing")

    import api.routers.process as process

    monkeypatch.setattr(process, "_build_profile_payload_sync", _boom)
    out = await get_profile(sid, SectionIdArgs(section_id="0"))
    assert out["found"] is False
    assert out["error"] == "profile_unavailable"


# --- run_reconciliation ----------------------------------------------------------------------


@pytest.mark.asyncio
async def test_run_reconciliation_with_local_topo(local_session):
    sid, sections, _ = local_session
    out = await run_reconciliation(sid, RunReconciliationArgs())
    assert out["ok"] is True
    assert out["total_sections"] == len(sections)
    assert db.get_process_status(sid)["status"] == "complete"


@pytest.mark.asyncio
async def test_run_reconciliation_missing_profiles(local_session_no_profiles):
    sid = local_session_no_profiles
    out = await run_reconciliation(sid, RunReconciliationArgs())
    assert out["ok"] is False
    assert out["error"] == "topo_profiles_missing"
    assert out["missing"] == ["S-01", "S-02", "S-03"]
    assert isinstance(out["message"], str) and out["message"]
    assert "Traceback" not in repr(out)
    assert db.get_process_status(sid)["status"] == "idle"
    assert db.get_results_count(sid) == 0


@pytest.mark.asyncio
async def test_run_reconciliation_partial_profiles_lists_only_missing(local_session):
    sid, sections, topo = local_session
    db.save_sections(sid, sections + [{**sections[0], "name": "S-04", "origin": [320.0, 250.0]}])
    out = await run_reconciliation(sid, RunReconciliationArgs())
    assert out["error"] == "topo_profiles_missing"
    assert out["missing"] == ["S-04"]
    assert db.get_process_status(sid)["status"] == "idle"


@pytest.mark.asyncio
async def test_run_reconciliation_other_rejection_stays_pipeline_rejected(local_session, monkeypatch):
    sid, _, _ = local_session

    def _raise_http(session_id, sections_raw, body_overrides):
        raise HTTPException(409, {"code": "topo_fingerprint_mismatch", "message": "otro"})

    monkeypatch.setattr(write_handlers, "_run_pipeline_sync", _raise_http)
    out = await run_reconciliation(sid, RunReconciliationArgs())
    assert out["ok"] is False
    assert out["error"] == "pipeline_rejected"
    assert db.get_process_status(sid)["status"] == "idle"


@pytest.mark.asyncio
async def test_run_reconciliation_plain_text_rejection_stays_pipeline_rejected(local_session, monkeypatch):
    sid, _, _ = local_session

    def _raise_http(session_id, sections_raw, body_overrides):
        raise HTTPException(400, "mesh missing")

    monkeypatch.setattr(write_handlers, "_run_pipeline_sync", _raise_http)
    out = await run_reconciliation(sid, RunReconciliationArgs())
    assert out["error"] == "pipeline_rejected"
    assert out["message"] == "mesh missing"
    assert db.get_process_status(sid)["status"] == "idle"
