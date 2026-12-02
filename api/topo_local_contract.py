"""Contrato Python de perfiles locales (topografía local en el navegador).

Materializa los contratos congelados del plan ``feat/topo-local``:

* C1  constantes y versiones.
* C2  ``section_key``.
* C5  ``plan_grid_key`` (``grid_key`` de la grilla de planta; la calcula SOLO el
  servidor y el navegador la reenvía literal en la cabecera TPG1).
* C3  payload binario ``TPF1`` (nodos crudos de la etapa A): ``parse_tpf1`` y
  ``encode_tpf1`` (este último solo para pruebas y generación de golden).
* C6  modelos Pydantic del registro ``PUT /topo/local``.
* C8  grilla de planta ``TPG1``: ``parse_tpg1`` (acepta ``NaN``, rechaza ``±Inf``).
* C13 códigos de error del servidor (``TopoLocalError``).

El módulo no depende de FastAPI ni de la base de datos: el router (F3.4) traduce
``TopoLocalError`` a ``HTTPException(status_code, detail=exc.detail)``.

Formato TPF1 (little-endian, alineado a 8 B)::

    0   4 B  "TPF1"
    4   4 B  u32 H (largo de la cabecera JSON, rellena con 0x20 hasta H % 8 == 0)
    8   H B  cabecera UTF-8
    8+H ...  bloque f64: por cada item ``ok``, en ``offset`` (elementos f64),
             n distancias y luego n cotas

La cabecera se escribe en forma canónica (sin espacios, sin escapes ASCII y con
los flotantes enteros como enteros) para que el codificador TypeScript
(``JSON.stringify``) produzca los mismos bytes.

Orden canónico de claves de la cabecera TPF1 (el parser no lo exige, pero ambos
codificadores y los golden lo respetan)::

    contract, kind, [sector, longitudinal_step], topo_sha256, cutter_version, engine, items

``sector`` y ``longitudinal_step`` solo aparecen en lotes ``station``, y en esos
lotes son obligatorios: ``sector`` es texto y puede ser ``""`` (sección sin
sector); ``longitudinal_step`` es un número finito y positivo. Dentro de
``engine``: ``kind, version, fp_mode``. Dentro de cada item: ``section_key,
status, warnings, n, offset``. En un item ``failed`` ``n`` y ``offset`` valen 0
(obligatorio; el parser rechaza otro valor).
"""

from __future__ import annotations

import hashlib
import json
import math
import re
import struct
from dataclasses import dataclass, field
from typing import Annotated, Any, Literal, Optional, Sequence

import numpy as np
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

# --------------------------------------------------------------------------- C1

CUTTER_VERSION = "section-nodes.v1/mesh_plane-trimesh4.12.2/weld1e-3/round3"
TPF1_MAGIC = b"TPF1"
TPG1_MAGIC = b"TPG1"
ENDPOINT_TOLERANCE_M = 1.0e-3  # soldadura 3D (section_cutter.py)
NODE_DISTANCE_DECIMALS = 3  # np.round(..., 3)
MERGE_SCALE = 1.0e8  # merge_vertices de trimesh, igual que native/src/stl.rs
# DETECTION.profile_resolution: paso de los nodos TPF1 que el navegador envía sin densificar.
# La densificación a la resolución de la sesión (``process.resolution``) la hace el servidor
# (``StoredTopoSource.cut``); este valor no la limita ni se valida contra ella.
PROFILE_RESOLUTION_M = 0.1
PLAN_GRID_MAX_NODES = 250_000  # report_surface.py
MAX_PROFILE_ITEMS = 2000  # = heatmap_max_cuts 1600 + secciones
MAX_NODES_PER_ITEM = 200_000
MAX_PROFILE_BODY_MB = 32  # CONCILIACION_MAX_PROFILE_BODY_MB
#: Cota superior de los enteros del registro (``size_bytes``, ``n_vertices``,
#: ``n_faces``): el mayor entero exacto en JavaScript (``Number.MAX_SAFE_INTEGER``).
#: Está muy por encima de cualquier malla real (STL de cientos de MB, decenas de
#: millones de caras) y muy por debajo del ``INTEGER`` de SQLite (2**63 - 1).
MAX_REGISTER_INT = 2**53 - 1
MAX_ENGINE_VERSION_CHARS = 64
MAX_FILENAME_CHARS = 255
MAX_WARNING_CHARS = 64  # el aviso más largo de la etapa A mide < 40
ENGINE_FP_MODE = 26  # modo de coma flotante del motor (congelado por F0)

