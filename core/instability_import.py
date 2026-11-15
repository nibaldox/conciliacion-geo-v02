"""Import instability DXF polygons and parse their source file names."""

from __future__ import annotations

import os
import re
import hashlib
import math
from dataclasses import dataclass

import ezdxf
import numpy as np
import shapely
from shapely import make_valid
from shapely.geometry import MultiPolygon, Polygon

from core.config import INSTABILITY

IMPORTER_VERSION = "instability-dxf.v2"

_SEPARATORS = re.compile(r"[_\-\s]+")
_PHASE = re.compile(r"F[0-9]+", re.IGNORECASE)
_BENCH = re.compile(r"B[0-9]{3,5}", re.IGNORECASE)
_PATTERN = re.compile(r"M[0-9]+", re.IGNORECASE)
_COVER_TOLERANCE_M = 1e-8


def parse_instability_filename(name: str) -> dict:
    empty = {"phase": None, "bench_level": None, "pattern_ids": ()}
    if not isinstance(name, str) or not name:
        return empty
    base = re.split(r"[\\/]", name)[-1]
    stem = os.path.splitext(base)[0]
    phase = None
    bench_level = None
    pattern_ids: list[str] = []
    for token in _SEPARATORS.split(stem):
        if not token:
            continue
        if phase is None and _PHASE.fullmatch(token):
            phase = token.upper()
        elif bench_level is None and _BENCH.fullmatch(token):
            bench_level = float(token[1:])
        elif _PATTERN.fullmatch(token):
            pattern_ids.append(token.upper())
    return {
        "phase": phase,
        "bench_level": bench_level,
        "pattern_ids": tuple(pattern_ids),
    }


@dataclass(frozen=True)
class InstabilityPolygon:
    """z_min y z_max cubren solo las cotas de la huella retenida para evaluar bancos; no describen una superficie interpolada."""

    instability_id: str
    source_file: str
    layer: str
    index: int
    vertices: tuple[tuple[float, float, float], ...]
    z_min: float
    z_max: float
    plan_area_m2: float
    declared_bench_level: float | None


@dataclass(frozen=True)
class InstabilityFile:
    source_file: str
    sha256: str
    declared_units: int
    phase: str | None
    declared_bench_level: float | None
    bench_level_source: str | None
    pattern_ids: tuple[str, ...]
    polygons: tuple[InstabilityPolygon, ...]
    skipped: tuple[dict, ...]
    warnings: tuple[str, ...]


def _polygon_parts(geometry):
    if isinstance(geometry, Polygon):
        yield geometry
    for part in getattr(geometry, "geoms", ()):
        yield from _polygon_parts(part)


def _plan_geometry(vertices: tuple[tuple[float, float, float], ...]) -> tuple[Polygon | MultiPolygon, bool]:
    geometry = Polygon([(x, y) for x, y, _ in vertices])
    repaired = not geometry.is_valid
    if repaired:
        parts = [part for part in _polygon_parts(make_valid(geometry)) if part.area >= 0.01]
        geometry = parts[0] if len(parts) == 1 else MultiPolygon(parts)
    return geometry, repaired


def plan_geometry(polygon: InstabilityPolygon) -> Polygon | MultiPolygon:
    return _plan_geometry(polygon.vertices)[0]


def _crossing_elevations(part: Polygon, xy: np.ndarray, z: np.ndarray) -> list[float]:
    starts = xy
    ends = np.roll(xy, -1, axis=0)
    direction = ends - starts
    length_sq = np.einsum("ij,ij->i", direction, direction)
    usable = length_sq > 0
    safe_length = np.where(usable, length_sq, 1.0)
    z_start = z
    z_end = np.roll(z, -1)
    values: list[float] = []
    for ring in (part.exterior, *part.interiors):
        points = np.asarray(ring.coords, dtype=float)[:, :2]
        relative = points[:, None, :] - starts[None, :, :]
        t = np.clip(np.einsum("mnk,nk->mn", relative, direction) / safe_length, 0.0, 1.0)
        closest = starts[None, :, :] + t[:, :, None] * direction[None, :, :]
        distance = np.linalg.norm(points[:, None, :] - closest, axis=2)
        on_edge = (distance <= _COVER_TOLERANCE_M) & usable[None, :]
        elevation = z_start[None, :] + t * (z_end - z_start)[None, :]
        values.extend(elevation[on_edge].tolist())
    return values


