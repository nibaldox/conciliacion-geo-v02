"""Shared helpers of local topography (F3, finding W3-04).

One place derives, for a session with local topography:

* the section keys the browser cuts (:func:`configured_section_wires`);
* the plan grid the server expects, WITHOUT reading the stored blob
  (:func:`expected_plan_grid`, pure);
* the registered record (:func:`require_topo_local`);
* which sections already have a profile (:func:`section_readiness`);
* the plan surface of the stored grid when it is current
  (:func:`load_current_plan_surface`).

This is a service, not a router: ``topo_local``, ``topo_local_upload``,
``session`` and ``export`` consume it instead of importing each other's private
helpers. ``api.database`` uses the pure helpers (:func:`configured_section_wires`
and :func:`expected_plan_grid`) to prune on a section change; it imports this
module inside the function, because this module imports ``api.database`` at
load time (a top-level import in both directions would be circular).
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any, Dict, List, Mapping, Optional, Sequence

import api.database as db
from api.topo_local_contract import CUTTER_VERSION, TopoLocalError, plan_grid_key
from core.report_surface import PlanSurface, plan_grid_spec, plan_surface_from_grid, sections_bounds
from core.section_cutter import configured_section_lines, section_wire

logger = logging.getLogger(__name__)

_WIRE_ERRORS = (KeyError, TypeError, ValueError, IndexError, AttributeError)


@dataclass(frozen=True)
class SectionReadiness:
    """Profile coverage of the configured sections (duplicates count each time)."""

    wires: List[Dict[str, Any]]
    present: set[str]
    sections_total: int
    sections_ready: int
    missing: List[str]


def _wires_of(lines: Sequence[Any]) -> List[Dict[str, Any]]:
    wires: List[Dict[str, Any]] = []
    for line in lines:
        try:
            wires.append(section_wire(line))
        except _WIRE_ERRORS:
            logger.warning("Section %r cannot be described for the browser cutter; skipped", line.name)
    return wires


def configured_section_wires(sections_raw: Optional[Sequence[Mapping[str, Any]]]) -> List[Dict[str, Any]]:
    """``SectionWire`` of every configured section, in order and with duplicates.

    Built from the same ``SectionLine`` the pipeline cuts (``length = up + down``
    when both are present). A malformed section is skipped with a warning.
    """
    return _wires_of(configured_section_lines(sections_raw))


def expected_plan_grid(sha256: str, sections_raw: Optional[Sequence[Mapping[str, Any]]]) -> Optional[Dict[str, Any]]:
    """Spec (with ``grid_key``) of the plan grid the server expects now.

    Pure: nothing is read from the database, so it is cheap to call while the
    stored grid blob stays untouched. ``None`` when no section gives bounds.
    """
    spec = plan_grid_spec(sections_bounds(configured_section_lines(sections_raw)))
    if spec is None:
        return None
    return {
        "x0": spec.x0,
        "y0": spec.y0,
        "cell_m": spec.cell_m,
        "nx": spec.nx,
        "ny": spec.ny,
        "bounds": list(spec.bounds),
        "max_nodes": spec.max_nodes,
        "grid_key": plan_grid_key(sha256, spec.x0, spec.y0, spec.cell_m, spec.nx, spec.ny),
    }


def require_topo_local(session_id: str) -> Dict[str, Any]:
    """Registered local-topography record of the session, or ``topo_local_not_registered``."""
    record = db.get_topo_local(session_id)
    if record is None:
        raise TopoLocalError("topo_local_not_registered")
    return record


def section_readiness(
    session_id: str,
    record: Mapping[str, Any],
    sections_raw: Optional[Sequence[Mapping[str, Any]]],
) -> SectionReadiness:
    """Which configured sections have a stored profile of the current cutter (any ``kind``).

    ``record`` is the one the caller already holds (a single ``get_topo_local``
    read per request). The plan-grid blob is never read.
    """
    wires = configured_section_wires(sections_raw)
    keys = sorted({w["section_key"] for w in wires})
    present: set[str] = set()
    if keys:
        present = set(db.get_topo_profiles(session_id, record["sha256"], keys, cutter_version=CUTTER_VERSION))
    return SectionReadiness(
        wires=wires,
        present=present,
        sections_total=len(wires),
        sections_ready=sum(1 for w in wires if w["section_key"] in present),
        missing=[w["name"] for w in wires if w["section_key"] not in present],
    )


def load_current_plan_surface(
    session_id: str,
    sha256: str,
    sections_raw: Optional[Sequence[Mapping[str, Any]]],
) -> Optional[PlanSurface]:
    """Plan surface of the stored grid, or ``None`` if it is missing, stale or unusable.

    "Current" means the stored ``grid_key`` equals :func:`expected_plan_grid`
    for the fingerprint ``sha256`` the caller already resolved.
    """
    expected = expected_plan_grid(sha256, sections_raw)
    if expected is None:
        return None
    try:
        grid = db.get_plan_grid(session_id, sha256)
        if grid is None or grid.grid_key != expected["grid_key"]:
            return None
        return plan_surface_from_grid(grid.x0, grid.y0, grid.cell_m, grid.nx, grid.ny, grid.z)
    except Exception:
        logger.exception("Stored plan grid of session %s is unusable; reports go without relief", session_id)
        return None
