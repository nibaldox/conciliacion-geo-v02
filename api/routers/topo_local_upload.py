"""Upload of local profiles and plan grid (F3.4, contracts C3, C6, C8, C13).

* ``PUT /topo/local/profiles``: ``TPF1`` batch of raw stage-A nodes. Keys are
  authorised against an explicit set, never against the pending ones (that
  would break idempotent retries): EVERY configured section for
  ``kind='section'``, and the keys ``heatmap_station_wires`` rebuilds from the
  batch header (``sector``, ``longitudinal_step``) for ``kind='station'`` -the
  same function that serves ``GET /topo/local/stations``-. A key outside that
  set is rejected on its own (``unknown_section_key``) and the rest of the
  batch is stored. ``save_topo_profiles`` never downgrades a ``section``.
* ``PUT /topo/local/plan-grid``: ``TPG1`` grid. Its ``grid_key`` must be the one
  ``/topo/local/status`` computes now (the server is the only source of truth).

The body is read as a stream against ``DEFAULTS.max_profile_body_mb``, read on
EVERY request: ``api.main`` exempts ``/api/v1/topo/local/`` from its global
``body_size_middleware`` (it freezes ``max_upload_mb`` at import time and
answers 413 with a text ``detail``).
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
from fastapi import APIRouter, HTTPException, Request

import api.database as db
from api._async_db import run_db
from api.topo_local_contract import (
    CUTTER_VERSION,
    PlanGrid,
    TopoLocalError,
    TpfItem,
    check_batch_identity,
    parse_tpf1,
    parse_tpg1,
    plan_grid_key,
)
from api.topo_local_service import (
    configured_section_wires,
    expected_plan_grid,
    heatmap_station_wires,
    require_topo_local,
)
from core.config import DEFAULTS

router = APIRouter(prefix="/topo/local", tags=["topo-local"])
logger = logging.getLogger(__name__)

_UNKNOWN_KEY = "unknown_section_key"

#: Slack (metres) of a node distance around the window ``[lower, upper]`` of its section
#: (R27 F68B-02). Stage A clips every segment to the window and rounds distances to
#: 1e-3 m (``CUTTER_VERSION`` ``round3``); the endpoint weld is 1e-3 m
#: (``ENDPOINT_TOLERANCE_M``) and the engine works in float32/float64, so a real profile
#: stays within a few millimetres of the window: 1 cm covers them and still rejects forged nodes.
NODE_WINDOW_TOL_M = 0.01


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _http(exc: TopoLocalError) -> HTTPException:
    return HTTPException(status_code=exc.status_code, detail=exc.detail)


def _limit_bytes() -> int:
    """Body limit of this request (``max_profile_body_mb`` is read every time)."""
    return int(DEFAULTS.max_profile_body_mb * 1024 * 1024)


async def _read_body(request: Request, limit: int) -> bytes:
    """Read the body in chunks and fail with 413 before holding more than ``limit``."""
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > limit:
        raise TopoLocalError("profile_body_too_large", max_bytes=limit)
    buf = bytearray()
    async for chunk in request.stream():
        if len(buf) + len(chunk) > limit:  # check BEFORE growing the buffer
            raise TopoLocalError("profile_body_too_large", max_bytes=limit)
        buf += chunk
    return bytes(buf)


def _authorised(batch, sections: List[Dict[str, Any]]) -> Dict[str, Tuple[str, float, float]]:
    """``section_key`` -> ``(name, lower, upper)`` of every key the batch may carry."""
    auth: Dict[str, Tuple[str, float, float]] = {}
    for wire in configured_section_wires(sections):  # configured names win on a collision
        auth.setdefault(wire["section_key"], (wire["name"], wire["lower"], wire["upper"]))
    if batch.kind != "station":
        return auth
    step = batch.longitudinal_step
    if step is None or not 0.5 <= step <= 20.0:  # same range as GET /topo/local/stations
        raise TopoLocalError("profile_batch_invalid", reason="longitudinal_step must be between 0.5 and 20 metres")
    try:
        wires = heatmap_station_wires(sections, batch.sector or "", step)
    except (ValueError, OverflowError) as exc:
        raise TopoLocalError("profile_batch_invalid", reason=str(exc)) from None
    # Only the stations of the header: a configured section of another sector is not one of them.
    stations: Dict[str, Tuple[str, float, float]] = {}
    for wire in wires:
        key = wire["section_key"]
        name = auth[key][0] if key in auth else wire["name"]
        stations.setdefault(key, (name, wire["lower"], wire["upper"]))
    return stations


def _check_window(
    item: TpfItem, lower: float, upper: float, extremes: Optional[Tuple[float, float]] = None
) -> None:
    """Reject (422) an ``ok`` item whose nodes leave the window of its section (R27 F68B-02).

    ``extremes`` is the ``(min, max)`` of ``item.distances`` when already computed.
    """
    if item.status != "ok":
        return
    if extremes is None:
        extremes = _distance_extremes(item)
    if extremes is not None and (extremes[0] < lower - NODE_WINDOW_TOL_M or extremes[1] > upper + NODE_WINDOW_TOL_M):
        raise TopoLocalError(
            "profile_batch_invalid",
            reason=f"nodes of {item.section_key} fall outside the section window [{lower}, {upper}]",
            section_key=item.section_key,
        )


def _distance_extremes(item: TpfItem) -> Optional[Tuple[float, float]]:
    """``(min, max)`` of the distances of an ``ok`` item (``None`` without nodes)."""
    if item.status != "ok":
        return None
    d = np.asarray(item.distances, dtype=float)
    return (float(d.min()), float(d.max())) if d.size else None


def _store_profiles_sync(session_id: str, batch) -> Dict[str, Any]:
    record = require_topo_local(session_id)
    check_batch_identity(batch, topo_sha256=record["sha256"], cutter_version=CUTTER_VERSION)
    rejected: List[Dict[str, str]] = []
    # R28 F68AC-05: everything that does not need the transaction is computed BEFORE it opens.
    extremes = {id(item): _distance_extremes(item) for item in batch.items}

    def evaluate(sections: List[Dict[str, Any]]):
        auth = _authorised(batch, sections)
        accepted: List[TpfItem] = []
        refused: List[Dict[str, str]] = []
        for item in batch.items:
            entry = auth.get(item.section_key)
            if entry is None:
                refused.append({"section_key": item.section_key, "reason": _UNKNOWN_KEY})
                continue
            _check_window(item, entry[1], entry[2], extremes[id(item)])
            accepted.append(item)
        return accepted, {key: value[0] for key, value in auth.items()}, refused

    # The keys / station wires depend only on the configured sections: resolve them on a
    # snapshot now and reuse the result inside the transaction when the sections read there
    # are identical (otherwise it is recomputed there, so authorisation and write still see
    # the same sections, R27 F68A-02).
    snapshot = db.get_sections(session_id)
    try:
        precomputed: Any = evaluate(snapshot)
    except TopoLocalError as exc:
        precomputed = exc

    def authorize(sections: List[Dict[str, Any]]) -> Tuple[List[TpfItem], Dict[str, str]]:
        # Runs inside the writing BEGIN IMMEDIATE with the sections read there (R27 F68A-02).
        outcome = precomputed if sections == snapshot else evaluate(sections)
        if isinstance(outcome, TopoLocalError):
            raise outcome
        accepted, names, refused = outcome
        rejected[:] = refused
        return accepted, names

    stored = db.save_topo_profiles(
        session_id, record["sha256"], batch.kind, list(batch.items), CUTTER_VERSION,
        expected_sha256=record["sha256"], authorize=authorize,
    )
    return {"stored": stored, "rejected": list(rejected)}


def _require_registered_sync(session_id: str) -> None:
    """404 ``topo_local_not_registered`` BEFORE the body is read or parsed (R27 F68B-01)."""
    require_topo_local(session_id)


def _store_plan_grid_sync(session_id: str, grid: PlanGrid) -> Dict[str, bool]:
    require_topo_local(session_id)
    sha256 = grid.topo_sha256

    def authorize(sections: List[Dict[str, Any]]) -> None:
        # Same derivation as GET /topo/local/status (shared service, no stored blob read),
        # evaluated inside the writing transaction with the sections read there (R27 F68A-02).
        spec = expected_plan_grid(sha256, sections)
        if spec is None:
            raise TopoLocalError("plan_grid_spec_mismatch", reason="the session has no sections")
        if grid.grid_key != spec["grid_key"] or (grid.nx, grid.ny) != (spec["nx"], spec["ny"]):
            raise TopoLocalError("plan_grid_spec_mismatch", expected=spec["grid_key"])
        # The key hashes the geometry: the header must reproduce it, not just quote it.
        if plan_grid_key(sha256, grid.x0, grid.y0, grid.cell_m, grid.nx, grid.ny) != spec["grid_key"]:
            raise TopoLocalError("plan_grid_spec_mismatch", expected=spec["grid_key"])
        # Persist the server's own values (the client's may differ below the key's 1e-6 resolution).
        grid.x0, grid.y0, grid.cell_m = spec["x0"], spec["y0"], spec["cell_m"]

    db.save_plan_grid(session_id, grid, expected_sha256=sha256, authorize=authorize)
    return {"stored": True}


# ---------------------------------------------------------------------------
# Routes
# ---------------------------------------------------------------------------


@router.put("/profiles")
async def put_topo_profiles(request: Request) -> Dict[str, Any]:
    """Store a ``TPF1`` batch of section or station nodes (idempotent, partial rejection)."""
    limit = _limit_bytes()
    try:
        await run_db(_require_registered_sync, request.state.session_id)
        body = await _read_body(request, limit)
        batch = parse_tpf1(body, max_body_bytes=limit)
        return await run_db(_store_profiles_sync, request.state.session_id, batch)
    except TopoLocalError as exc:
        raise _http(exc) from None


@router.put("/plan-grid")
async def put_topo_plan_grid(request: Request) -> Dict[str, bool]:
    """Store the ``TPG1`` plan grid whose ``grid_key`` matches the current spec."""
    limit = _limit_bytes()
    try:
        await run_db(_require_registered_sync, request.state.session_id)
        body = await _read_body(request, limit)
        grid = parse_tpg1(body, max_body_bytes=limit)
        return await run_db(_store_plan_grid_sync, request.state.session_id, grid)
    except TopoLocalError as exc:
        raise _http(exc) from None
