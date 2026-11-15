from __future__ import annotations

import json
import math
import numbers
from collections import Counter
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

import numpy as np

_BENCH_FIELDS = ("bench_num", "bench_num_topo")
_GEOMETRY_FIELDS = ("crest_distance", "toe_distance", "crest_elevation", "toe_elevation")
_KEY_FIELDS = ("section", "type", "bench_num", "bench_num_topo", "level")


@dataclass(frozen=True)
class BenchGeometry:
    crest_distance: float
    toe_distance: float
    crest_elevation: float
    toe_elevation: float


def _is_bool(value: object) -> bool:
    return isinstance(value, (bool, np.bool_))


def _integer(value: object) -> int | None:
    if _is_bool(value) or not isinstance(value, numbers.Integral):
        return None
    return int(value)


def _real(value: object) -> int | float | None:
    if _is_bool(value) or not isinstance(value, numbers.Real):
        return None
    if isinstance(value, numbers.Integral):
        return int(value)
    number = float(value)
    return number if math.isfinite(number) else None


def _identity_value(name: str, value: object) -> object:
    if value is None:
        return None
    if name in _BENCH_FIELDS:
        number = _integer(value)
    elif isinstance(value, str):
        return value
    else:
        number = _real(value) if name == "level" else None
    if number is None:
        raise ValueError(f"comparison identity field {name} has an invalid value")
    return number


def comparison_row_key(row: dict[str, Any]) -> str:
    if not isinstance(row, Mapping):
        raise TypeError("comparison row must be a mapping")
    identity = [_identity_value(name, row.get(name)) for name in _KEY_FIELDS]
    return json.dumps(identity, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _identity_or_none(row: dict[str, Any]) -> str | None:
    try:
        return comparison_row_key(row)
    except ValueError:
        return None


def _bench_geometry(bench: Mapping[str, Any]) -> BenchGeometry | None:
    crest_distance = _real(bench.get("crest_distance"))
    toe_distance = _real(bench.get("toe_distance"))
    crest_elevation = _real(bench.get("crest_elevation"))
    toe_elevation = _real(bench.get("toe_elevation"))
    if crest_distance is None or toe_distance is None or crest_elevation is None or toe_elevation is None:
        return None
    return BenchGeometry(crest_distance, toe_distance, crest_elevation, toe_elevation)


def _index_extraction(section: str, payload: object) -> dict[int, BenchGeometry | None] | None:
    if not isinstance(payload, Mapping) or payload.get("section_name") != section:
        return None
    benches = payload.get("benches")
    if not isinstance(benches, (list, tuple)):
        return None
    seen: dict[int, list[BenchGeometry | None]] = {}
    for bench in benches:
        if not isinstance(bench, Mapping):
            return None
        number = _integer(bench.get("bench_number"))
        if number is None:
            return None
        seen.setdefault(number, []).append(_bench_geometry(bench))
    return {number: geometries[0] if len(geometries) == 1 else None for number, geometries in seen.items()}


class _Extractions:
    def __init__(self, extractions: Mapping[str, Any]) -> None:
        self._extractions = extractions
        self._indexes: dict[str, dict[int, BenchGeometry | None] | None] = {}

    def bench(self, section: object, bench_number: object) -> BenchGeometry | None:
        number = _integer(bench_number)
        if not isinstance(section, str) or number is None:
            return None
        if section not in self._indexes:
            self._indexes[section] = _index_extraction(section, self._extractions.get(section))
        index = self._indexes[section]
        return None if index is None else index.get(number)


def _mapping(value: Mapping[str, Any] | None) -> Mapping[str, Any]:
    if value is None:
        return {}
    if not isinstance(value, Mapping):
        raise TypeError("extractions must be a mapping by section name")
    return value


def _resolve(row: dict[str, Any], design: _Extractions,
             topo: _Extractions) -> tuple[BenchGeometry | None, BenchGeometry | None]:
    row_type = row.get("type")
    section = row.get("section")
    if row_type == "MATCH":
        bench_design = design.bench(section, row.get("bench_num"))
        bench_real = topo.bench(section, row.get("bench_num_topo"))
        if bench_design is None or bench_real is None:
            return None, None
        return bench_design, bench_real
    if row_type == "MISSING" and row.get("bench_num_topo") is None:
        return design.bench(section, row.get("bench_num")), None
    if row_type == "EXTRA":
        return None, topo.bench(section, row.get("bench_num_topo"))
    return None, None


def attach_bench_geometry(rows: list[dict[str, Any]] | None, design_extractions: dict[str, Any] | None,
                          topo_extractions: dict[str, Any] | None) -> list[dict[str, Any]]:
    sources = [] if rows is None else list(rows)
    design = _Extractions(_mapping(design_extractions))
    topo = _Extractions(_mapping(topo_extractions))
    keys = [_identity_or_none(row) for row in sources]
    counts = Counter(key for key in keys if key is not None)
    output: list[dict[str, Any]] = []
    for row, key in zip(sources, keys):
        if key is None or counts[key] > 1:
            bench_design, bench_real = None, None
        else:
            bench_design, bench_real = _resolve(row, design, topo)
        output.append({**row, "bench_design": bench_design, "bench_real": bench_real})
    return output
