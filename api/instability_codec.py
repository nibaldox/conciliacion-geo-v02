"""Codec puro de inestabilidades DXF: JSON estricto de InstabilityFile y DTO de overlay.

Sin DB, Streamlit ni FastAPI. ``decode_instability_file`` valida forma y tipos sin importar DXF
ni calcular geometría. ``build_file_overlay`` es el único punto que triangula; debe llamarse
desde el worker de POST, nunca desde GET.
"""

from __future__ import annotations

import math
import os
import re
import uuid
from collections.abc import Iterator, Mapping
from typing import Any

import numpy as np
import shapely

from core.instability_import import (
    IMPORTER_VERSION,
    InstabilityFile,
    InstabilityPolygon,
    plan_geometry,
)

FILE_SCHEMA_VERSION = "instability-file.v1"
INSTABILITY_FILE_INVALID = "INSTABILITY_FILE_INVALID"

_ENVELOPE_KEYS = ("schema_version", "importer_version", "file")
_FILE_KEYS = (
    "source_file", "sha256", "declared_units", "phase", "declared_bench_level",
    "bench_level_source", "pattern_ids", "polygons", "skipped", "warnings",
)
_POLYGON_KEYS = (
    "instability_id", "source_file", "layer", "index", "vertices", "z_min", "z_max",
    "plan_area_m2", "declared_bench_level",
)
_SKIPPED_KEYS = ("entity_type", "layer", "reason")
_SHA256 = re.compile(r"[0-9a-f]{64}")
_SEPARATORS = re.compile(r"[\\/]")


def _invalid(detail: str) -> ValueError:
    return ValueError(f"{INSTABILITY_FILE_INVALID}: {detail}")


def _seq(value: Any) -> Any:
    return list(value) if isinstance(value, (tuple, list)) else value


def _exact_keys(obj: Any, keys: tuple[str, ...], where: str) -> None:
    if not isinstance(obj, Mapping):
        raise _invalid(f"{where} debe ser objeto")
    missing = [key for key in keys if key not in obj]
    extra = sorted(str(key) for key in obj if key not in keys)
    if missing or extra:
        raise _invalid(f"{where} con forma desconocida: faltan {missing}, sobran {extra}")


def _list(value: Any, where: str) -> list:
    if not isinstance(value, list):
        raise _invalid(f"{where} debe ser lista")
    return value


