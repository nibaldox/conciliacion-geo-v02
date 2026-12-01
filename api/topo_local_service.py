"""Shared helpers of local topography (F3, finding W3-04).

One place derives, for a session with local topography:

* the section keys the browser cuts (:func:`configured_section_wires`);
* the plan grid the server expects, WITHOUT reading the stored blob
  (:func:`expected_plan_grid`, pure);
* the stations of the heatmap the browser cuts (:func:`heatmap_station_wires`,
  built by the same ``iter_heatmap_stations`` the legacy heatmap uses);
* the registered record (:func:`require_topo_local`);
* which sections already have a profile (:func:`section_readiness`);
* the plan surface of the stored grid when it is current
  (:func:`load_current_plan_surface`).

This is a service, not a router: ``topo_local``, ``topo_local_upload``,
``session`` and ``export`` consume it instead of importing each other's private
helpers. The two pure helpers (:func:`configured_section_wires` and
:func:`expected_plan_grid`) live in :mod:`api.topo_local_keys`, which
``api.database`` imports at load time; this module re-exports them. The
dependency is one way: this module imports ``api.database``, never the reverse.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any, Dict, List, Mapping, Optional, Sequence

import api.database as db
from api.topo_local_contract import CUTTER_VERSION, TopoLocalError
from api.topo_local_keys import configured_section_wires, expected_plan_grid  # re-exported for consumers
from core.report_surface import PlanSurface, plan_surface_from_grid
from core.section_cutter import section_wire

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class SectionReadiness:
    """Profile coverage of the configured sections (duplicates count each time)."""

    wires: List[Dict[str, Any]]
    present: set[str]
    sections_total: int
    sections_ready: int
    missing: List[str]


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


def resolve_heatmap_sector(sections_raw: Optional[Sequence[Mapping[str, Any]]], sector: Optional[str]) -> str:
    """Sector of the heatmap with the rule of ``_horizontal_deviation_cached_args``.

    ``None`` is accepted only when the session has a single sector. Raises
    ``ValueError`` starting with ``sector_required`` or ``insufficient_sections``.
    """
    sections = list(sections_raw or ())
    if not sections:
        raise ValueError("insufficient_sections: configure at least two sections in one sector before requesting the 3D comparison")
    sector_names = list(dict.fromkeys(str(row.get("sector") or "") for row in sections))
    if sector is None:
        if len(sector_names) != 1:
            raise ValueError("sector_required: select a sector to build the 3D comparison")
        sector = sector_names[0]
    sector = str(sector).strip()
    if sum(1 for row in sections if str(row.get("sector") or "") == sector) < 2:
        raise ValueError(f"insufficient_sections: sector '{sector}' needs at least two configured sections for the 3D comparison")
    return sector


def heatmap_station_wires(
    sections_raw: Optional[Sequence[Mapping[str, Any]]],
    sector: str,
    longitudinal_step: float,
) -> List[Dict[str, Any]]:
    """``SectionWire`` of every heatmap cut of ``sector``, in order and with duplicates.

    The only place that turns ``iter_heatmap_stations`` into wires: it serves
    ``GET /topo/local/stations`` and validates the keys of ``station`` batches,
    so both agree without server state. Fractions 0 and 1 of a pair have the
    ``section_key`` of the configured section. Raises ``ValueError``
    (``insufficient_sections``, ``no_compatible_section_pairs``, malformed
    section) and ``OverflowError`` (more than ``heatmap_max_cuts`` cuts).
    """
    # Lazy: ``api.routers.meshes`` pulls trimesh/scipy and imports ``api.database``.
    from api.routers import meshes

    wires: List[Dict[str, Any]] = []
    compatible = False
    pairs = meshes.iter_heatmap_stations(
        list(sections_raw or ()), sector, longitudinal_step, max_cuts=meshes.HORIZONTAL_DEVIATION.heatmap_max_cuts
    )
    for pair in pairs:
        compatible = compatible or pair.compatible
        wires.extend(section_wire(pair.station_line(fraction)) for fraction in pair.fractions)
    if not compatible:
        raise ValueError("no_compatible_section_pairs: no same-sector section pair has coherent spacing and direction")
    return wires
