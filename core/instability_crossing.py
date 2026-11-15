"""Intersect instability polygons with sections and bench faces."""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
import math
import numbers
from typing import Iterable

from core.config import INSTABILITY
from core.instability_import import IMPORTER_VERSION

import numpy as np
from shapely.geometry import LineString

from core.instability_import import InstabilityPolygon, plan_geometry
from core.section_cutter import SectionLine, azimuth_to_direction

CROSSING_VERSION = 'instability-crossing.v2'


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
    planned = {}
    crossings = []
    for section in sections:
        segment_data = _section_segment(section)
        if segment_data is None:
            continue
        origin, direction, segment = segment_data
        for index, polygon in enumerate(polygons):
            if index not in planned:
                planned[index] = plan_geometry(polygon)
            geometry = planned[index]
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


@dataclass(frozen=True)
class BenchInstabilityFlag:
    row_index: int
    section: str
    bench_num: int
    row_type: str
    level: str
    affected: bool
    instability_ids: tuple[str, ...]
    overlap_m: float | None
    declared_level_matches: bool | None


@dataclass(frozen=True)
class InstabilityCrossingResult:
    status: str
    crossings: tuple[SectionCrossing, ...]
    bench_flags: tuple[BenchInstabilityFlag, ...]
    unsampled_instability_ids: tuple[str, ...]
    warnings: tuple[str, ...]
    fingerprint: str


def _number(value):
    try:
        n = float(value)
        return n if math.isfinite(n) else None
    except (TypeError, ValueError, OverflowError):
        return None


def _geometry(row):
    if not isinstance(row, dict):
        return None
    bench = row.get('bench_real')
    if bench is None:
        bench = row.get('bench_design')
    if bench is None:
        return None
    values = tuple(_number(getattr(bench, name, None)) for name in
                   ('crest_distance', 'toe_distance', 'crest_elevation', 'toe_elevation'))
    return values if all(value is not None for value in values) else None


def _is_flat(z_min: float, z_max: float, elevation_tolerance_m: float) -> bool:
    return z_max - z_min <= elevation_tolerance_m


def _union_length(intervals) -> float:
    total = 0.0
    reach = None
    for start, end in sorted(intervals):
        if reach is None or start > reach:
            total += end - start
            reach = end
        elif end > reach:
            total += end - reach
            reach = end
    return total


def _evaluate_benches(comparisons, crossings, polygons, *, elevation_tolerance_m: float,
                      bench_level_tolerance_m: float):
    flags = []
    missing = 0
    flat_omitted = 0
    for index, row in enumerate(comparisons if comparisons is not None else ()):
        geometry = _geometry(row)
        if geometry is None or not all(k in row for k in ('section', 'bench_num', 'type', 'level')):
            missing += 1
            continue
        a, b, crest, toe = geometry
        low, high = sorted((a, b))
        zlow, zhigh = sorted((crest, toe))
        valid = []
        flat_contact = False
        for crossing in crossings:
            if not (crossing.section == row['section'] and low <= crossing.d_end and high >= crossing.d_start):
                continue
            if _is_flat(crossing.z_min, crossing.z_max, elevation_tolerance_m):
                flat_contact = flat_contact or (zlow <= crossing.z_max and zhigh >= crossing.z_min)
            elif min(zhigh, crossing.z_max) - max(zlow, crossing.z_min) > elevation_tolerance_m:
                valid.append(crossing)
        if not valid and flat_contact:
            flat_omitted += 1
            continue
        ids = tuple(dict.fromkeys(hit.instability_id for hit in valid))
        overlap = _union_length((max(low, hit.d_start), min(high, hit.d_end)) for hit in valid) if valid else None
        levels = [_number(p.declared_bench_level) for p in polygons if p.instability_id in ids and p.declared_bench_level is not None]
        level = _number(row['level'])
        if level is None:
            level = toe
        matches = all(v is not None and abs(v - level) <= bench_level_tolerance_m for v in levels) if levels else None
        flags.append(BenchInstabilityFlag(index, row['section'], row['bench_num'], row['type'], row['level'],
                                          bool(valid), ids, overlap, matches))
    return tuple(flags), missing, flat_omitted