CONTRACT_NAME = "section-nodes.v1"  # cabecera TPF1 ``contract``
PLAN_GRID_CONTRACT_NAME = "plan-grid.v1"  # cabecera TPG1 ``contract``
DEFAULT_MAX_PROFILE_BODY_BYTES = MAX_PROFILE_BODY_MB * 1024 * 1024

#: Avisos válidos de un item ``failed`` (solo los de la etapa A).
STAGE_A_FAILURE_WARNINGS = (
    "section_cut_error",
    "no_section_intersection",
    "insufficient_section_points",
    "disconnected_profile_components",
    "ambiguous_profile_geometry",
)

# --------------------------------------------------------------------------- C13

#: Código → estado HTTP. ``topo_local_not_registered`` → 404 (C6/F5.1): la sesión
#: no tiene topografía local registrada, es decir, el recurso no existe.
ERROR_STATUS: dict[str, int] = {
    "topo_profiles_missing": 409,
    "topo_fingerprint_mismatch": 409,
    "cutter_version_mismatch": 409,
    "topo_server_mesh_exists": 409,
    "topo_local_not_registered": 404,
    "profile_batch_invalid": 422,
    "profile_body_too_large": 413,
    "plan_grid_spec_mismatch": 409,
}
ERROR_CODES = tuple(ERROR_STATUS)


class TopoLocalError(Exception):
    """Error de contrato con cuerpo ``{"detail": {"code": ..., **extra}}`` (C13)."""

    def __init__(self, code: str, **extra: Any) -> None:
        if code not in ERROR_STATUS:
            raise ValueError(f"unknown topo-local error code: {code!r}")
        self.code = code
        self.status_code = ERROR_STATUS[code]
        self.extra = extra
        self.detail: dict[str, Any] = {"code": code, **extra}
        reason = extra.get("reason")
        super().__init__(f"{code}: {reason}" if reason else code)


def _bad(reason: str) -> TopoLocalError:
    return TopoLocalError("profile_batch_invalid", reason=reason)


# --------------------------------------------------------------------------- C6


class TopoBounds(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)

    xmin: float
    xmax: float
    ymin: float
    ymax: float
    zmin: float
    zmax: float

    @model_validator(mode="after")
    def _ordered(self) -> "TopoBounds":
        for axis in "xyz":
            if getattr(self, f"{axis}min") > getattr(self, f"{axis}max"):
                raise ValueError(f"bounds: {axis}min must be <= {axis}max")
        return self


