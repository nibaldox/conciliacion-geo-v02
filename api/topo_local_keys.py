"""Pure derivations of a local-topography session: section keys and expected plan grid.

Both functions depend only on the configured sections (and the fingerprint for
the grid key). Nothing here touches the database or a router, so
``api.database`` imports this module at load time to prune on a section change,
and ``api.topo_local_service`` re-exports the same objects for its consumers.
The stored plan-grid blob is never read.
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Mapping, Optional, Sequence

from api.topo_local_contract import plan_grid_key
from core.report_surface import plan_grid_spec, sections_bounds
from core.section_cutter import configured_section_lines, section_wire

logger = logging.getLogger(__name__)

_WIRE_ERRORS = (KeyError, TypeError, ValueError, IndexError, AttributeError)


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
