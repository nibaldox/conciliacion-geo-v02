"""Local topography router (F3.3, contracts C2, C5, C6 and C13).

The browser cuts the topography on its own (wasm engine); the server only keeps
the fingerprint of the file the browser holds, tells it which sections still
need a profile and reports the readiness of the session.

* ``PUT/GET/DELETE /topo/local``: registration of the local fingerprint.
* ``GET /topo/local/status``: readiness and the plan-grid spec. ``grid_key`` is
  computed ONLY by ``api.topo_local_service.expected_plan_grid``; the browser forwards it verbatim.
* ``GET /topo/local/pending``: ``SectionWire`` of the sections still without a
  profile, deduplicated by ``section_key`` (duplicate sections are allowed and
  ``parse_tpf1`` rejects repeated keys in a batch).
* ``GET /topo/local/stations``: the same for the intermediate stations of the
  heatmap (F4.10a), skipping the keys already stored with ANY ``kind`` (the
  configured sections coincide with fractions 0 and 1). The parameters follow
  the legacy heatmap (``sector_required``, ``insufficient_sections``,
  ``longitudinal_step`` 0.5-20, 413 over ``heatmap_max_cuts``).

Contract errors (``TopoLocalError``) are answered as
``{"detail": {"code": ..., ...}}`` with the status of ``ERROR_STATUS``.
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Literal, Optional

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.exceptions import RequestValidationError
from pydantic import BaseModel, ValidationError

import api.database as db
from api._async_db import run_db
from api.topo_local_contract import CUTTER_VERSION, TopoLocalError, TopoLocalRegister
from api.topo_local_service import (
    expected_plan_grid,
    heatmap_station_wires,
    require_topo_local,
    resolve_heatmap_sector,
    section_readiness,
)

router = APIRouter(prefix="/topo/local", tags=["topo-local"])
logger = logging.getLogger(__name__)

#: Cap of the ``PUT /topo/local`` body (R27 F68B-04). The registration is a small JSON
#: (fingerprint, a file name of at most 255 characters, counters, bounds and engine):
#: well under 4 KiB in practice. ``api.main`` exempts only ``/topo/local/...`` from its
#: global limit, so this route enforces its own.
MAX_REGISTER_BODY_BYTES = 16 * 1024
#: ``detail.code`` of the 413 over ``MAX_REGISTER_BODY_BYTES`` (R28 F68BC-03): not a TopoLocalError code,
#: it never reaches the profile endpoints, which keep ``profile_body_too_large``.
REGISTER_BODY_TOO_LARGE = "register_body_too_large"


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


class TopoLocalStationsResponse(BaseModel):
    topo_sha256: str
    cutter_version: str
    kind: Literal["station"]
    sector: str
    longitudinal_step: float
    sections: List[SectionWire]


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _session_id(request: Request) -> str:
    """Session id set by the session middleware."""
    return request.state.session_id


def _http(exc: TopoLocalError) -> HTTPException:
    return HTTPException(status_code=exc.status_code, detail=exc.detail)


def _plan_grid_status(session_id: str, sha256: str, sections: List[Dict[str, Any]]) -> Dict[str, Any]:
    spec = expected_plan_grid(sha256, sections)
    if spec is None:
        return {"ready": False, "spec": None}
    try:
        stored = db.get_plan_grid(session_id, sha256)
    except ValueError:  # corrupt blob: behave as if there was no grid
        logger.warning("Corrupt plan grid of session %s ignored", session_id)
        stored = None
    return {"ready": stored is not None and stored.grid_key == spec["grid_key"], "spec": spec}


def _register_sync(session_id: str, reg: TopoLocalRegister, replace: bool) -> Dict[str, bool]:
    # PRAGMA foreign_keys=ON: the session must exist before the INSERT (M-06).
    db.get_or_create_session(session_id)
    # The server-mesh check, its deletion and the registration share ONE
    # transaction (C5: a session has the server mesh OR the local record).
    return db.register_topo_local(session_id, reg, replace_server_mesh=replace)


def _status_sync(session_id: str) -> Dict[str, Any]:
    record = require_topo_local(session_id)
    sha256 = record["sha256"]
    sections = db.get_sections(session_id)
    readiness = section_readiness(session_id, record, sections)
    # Duplicate sections are allowed: count configured sections, not unique keys.
    return {
        "sha256": sha256,
        "filename": record["filename"],
        "sections_total": readiness.sections_total,
        "sections_ready": readiness.sections_ready,
        "missing": readiness.missing,
        "cutter_version": CUTTER_VERSION,
        "plan_grid": _plan_grid_status(session_id, sha256, sections),
    }


def _pending_sync(session_id: str) -> Dict[str, Any]:
    record = require_topo_local(session_id)
    readiness = section_readiness(session_id, record, db.get_sections(session_id))
    pending: List[Dict[str, Any]] = []
    seen: set[str] = set()
    for wire in readiness.wires:
        key = wire["section_key"]
        if key in readiness.present or key in seen:
            continue
        seen.add(key)
        pending.append(wire)
    return {"topo_sha256": record["sha256"], "cutter_version": CUTTER_VERSION, "sections": pending}


def _stations_sync(session_id: str, sector: Optional[str], longitudinal_step: float) -> Dict[str, Any]:
    record = require_topo_local(session_id)
    sections = db.get_sections(session_id)
    resolved = resolve_heatmap_sector(sections, sector)
    wires = heatmap_station_wires(sections, resolved, longitudinal_step)
    keys = sorted({w["section_key"] for w in wires})
    present = set(db.get_topo_profiles(session_id, record["sha256"], keys, cutter_version=CUTTER_VERSION))
    missing: List[Dict[str, Any]] = []
    seen: set[str] = set()
    for wire in wires:
        key = wire["section_key"]
        if key in present or key in seen:
            continue
        seen.add(key)
        missing.append(wire)
    return {
        "topo_sha256": record["sha256"],
        "cutter_version": CUTTER_VERSION,
        "kind": "station",
        "sector": resolved,
        "longitudinal_step": longitudinal_step,
        "sections": missing,
    }


async def _call(fn, *args):
    try:
        return await run_db(fn, *args)
    except TopoLocalError as exc:
        raise _http(exc) from None
    except db.ProcessRunningError:  # R27 F68A-01: raised inside the writing transaction
        raise HTTPException(409, detail=db.PROCESS_RUNNING_DETAIL) from None


async def _read_limited(request: Request, limit: int) -> bytes:
    """Read the body in chunks and fail with 413 before holding more than ``limit`` bytes.

    (Routers never import each other, so this is not shared with ``topo_local_upload``.)
    The code is ``register_body_too_large``: it is the 16 KiB cap of the registration, not
    the profile-batch limit (``profile_body_too_large``, ``max_profile_body_mb``).
    """
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > limit:
        raise _register_too_large(limit)
    buf = bytearray()
    async for chunk in request.stream():
        if len(buf) + len(chunk) > limit:  # check BEFORE growing the buffer
            raise _register_too_large(limit)
        buf += chunk
    return bytes(buf)


def _register_too_large(limit: int) -> HTTPException:
    return HTTPException(413, detail={"code": REGISTER_BODY_TOO_LARGE, "max_bytes": limit})


async def _read_register(request: Request) -> TopoLocalRegister:
    """Read the registration body under ``MAX_REGISTER_BODY_BYTES`` (413) and validate it (422)."""
    raw = await _read_limited(request, MAX_REGISTER_BODY_BYTES)
    try:
        # Decode first: ``model_validate_json`` on invalid UTF-8 raises ``UnicodeDecodeError``
        # (a ``ValueError``, not a ``ValidationError``) which used to surface as a 500.
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise RequestValidationError(
            [
                {
                    "type": "json_invalid",
                    "loc": ("body", exc.start),
                    "msg": "JSON decode error",
                    "input": {},
                    "ctx": {"error": "body is not valid UTF-8"},
                }
            ]
        ) from None
    try:
        return TopoLocalRegister.model_validate_json(text)
    except ValidationError as exc:  # same 422 shape FastAPI answers for a body model
        errors = [{**e, "loc": ("body", *e["loc"])} for e in exc.errors(include_url=False, include_context=False)]
        raise RequestValidationError(errors) from None


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


@router.put(
    "",
    response_model=TopoLocalRegisterResponse,
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {"application/json": {"schema": TopoLocalRegister.model_json_schema()}},
        }
    },
)
async def register_topo_local(
    request: Request,
    replace: bool = Query(False),
) -> Dict[str, bool]:
    """Register the fingerprint of the topography the browser holds.

    409 ``process_running`` while the pipeline runs on the session and the registration
    would change something; 413 ``register_body_too_large`` over ``MAX_REGISTER_BODY_BYTES``;
    422 ``json_invalid`` for a body that is not UTF-8 / JSON.
    """
    body = await _read_register(request)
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


@router.get("/stations", response_model=TopoLocalStationsResponse)
async def topo_local_stations(
    request: Request,
    sector: Optional[str] = None,
    longitudinal_step: float = 2.0,
) -> Dict[str, Any]:
    """Heatmap stations the browser still has to cut (no ``vertical_step``: it does not affect them)."""
    if not 0.5 <= longitudinal_step <= 20.0:  # same check as the legacy heatmap (also rejects NaN)
        raise HTTPException(422, "longitudinal_step must be between 0.5 and 20 metres")
    try:
        return await _call(_stations_sync, _session_id(request), sector, longitudinal_step)
    except OverflowError as exc:
        raise HTTPException(413, str(exc)) from None
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from None


@router.get("")
async def get_topo_local(request: Request) -> Dict[str, Any]:
    """The registered local topography of the session."""
    return await _call(require_topo_local, _session_id(request))


@router.delete("", response_model=TopoLocalDeleteResponse)
async def delete_topo_local(request: Request) -> Dict[str, bool]:
    """Drop the registration and everything derived from it."""
    deleted = await _call(db.delete_topo_local, _session_id(request))
    return {"deleted": deleted}