def _integer(value: Any, where: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise _invalid(f"{where} debe ser entero")
    return value


def _finite(value: Any, where: str) -> float | int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise _invalid(f"{where} debe ser número")
    if isinstance(value, float) and not math.isfinite(value):
        raise _invalid(f"{where} debe ser finito")
    return value


def _optional_finite(value: Any, where: str) -> float | int | None:
    return None if value is None else _finite(value, where)


def _text(value: Any, where: str) -> str:
    if not isinstance(value, str):
        raise _invalid(f"{where} debe ser texto")
    return value


def _optional_text(value: Any, where: str) -> str | None:
    return None if value is None else _text(value, where)


def _texts(value: Any, where: str) -> list[str]:
    return [_text(item, where) for item in _list(value, where)]


def _source_name(value: Any, where: str) -> str:
    name = _text(value, where)
    if not name or _SEPARATORS.search(name):
        raise _invalid(f"{where} debe ser nombre base sin rutas")
    return name


def _sha256(value: Any, where: str) -> str:
    text = _text(value, where)
    if not _SHA256.fullmatch(text):
        raise _invalid(f"{where} debe ser SHA-256 hexadecimal en minúsculas")
    return text


def _vertices(value: Any, where: str) -> tuple[tuple[float, float, float], ...]:
    items = _list(value, where)
    if len(items) < 3:
        raise _invalid(f"{where} necesita al menos 3 vértices")
    result = []
    for vertex in items:
        if not isinstance(vertex, list) or len(vertex) != 3:
            raise _invalid(f"{where} cada vértice debe ser [x, y, z]")
        result.append(tuple(_finite(coordinate, where) for coordinate in vertex))
    return tuple(result)


def _skipped(value: Any, where: str) -> tuple[dict, ...]:
    result = []
    for item in _list(value, where):
        _exact_keys(item, _SKIPPED_KEYS, f"{where}[]")
        result.append({key: _text(item[key], f"{where}[].{key}") for key in _SKIPPED_KEYS})
    return tuple(result)


def _polygon(item: Any, position: int, source_file: str) -> InstabilityPolygon:
    where = f"file.polygons[{position - 1}]"
    _exact_keys(item, _POLYGON_KEYS, where)
    index = _integer(item["index"], f"{where}.index")
    if index != position:
        raise _invalid(f"{where}.index debe ser {position} (1..n consecutivo)")
    if _text(item["source_file"], f"{where}.source_file") != source_file:
        raise _invalid(f"{where}.source_file no coincide con el archivo")
    stem = os.path.splitext(source_file)[0]
    instability_id = _text(item["instability_id"], f"{where}.instability_id")
    if instability_id != f"{stem}#{index}":
        raise _invalid(f"{where}.instability_id incoherente con el nombre del archivo")
    z_min = _finite(item["z_min"], f"{where}.z_min")
    z_max = _finite(item["z_max"], f"{where}.z_max")
    if z_min > z_max:
        raise _invalid(f"{where}: z_min mayor que z_max")
    plan_area = _finite(item["plan_area_m2"], f"{where}.plan_area_m2")
    if plan_area < 0:
        raise _invalid(f"{where}.plan_area_m2 negativa")
    return InstabilityPolygon(
        instability_id=instability_id,
        source_file=source_file,
        layer=_text(item["layer"], f"{where}.layer"),
        index=index,
        vertices=_vertices(item["vertices"], f"{where}.vertices"),
        z_min=z_min,
        z_max=z_max,
        plan_area_m2=plan_area,
        declared_bench_level=_optional_finite(item["declared_bench_level"], f"{where}.declared_bench_level"),
    )


def _polygons(value: Any, source_file: str) -> tuple[InstabilityPolygon, ...]:
    items = _list(value, "file.polygons")
    return tuple(_polygon(item, position, source_file) for position, item in enumerate(items, start=1))


def _file(body: Any) -> InstabilityFile:
    _exact_keys(body, _FILE_KEYS, "file")
    source_file = _source_name(body["source_file"], "file.source_file")
    return InstabilityFile(
        source_file=source_file,
        sha256=_sha256(body["sha256"], "file.sha256"),
        declared_units=_integer(body["declared_units"], "file.declared_units"),
        phase=_optional_text(body["phase"], "file.phase"),
        declared_bench_level=_optional_finite(body["declared_bench_level"], "file.declared_bench_level"),
        bench_level_source=_optional_text(body["bench_level_source"], "file.bench_level_source"),
        pattern_ids=tuple(_texts(body["pattern_ids"], "file.pattern_ids")),
        polygons=_polygons(body["polygons"], source_file),
        skipped=_skipped(body["skipped"], "file.skipped"),
        warnings=tuple(_texts(body["warnings"], "file.warnings")),
    )


def decode_instability_file(payload: Any) -> InstabilityFile:
    """Restaura InstabilityFile desde JSON estricto. Valida forma; nunca importa DXF ni geometría."""
    _exact_keys(payload, _ENVELOPE_KEYS, "payload")
    if payload["schema_version"] != FILE_SCHEMA_VERSION:
        raise _invalid(f"schema_version desconocida: {payload['schema_version']!r}")
    if payload["importer_version"] != IMPORTER_VERSION:
        raise _invalid("importer_version distinta: reimportar el DXF, no reutilizar el dato")
    return _file(payload["file"])


def _polygon_body(polygon: InstabilityPolygon) -> dict:
    return {
        "instability_id": polygon.instability_id,
        "source_file": polygon.source_file,
        "layer": polygon.layer,
        "index": polygon.index,
        "vertices": [_seq(vertex) for vertex in _seq(polygon.vertices)],
        "z_min": polygon.z_min,
        "z_max": polygon.z_max,
        "plan_area_m2": polygon.plan_area_m2,
        "declared_bench_level": polygon.declared_bench_level,
    }


def _file_body(file: InstabilityFile) -> dict:
    return {
        "source_file": file.source_file,
        "sha256": file.sha256,
        "declared_units": file.declared_units,
        "phase": file.phase,
        "declared_bench_level": file.declared_bench_level,
        "bench_level_source": file.bench_level_source,
        "pattern_ids": _seq(file.pattern_ids),
        "polygons": [_polygon_body(polygon) for polygon in _seq(file.polygons)],
        "skipped": [dict(item) if isinstance(item, Mapping) else item for item in _seq(file.skipped)],
        "warnings": _seq(file.warnings),
    }


def encode_instability_file(file: InstabilityFile) -> dict:
    """Serializa InstabilityFile a dict JSON; el resultado se vuelve a validar con decode."""
    payload = {
        "schema_version": FILE_SCHEMA_VERSION,
        "importer_version": IMPORTER_VERSION,
        "file": _file_body(file),
    }
    decode_instability_file(payload)
    return payload


def _canonical_file_id(value: Any) -> str:
    if not isinstance(value, str):
        raise _invalid("file_id debe ser UUID canónico")
    try:
        canonical = str(uuid.UUID(value))
    except ValueError as exc:
        raise _invalid("file_id debe ser UUID canónico") from exc
    if canonical != value:
        raise _invalid("file_id debe ser UUID canónico")
    return value


def _polygon_parts(geometry: Any) -> Iterator[Any]:
    if geometry.is_empty:
        return
    if geometry.geom_type == "Polygon":
        yield geometry
        return
    for part in getattr(geometry, "geoms", ()):
        yield from _polygon_parts(part)


def _plan_parts(geometry: Any) -> list[dict]:
    return [
        {
            "exterior": [[float(x), float(y)] for x, y in part.exterior.coords],
            "holes": [[[float(x), float(y)] for x, y in ring.coords] for ring in part.interiors],
        }
        for part in _polygon_parts(geometry)
    ]


def _mesh(polygon: InstabilityPolygon, geometry: Any) -> dict | None:
    """Misma triangulación visual que ui.instability_traces._mesh, en coordenadas absolutas."""
    originals = np.asarray(polygon.vertices, dtype=float)
    triangles = shapely.constrained_delaunay_triangles(geometry)
    coordinates: list[list[float]] = []
    indices: dict[tuple[float, float], int] = {}
    faces: list[list[int]] = []
    for triangle in _polygon_parts(triangles):
        face = []
        for x, y in list(triangle.exterior.coords)[:3]:
            key = (x, y)
            if key not in indices:
                nearest = int(np.argmin(np.sum((originals[:, :2] - [x, y]) ** 2, axis=1)))
                indices[key] = len(coordinates)
                coordinates.append([float(x), float(y), float(originals[nearest, 2])])
            face.append(indices[key])
        if len(set(face)) == 3 and triangle.area > 0:
            faces.append(face)
    if not faces:
        return None
    return {"vertices": coordinates, "faces": faces}


def _polygon_overlay(file: InstabilityFile, polygon: InstabilityPolygon, file_id: str) -> dict:
    geometry = plan_geometry(polygon)
    return {
        "file_id": file_id,
        "instability_id": polygon.instability_id,
        "source_file": polygon.source_file,
        "layer": polygon.layer,
        "index": polygon.index,
        "phase": file.phase,
        "pattern_ids": list(file.pattern_ids),
        "declared_bench_level": polygon.declared_bench_level,
        "z_min": polygon.z_min,
        "z_max": polygon.z_max,
        "plan_area_m2": polygon.plan_area_m2,
        "vertices": [list(vertex) for vertex in polygon.vertices],
        "plan_parts": _plan_parts(geometry),
        "mesh": _mesh(polygon, geometry),
    }


def build_file_overlay(file: InstabilityFile, file_id: str) -> dict:
    """DTO de overlay web: geometría de planta y malla visual absolutas. Solo para POST."""
    _canonical_file_id(file_id)
    encode_instability_file(file)
    return {
        "file_id": file_id,
        "polygons": [_polygon_overlay(file, polygon, file_id) for polygon in file.polygons],
    }