def flag_benches(comparisons, crossings, polygons, *, elevation_tolerance_m: float,
                 bench_level_tolerance_m: float) -> tuple[BenchInstabilityFlag, ...]:
    crossings = tuple(crossings) if crossings is not None else ()
    polygons = tuple(polygons) if polygons is not None else ()
    return _evaluate_benches(comparisons, crossings, polygons, elevation_tolerance_m=elevation_tolerance_m,
                             bench_level_tolerance_m=bench_level_tolerance_m)[0]


def _canonical(value):
    if value is None or isinstance(value, str):
        return value
    if isinstance(value, (bool, np.bool_)):
        return bool(value)
    if isinstance(value, numbers.Integral):
        return int(value)
    if isinstance(value, numbers.Real):
        number = float(value)
        return number if math.isfinite(number) else {'nonfinite': repr(number)}
    if isinstance(value, dict):
        return {str(key): _canonical(item) for key, item in value.items()}
    if isinstance(value, np.ndarray):
        return _canonical(value.tolist())
    if isinstance(value, (list, tuple)):
        return [_canonical(item) for item in value]
    return str(value)


def _encode(payload) -> str:
    return json.dumps(_canonical(payload), sort_keys=True, separators=(',', ':'), allow_nan=False)


def _extents(vertices):
    xs = [x for x in (_number(v[0]) for v in vertices) if x is not None]
    ys = [y for y in (_number(v[1]) for v in vertices) if y is not None]
    return [min(xs), min(ys), max(xs), max(ys)] if xs and ys else None


def _polygon_identity(polygon) -> dict:
    vertices = tuple(getattr(polygon, 'vertices', None) or ())
    return {'instability_id': getattr(polygon, 'instability_id', None),
            'vertices': [list(vertex) for vertex in vertices],
            'z_min': getattr(polygon, 'z_min', None), 'z_max': getattr(polygon, 'z_max', None),
            'extents': _extents(vertices), 'plan_area_m2': getattr(polygon, 'plan_area_m2', None),
            'declared_bench_level': getattr(polygon, 'declared_bench_level', None)}


def _file_identity(file) -> dict:
    return {'source_file': getattr(file, 'source_file', None), 'sha256': getattr(file, 'sha256', None),
            'importer_version': IMPORTER_VERSION, 'declared_units': getattr(file, 'declared_units', None),
            'phase': getattr(file, 'phase', None), 'pattern_ids': list(getattr(file, 'pattern_ids', None) or ()),
            'declared_bench_level': getattr(file, 'declared_bench_level', None),
            'bench_level_source': getattr(file, 'bench_level_source', None),
            'polygons': [_polygon_identity(p) for p in (getattr(file, 'polygons', None) or ())]}


def _fingerprint(sections, comparisons, files, elevation, bench_level):
    file_items = sorted(_encode(_file_identity(f)) for f in files)
    section_values = []
    for s in sections:
        origin = getattr(s, 'origin', None)
        try:
            x, y = origin[0], origin[1]
        except (TypeError, IndexError, KeyError):
            x, y = None, None
        section_values.append([getattr(s, 'name', None), x, y] +
                              [getattr(s, key, None) for key in ('azimuth', 'length', 'length_up', 'length_down')])
    row_values = []
    for row in comparisons:
        row = row if isinstance(row, dict) else {}
        bench = row.get('bench_real')
        if bench is None:
            bench = row.get('bench_design')
        geometry = [getattr(bench, key, None) for key in ('crest_distance', 'toe_distance', 'crest_elevation', 'toe_elevation')]
        row_values.append([row.get(key) for key in ('section', 'bench_num', 'type', 'level')] + geometry)
    payload = {'crossing_version': CROSSING_VERSION, 'files': file_items, 'sections': section_values,
               'rows': row_values, 'elevation_tolerance_m': elevation, 'bench_level_tolerance_m': bench_level}
    return hashlib.sha256(_encode(payload).encode()).hexdigest()