class EngineInfo(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    kind: Literal["wasm"]
    version: str = Field(min_length=1, max_length=MAX_ENGINE_VERSION_CHARS)
    fp_mode: int = ENGINE_FP_MODE


class TopoLocalRegister(BaseModel):
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    # Sin caracteres de control (``\x00``-``\x1f``, ``\x7f``): rompen Excel/Word (XML).
    filename: Annotated[str, StringConstraints(pattern=r"^[^\x00-\x1f\x7f]+$")] = Field(
        min_length=1, max_length=MAX_FILENAME_CHARS
    )
    size_bytes: int = Field(gt=0, le=MAX_REGISTER_INT)
    n_vertices: int = Field(gt=0, le=MAX_REGISTER_INT)
    n_faces: int = Field(gt=0, le=MAX_REGISTER_INT)
    bounds: TopoBounds
    engine: EngineInfo


# --------------------------------------------------------------------------- C2


def section_key(origin_xy, dx, dy, lower, upper) -> str:
    """Clave estable (32 hex) de una sección a cortar.

    El nombre y el sector no entran; ``-0.0`` se normaliza a ``0.0``.
    """
    vals = [float(origin_xy[0]), float(origin_xy[1]), float(dx), float(dy), float(lower), float(upper)]
    if not all(math.isfinite(v) for v in vals):
        raise ValueError("section_key requires finite components")
    vals = [v + 0.0 for v in vals]  # -0.0 + 0.0 == 0.0
    raw = json.dumps([1, *vals], separators=(",", ":"))
    return hashlib.sha256(raw.encode()).hexdigest()[:32]


# --------------------------------------------------------------------------- C5


def plan_grid_key(topo_sha256: str, x0: float, y0: float, cell_m: float, nx: int, ny: int) -> str:
    """``grid_key`` de la grilla de planta (C5), 32 hex.

    ``sha256(f"{topo_sha256}|{x0:.6f}|{y0:.6f}|{cell_m:.6f}|{nx}|{ny}")[:32]``.
    La calcula solo el servidor; ``-0.0`` se normaliza a ``0.0`` (``f"{-0.0:.6f}"``
    daría ``-0.000000``).
    """
    if not isinstance(topo_sha256, str) or not _HEX64.fullmatch(topo_sha256):
        raise ValueError("plan_grid_key requires a 64-char lowercase hex topo_sha256")
    vals = [float(x0), float(y0), float(cell_m)]
    if not all(math.isfinite(v) for v in vals):
        raise ValueError("plan_grid_key requires finite x0, y0 and cell_m")
    if vals[2] <= 0:
        raise ValueError("plan_grid_key requires a positive cell_m")
    if not _is_int(nx) or not _is_int(ny) or nx < 1 or ny < 1:
        raise ValueError("plan_grid_key requires positive integer nx and ny")
    nx_i, ny_i = int(nx), int(ny)
    x0, y0, cell = (v + 0.0 for v in vals)  # -0.0 + 0.0 == 0.0
    raw = f"{topo_sha256}|{x0:.6f}|{y0:.6f}|{cell:.6f}|{nx_i}|{ny_i}"
    return hashlib.sha256(raw.encode()).hexdigest()[:32]


# --------------------------------------------------------------------------- C3

# Se usa siempre ``fullmatch``: ``$`` aceptaría un ``\n`` final.
_HEX64 = re.compile(r"[0-9a-f]{64}")
_HEX32 = re.compile(r"[0-9a-f]{32}")


@dataclass
class TpfItem:
    section_key: str
    status: str  # "ok" | "failed"
    warnings: list[str]
    distances: np.ndarray = field(default_factory=lambda: np.empty(0, dtype=np.float64))
    elevations: np.ndarray = field(default_factory=lambda: np.empty(0, dtype=np.float64))
    #: Elementos f64 desde el inicio del bloque. Lo fija el codificador y el parser
    #: lo informa. En un item ``failed`` es **siempre 0** (el parser rechaza otro
    #: valor y el codificador lo escribe como 0, ignore lo que traiga el item).
    offset: int = 0

    @property
    def n(self) -> int:
        return int(len(self.distances))


@dataclass
class TpfBatch:
    kind: str  # "section" | "station"
    topo_sha256: str
    cutter_version: str
    engine: EngineInfo
    items: list[TpfItem]
    sector: Optional[str] = None
    longitudinal_step: Optional[float] = None


def _is_int(v: Any) -> bool:
    """Entero real: ``int`` o ``numpy.integer``; nunca ``bool``, ``float`` ni ``str``."""
    return isinstance(v, (int, np.integer)) and not isinstance(v, bool)


def _is_number(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _reject_constant(name: str):
    raise ValueError(f"non-finite JSON constant {name}")


def _load_header(buf: bytes, magic: bytes, what: str) -> tuple[dict[str, Any], int]:
    """Valida magia, ``H`` y relleno; devuelve (cabecera, inicio del bloque)."""
    if len(buf) < 8:
        raise _bad(f"{what}: body shorter than the 8-byte preamble")
    if buf[:4] != magic:
        raise _bad(f"{what}: bad magic")
    (h,) = struct.unpack_from("<I", buf, 4)
    if h == 0:
        raise _bad(f"{what}: empty header")
    if h % 8 != 0:
        raise _bad(f"{what}: header is not padded to 8 bytes")
    if 8 + h > len(buf):
        raise _bad(f"{what}: header length exceeds body")
    try:
        header = json.loads(buf[8 : 8 + h].decode("utf-8"), parse_constant=_reject_constant)
    except (UnicodeDecodeError, ValueError) as exc:
        raise _bad(f"{what}: header is not valid JSON ({exc})") from None
    if not isinstance(header, dict):
        raise _bad(f"{what}: header must be a JSON object")
    return header, 8 + h


def _check_keys(obj: dict[str, Any], required: set[str], optional: set[str], where: str) -> None:
    missing = required - obj.keys()
    if missing:
        raise _bad(f"{where}: missing {sorted(missing)}")
    extra = obj.keys() - required - optional
    if extra:
        raise _bad(f"{where}: unknown fields {sorted(extra)}")


def _engine_from_json(raw: Any) -> EngineInfo:
    if not isinstance(raw, dict):
        raise _bad("header.engine must be an object")
    try:
        return EngineInfo.model_validate(raw)
    except Exception as exc:  # pydantic.ValidationError
        raise _bad(f"header.engine invalid: {exc.__class__.__name__}") from None


def validate_batch(batch: TpfBatch) -> None:
    """Reglas semánticas de C3 sobre un lote ya construido (parseo y codificación).

    En ``station``, ``sector`` es obligatorio y de tipo texto, pero puede ser ``""``
    (sección sin sector); ``longitudinal_step`` es obligatorio, finito y positivo.
    """
    if batch.kind not in ("section", "station"):
        raise _bad("kind must be 'section' or 'station'")
    if not isinstance(batch.topo_sha256, str) or not _HEX64.fullmatch(batch.topo_sha256):
        raise _bad("topo_sha256 must be 64 lowercase hex chars")
    if not isinstance(batch.cutter_version, str) or not batch.cutter_version:
        raise _bad("cutter_version must be a non-empty string")
    if batch.kind == "station":
        if not isinstance(batch.sector, str):
            raise _bad("station batch requires a sector (text, may be empty)")
        step = batch.longitudinal_step
        if step is None or not _is_number(step) or not math.isfinite(step) or step <= 0:
            raise _bad("station batch requires a finite positive longitudinal_step")
    else:
        if batch.sector is not None or batch.longitudinal_step is not None:
            raise _bad("section batch must not carry sector or longitudinal_step")
    if len(batch.items) > MAX_PROFILE_ITEMS:
        raise _bad(f"too many items (max {MAX_PROFILE_ITEMS})")
    seen: set[str] = set()
    for it in batch.items:
        if not isinstance(it.section_key, str) or not _HEX32.fullmatch(it.section_key):
            raise _bad("section_key must be 32 lowercase hex chars")
        if it.section_key in seen:
            raise _bad(f"duplicate section_key {it.section_key}")
        seen.add(it.section_key)
        if not isinstance(it.warnings, list) or not all(isinstance(w, str) for w in it.warnings):
            raise _bad("warnings must be a list of strings")
        if len(it.warnings) > len(STAGE_A_FAILURE_WARNINGS) or any(len(w) > MAX_WARNING_CHARS for w in it.warnings):
            raise _bad("item carries too many or too long warnings")
        d, z = it.distances, it.elevations
        if d.ndim != 1 or z.ndim != 1 or len(d) != len(z):
            raise _bad("distances and elevations must be 1-D arrays of equal length")
        n = len(d)
        if it.status == "failed":
            if n != 0:
                raise _bad("failed item must have n = 0")
            if not set(it.warnings) <= set(STAGE_A_FAILURE_WARNINGS):
                raise _bad("failed item carries a warning that is not a stage A failure")
        elif it.status == "ok":
            if it.warnings:
                raise _bad("ok item must not carry warnings (stage A emits none)")
            if n < 2:
                raise _bad("ok item needs n >= 2")
            if n > MAX_NODES_PER_ITEM:
                raise _bad(f"item has too many nodes (max {MAX_NODES_PER_ITEM})")
            if not (np.isfinite(d).all() and np.isfinite(z).all()):
                raise _bad("nodes must be finite")
        else:
            raise _bad("status must be 'ok' or 'failed'")


def parse_tpf1(body, *, max_body_bytes: Optional[int] = None) -> TpfBatch:
    """Valida y decodifica un cuerpo TPF1.

    ``max_body_bytes`` (por petición) por defecto es ``MAX_PROFILE_BODY_MB``; si
    se excede se lanza ``profile_body_too_large`` (413). Cualquier otro defecto
    lanza ``profile_batch_invalid`` (422). La identidad (huella y versión del
    cortador) se comprueba aparte con :func:`check_batch_identity`.
    """
    buf = body if isinstance(body, bytes) else bytes(body)
    limit = DEFAULT_MAX_PROFILE_BODY_BYTES if max_body_bytes is None else max_body_bytes
    if len(buf) > limit:
        raise TopoLocalError("profile_body_too_large", max_bytes=limit)
    header, start = _load_header(buf, TPF1_MAGIC, "TPF1")

    _check_keys(
        header,
        {"contract", "kind", "topo_sha256", "cutter_version", "engine", "items"},
        {"sector", "longitudinal_step"},
        "TPF1 header",
    )
    if header["contract"] != CONTRACT_NAME:
        raise _bad(f"unsupported contract {header['contract']!r}")
    if not isinstance(header["items"], list):
        raise _bad("header.items must be a list")
    if len(header["items"]) > MAX_PROFILE_ITEMS:
        raise _bad(f"too many items (max {MAX_PROFILE_ITEMS})")
    engine = _engine_from_json(header["engine"])

    block_bytes = len(buf) - start
    if block_bytes % 8 != 0:
        raise _bad("f64 block size is not a multiple of 8 bytes")
    block = np.frombuffer(buf, dtype="<f8", offset=start) if block_bytes else np.empty(0, "<f8")

    items: list[TpfItem] = []
    # Los ítems ``ok`` ocupan intervalos [off, off + 2n) disjuntos y crecientes (como
    # emiten ``encode_tpf1`` y ``encodeTpf1``): así sum(2n) <= block.size y ningún
    # ítem reutiliza el rango de otro (amplificación de memoria con offsets solapados).
    # Se comprueba ANTES de copiar (``astype``) para fallar sin reservar memoria.
    cursor = 0
    for raw in header["items"]:
        if not isinstance(raw, dict):
            raise _bad("each item must be an object")
        _check_keys(raw, {"section_key", "status", "warnings", "n", "offset"}, set(), "item")
        n, off = raw["n"], raw["offset"]
        if not _is_int(n) or not _is_int(off) or n < 0 or off < 0:
            raise _bad("item n and offset must be non-negative integers")
        if not isinstance(raw["warnings"], list):
            raise _bad("item warnings must be a list")
        if len(raw["warnings"]) > len(STAGE_A_FAILURE_WARNINGS):
            raise _bad("item carries too many warnings")
        if raw["status"] == "ok":
            if n > MAX_NODES_PER_ITEM:
                raise _bad(f"item has too many nodes (max {MAX_NODES_PER_ITEM})")
            if off + 2 * n > block.size:
                raise _bad("item offset + 2n falls outside the f64 block")
            if off < cursor:
                raise _bad("ok items must use disjoint f64 ranges in increasing offset order")
            cursor = off + 2 * n
            dist = block[off : off + n].astype(np.float64)
            elev = block[off + n : off + 2 * n].astype(np.float64)
        elif raw["status"] == "failed":
            if n != 0 or off != 0:
                raise _bad("failed item must have n = 0 and offset = 0")
            dist = np.empty(0, dtype=np.float64)
            elev = np.empty(0, dtype=np.float64)
        else:
            raise _bad("status must be 'ok' or 'failed'")
        items.append(TpfItem(raw["section_key"], raw["status"], list(raw["warnings"]), dist, elev, off))

    batch = TpfBatch(
        kind=header["kind"],
        topo_sha256=header["topo_sha256"],
        cutter_version=header["cutter_version"],
        engine=engine,
        items=items,
        sector=header.get("sector"),
        longitudinal_step=header.get("longitudinal_step"),
    )
    if batch.longitudinal_step is not None and not _is_number(batch.longitudinal_step):
        raise _bad("longitudinal_step must be a number")
    if batch.longitudinal_step is not None:
        batch.longitudinal_step = float(batch.longitudinal_step)
    validate_batch(batch)
    return batch


def check_batch_identity(
    batch: TpfBatch, *, topo_sha256: str, cutter_version: str = CUTTER_VERSION
) -> None:
    """409 si el lote es de otra topografía o de otra versión del cortador."""
    if batch.topo_sha256 != topo_sha256:
        raise TopoLocalError("topo_fingerprint_mismatch")
    if batch.cutter_version != cutter_version:
        raise TopoLocalError("cutter_version_mismatch", expected=cutter_version)


def _canonical(obj: Any) -> Any:
    """Flotantes enteros → enteros, para coincidir con ``JSON.stringify``."""
    if isinstance(obj, float) and math.isfinite(obj) and obj.is_integer() and abs(obj) < 1e15:
        return int(obj)
    if isinstance(obj, dict):
        return {k: _canonical(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_canonical(v) for v in obj]
    return obj


def _pack_header(magic: bytes, header: dict[str, Any]) -> bytes:
    try:
        raw = json.dumps(
            _canonical(header), separators=(",", ":"), ensure_ascii=False, allow_nan=False
        ).encode("utf-8")
    except (UnicodeEncodeError, ValueError) as exc:
        raise _bad(f"header cannot be encoded ({exc})") from None
    raw += b" " * ((-len(raw)) % 8)
    return magic + struct.pack("<I", len(raw)) + raw


def encode_tpf1(batch: TpfBatch) -> bytes:
    """Codifica un lote (para pruebas y golden). Los offsets se asignan en orden."""
    validate_batch(batch)
    entries: list[dict[str, Any]] = []
    chunks: list[bytes] = []
    cursor = 0
    for it in batch.items:
        n = it.n
        entries.append(
            {
                "section_key": it.section_key,
                "status": it.status,
                "warnings": list(it.warnings),
                "n": n,
                "offset": cursor if it.status == "ok" else 0,
            }
        )
        if it.status == "ok":
            chunks.append(np.ascontiguousarray(it.distances, dtype="<f8").tobytes())
            chunks.append(np.ascontiguousarray(it.elevations, dtype="<f8").tobytes())
            cursor += 2 * n
    header: dict[str, Any] = {"contract": CONTRACT_NAME, "kind": batch.kind}
    if batch.kind == "station":
        header["sector"] = batch.sector
        header["longitudinal_step"] = batch.longitudinal_step
    header["topo_sha256"] = batch.topo_sha256
    header["cutter_version"] = batch.cutter_version
    header["engine"] = {
        "kind": batch.engine.kind,
        "version": batch.engine.version,
        "fp_mode": batch.engine.fp_mode,
    }
    header["items"] = entries
    return _pack_header(TPF1_MAGIC, header) + b"".join(chunks)


# --------------------------------------------------------------------------- C8


@dataclass
class PlanGrid:
    topo_sha256: str
    grid_key: str
    x0: float
    y0: float
    cell_m: float
    nx: int
    ny: int
    z: np.ndarray  # float32, forma (ny, nx), fila = y creciente; NaN = sin cobertura


def parse_tpg1(body, *, max_body_bytes: Optional[int] = None) -> PlanGrid:
    """Valida y decodifica una grilla ``TPG1``: acepta ``NaN``, rechaza ``±Inf``."""
    buf = body if isinstance(body, bytes) else bytes(body)
    limit = DEFAULT_MAX_PROFILE_BODY_BYTES if max_body_bytes is None else max_body_bytes
    if len(buf) > limit:
        raise TopoLocalError("profile_body_too_large", max_bytes=limit)
    header, start = _load_header(buf, TPG1_MAGIC, "TPG1")
    _check_keys(
        header,
        {"contract", "topo_sha256", "grid_key", "x0", "y0", "cell_m", "nx", "ny"},
        set(),
        "TPG1 header",
    )
    if header["contract"] != PLAN_GRID_CONTRACT_NAME:
        raise _bad(f"unsupported contract {header['contract']!r}")
    sha = header["topo_sha256"]
    if not isinstance(sha, str) or not _HEX64.fullmatch(sha):
        raise _bad("topo_sha256 must be 64 lowercase hex chars")
    key = header["grid_key"]
    if not isinstance(key, str) or not key:
        raise _bad("grid_key must be a non-empty string")
    for name in ("x0", "y0", "cell_m"):
        if not _is_number(header[name]) or not math.isfinite(header[name]):
            raise _bad(f"{name} must be a finite number")
    if header["cell_m"] <= 0:
        raise _bad("cell_m must be positive")
    nx, ny = header["nx"], header["ny"]
    if not _is_int(nx) or not _is_int(ny) or nx < 1 or ny < 1:
        raise _bad("nx and ny must be positive integers")
    if nx * ny > PLAN_GRID_MAX_NODES:
        raise _bad(f"grid exceeds {PLAN_GRID_MAX_NODES} nodes")
    if len(buf) - start != 4 * nx * ny:
        raise _bad("f32 payload size does not match nx*ny")
    z = np.frombuffer(buf, dtype="<f4", offset=start, count=nx * ny).astype(np.float32).reshape(ny, nx)
    if np.isinf(z).any():
        raise _bad("grid contains +/-Inf (only NaN is allowed)")
    return PlanGrid(sha, key, float(header["x0"]), float(header["y0"]), float(header["cell_m"]), nx, ny, z)


def encode_tpg1(grid: PlanGrid) -> bytes:
    """Codifica una grilla (para pruebas)."""
    header = {
        "contract": PLAN_GRID_CONTRACT_NAME,
        "topo_sha256": grid.topo_sha256,
        "grid_key": grid.grid_key,
        "x0": grid.x0,
        "y0": grid.y0,
        "cell_m": grid.cell_m,
        "nx": grid.nx,
        "ny": grid.ny,
    }
    return _pack_header(TPG1_MAGIC, header) + np.ascontiguousarray(grid.z, dtype="<f4").tobytes()


__all__: Sequence[str] = [
    "CUTTER_VERSION", "TPF1_MAGIC", "TPG1_MAGIC", "ENDPOINT_TOLERANCE_M", "NODE_DISTANCE_DECIMALS",
    "MERGE_SCALE", "PROFILE_RESOLUTION_M", "PLAN_GRID_MAX_NODES", "MAX_PROFILE_ITEMS",
    "MAX_NODES_PER_ITEM", "MAX_REGISTER_INT", "MAX_ENGINE_VERSION_CHARS", "MAX_PROFILE_BODY_MB", "ENGINE_FP_MODE", "CONTRACT_NAME",
    "PLAN_GRID_CONTRACT_NAME", "DEFAULT_MAX_PROFILE_BODY_BYTES", "STAGE_A_FAILURE_WARNINGS",
    "ERROR_CODES", "ERROR_STATUS", "TopoLocalError", "TopoBounds", "EngineInfo", "TopoLocalRegister",
    "section_key", "plan_grid_key", "TpfItem", "TpfBatch", "PlanGrid", "validate_batch", "parse_tpf1",
    "check_batch_identity", "encode_tpf1", "parse_tpg1", "encode_tpg1",
]
