#!/usr/bin/env python
"""Genera los oráculos de la topografía local (tarea F1.2).

Los oráculos son el contrato de paridad de los motores Rust de las olas 3-5
(parser STL, plano, secciones, curvas de nivel). Se calculan con el código
heredado del servidor sobre una malla sintética determinista:

* ``pit_small.stlbin``            STL binario de ~8 000 caras (pit con bancos, dos
  escarpes con retroceso, un muro, un hueco; ver ``build_mesh``).
* ``sections_small.json``         secciones de entrada (una por caso a cubrir).
* ``oracle_small.json``           por sección: segmentos crudos de
  ``trimesh.intersections.mesh_plane`` (``raw``, 6 columnas antes del recorte), nodos de
  la etapa A (``cut_section_nodes``), perfil denso de la etapa B
  (``finish_profile_from_nodes``) y avisos; a nivel de malla, los vértices y caras de
  ``core.load_mesh`` (ya fusionados).
* ``oracle_grid_small.json``      ``plan_grid_spec`` y ``plan_surface_from_mesh``
  (``z`` con ``null`` por ``NaN``).
* ``oracle_contours_small.json``  ``_get_contours_cached`` (``api/routers/meshes.py``) con
  intervalos de 15 m y 2,0 m.

Sin aleatoriedad ni reloj: dos corridas dan los mismos bytes. El STL y
``sections_small.json`` dependen solo de este script; los demás JSON dependen además de
numpy/trimesh (sus versiones van en ``meta.env``, que la prueba ignora). Los arreglos
flotantes pueden diferir en 1 ULP según la CPU (FMA de OpenBLAS; ver ``OPENBLAS_CORETYPE``),
así que ``--check`` y las pruebas los comparan con ``FLOAT_ATOL_M``; la estructura, los
enteros, las cadenas y los ``None`` se comparan exactos.

Con ``TOPO_REAL_DIR`` (carpeta con ``topo.stl`` y ``sections.json``) escribe además
``oracle_real.json`` + ``oracle_real.bin`` en ``<TOPO_REAL_DIR>/../../F1-oracles/`` (o en
``TOPO_ORACLE_OUT``), **fuera del repo**. Cada sección lleva su ``wire`` (``section_wire``).

Uso::

    python scripts/gen_topo_local_oracles.py            # reescribe los fixtures
    python scripts/gen_topo_local_oracles.py --check    # falla si difieren del disco
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import platform
import struct
import sys
import tempfile
from pathlib import Path
from typing import Any, Optional

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

OUT_DIR = ROOT / "tests" / "fixtures" / "topo_local"
SCHEMA = "topo-local-oracle.v1"

# ----------------------------------------------------------------- la malla
X0, Y0 = 93400.0, 20300.0          # esquina de la malla (similar a las coordenadas reales)
CELL = 5.0                          # paso de la grilla base (m)
N_COLS, N_ROWS = 63, 63             # columnas base; se insertan 2 columnas de escarpe
Z_RIM = 3650.0
PIT_DEPTH = 48.0
N_BENCHES = 6
Z_QUANT = 64.0                      # z múltiplo de 1/64 m: exacto en float32 y JSON corto
# Tolerancia de los arreglos flotantes al comparar con disco (metros). Estructura exacta.
FLOAT_ATOL_M = 1e-9
STL_HEADER = b"conciliacion topo-local oracle fixture pit_small v1".ljust(80, b" ")

# Escarpes: (columna base, retroceso en planta m, salto de cota m). La columna insertada
# queda ``lean`` m por detrás de la base, de modo que el perfil retrocede esa distancia.
SCARP_MINOR = (20, 0.05, 1.5)       # <= 0,101 m: lo repara la etapa B con aviso
SCARP_MAJOR = (46, 0.5, 1.5)        # > 0,101 m: ``ambiguous_profile_geometry`` en la etapa B
WALL_COLUMN = 52                    # columna base del muro (bifurcación)
WALL_ROWS = (10, 16)
WALL_HEIGHT = 4.0
WALL_X_OFFSET = CELL * WALL_COLUMN  # x del muro respecto de X0
HOLE_COLUMNS = (10, 12)             # celdas [10,12) x [40,42) sin caras
HOLE_ROWS = (40, 42)

GRID_SECTIONS_MAX_NODES = 6000
GRID_MESH_MAX_NODES = 8000
CONTOUR_INTERVALS = (15.0, 2.0)
CONTOUR_GRID_SIZE = 1500            # parámetro por defecto de la ruta (no se usa en el cálculo)


def _stairs(t: np.ndarray) -> np.ndarray:
    """Escalera suave en [0, N_BENCHES]: pisos planos y contrapendientes."""
    n = np.clip(t, 0.0, 1.0) * N_BENCHES
    whole = np.floor(n)
    frac = n - whole
    ramp = np.clip((frac - 0.55) / 0.45, 0.0, 1.0)
    return whole + ramp * ramp * (3.0 - 2.0 * ramp)


def _terrain_z(x: np.ndarray, y: np.ndarray) -> np.ndarray:
    cx, cy = X0 + 160.0, Y0 + 155.0
    theta = math.radians(20.0)
    dx, dy = x - cx, y - cy
    u = (dx * math.cos(theta) + dy * math.sin(theta)) / 150.0
    v = (-dx * math.sin(theta) + dy * math.cos(theta)) / 125.0
    r = np.sqrt(u * u + v * v)
    z = Z_RIM - PIT_DEPTH * _stairs(1.0 - r) / N_BENCHES
    z = z + 0.18 * np.sin(0.37 * x + 0.5) * np.cos(0.29 * y) + 0.05 * np.sin(1.3 * x - 0.9 * y)
    return np.round(z * Z_QUANT) / Z_QUANT


def _column_positions() -> tuple[np.ndarray, np.ndarray]:
    """``xs`` de las columnas finales y salto acumulado de cota por columna."""
    xs: list[float] = []
    offsets: list[float] = []
    jump = 0.0
    inserts = {SCARP_MINOR[0]: SCARP_MINOR, SCARP_MAJOR[0]: SCARP_MAJOR}
    for i in range(N_COLS):
        base_x = X0 + CELL * i
        xs.append(base_x)
        offsets.append(jump)
        if i in inserts:
            _, lean, rise = inserts[i]
            jump += rise
            xs.append(base_x - lean)
            offsets.append(jump)
    return np.asarray(xs), np.asarray(offsets)


def build_mesh() -> tuple[np.ndarray, np.ndarray]:
    """Vértices ``(n, 3)`` y caras ``(m, 3)`` del terreno sintético (antes de escribir el STL)."""
    xs, offsets = _column_positions()
    ys = Y0 + CELL * np.arange(N_ROWS)
    nx, ny = len(xs), len(ys)
    gx, gy = np.meshgrid(xs, ys)
    gz = _terrain_z(gx, gy) + offsets[None, :]
    vertices = np.column_stack([gx.ravel(), gy.ravel(), gz.ravel()])

    def vid(i: int, j: int) -> int:
        return j * nx + i

    # columnas base -> índice final (las inserciones desplazan las siguientes)
    final_index = {}
    shift = 0
    for base in range(N_COLS):
        final_index[base] = base + shift
        if base in (SCARP_MINOR[0], SCARP_MAJOR[0]):
            shift += 1
    hole_i0, hole_i1 = (final_index[c] for c in HOLE_COLUMNS)

    faces: list[tuple[int, int, int]] = []
    for j in range(ny - 1):
        for i in range(nx - 1):
            if hole_i0 <= i < hole_i1 and HOLE_ROWS[0] <= j < HOLE_ROWS[1]:
                continue
            a, b, c, d = vid(i, j), vid(i + 1, j), vid(i + 1, j + 1), vid(i, j + 1)
            if (i + j) % 2 == 0:
                faces += [(a, b, c), (a, c, d)]
            else:
                faces += [(a, b, d), (b, c, d)]

    # Muro vertical sobre una línea de vértices del terreno: comparte la base con el terreno.
    wall_i = final_index[WALL_COLUMN]
    extra: list[list[float]] = []
    top_of: dict[int, int] = {}
    for j in range(WALL_ROWS[0], WALL_ROWS[1] + 1):
        base = vid(wall_i, j)
        top_of[j] = len(vertices) + len(extra)
        x, y, z = vertices[base]
        extra.append([x, y, z + WALL_HEIGHT])
    vertices = np.vstack([vertices, np.asarray(extra)])
    for j in range(WALL_ROWS[0], WALL_ROWS[1]):
        b0, b1 = vid(wall_i, j), vid(wall_i, j + 1)
        t0, t1 = top_of[j], top_of[j + 1]
        faces += [(b0, b1, t1), (b0, t1, t0)]
    return vertices, np.asarray(faces, dtype=np.int64)


def stl_bytes(vertices: np.ndarray, faces: np.ndarray) -> bytes:
    """STL binario: 80 B de cabecera, ``uint32`` de triángulos y 50 B por triángulo."""
    v32 = vertices.astype("<f4")
    tri = v32[faces]                                    # (m, 3, 3)
    normal = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]).astype(np.float64)
    length = np.linalg.norm(normal, axis=1, keepdims=True)
    normal = np.divide(normal, length, out=np.zeros_like(normal), where=length > 0).astype("<f4")
    record = np.zeros(len(faces), dtype=np.dtype([("n", "<f4", 3), ("v", "<f4", (3, 3)), ("a", "<u2")]))
    record["n"] = normal
    record["v"] = tri
    return STL_HEADER + struct.pack("<I", len(faces)) + record.tobytes()


# --------------------------------------------------------------- secciones

def _section_specs() -> list[dict]:
    """Secciones de entrada. ``length_up``/``length_down`` ``None`` -> ventana simétrica."""

    def sec(name, case, ox, oy, az, length=None, up=None, down=None):
        if up is not None:
            length = up + down
        return {
            "name": name, "case": case,
            "origin": [round(X0 + ox, 6), round(Y0 + oy, 6)],
            "azimuth": az, "length": float(length),
            "length_up": None if up is None else float(up),
            "length_down": None if down is None else float(down),
            "sector": "",
        }

    return [
        sec("R-01", "regular", 155.0, 155.0, 0.0, 120.0),
        sec("R-02", "regular", 160.0, 150.0, 45.0, up=70.0, down=50.0),
        sec("R-03", "regular", 165.0, 160.0, 135.5, 100.0),
        sec("R-04", "regular", 170.0, 140.0, 200.25, up=60.0, down=90.0),
        sec("R-05", "regular", 160.0, 170.0, 301.7, up=65.0, down=65.0),
        sec("R-06", "regular", 120.0, 120.0, 24.19, up=45.0, down=45.0),
        sec("N-01", "no_intersection_plane", -500.0, 150.0, 0.0, 60.0),
        sec("N-02", "no_intersection_window", 155.0, 1000.0, 0.0, 60.0),
        sec("E-01", "mesh_edge", 150.0, 280.0, 0.0, up=100.0, down=60.0),
        sec("E-02", "mesh_edge", 150.0, 25.0, 180.0, up=80.0, down=40.0),
        sec("E-03", "mesh_edge", 270.0, 120.0, 90.0, up=100.0, down=20.0),
        sec("W-01", "window_clip", 150.0, 100.0, 33.0, 30.0),
        sec("W-02", "window_clip", 190.0, 120.0, 270.5, up=25.0, down=35.0),
        sec("B-01", "bifurcation", WALL_X_OFFSET - 10.0, 52.5, 90.0, up=30.0, down=10.0),
        sec("M-01", "minor_reversal", 100.0, 80.0, 90.0, 60.0),
        sec("M-02", "minor_reversal", 100.0, 120.0, 60.0, 60.0),
        sec("M-03", "major_reversal", 230.0, 100.0, 90.0, 60.0),
        sec("D-01", "disconnected", 55.0, 202.5, 90.0, 80.0),
        sec("V-01", "on_vertices", 150.0, 100.0, 90.0, 80.0),
    ]



def section_lines(specs: list[dict]) -> list:
    from core.section_cutter import SectionLine

    return [
        SectionLine(
            name=spec["name"], origin=np.asarray(spec["origin"], dtype=float),
            azimuth=float(spec["azimuth"]), length=float(spec["length"]),
            sector=spec.get("sector", ""), length_up=spec.get("length_up"),
            length_down=spec.get("length_down"),
        )
        for spec in specs
    ]


def load_fixture_mesh(path: Path):
    """``core.load_mesh`` del fixture. Copia a ``.stl`` temporal: ``load_mesh`` decide por extensión."""
    from core.mesh_handler import load_mesh

    with tempfile.TemporaryDirectory(prefix="topo_oracle_") as tmp:
        copy = Path(tmp) / "mesh.stl"
        copy.write_bytes(Path(path).read_bytes())
        return load_mesh(str(copy))


def _raw_segments(mesh, section) -> Optional[np.ndarray]:
    """Segmentos de ``mesh_plane`` tal como los pide ``cut_section_nodes`` (``(n, 6)``)."""
    import trimesh

    from core.section_cutter import azimuth_to_direction

    direction = azimuth_to_direction(section.azimuth)
    normal = np.array([direction[1], -direction[0], 0.0])
    origin = np.array([section.origin[0], section.origin[1], 0.0])
    try:
        lines = trimesh.intersections.mesh_plane(mesh, normal, origin)
    except (ValueError, np.linalg.LinAlgError, AttributeError):
        return None
    if lines is None or len(lines) == 0:
        return np.empty((0, 6))
    return np.asarray(lines, dtype=float).reshape(-1, 6)


def cut_section(mesh, section) -> dict:
    """Todos los resultados heredados de una sección (arrays numpy, sin serializar)."""
    from core.section_cutter import (
        cut_mesh_with_section_diagnostics, cut_section_nodes, finish_profile_from_nodes,
    )

    raw = _raw_segments(mesh, section)
    nodes = cut_section_nodes(mesh, section)
    profile = None
    if not nodes.warnings:
        profile = finish_profile_from_nodes(nodes.distances, nodes.elevations)
    # El perfil de dos etapas debe ser idéntico a la función heredada de una sola llamada.
    legacy = cut_mesh_with_section_diagnostics(mesh, section)
    if profile is None:
        assert legacy.profile is None and legacy.warnings == nodes.warnings
    else:
        assert legacy.warnings == profile.warnings
        if profile.profile is None:
            assert legacy.profile is None
        else:
            assert np.array_equal(legacy.profile.distances, profile.profile.distances)
            assert np.array_equal(legacy.profile.elevations, profile.profile.elevations)
    return {"raw": raw, "nodes": nodes, "profile": profile}


def _cutter_meta() -> dict:
    from core.config import DETECTION
    from core.section_cutter import ENDPOINT_TOLERANCE_M

    resolution = float(DETECTION.profile_resolution)
    return {
        "endpoint_tolerance_m": ENDPOINT_TOLERANCE_M,
        "profile_resolution": resolution,
        "max_profile_reversal_repair": float(DETECTION.max_profile_reversal_repair),
        "repair_limit": min(resolution, max(0.0, float(DETECTION.max_profile_reversal_repair))),
        "round_decimals": 3,
    }


def _env_meta() -> dict:
    import trimesh

    return {
        "numpy": np.__version__, "trimesh": trimesh.__version__,
        "python": platform.python_version(),
    }


def _floats(array) -> list:
    return np.asarray(array, dtype=float).tolist()


def section_entry(spec: dict, section, result: dict) -> dict:
    from core.section_cutter import section_wire

    nodes = result["nodes"]
    raw = result["raw"]
    profile = result["profile"]
    if profile is None:
        profile_block = None
    elif profile.profile is None:
        profile_block = {"distances": None, "elevations": None, "warnings": list(profile.warnings)}
    else:
        profile_block = {
            "distances": _floats(profile.profile.distances),
            "elevations": _floats(profile.profile.elevations),
            "warnings": list(profile.warnings),
        }
    entry = {
        "name": spec["name"],
        "case": spec["case"],
        "input": {k: v for k, v in spec.items() if k != "case"},
        "wire": section_wire(section),
        "raw": [] if raw is None else raw.tolist(),
        "nodes": {
            "distances": _floats(nodes.distances), "elevations": _floats(nodes.elevations),
            "warnings": list(nodes.warnings),
        },
        "profile": profile_block,
    }
    if raw is None:
        entry["raw_error"] = "section_cut_error"
    return entry


# ----------------------------------------------------------- grilla / curvas

def _nan_to_none(array) -> list:
    return [None if not math.isfinite(v) else v for v in np.asarray(array, dtype=float).ravel().tolist()]


def _spec_block(spec) -> Optional[dict]:
    if spec is None:
        return None
    return {
        "x0": spec.x0, "y0": spec.y0, "cell_m": spec.cell_m, "nx": spec.nx, "ny": spec.ny,
        "bounds": list(spec.bounds), "max_nodes": spec.max_nodes,
    }


def grid_entry(name: str, mesh, *, bounds, max_nodes: int, use_mesh_bounds: bool = False) -> dict:
    """Entrada de la grilla de planta.

    ``use_mesh_bounds`` llama a ``plan_surface_from_mesh(bounds=None)`` (límites de las caras);
    el ``spec`` se obtiene con ``plan_grid_spec`` sobre esos mismos límites.
    """
    from core.report_surface import plan_grid_spec, plan_surface_from_mesh

    if use_mesh_bounds:
        corners = mesh.vertices[mesh.faces]
        bounds_used = (
            float(corners[..., 0].min()), float(corners[..., 1].min()),
            float(corners[..., 0].max()), float(corners[..., 1].max()),
        )
        spec = plan_grid_spec(bounds_used, max_nodes)
        surface = plan_surface_from_mesh(mesh, bounds=None, max_nodes=max_nodes)
        bounds_input = None
    else:
        spec = plan_grid_spec(bounds, max_nodes)
        surface = None if spec is None else plan_surface_from_mesh(mesh, bounds=bounds, max_nodes=max_nodes)
        bounds_input = None if bounds is None else [float(v) for v in bounds]
    if surface is not None:
        assert spec is not None and surface.z.shape == (spec.ny, spec.nx)
        assert surface.x[0] == spec.x0 and surface.y[0] == spec.y0 and surface.cell_m == spec.cell_m
    z = None if surface is None else _nan_to_none(surface.z)
    return {
        "name": name,
        "bounds_input": bounds_input,
        "max_nodes": max_nodes,
        "spec": _spec_block(spec),
        "z": z,
        "n_nan": None if z is None else sum(1 for v in z if v is None),
    }


def contours_result(mesh, interval: float) -> dict:
    """``_get_contours_cached`` sin caché ni base de datos: la malla se inyecta en ``db``."""
    from unittest import mock

    from api.routers import meshes

    inner = getattr(meshes._get_contours_cached, "__wrapped__", meshes._get_contours_cached)
    with mock.patch.object(meshes.db, "get_trimesh_by_id", return_value=mesh):
        return inner("oracle-fixture", interval, CONTOUR_GRID_SIZE)


def _jsonable(value: Any) -> Any:
    if isinstance(value, dict):
        return {k: _jsonable(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_jsonable(v) for v in value]
    if isinstance(value, np.generic):
        return value.item()
    return value


# ------------------------------------------------------------ serialización

def dumps(obj: Any) -> bytes:
    return (json.dumps(obj, separators=(",", ":"), allow_nan=False, ensure_ascii=False) + "\n").encode()


def build_small_files() -> dict[str, bytes]:
    """``{nombre: bytes}`` de los cinco fixtures versionados (sin escribir nada)."""
    vertices, faces = build_mesh()
    stl = stl_bytes(vertices, faces)
    stl_sha = hashlib.sha256(stl).hexdigest()
    specs = _section_specs()
    sections_json = dumps(specs)

    mesh = load_fixture_mesh_bytes(stl)
    lines = section_lines(specs)
    entries = [section_entry(spec, line, cut_section(mesh, line)) for spec, line in zip(specs, lines)]

    meta = {
        "schema": SCHEMA, "generator": "scripts/gen_topo_local_oracles.py",
        "stl_sha256": stl_sha, "cutter": _cutter_meta(), "env": _env_meta(),
    }
    oracle = {
        "meta": meta,
        "mesh": {
            "n_vertices": int(len(mesh.vertices)), "n_faces": int(len(mesh.faces)),
            "vertices": _floats(mesh.vertices), "faces": np.asarray(mesh.faces).tolist(),
        },
        "sections": entries,
    }

    from core.report_surface import sections_bounds

    # los casos sin intersección están lejos de la malla: no definen la ventana de la grilla
    near = [line for spec, line in zip(specs, lines) if not spec["case"].startswith("no_intersection")]
    sec_bounds = sections_bounds(near)
    far = (X0 + 5000.0, Y0 + 5000.0, X0 + 5100.0, Y0 + 5100.0)
    grids = {
        "meta": {**meta, "grid_contract": "plan-grid.v1"},
        "grids": [
            grid_entry("sections_bounds", mesh, bounds=sec_bounds, max_nodes=GRID_SECTIONS_MAX_NODES),
            grid_entry("mesh_bounds", mesh, bounds=None, max_nodes=GRID_MESH_MAX_NODES, use_mesh_bounds=True),
            grid_entry("no_coverage", mesh, bounds=far, max_nodes=GRID_SECTIONS_MAX_NODES),
            grid_entry("no_sections", mesh, bounds=None, max_nodes=GRID_SECTIONS_MAX_NODES) | {
                "spec": None, "z": None, "n_nan": None, "bounds_input": None,
            },
        ],
    }
    contours = {
        "meta": {**meta, "function": "api.routers.meshes._get_contours_cached"},
        "results": [
            {"interval": interval, "grid_size": CONTOUR_GRID_SIZE,
             "result": _jsonable(contours_result(mesh, interval))}
            for interval in CONTOUR_INTERVALS
        ],
    }
    return {
        "pit_small.stlbin": stl,
        "sections_small.json": sections_json,
        "oracle_small.json": dumps(oracle),
        "oracle_grid_small.json": dumps(grids),
        "oracle_contours_small.json": dumps(contours),
    }


def load_fixture_mesh_bytes(blob: bytes):
    with tempfile.TemporaryDirectory(prefix="topo_oracle_") as tmp:
        path = Path(tmp) / "mesh.stlbin"
        path.write_bytes(blob)
        return load_fixture_mesh(path)


# --------------------------------------------------------------- oráculo real

class _BinWriter:
    """Concatena arrays little-endian y devuelve su descriptor para el JSON."""

    def __init__(self) -> None:
        self.chunks: list[bytes] = []
        self.size = 0

    def add(self, array, dtype: str) -> dict:
        data = np.ascontiguousarray(np.asarray(array, dtype=np.dtype(dtype).newbyteorder("<")))
        pad = (-self.size) % 8
        if pad:
            self.chunks.append(b"\0" * pad)
            self.size += pad
        descriptor = {"offset": self.size, "dtype": dtype, "shape": list(data.shape)}
        raw = data.tobytes()
        self.chunks.append(raw)
        self.size += len(raw)
        return descriptor

    def tobytes(self) -> bytes:
        return b"".join(self.chunks)


def write_real_oracle(real_dir: Path, out_dir: Path) -> dict:
    """Oráculo con la topografía real (``topo.stl`` + ``sections.json``), fuera del repo."""
    from core.mesh_handler import load_mesh
    from core.report_surface import sections_bounds
    from core.section_cutter import section_wire

    topo_path, sections_path = real_dir / "topo.stl", real_dir / "sections.json"
    mesh = load_mesh(str(topo_path))
    specs = json.loads(sections_path.read_text(encoding="utf-8"))
    lines = section_lines(specs)
    writer = _BinWriter()

    sections = []
    for spec, line in zip(specs, lines):
        result = cut_section(mesh, line)
        raw, nodes, profile = result["raw"], result["nodes"], result["profile"]
        item: dict[str, Any] = {
            "name": spec["name"],
            "input": spec,
            "wire": section_wire(line),
            "raw": writer.add(np.empty((0, 6)) if raw is None else raw, "<f8"),
            "nodes": {
                "distances": writer.add(nodes.distances, "<f8"),
                "elevations": writer.add(nodes.elevations, "<f8"),
                "warnings": list(nodes.warnings),
            },
            "profile": None,
        }
        if profile is not None:
            dense = profile.profile
            item["profile"] = {
                "distances": None if dense is None else writer.add(dense.distances, "<f8"),
                "elevations": None if dense is None else writer.add(dense.elevations, "<f8"),
                "warnings": list(profile.warnings),
            }
        sections.append(item)

    grid = grid_entry("sections_bounds", mesh, bounds=sections_bounds(lines), max_nodes=250_000)
    z = grid.pop("z")
    grid["z"] = None if z is None else writer.add(
        np.asarray([np.nan if v is None else v for v in z], dtype=float), "<f8")

    contours = []
    for interval in CONTOUR_INTERVALS:
        result = contours_result(mesh, interval)
        levels = []
        for level in result["lines"]:
            levels.append({
                "elevation": float(level["elevation"]),
                "segments": [writer.add(np.asarray(poly, dtype=float), "<f8") for poly in level["segments"]],
            })
        contours.append({
            "interval": interval, "bounds": _jsonable(result["bounds"]),
            "elevation_min": float(result["elevation_min"]),
            "elevation_max": float(result["elevation_max"]), "lines": levels,
        })

    index = {
        "meta": {
            "schema": SCHEMA + "-real", "generator": "scripts/gen_topo_local_oracles.py",
            "topo_file": topo_path.name,
            "topo_sha256": hashlib.sha256(topo_path.read_bytes()).hexdigest(),
            "cutter": _cutter_meta(), "env": _env_meta(),
        },
        "mesh": {
            "n_vertices": int(len(mesh.vertices)), "n_faces": int(len(mesh.faces)),
            "vertices": writer.add(mesh.vertices, "<f8"), "faces": writer.add(mesh.faces, "<u4"),
        },
        "sections": sections,
        "grid": grid,
        "contours": contours,
    }
    blob = writer.tobytes()
    index["meta"]["bin_sha256"] = hashlib.sha256(blob).hexdigest()
    index["meta"]["bin_bytes"] = len(blob)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "oracle_real.bin").write_bytes(blob)
    (out_dir / "oracle_real.json").write_bytes(dumps(index))
    return index["meta"]


# --------------------------------------------------------------------- CLI

def _comparable(name: str, blob: bytes):
    if name.endswith(".json"):
        data = json.loads(blob.decode("utf-8"))
        if isinstance(data, dict) and isinstance(data.get("meta"), dict):
            data["meta"].pop("env", None)
        return data
    return blob


def _tree_differences(expected: Any, actual: Any, path: str, out: list[str]) -> None:
    """Compara dos árboles JSON: flotantes con ``FLOAT_ATOL_M``; el resto, exacto."""
    if type(expected) is float and type(actual) is float:
        if not abs(expected - actual) <= FLOAT_ATOL_M:
            out.append(f"{path}: {expected!r} != {actual!r}")
        return
    if type(expected) is not type(actual):
        out.append(f"{path}: tipo {type(expected).__name__} != {type(actual).__name__}")
        return
    if isinstance(expected, dict):
        if expected.keys() != actual.keys():
            out.append(f"{path}: claves distintas")
            return
        for key in expected:
            _tree_differences(expected[key], actual[key], f"{path}.{key}", out)
    elif isinstance(expected, list):
        if len(expected) != len(actual):
            out.append(f"{path}: longitud {len(expected)} != {len(actual)}")
            return
        for index, (left, right) in enumerate(zip(expected, actual)):
            _tree_differences(left, right, f"{path}[{index}]", out)
    elif expected != actual:
        out.append(f"{path}: {expected!r} != {actual!r}")


def fixture_differences(name: str, expected: bytes, actual: bytes) -> list[str]:
    """Diferencias entre dos versiones de un fixture; ``[]`` si coinciden.

    Los ``.json`` se comparan como árbol (``meta.env`` se ignora): flotantes dentro de
    ``FLOAT_ATOL_M``; claves, longitudes, tipos, enteros, cadenas y ``None`` exactos. El
    resto de archivos (el STL) se compara bit a bit.
    """
    if not name.endswith(".json"):
        return [] if expected == actual else [f"{name}: bytes distintos"]
    out: list[str] = []
    _tree_differences(_comparable(name, expected), _comparable(name, actual), "$", out)
    return [f"{name}: {line}" for line in out]


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--check", action="store_true", help="no escribe: falla si difieren del disco")
    parser.add_argument("--no-real", action="store_true", help="ignora TOPO_REAL_DIR")
    args = parser.parse_args(argv)

    files = build_small_files()
    if args.check:
        bad = []
        for name, blob in files.items():
            path = OUT_DIR / name
            if not path.is_file() or fixture_differences(name, path.read_bytes(), blob):
                bad.append(name)
        if bad:
            print("difieren de los fixtures versionados:", ", ".join(bad), file=sys.stderr)
            return 1
        print(f"ok: {len(files)} fixtures coinciden")
        return 0

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for name, blob in files.items():
        (OUT_DIR / name).write_bytes(blob)
        print(f"{name}: {len(blob)} bytes")
    print(f"total: {sum(len(b) for b in files.values())} bytes")

    real = os.environ.get("TOPO_REAL_DIR")
    if real and not args.no_real:
        real_dir = Path(real).resolve()
        out_dir = Path(os.environ.get("TOPO_ORACLE_OUT") or real_dir.parents[1] / "F1-oracles")
        meta = write_real_oracle(real_dir, out_dir)
        print(f"oráculo real -> {out_dir} ({meta['bin_bytes']} bytes de .bin)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