def build_instability_crossing(sections, comparisons, files, *, elevation_tolerance_m: float | None = None,
                               bench_level_tolerance_m: float | None = None) -> InstabilityCrossingResult:
    """Cruza polígonos de inestabilidad con secciones y bancos.

    Limitación: las huellas planas (rango Z <= tolerancia de cota) no tienen espesor vertical. Se
    evalúan solo como aviso (UNEVALUABLE_FLAT_FOOTPRINT / FLAT_INSTABILITY_GEOMETRY), nunca como
    banco no afectado. Son datos nuevos, no operativos de los DXF 3D actuales, y no son un factor
    de seguridad.
    """
    elevation = INSTABILITY.elevation_tolerance_m if elevation_tolerance_m is None else elevation_tolerance_m
    bench_level = INSTABILITY.bench_level_tolerance_m if bench_level_tolerance_m is None else bench_level_tolerance_m
    sections = tuple(sections) if sections is not None else ()
    comparisons = tuple(comparisons) if comparisons is not None else ()
    files = tuple(files) if files is not None else ()
    fingerprint = _fingerprint(sections, comparisons, files, elevation, bench_level)
    polygons = tuple(p for f in files for p in (getattr(f, 'polygons', None) or ()))
    if not polygons:
        return InstabilityCrossingResult('NOT_AVAILABLE', (), (), (), (), fingerprint)
    crossings = cross_sections_with_instabilities(sections, polygons)
    flags, missing, flat_omitted = _evaluate_benches(comparisons, crossings, polygons,
                                                     elevation_tolerance_m=elevation, bench_level_tolerance_m=bench_level)
    sampled = {c.instability_id for c in crossings}
    unsampled = tuple(p.instability_id for p in polygons if p.instability_id not in sampled)
    warnings = []
    if missing:
        warnings.append('ROW_WITHOUT_BENCH_GEOMETRY')
    if any(_is_flat(p.z_min, p.z_max, elevation) for p in polygons):
        warnings.append('FLAT_INSTABILITY_GEOMETRY')
    if flat_omitted:
        warnings.append('UNEVALUABLE_FLAT_FOOTPRINT')
    if unsampled:
        warnings.append('INSTABILITY_NOT_SAMPLED')
    if any(f.declared_level_matches is False for f in flags):
        warnings.append('DECLARED_BENCH_LEVEL_MISMATCH')
    return InstabilityCrossingResult('AVAILABLE', crossings, flags, unsampled, tuple(warnings), fingerprint)


def summarize_instability_crossing(result, comparisons, files) -> dict:
    keys = ('n_files', 'n_instabilities', 'plan_area_m2_total', 'n_sections_crossed', 'n_benches_affected',
            'n_benches_evaluated', 'n_unsampled', 'mean_bench_score_affected', 'mean_bench_score_unaffected')
    if result is None or result.status != 'AVAILABLE':
        return {'status': 'NOT_AVAILABLE', **dict.fromkeys(keys)}
    files = tuple(files) if files is not None else ()
    comparisons = tuple(comparisons) if comparisons is not None else ()
    polygons = [p for f in files for p in (f.polygons or ())]
    scores = {True: [], False: []}
    for flag in result.bench_flags:
        if not 0 <= flag.row_index < len(comparisons):
            continue
        row = comparisons[flag.row_index]
        if not isinstance(row, dict) or row.get('type') != 'MATCH':
            continue
        score = row.get('bench_score')
        if isinstance(score, numbers.Real) and not isinstance(score, (bool, np.bool_)):
            score = _number(score)
            if score is not None:
                scores[flag.affected].append(score)
    def mean(values):
        return sum(values) / len(values) if values else None
    return {'status': 'AVAILABLE', 'n_files': len(files), 'n_instabilities': len(polygons),
            'plan_area_m2_total': sum(p.plan_area_m2 for p in polygons),
            'n_sections_crossed': len({c.section for c in result.crossings}),
            'n_benches_affected': sum(f.affected for f in result.bench_flags),
            'n_benches_evaluated': len(result.bench_flags), 'n_unsampled': len(result.unsampled_instability_ids),
            'mean_bench_score_affected': mean(scores[True]), 'mean_bench_score_unaffected': mean(scores[False])}
