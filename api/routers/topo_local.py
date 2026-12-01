"""Local topography router (F3.3, contracts C2, C5, C6 and C13).

The browser cuts the topography on its own (wasm engine); the server only keeps
the fingerprint of the file the browser holds, tells it which sections still
need a profile and reports the readiness of the session.

* ``PUT/GET/DELETE /topo/local``: registration of the local fingerprint.
* ``GET /topo/local/status``: readiness and the plan-grid spec. ``grid_key`` is
  computed ONLY here (``plan_grid_key``); the browser forwards it verbatim.
* ``GET /topo/local/pending``: ``SectionWire`` of the sections still without a
  profile, deduplicated by ``section_key`` (duplicate sections are allowed and
  ``parse_tpf1`` rejects repeated keys in a batch).

Contract errors (``TopoLocalError``) are answered as
``{"detail": {"code": ..., ...}}`` with the status of ``ERROR_STATUS``.
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Literal, Optional

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel

import api.database as db
from api._async_db import run_db
from api.topo_local_contract import (
    CUTTER_VERSION,
    TopoLocalError,
    TopoLocalRegister,
    plan_grid_key,
)
from core.report_surface import plan_grid_spec, sections_bounds
from core.section_cutter import configured_section_lines, section_wire

router = APIRouter(prefix="/topo/local", tags=["topo-local"])
logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Response models
# ---------------------------------------------------------------------------


class TopoLocalRegisterResponse(BaseModel):
    registered: bool
    changed: bool
    invalidated: bool


class TopoLocalDeleteResponse(BaseModel):
    deleted: bool


class PlanGridSpecWire(BaseModel):
    x0: float
    y0: float
    cell_m: float
    nx: int
    ny: int
    bounds: List[float]  # [xmin, ymin, xmax, ymax]
    max_nodes: int
    grid_key: str


class PlanGridStatus(BaseModel):
    ready: bool
    spec: Optional[PlanGridSpecWire]


class TopoLocalStatusResponse(BaseModel):
    sha256: str
    filename: str
    sections_total: int
    sections_ready: int
    missing: List[str]
    cutter_version: str
    plan_grid: PlanGridStatus


class SectionWire(BaseModel):
    section_key: str
    name: str
    origin: List[float]
    dx: float
    dy: float
    lower: float
    upper: float


class TopoLocalPendingResponse(BaseModel):
    topo_sha256: str
    cutter_version: str
    sections: List[SectionWire]


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _session_id(request: Request) -> str:
    """Session id set by the session middleware."""
    return request.state.session_id


def _http(exc: TopoLocalError) -> HTTPException:
    return HTTPException(status_code=exc.status_code, detail=exc.detail)


def _configured_wires(sections: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """``SectionWire`` of every configured section, in order and with duplicates."""
    wires: List[Dict[str, Any]] = []
    for line in configured_section_lines(sections):
        try:
            wires.append(section_wire(line))
        except (KeyError, TypeError, ValueError, IndexError, AttributeError):
            logger.warning("Section %r cannot be described for the browser cutter; skipped", line.name)
    return wires


def _require_record(session_id: str) -> Dict[str, Any]:
    record = db.get_topo_local(session_id)
    if record is None:
        raise TopoLocalError("topo_local_not_registered")
    return record


def _present_keys(session_id: str, sha256: str, wires: List[Dict[str, Any]]) -> set[str]:
    """Keys with a stored profile of the current cutter (any ``kind``, C5 rule)."""
    keys = sorted({w["section_key"] for w in wires})
    if not keys:
        return set()
    return set(db.get_topo_profiles(session_id, sha256, keys, cutter_version=CUTTER_VERSION))


def _plan_grid_status(session_id: str, sha256: str, sections: List[Dict[str, Any]]) -> Dict[str, Any]:
    # Same SectionLines the wires and the pipeline use (length = up + down), as export.py.
    spec = plan_grid_spec(sections_bounds(configured_section_lines(sections)))
    if spec is None:
        return {"ready": False, "spec": None}
    key = plan_grid_key(sha256, spec.x0, spec.y0, spec.cell_m, spec.nx, spec.ny)
    try:
        stored = db.get_plan_grid(session_id, sha256)
    except ValueError:  # corrupt blob: behave as if there was no grid
        logger.warning("Corrupt plan grid of session %s ignored", session_id)
        stored = None
    return {
        "ready": stored is not None and stored.grid_key == key,
        "spec": {
            "x0": spec.x0,
            "y0": spec.y0,
            "cell_m": spec.cell_m,
            "nx": spec.nx,
            "ny": spec.ny,
            "bounds": list(spec.bounds),
            "max_nodes": spec.max_nodes,
            "grid_key": key,
        },
    }


def _register_sync(session_id: str, reg: TopoLocalRegister, replace: bool) -> Dict[str, bool]:
    # PRAGMA foreign_keys=ON: the session must exist before the INSERT (M-06).
    db.get_or_create_session(session_id)
    # The server-mesh check, its deletion and the registration share ONE
    # transaction (C5: a session has the server mesh OR the local record).
    return db.register_topo_local(session_id, reg, replace_server_mesh=replace)


def _status_sync(session_id: str) -> Dict[str, Any]:
    record = _require_record(session_id)
    sha256 = record["sha256"]
    sections = db.get_sections(session_id)
    wires = _configured_wires(sections)
    present = _present_keys(session_id, sha256, wires)
    # Duplicate sections are allowed: count configured sections, not unique keys.
    ready = sum(1 for w in wires if w["section_key"] in present)
    return {
        "sha256": sha256,
        "filename": record["filename"],
        "sections_total": len(wires),
        "sections_ready": ready,
        "missing": [w["name"] for w in wires if w["section_key"] not in present],
        "cutter_version": CUTTER_VERSION,
        "plan_grid": _plan_grid_status(session_id, sha256, sections),
    }


def _pending_sync(session_id: str) -> Dict[str, Any]:
    record = _require_record(session_id)
    sha256 = record["sha256"]
    wires = _configured_wires(db.get_sections(session_id))
    present = _present_keys(session_id, sha256, wires)
    pending: List[Dict[str, Any]] = []
    seen: set[str] = set()
    for wire in wires:
        key = wire["section_key"]
        if key in present or key in seen:
            continue
        seen.add(key)
        pending.append(wire)
    return {"topo_sha256": sha256, "cutter_version": CUTTER_VERSION, "sections": pending}


async def _call(fn, *args):
    try:
        return await run_db(fn, *args)
    except TopoLocalError as exc:
        raise _http(exc) from None


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


@router.put("", response_model=TopoLocalRegisterResponse)
async def register_topo_local(
    request: Request,
    body: TopoLocalRegister,
    replace: bool = Query(False),
) -> Dict[str, bool]:
    """Register the fingerprint of the topography the browser holds."""
    return await _call(_register_sync, _session_id(request), body, replace)


@router.get("/status", response_model=TopoLocalStatusResponse)
async def topo_local_status(request: Request) -> Dict[str, Any]:
    """Readiness of the session: profiles per section and plan-grid spec."""
    return await _call(_status_sync, _session_id(request))


@router.get("/pending", response_model=TopoLocalPendingResponse)
async def topo_local_pending(
    request: Request,
    kind: Literal["section"] = Query("section"),
) -> Dict[str, Any]:
    """Sections still without a profile, deduplicated by ``section_key``."""
    return await _call(_pending_sync, _session_id(request))


@router.get("")
async def get_topo_local(request: Request) -> Dict[str, Any]:
    """The registered local topography of the session."""
    return await _call(_require_record, _session_id(request))


@router.delete("", response_model=TopoLocalDeleteResponse)
async def delete_topo_local(request: Request) -> Dict[str, bool]:
    """Drop the registration and everything derived from it."""
    deleted = await run_db(db.delete_topo_local, _session_id(request))
    return {"deleted": deleted}
