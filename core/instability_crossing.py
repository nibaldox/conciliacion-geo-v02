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


def flag_benches(comparisons, crossings, polygons, *, elevation_tolerance_m: float,
                 bench_level_tolerance_m: float) -> tuple[BenchInstabilityFlag, ...]:
    crossings = tuple(crossings) if crossings is not None else ()
    polygons = tuple(polygons) if polygons is not None else ()
    flags = []
    for index, row in enumerate(comparisons if comparisons is not None else ()):
        geometry = _geometry(row)
        if geometry is None or not all(k in row for k in ('section', 'bench_num', 'type', 'level')):
            continue
        a, b, crest, toe = geometry
        low, high = sorted((a, b))
        zlow, zhigh = sorted((crest, toe))
        hits = []
        for crossing in crossings:
            if (crossing.section == row['section'] and low <= crossing.d_end and high >= crossing.d_start
                    and min(zhigh, crossing.z_max) - max(zlow, crossing.z_min) > elevation_tolerance_m):
                hits.append(crossing)
        ids = tuple(dict.fromkeys(hit.instability_id for hit in hits))
        overlap = sum(max(0.0, min(high, hit.d_end) - max(low, hit.d_start)) for hit in hits) if hits else None
        levels = [_number(p.declared_bench_level) for p in polygons if p.instability_id in ids and p.declared_bench_level is not None]
        level = _number(row['level'])
        if level is None:
            level = toe
        matches = all(v is not None and abs(v - level) <= bench_level_tolerance_m for v in levels) if levels else None
        flags.append(BenchInstabilityFlag(index, row['section'], row['bench_num'], row['type'], row['level'], bool(hits), ids, overlap, matches))
    return tuple(flags)


def _scalar(value):
    if value is None or isinstance(value, (str, bool)):
        return value
    if isinstance(value, numbers.Number):
        return _number(value)
    return None


def _fingerprint(sections, comparisons, files, elevation, bench_level):
    pairs = [[_scalar(getattr(f, 'sha256', None)), _number(getattr(f, 'declared_bench_level', None))] for f in files]
    pairs.sort(key=lambda pair: json.dumps(pair, separators=(',', ':')))
    section_values = []
    for s in sections:
        origin = getattr(s, 'origin', None)
        try:
            x, y = origin[0], origin[1]
        except (TypeError, IndexError, KeyError):
            x, y = None, None
        section_values.append([_scalar(getattr(s, 'name', None)), _number(x), _number(y)] +
                              [_number(getattr(s, key, None)) for key in ('azimuth', 'length', 'length_up', 'length_down')])
    row_values = []
    for row in comparisons:
        row = row if isinstance(row, dict) else {}
        bench = row.get('bench_real')
        if bench is None:
            bench = row.get('bench_design')
        geometry = [_number(getattr(bench, key, None)) for key in ('crest_distance', 'toe_distance', 'crest_elevation', 'toe_elevation')]
        row_values.append([_scalar(row.get(key)) for key in ('section', 'bench_num', 'type', 'level')] + geometry)
    payload = {'importer_version': IMPORTER_VERSION, 'files': pairs, 'sections': section_values,
               'comparisons': row_values, 'elevation_tolerance_m': _number(elevation),
               'bench_level_tolerance_m': _number(bench_level)}
    encoded = json.dumps(payload, sort_keys=True, allow_nan=False, separators=(',', ':')).encode()
    return hashlib.sha256(encoded).hexdigest()


def build_instability_crossing(sections, comparisons, files, *, elevation_tolerance_m: float | None = None,
                               bench_level_tolerance_m: float | None = None) -> InstabilityCrossingResult:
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
    flags = flag_benches(comparisons, crossings, polygons, elevation_tolerance_m=elevation, bench_level_tolerance_m=bench_level)
    sampled = {c.instability_id for c in crossings}
    unsampled = tuple(p.instability_id for p in polygons if p.instability_id not in sampled)
    warnings = []
    if len(flags) != len(comparisons):
        warnings.append('ROW_WITHOUT_BENCH_GEOMETRY')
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
        score = row.get('bench_score') if isinstance(row, dict) else None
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
