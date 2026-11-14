"""Intersect section traces with instability polygons in plan."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Iterable

import numpy as np
from shapely.geometry import LineString

from core.instability_import import InstabilityPolygon, plan_geometry
from core.section_cutter import SectionLine, azimuth_to_direction


@dataclass(frozen=True)
class SectionCrossing:
    section: str
    instability_id: str
    d_start: float
    d_end: float
    length_m: float
    z_min: float
    z_max: float


def _section_segment(section):
    try:
        origin = np.asarray(getattr(section, "origin", None), dtype=np.float64)
        if origin.ndim != 1 or origin.size < 2 or not np.all(np.isfinite(origin[:2])):
            return None
        origin = origin[:2]
        azimuth = float(getattr(section, "azimuth", None))
        length = float(getattr(section, "length", None))
        up = getattr(section, "length_up", None)
        down = getattr(section, "length_down", None)
        if not np.isfinite(azimuth) or not np.isfinite(length):
            return None
        if up is not None and down is not None:
            lower, upper = -float(down), float(up)
        else:
            lower, upper = -length / 2, length / 2
        if not np.isfinite(lower) or not np.isfinite(upper) or upper <= lower:
            return None
        direction = azimuth_to_direction(azimuth)
        endpoints = (origin + lower * direction, origin + upper * direction)
        if not np.all(np.isfinite(endpoints)):
            return None
        return origin, direction, LineString(endpoints)
    except (TypeError, ValueError, OverflowError):
        return None


def _line_parts(geometry):
    if geometry.geom_type == "LineString":
        yield geometry
    elif geometry.geom_type in ("MultiLineString", "GeometryCollection"):
        for part in geometry.geoms:
            yield from _line_parts(part)


def cross_sections_with_instabilities(
    sections: Iterable[SectionLine] | None,
    polygons: Iterable[InstabilityPolygon] | None,
) -> tuple[SectionCrossing, ...]:
    if sections is None or polygons is None:
        return ()
    polygons = tuple(polygons)
    crossings = []
    for section in sections:
        segment_data = _section_segment(section)
        if segment_data is None:
            continue
        origin, direction, segment = segment_data
        for polygon in polygons:
            geometry = plan_geometry(polygon)
            if geometry.is_empty:
                continue
            pieces = []
            for part in _line_parts(segment.intersection(geometry)):
                if part.is_empty:
                    continue
                endpoints = (np.asarray(part.coords[0]), np.asarray(part.coords[-1]))
                start, end = sorted(float(np.dot(point[:2] - origin, direction)) for point in endpoints)
                length = end - start
                if length >= 1e-6:
                    pieces.append(SectionCrossing(getattr(section, "name", None), polygon.instability_id,
                                                  start, end, length, polygon.z_min, polygon.z_max))
            crossings.extend(sorted(pieces, key=lambda crossing: crossing.d_start))
    return tuple(crossings)