def _retained_z_range(vertices: tuple[tuple[float, float, float], ...], geometry) -> tuple[float, float]:
    xy = np.asarray([(x, y) for x, y, _ in vertices], dtype=float)
    z = np.asarray([v[2] for v in vertices], dtype=float)
    points = shapely.points(xy)
    values: list[float] = []
    for part in _polygon_parts(geometry):
        covered = shapely.distance(part, points) <= _COVER_TOLERANCE_M
        if covered.any():
            values.extend(z[covered].tolist())
        else:
            values.extend(_crossing_elevations(part, xy, z))
    if not values:
        values = z.tolist()
    return min(values), max(values)


def import_instability_dxf(filepath: str, *, source_name: str | None = None, bench_level: float | None = None, units: int | None = None) -> InstabilityFile:
    if units is not None and (not isinstance(units, int) or not 1 <= units <= 24):
        raise ValueError(f"DXF_UNITS_UNSUPPORTED: {units}")
    try:
        document = ezdxf.readfile(filepath)
        with open(filepath, "rb") as file:
            digest = hashlib.sha256(file.read()).hexdigest()
    except Exception as exc:
        raise ValueError(f"DXF_INVALID: {exc}") from exc
    source_file = re.split(r"[\\/]", source_name if source_name is not None else os.path.basename(filepath))[-1]
    metadata = parse_instability_filename(source_file)
    warnings: list[str] = []

    def warn(code: str) -> None:
        if code not in warnings:
            warnings.append(code)

    try:
        user_level = float(bench_level) if bench_level is not None else None
    except (ValueError, TypeError, OverflowError):
        user_level = None
    if user_level is not None and math.isfinite(user_level):
        level, level_source = user_level, "user"
    elif metadata["bench_level"] is not None:
        level, level_source = metadata["bench_level"], "filename"
    else:
        level, level_source = None, None
        warn("BENCH_LEVEL_UNKNOWN")
    declared_units = int(document.header.get("$INSUNITS", 0) or 0)
    effective = units if units is not None else declared_units
    if not 0 <= effective <= 24:
        effective = 0
    if effective == 0:
        factor = 1.0
        warn("UNITS_UNKNOWN")
    elif effective in (21, 22, 23, 24):
        survey_foot = 1200 / 3937
        factor = {21: survey_foot, 22: survey_foot / 12, 23: survey_foot * 3, 24: survey_foot * 5280}[effective]
    else:
        factor = float(ezdxf.units.conversion_factor(effective, 6))
    polygons: list[InstabilityPolygon] = []
    skipped: list[dict] = []
    for entity in document.modelspace():
        entity_type = entity.dxftype()
        layer = entity.dxf.layer

        def skip(reason: str) -> None:
            skipped.append({"entity_type": entity_type, "layer": layer, "reason": reason})
            warn(reason)

        if entity_type == "POLYLINE" and (entity.is_3d_polyline or entity.is_2d_polyline):
            vertices = tuple((float(p.x) * factor, float(p.y) * factor, float(p.z) * factor) for p in entity.points_in_wcs())
            closed = entity.is_closed
        elif entity_type == "LWPOLYLINE":
            vertices = tuple((float(p.x) * factor, float(p.y) * factor, float(p.z) * factor) for p in entity.vertices_in_wcs())
            closed = entity.closed
        else:
            skip("UNSUPPORTED_ENTITY")
            continue
        if not all(math.isfinite(c) for vertex in vertices for c in vertex):
            skip("NON_FINITE_COORDINATES")
            continue
        duplicate = len(vertices) > 1 and math.dist(vertices[0], vertices[-1]) <= INSTABILITY.closure_tolerance_m
        if not closed and not duplicate:
            skip("OPEN_POLYLINE")
            continue
        if duplicate:
            vertices = vertices[:-1]
        if len(vertices) < 3:
            skip("TOO_FEW_VERTICES")
            continue
        geometry, repaired = _plan_geometry(vertices)
        if geometry.is_empty or geometry.area < 0.01:
            skip("INVALID_PLAN_POLYGON")
            continue
        if repaired:
            warn("PLAN_POLYGON_REPAIRED")
        index = len(polygons) + 1
        z_min, z_max = _retained_z_range(vertices, geometry)
        polygons.append(InstabilityPolygon(
            instability_id=f"{os.path.splitext(source_file)[0]}#{index}",
            source_file=source_file, layer=layer, index=index, vertices=vertices,
            z_min=z_min, z_max=z_max,
            plan_area_m2=float(geometry.area), declared_bench_level=level,
        ))
    if not polygons:
        warn("NO_POLYGONS")
    return InstabilityFile(source_file, digest, declared_units, metadata["phase"], level,
                           level_source, metadata["pattern_ids"], tuple(polygons),
                           tuple(skipped), tuple(warnings))
