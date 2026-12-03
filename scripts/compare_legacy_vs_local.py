#!/usr/bin/env python
"""F6.3 — paridad de resultados y exportes: topografía en el servidor vs topografía local.

Ejecuta EN PROCESO (``TestClient`` de FastAPI sobre una BD temporal aislada; nunca
``data/conciliacion.db``) dos sesiones con las mismas secciones y el mismo diseño:

* **A, heredada**: ``design.stl`` y ``topo.stl`` subidos con ``POST /meshes/upload``.
* **B, local**: ``design.stl`` subido y la topografía registrada como ``local:<sha256>``
  (``PUT /topo/local``). Los perfiles ``TPF1`` de las secciones, las estaciones del mapa de calor
  y la grilla de planta ``TPG1`` los emite el **motor wasm real** de la web (los mismos
  ``encodeTpf1``/``encodeTpg1`` que usan ``sync.ts`` y ``heatmapStations.ts``) mediante un script
  auxiliar de Node que vive fuera del repo (``--emitter``, ver ``--help``).

Luego ejecuta ``POST /process``, el mapa de calor y los exportes (Excel, Word, PDF, imágenes, DXF)
en las dos sesiones y compara:

=====================  ======================================================================
``results``            mismas filas; estados idénticos; numéricos con |Δ| <= 1e-6
``extraction_cache``   92 + 92 extracciones; |Δ| <= 1e-6
Excel                  celda a celda (valores, fórmulas, hojas, dimensiones)
Word / PDF             texto extraído igual (fecha/hora impresa distinta: informativa)
imágenes               mismos nombres y cantidad (píxeles: solo informativo)
DXF                    entidad a entidad, |Δ| <= 1e-6
mapa de calor          ``cells`` con |Δ| <= 1e-6
=====================  ======================================================================

``generated_at`` (``api/routers/export.py::_report_meta``) se congela antes de exportar. El
relieve de planta de los informes con topo local sale de la grilla ``TPG1`` del navegador (no de
``plan_surface_from_mesh``): sus imágenes pueden diferir en píxeles y se informa la diferencia de
la grilla en metros (p95/máximo) sin tratarla como bloqueante.

Gravedad:

* **BLOQUEANTE**: cualquier diferencia de estado de cumplimiento, de estructura (filas, claves,
  nombres o cantidad de imágenes, entidades) o de valor fuera de tolerancia en ``results``,
  ``extraction_cache``, Excel, Word, PDF, DXF y ``cells``; y cualquier error de ejecución.
* **INFORMATIVA**: píxeles de imágenes, grilla de planta, resto del payload del mapa de calor, y
  en Word/PDF un bloque o página que solo difiere en fecha/hora impresa (cruce de minuto o de día).
  Antes de comparar Word/PDF se normalizan ``dd/mm/aaaa HH:MM[:SS]``, ``dd/mm/aaaa`` y ``HH:MM``
  sueltas solo tras una palabra de generación (ver ``normalize_fecha_hora``).

Salida: informe Markdown (``--report``) y código de salida 0 sin discrepancias bloqueantes, 1 con
ellas, 2 si el script no pudo completar la comparación.

Uso (desde la raíz del repo, con el Python del ``.venv``)::

    systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0 \\
        env -u PYTHONPATH PYTHONPATH=$WT $VENV/bin/python scripts/compare_legacy_vs_local.py \\
        --real "$TOPO_REAL_DIR"
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import io
import json
import logging
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import traceback
import zipfile
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Tuple

REPO_ROOT = Path(__file__).resolve().parents[1]
NUM_TOL = 1e-6
API = "/api/v1"
FROZEN_GENERATED_AT = "2000-01-01T00:00:00-03:00"
REAL_SETTINGS = {  # los de la sesión real (probes/M1-backend/settings.json)
    "process": {"resolution": 0.1, "face_threshold": 30.0, "berm_threshold": 10.0},
    "tolerances": {
        "bench_height": {"neg": 2.0, "pos": 2.0},
        "face_angle": {"neg": 5.0, "pos": 5.0},
        "berm_width": {"min": 7.0},
        "inter_ramp_angle": {"neg": 3.0, "pos": 2.0},
        "overall_angle": {"neg": 2.0, "pos": 2.0},
        "crest_toe_deviation": {"neg": 1.0, "pos": 1.0},
    },
    "blast": {"rock_density_tm3": 2.7, "height_fallback_m": 15.0, "sector_density": {}},
}
PROFILE_BATCH_SIZE = 16  # web/src/localTopo/sync.ts
HEATMAP_STEP = 2.0
HEATMAP_VSTEP = 1.0
BLOCKING = "BLOQUEANTE"
INFO = "informativa"


# --------------------------------------------------------------------------- resultados


@dataclass
class Finding:
    severity: str
    message: str


@dataclass
class Artifact:
    name: str
    checked: str = ""
    findings: List[Finding] = field(default_factory=list)
    notes: List[str] = field(default_factory=list)
    max_abs: float = 0.0
    seconds: float = 0.0

    def add(self, severity: str, message: str) -> None:
        self.findings.append(Finding(severity, message))

    @property
    def blocking(self) -> int:
        return sum(1 for f in self.findings if f.severity == BLOCKING)

    @property
    def info(self) -> int:
        return sum(1 for f in self.findings if f.severity == INFO)


# --------------------------------------------------------------------------- comparación genérica


class Diff:
    """Acumula diferencias de ``deep_compare`` con conteo exacto y detalle acotado."""

    def __init__(self, tol: float = NUM_TOL, status_keys: Callable[[str], bool] = lambda k: False):
        self.tol = tol
        self.is_status = status_keys
        self.items: List[Tuple[str, str, Any, Any, bool]] = []  # path, kind, a, b, is_status
        self.max_abs = 0.0
        self.compared_numbers = 0

    def compare(self, a: Any, b: Any, path: str = "$", key: str = "") -> None:
        status = self.is_status(key)
        if a is None or b is None or isinstance(a, bool) or isinstance(b, bool):
            if a != b:
                self.items.append((path, "valor", a, b, status))
        elif isinstance(a, (int, float)) and isinstance(b, (int, float)):
            self.compared_numbers += 1
            if math.isnan(a) or math.isnan(b):
                if not (math.isnan(a) and math.isnan(b)):
                    self.items.append((path, "NaN", a, b, status))
                return
            if math.isinf(a) or math.isinf(b):
                if a != b:
                    self.items.append((path, "inf", a, b, status))
                return
            delta = abs(a - b)
            self.max_abs = max(self.max_abs, delta)
            if delta > self.tol or status and a != b:
                self.items.append((path, f"|Δ|={delta:.3e}", a, b, status))
        elif isinstance(a, dict) and isinstance(b, dict):
            if set(a) != set(b):
                self.items.append((path, "claves", sorted(set(a) - set(b)), sorted(set(b) - set(a)), status))
            for k in a:
                if k in b:
                    self.compare(a[k], b[k], f"{path}.{k}", k)
        elif isinstance(a, (list, tuple)) and isinstance(b, (list, tuple)):
            if len(a) != len(b):
                self.items.append((path, "largo", len(a), len(b), status))
            for i, (x, y) in enumerate(zip(a, b)):
                self.compare(x, y, f"{path}[{i}]", key)
        else:
            if a != b:
                self.items.append((path, "valor", a, b, status))


def fmt(v: Any, limit: int = 80) -> str:
    s = repr(v)
    return s if len(s) <= limit else s[: limit - 1] + "…"


def add_diff(art: Artifact, diff: Diff, severity_nonstatus: str = BLOCKING, limit: int = 25, label: str = "") -> None:
    """Vuelca ``diff`` en ``art``: los de estado son siempre BLOQUEANTES."""
    art.max_abs = max(art.max_abs, diff.max_abs)
    n_status = sum(1 for it in diff.items if it[4])
    for path, kind, a, b, status in diff.items[:limit]:
        sev = BLOCKING if status else severity_nonstatus
        art.add(sev, f"{label}{path}: {kind}; heredado={fmt(a)} local={fmt(b)}{' [ESTADO]' if status else ''}")
    rest = len(diff.items) - min(limit, len(diff.items))
    if rest > 0:
        # Las restantes cuentan: se agrupan en un solo hallazgo con el número exacto.
        statuses = max(0, n_status - sum(1 for it in diff.items[:limit] if it[4]))
        if statuses:
            art.add(BLOCKING, f"{label}…{statuses} diferencias de ESTADO más (no listadas)")
        if rest - statuses > 0:
            art.add(severity_nonstatus, f"{label}…{rest - statuses} diferencias más (no listadas)")


# --------------------------------------------------------------------------- motor wasm (subproceso)


class Emitter:
    """Subproceso Node con el motor wasm real (``emit_engine.mjs``): JSON por líneas."""

    def __init__(self, script: Path, wt: Path):
        env = dict(os.environ, TOPO_WT=str(wt))
        self.proc = subprocess.Popen(
            ["node", str(script)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=sys.stderr,
            text=True, env=env, bufsize=1,
        )

    def call(self, **msg: Any) -> Dict[str, Any]:
        assert self.proc.stdin and self.proc.stdout
        self.proc.stdin.write(json.dumps(msg) + "\n")
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        if not line:
            raise RuntimeError("el emisor del motor terminó sin responder")
        out = json.loads(line)
        if not out.get("ok"):
            raise RuntimeError(f"emisor: {out.get('code')}: {out.get('error')}")
        return out

    def close(self) -> None:
        try:
            if self.proc.poll() is None:
                self.call(op="quit")
        except Exception:
            pass
        try:
            self.proc.wait(timeout=10)
        except Exception:
            self.proc.kill()


def find_emitter(arg: Optional[str]) -> Path:
    cands: List[Path] = []
    if arg:
        cands.append(Path(arg))
    if os.environ.get("TOPO_ENGINE_EMITTER"):
        cands.append(Path(os.environ["TOPO_ENGINE_EMITTER"]))
    cands.append(REPO_ROOT.parent / "46-conciliacion-geo-v02" / ".sandbox" / "local-topo" / "probes" / "F6" / "emit_engine.mjs")
    for c in cands:
        if c.is_file():
            return c
    raise SystemExit(
        "No se encontró el emisor del motor (emit_engine.mjs). Se busca en --emitter, en "
        "$TOPO_ENGINE_EMITTER y en .sandbox/local-topo/probes/F6/ (build_emitter.sh lo genera)."
    )


# --------------------------------------------------------------------------- extracción de contenido


def docx_text(data: bytes) -> Tuple[List[str], List[str]]:
    import docx
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    doc = docx.Document(io.BytesIO(data))
    lines: List[str] = []

    def walk(container, parent) -> None:
        for child in container.iterchildren():
            tag = child.tag.rsplit("}", 1)[-1]
            if tag == "p":
                lines.append(Paragraph(child, parent).text)
            elif tag == "tbl":
                for row in Table(child, parent).rows:
                    lines.append(" | ".join(c.text.replace("\n", " / ") for c in row.cells))

    walk(doc.element.body, doc)
    for i, section in enumerate(doc.sections):
        for part_name in ("header", "footer", "first_page_header", "first_page_footer"):
            part = getattr(section, part_name, None)
            if part is not None and not part.is_linked_to_previous:
                lines.append(f"[{part_name} {i}] " + " / ".join(p.text for p in part.paragraphs))
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        media = sorted(n for n in zf.namelist() if n.startswith("word/media/"))
    return lines, media


def pdf_text(data: bytes) -> Tuple[List[str], List[int]]:
    from pypdf import PdfReader

    reader = PdfReader(io.BytesIO(data))
    pages: List[str] = []
    images: List[int] = []
    for page in reader.pages:
        pages.append(" ".join((page.extract_text() or "").split()))
        try:
            images.append(len(page.images))
        except Exception:
            images.append(-1)
    return pages, images


def dxf_entities(data: bytes) -> Tuple[List[Tuple[Any, ...]], Dict[str, Any]]:
    import ezdxf

    doc = ezdxf.read(io.StringIO(data.decode("utf-8", errors="replace")))

    def plain(v: Any) -> Any:
        if hasattr(v, "xyz"):
            return [float(c) for c in v.xyz]
        if hasattr(v, "x") and hasattr(v, "y"):
            return [float(v.x), float(v.y)]
        if isinstance(v, (list, tuple)):
            return [plain(x) for x in v]
        return v

    ents: List[Tuple[Any, ...]] = []
    for e in doc.modelspace():
        t = e.dxftype()
        attribs = {k: plain(v) for k, v in e.dxf.all_existing_dxf_attribs().items() if k not in ("handle", "owner")}
        extra: Any = None
        if t == "LWPOLYLINE":
            extra = [[float(c) for c in p] for p in e.get_points()]
        elif t == "POLYLINE":
            extra = [plain(v.dxf.location) for v in e.vertices]
        elif t == "MTEXT":
            extra = e.text
        elif t == "SPLINE":
            extra = [plain(list(e.control_points)), list(e.knots)]
        ents.append((t, attribs, extra))
    layers = {l.dxf.name: {"color": l.dxf.color} for l in doc.layers}
    return ents, layers


def png_array(data: bytes):
    import numpy as np
    from PIL import Image

    with Image.open(io.BytesIO(data)) as im:
        return np.asarray(im.convert("RGBA"), dtype=np.int16)


# --------------------------------------------------------------------------- fechas y horas impresas

# Las dos corridas pueden cruzar un cambio de minuto o de día: la hora de «calculado en la vista 3D»
# y la fecha de portada no son datos. Solo se normalizan estas formas: ``dd/mm/aaaa HH:MM[:SS]``,
# ``dd/mm/aaaa`` y ``HH:MM`` sueltas cuando van tras una palabra de generación («Generado a las
# 08:15»). Una ``HH:MM`` suelta en cualquier otro contexto es un dato y se compara tal cual.
FH_MARK, F_MARK, H_MARK = "<FECHA-HORA>", "<FECHA>", "<HORA>"
_TIEMPO_RE = re.compile(
    r"(?P<fh>\b\d{2}/\d{2}/\d{4}\s+\d{1,2}:\d{2}(?::\d{2})?\b)"
    r"|(?P<f>\b\d{2}/\d{2}/\d{4}\b)"
    r"|(?i:(?P<kw>\b(?:generad[oa]s?|calculad[oa]s?|emitid[oa]s?|impres[oa]s?)\b)"
    r"(?P<sep>[^\n\d]{0,20}?)\d{1,2}:\d{2}(?::\d{2})?\b)"
)


def fecha_hora_tokens(text: str) -> List[str]:
    """Fechas y horas impresas en ``text``, tal como aparecen (para los mensajes)."""
    return [m.group(0) for m in _TIEMPO_RE.finditer(text)]


def normalize_fecha_hora(text: str) -> str:
    """Sustituye fechas y horas impresas por marcadores: textos que solo difieren en ellas quedan iguales."""

    def repl(m: "re.Match[str]") -> str:
        if m.group("fh"):
            return FH_MARK
        if m.group("f"):
            return F_MARK
        return f"{m.group('kw')}{m.group('sep')}{H_MARK}"

    return _TIEMPO_RE.sub(repl, text)


def first_diff(x: str, y: str) -> Tuple[int, str, str]:
    """Posición de la primera diferencia y un extracto alrededor de ella en cada texto."""
    k = next((j for j in range(min(len(x), len(y))) if x[j] != y[j]), min(len(x), len(y)))
    return k, x[max(0, k - 30):k + 50], y[max(0, k - 30):k + 50]


# --------------------------------------------------------------------------- comparadores


def compare_results(rows_a: List[Dict], rows_b: List[Dict], expected: Optional[int]) -> Artifact:
    art = Artifact("results", f"{len(rows_a)} filas heredadas / {len(rows_b)} locales")
    if expected is not None and len(rows_a) != expected:
        art.add(INFO, f"filas heredadas = {len(rows_a)}, el plan esperaba {expected}")
    if len(rows_a) != len(rows_b):
        art.add(BLOCKING, f"nº de filas distinto: heredado={len(rows_a)} local={len(rows_b)}")
    diff = Diff(status_keys=lambda k: k.endswith("_status") or k in ("type", "status", "compliance", "overall_status"))
    diff.compare(rows_a, rows_b, "results")
    art.notes.append(f"{diff.compared_numbers} valores numéricos comparados; máx |Δ| = {diff.max_abs:.3e}")
    add_diff(art, diff)
    return art


def compare_extraction(a: Dict[Tuple[str, str], Any], b: Dict[Tuple[str, str], Any]) -> Artifact:
    n_design = sum(1 for k in a if k[1] == "design")
    n_topo = sum(1 for k in a if k[1] == "topo")
    art = Artifact("extraction_cache", f"{n_design} diseño + {n_topo} topo heredados / "
                   f"{sum(1 for k in b if k[1] == 'design')}+{sum(1 for k in b if k[1] == 'topo')} locales")
    if set(a) != set(b):
        art.add(BLOCKING, f"claves distintas: solo heredado={sorted(set(a) - set(b))[:10]} solo local={sorted(set(b) - set(a))[:10]}")
    diff = Diff(status_keys=lambda k: k.endswith("_status") or k in ("type", "status"))
    for key in sorted(set(a) & set(b)):
        diff.compare(a[key], b[key], f"{key[0]}/{key[1]}")
    art.notes.append(f"{diff.compared_numbers} valores numéricos comparados; máx |Δ| = {diff.max_abs:.3e}")
    add_diff(art, diff)
    return art


def compare_excel(a: bytes, b: bytes) -> Artifact:
    import openpyxl

    art = Artifact("Excel")
    wa = openpyxl.load_workbook(io.BytesIO(a))
    wb = openpyxl.load_workbook(io.BytesIO(b))
    if wa.sheetnames != wb.sheetnames:
        art.add(BLOCKING, f"hojas distintas: {wa.sheetnames} vs {wb.sheetnames}")
    cells = 0
    diff = Diff()
    for name in [n for n in wa.sheetnames if n in wb.sheetnames]:
        sa, sb = wa[name], wb[name]
        if (sa.max_row, sa.max_column) != (sb.max_row, sb.max_column):
            art.add(BLOCKING, f"[{name}] dimensiones {sa.max_row}x{sa.max_column} vs {sb.max_row}x{sb.max_column}")
        if len(sa._images) != len(sb._images) or len(getattr(sa, "_charts", [])) != len(getattr(sb, "_charts", [])):
            art.add(BLOCKING, f"[{name}] imágenes/gráficos: {len(sa._images)}/{len(sa._charts)} vs {len(sb._images)}/{len(sb._charts)}")
        if sorted(map(str, sa.merged_cells.ranges)) != sorted(map(str, sb.merged_cells.ranges)):
            art.add(BLOCKING, f"[{name}] celdas combinadas distintas")
        for r in range(1, max(sa.max_row, sb.max_row) + 1):
            for c in range(1, max(sa.max_column, sb.max_column) + 1):
                va, vb = sa.cell(r, c).value, sb.cell(r, c).value
                if va is None and vb is None:
                    continue
                cells += 1
                diff.compare(va, vb, f"{name}!{sa.cell(r, c).coordinate}")
    art.checked = f"{len(wa.sheetnames)} hojas, {cells} celdas con contenido"
    art.notes.append(f"{diff.compared_numbers} celdas numéricas; máx |Δ| = {diff.max_abs:.3e}")
    add_diff(art, diff)
    return art


def compare_word(a: bytes, b: bytes) -> Artifact:
    art = Artifact("Word")
    la, ma = docx_text(a)
    lb, mb = docx_text(b)
    art.checked = f"{len(la)} bloques de texto, {len(ma)} imágenes incrustadas"
    art.notes.append(
        f"bloques que mencionan «calor»: heredado={sum('calor' in x.lower() for x in la)} local={sum('calor' in x.lower() for x in lb)}"
    )
    if len(la) != len(lb):
        art.add(BLOCKING, f"nº de bloques de texto: {len(la)} vs {len(lb)}")
    shown = n_diff = n_time = 0
    for i, (x, y) in enumerate(zip(la, lb)):
        if x == y:
            continue
        nx, ny = normalize_fecha_hora(x), normalize_fecha_hora(y)
        if nx == ny:  # solo cambió la fecha/hora impresa
            n_time += 1
            if n_time <= 25:
                art.add(INFO, f"bloque {i}: solo difiere la fecha/hora impresa; "
                              f"heredado={fecha_hora_tokens(x)} local={fecha_hora_tokens(y)}")
            continue
        n_diff += 1
        if shown < 25:
            shown += 1
            k, ex, ey = first_diff(nx, ny)
            art.add(BLOCKING, f"bloque {i}: primera diferencia en el carácter {k} (texto normalizado): "
                              f"heredado=…{ex!r} local=…{ey!r}")
    if n_diff > shown:
        art.add(BLOCKING, f"…{n_diff - shown} bloques de texto distintos más")
    if n_time > 25:
        art.add(INFO, f"…{n_time - 25} bloques más con solo fecha/hora impresa distinta")
    art.notes.append(f"bloques con solo fecha/hora impresa distinta (informativos): {n_time}")
    if len(ma) != len(mb):
        art.add(BLOCKING, f"imágenes incrustadas: {len(ma)} vs {len(mb)}")
    return art


def compare_pdf(a: bytes, b: bytes) -> Artifact:
    art = Artifact("PDF")
    pa, ia = pdf_text(a)
    pb, ib = pdf_text(b)
    art.checked = f"{len(pa)} páginas, {sum(len(p) for p in pa)} caracteres"
    art.notes.append(
        f"páginas que mencionan «calor»: heredado={sum('calor' in x.lower() for x in pa)} local={sum('calor' in x.lower() for x in pb)}"
    )
    if len(pa) != len(pb):
        art.add(BLOCKING, f"nº de páginas: {len(pa)} vs {len(pb)}")
    shown = n_diff = n_time = 0
    for i, (x, y) in enumerate(zip(pa, pb)):
        if x == y:
            continue
        nx, ny = normalize_fecha_hora(x), normalize_fecha_hora(y)
        if nx == ny:  # solo cambió la fecha/hora impresa
            n_time += 1
            if n_time <= 10:
                art.add(INFO, f"página {i + 1}: solo difiere la fecha/hora impresa; "
                              f"heredado={fecha_hora_tokens(x)} local={fecha_hora_tokens(y)}")
            continue
        n_diff += 1
        if shown < 10:
            shown += 1
            k, ex, ey = first_diff(nx, ny)
            art.add(BLOCKING, f"página {i + 1}: primera diferencia en el carácter {k} (texto normalizado): "
                              f"heredado=…{ex!r} local=…{ey!r}")
    if n_diff > shown:
        art.add(BLOCKING, f"…{n_diff - shown} páginas distintas más")
    if n_time > 10:
        art.add(INFO, f"…{n_time - 10} páginas más con solo fecha/hora impresa distinta")
    art.notes.append(f"páginas con solo fecha/hora impresa distinta (informativas): {n_time}")
    if ia != ib:
        art.add(INFO, f"imágenes por página: {ia} vs {ib}")
    return art


def compare_images(a: bytes, b: bytes) -> Tuple[Artifact, List[Dict[str, Any]]]:
    import numpy as np

    art = Artifact("imágenes")
    za, zb = zipfile.ZipFile(io.BytesIO(a)), zipfile.ZipFile(io.BytesIO(b))
    na, nb = sorted(za.namelist()), sorted(zb.namelist())
    art.checked = f"{len(na)} imágenes heredadas / {len(nb)} locales"
    if len(na) != len(nb):
        art.add(BLOCKING, f"cantidad de imágenes: {len(na)} vs {len(nb)}")
    if na != nb:
        art.add(BLOCKING, f"nombres distintos: solo heredado={sorted(set(na) - set(nb))[:10]} solo local={sorted(set(nb) - set(na))[:10]}")
    rows: List[Dict[str, Any]] = []
    identical = 0
    for name in sorted(set(na) & set(nb)):
        ba, bb = za.read(name), zb.read(name)
        if ba == bb:
            identical += 1
            continue
        try:
            xa, xb = png_array(ba), png_array(bb)
        except Exception as exc:  # no es PNG
            rows.append({"name": name, "same_shape": None, "note": f"no se pudo abrir: {exc}"})
            continue
        if xa.shape != xb.shape:
            rows.append({"name": name, "same_shape": False, "shape_a": xa.shape, "shape_b": xb.shape})
            continue
        d = np.abs(xa - xb).max(axis=2)
        rows.append({"name": name, "same_shape": True, "max_diff": int(d.max()), "pct_pixels": float((d > 0).mean() * 100)})
    art.notes.append(f"{identical} de {len(set(na) & set(nb))} imágenes idénticas byte a byte; {len(rows)} con diferencia de píxeles")
    return art, rows


def compare_dxf(a: bytes, b: bytes) -> Artifact:
    art = Artifact("DXF")
    ea, la = dxf_entities(a)
    eb, lb = dxf_entities(b)
    art.checked = f"{len(ea)} entidades heredadas / {len(eb)} locales; {len(la)} capas"
    if len(ea) != len(eb):
        art.add(BLOCKING, f"nº de entidades: {len(ea)} vs {len(eb)}")
    if la != lb:
        art.add(BLOCKING, f"capas distintas: {la} vs {lb}")
    diff = Diff()
    for i, (x, y) in enumerate(zip(ea, eb)):
        if x[0] != y[0]:
            diff.items.append((f"entidad[{i}]", "tipo", x[0], y[0], False))
            continue
        diff.compare(x[1], y[1], f"entidad[{i}]<{x[0]}>.dxf")
        diff.compare(x[2], y[2], f"entidad[{i}]<{x[0]}>.datos")
    art.notes.append(f"{diff.compared_numbers} valores numéricos; máx |Δ| = {diff.max_abs:.3e}")
    add_diff(art, diff)
    return art


def compare_heatmap(pa: Dict[str, Any], pb: Dict[str, Any]) -> Artifact:
    art = Artifact("mapa de calor (cells)")
    ca, cb = pa.get("cells") or [], pb.get("cells") or []
    art.checked = f"{len(ca)} celdas heredadas / {len(cb)} locales"
    if not ca:
        art.add(BLOCKING, "el mapa de calor heredado no tiene celdas")
    diff = Diff()
    diff.compare(ca, cb, "cells")
    art.notes.append(f"{diff.compared_numbers} valores numéricos; máx |Δ| = {diff.max_abs:.3e}")
    add_diff(art, diff)
    # Resto del payload (informativo): vértices/caras dependen del drapeado (drape_source=client).
    skip = {"cells", "vertices", "faces", "drape_source", "drape_lift_m"}
    rest = Diff()
    rest.compare({k: v for k, v in pa.items() if k not in skip}, {k: v for k, v in pb.items() if k not in skip}, "payload")
    add_diff(art, rest, severity_nonstatus=INFO, label="[resto] ")
    art.notes.append(
        f"vértices: heredado={len((pa.get('vertices') or {}).get('x', []))} local={len((pb.get('vertices') or {}).get('x', []))}; "
        f"drape_source heredado={pa.get('drape_source')!r} local={pb.get('drape_source')!r}"
    )
    return art


def percentiles(values) -> Dict[str, float]:
    import numpy as np

    if len(values) == 0:
        return {"p50": 0.0, "p95": 0.0, "p99": 0.0, "max": 0.0}
    return {k: float(np.percentile(values, q)) for k, q in (("p50", 50), ("p95", 95), ("p99", 99))} | {"max": float(np.max(values))}



# --------------------------------------------------------------------------- autoprueba de los comparadores


def self_test() -> List[Tuple[str, bool, str]]:
    """Control negativo: cada comparador debe detectar una diferencia sembrada y aceptar una dentro de tolerancia."""
    out: List[Tuple[str, bool, str]] = []

    def check(name: str, art: Artifact, blocking: bool) -> None:
        ok = (art.blocking > 0) == blocking
        out.append((name, ok, f"bloqueantes={art.blocking}, informativas={art.info}"))

    row = {"section": "S-01", "bench_num": 1, "height_design": 15.0, "height_real": 14.2, "height_status": "CUMPLE", "type": "MATCH"}
    base = [row]
    check("results idénticos", compare_results(base, copy.deepcopy(base), None), False)
    changed = copy.deepcopy(base)
    changed[0]["height_status"] = "NO CUMPLE"
    a = compare_results(base, changed, None)
    check("results: cambio de estado", a, True)
    out.append(("results: el cambio de estado se marca [ESTADO]", any("[ESTADO]" in f.message for f in a.findings), ""))
    changed = copy.deepcopy(base)
    changed[0]["height_real"] += 1e-5
    check("results: Δ = 1e-5 (> tolerancia)", compare_results(base, changed, None), True)
    changed[0]["height_real"] = base[0]["height_real"] + 5e-7
    check("results: Δ = 5e-7 (dentro de tolerancia)", compare_results(base, changed, None), False)
    check("results: fila de menos", compare_results(base, [], None), True)
    ext = {("S-01", "design"): {"benches": [{"crest_elevation": 3100.0}]}}
    bad = {("S-01", "design"): {"benches": [{"crest_elevation": 3100.00001}]}}
    check("extraction: Δ = 1e-5", compare_extraction(ext, bad), True)
    check("extraction: clave de menos", compare_extraction(ext, {}), True)
    hm = {"cells": [{"dev": 1.0, "x": 2.0}], "summary": {"n": 1}, "vertices": {"x": [0.0]}}
    check("heatmap: idéntico", compare_heatmap(hm, copy.deepcopy(hm)), False)
    check("heatmap: celda con Δ = 1e-5", compare_heatmap(hm, {**hm, "cells": [{"dev": 1.00001, "x": 2.0}]}), True)
    check("heatmap: nº de celdas", compare_heatmap(hm, {**hm, "cells": []}), True)
    check("heatmap: vértices distintos no bloquean", compare_heatmap(hm, {**hm, "vertices": {"x": [9.0]}}), False)

    import docx
    import openpyxl

    def xlsx(v: float) -> bytes:
        wb = openpyxl.Workbook()
        wb.active["A1"] = "x"
        wb.active["B2"] = v
        buf = io.BytesIO()
        wb.save(buf)
        return buf.getvalue()

    check("Excel idéntico", compare_excel(xlsx(1.0), xlsx(1.0)), False)
    check("Excel: celda con Δ = 1e-5", compare_excel(xlsx(1.0), xlsx(1.00001)), True)

    def word(text: str) -> bytes:
        d = docx.Document()
        d.add_paragraph(text)
        buf = io.BytesIO()
        d.save(buf)
        return buf.getvalue()

    check("Word idéntico", compare_word(word("Cumple 3"), word("Cumple 3")), False)
    check("Word: texto distinto", compare_word(word("Cumple 3"), word("No cumple 3")), True)

    from reportlab.pdfgen import canvas

    def pdf(text: str) -> bytes:
        buf = io.BytesIO()
        c = canvas.Canvas(buf)
        c.drawString(72, 720, text)
        c.save()
        return buf.getvalue()

    check("PDF idéntico", compare_pdf(pdf("Cumple 3"), pdf("Cumple 3")), False)
    check("PDF: texto distinto", compare_pdf(pdf("Cumple 3"), pdf("No cumple 3")), True)

    # Fecha/hora impresa (cruce de minuto o de día): no bloquea y queda INFORMATIVA; otra diferencia sí bloquea.
    def celdas(n: str, stamp: str) -> str:
        return (f"Celdas por clase — Dentro de tolerancia (≤1 m): {n}, Faltante leve (1–1,8 m): 90. "
                f"Resultado calculado en la vista 3D ({stamp}).")

    t1, t2 = "02/12/2026 08:15", "02/12/2026 08:16"
    w_hora = compare_word(word(celdas("2\u202f717", t1)), word(celdas("2\u202f717", t2)))
    check("Word: mismo texto con distinta hora → 0 bloqueantes", w_hora, False)
    out.append(("Word: la hora distinta queda INFORMATIVA", w_hora.blocking == 0 and w_hora.info >= 1,
                f"informativas={w_hora.info}"))
    check("Word: mismo texto con distinto nº de celdas → bloqueante",
          compare_word(word(celdas("2\u202f717", t1)), word(celdas("2\u202f716", t1))), True)
    check("Word: distinto nº de celdas y otra hora → bloqueante",
          compare_word(word(celdas("2\u202f717", t1)), word(celdas("2\u202f716", t2))), True)
    check("Word: cambio de día en la portada → 0 bloqueantes",
          compare_word(word("Fecha 01/12/2026"), word("Fecha 02/12/2026")), False)
    check("Word: «Generado a las» HH:MM → 0 bloqueantes",
          compare_word(word("Generado a las 08:15"), word("Generado a las 08:16")), False)
    check("Word: HH:MM de dato (sin palabra de generación) → bloqueante",
          compare_word(word("Voladura a las 08:15"), word("Voladura a las 08:16")), True)

    p_t1 = "Resultado calculado en la vista 3D (02/12/2026 08:15); celdas 2717."
    p_t2 = p_t1.replace("08:15", "08:16")
    p_hora = compare_pdf(pdf(p_t1), pdf(p_t2))
    check("PDF: mismo texto con distinta hora → 0 bloqueantes", p_hora, False)
    out.append(("PDF: la hora distinta queda INFORMATIVA", p_hora.blocking == 0 and p_hora.info >= 1,
                f"informativas={p_hora.info}"))
    check("PDF: mismo texto con distinto nº de celdas → bloqueante",
          compare_pdf(pdf(p_t1), pdf(p_t1.replace("2717", "2716"))), True)
    check("PDF: distinto nº de celdas y otra hora → bloqueante",
          compare_pdf(pdf(p_t1), pdf(p_t2.replace("2717", "2716"))), True)

    out.append(("normalización: dd/mm/aaaa HH:MM → <FECHA-HORA>",
                normalize_fecha_hora("(02/12/2026 08:15)") == "(<FECHA-HORA>)", ""))
    out.append(("normalización: dd/mm/aaaa → <FECHA>",
                normalize_fecha_hora("Fecha 02/12/2026") == "Fecha <FECHA>", ""))
    out.append(("normalización: HH:MM tras «Generado» → <HORA>",
                normalize_fecha_hora("Generado a las 08:15") == "Generado a las <HORA>", ""))
    out.append(("normalización: HH:MM de dato no se toca",
                normalize_fecha_hora("Voladura a las 08:15") == "Voladura a las 08:15", ""))

    from PIL import Image

    def png(color: int) -> bytes:
        buf = io.BytesIO()
        Image.new("RGB", (8, 8), (color, 0, 0)).save(buf, "PNG")
        return buf.getvalue()

    def zipped(files: Dict[str, bytes]) -> bytes:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            for k, v in files.items():
                zf.writestr(k, v)
        return buf.getvalue()

    check("imágenes: mismos nombres, píxeles distintos (informativo)", compare_images(zipped({"plano.png": png(1)}), zipped({"plano.png": png(9)}))[0], False)
    check("imágenes: nombre distinto", compare_images(zipped({"a.png": png(1)}), zipped({"b.png": png(1)}))[0], True)
    check("imágenes: cantidad distinta", compare_images(zipped({"a.png": png(1)}), zipped({"a.png": png(1), "b.png": png(1)}))[0], True)

    import ezdxf

    def dxf(x: float) -> bytes:
        d = ezdxf.new("R2010")
        d.layers.add("L", color=3)
        d.modelspace().add_line((0, 0, 0), (x, 1, 2), dxfattribs={"layer": "L"})
        buf = io.StringIO()
        d.write(buf)
        return buf.getvalue().encode()

    check("DXF idéntico", compare_dxf(dxf(5.0), dxf(5.0)), False)
    check("DXF: Δ = 1e-5", compare_dxf(dxf(5.0), dxf(5.00001)), True)
    check("DXF: Δ = 5e-7 (dentro de tolerancia)", compare_dxf(dxf(5.0), dxf(5.0000005)), False)
    return out


# --------------------------------------------------------------------------- ejecución


class Runner:
    def __init__(self, args: argparse.Namespace):
        self.args = args
        self.real = Path(args.real)
        self.timing: Dict[str, float] = {}
        self.stats: Dict[str, Any] = {}
        self.artifacts: List[Artifact] = []
        self.errors: List[str] = []
        self.selftest: List[Tuple[str, bool, str]] = []
        self.image_rows: List[Dict[str, Any]] = []
        self.plan_grid_info: Dict[str, Any] = {}
        self.workdir = Path(args.workdir) if args.workdir else Path(tempfile.mkdtemp(prefix="f6_parity_"))
        self.workdir.mkdir(parents=True, exist_ok=True)

    # -- infraestructura ---------------------------------------------------

    def tick(self, label: str, t0: float) -> None:
        self.timing[label] = round(time.perf_counter() - t0, 2)
        print(f"[{self.timing[label]:7.2f}s] {label}", flush=True)

    def req(self, method: str, url: str, sid: str, ok: Iterable[int] = (200,), **kw: Any):
        headers = dict(kw.pop("headers", {}) or {})
        headers["x-session-id"] = sid
        resp = self.client.request(method, f"{API}{url}", headers=headers, **kw)
        if resp.status_code not in tuple(ok):
            raise RuntimeError(f"{method} {url} -> {resp.status_code}: {resp.text[:400]}")
        return resp

    def setup_app(self) -> None:
        data_dir = self.workdir / "data"
        data_dir.mkdir(exist_ok=True)
        os.environ["CONCILIACION_DATA_DIR"] = str(data_dir)
        for var in ("CONCILIACION_API_KEY",):
            os.environ.pop(var, None)
        sys.path.insert(0, str(REPO_ROOT))
        import numpy

        self.numpy_file = numpy.__file__
        import api.database as db

        db_path = Path(db.DB_PATH).resolve()
        assert str(db_path).startswith(str(self.workdir.resolve())), f"BD fuera del directorio aislado: {db_path}"
        self.db = db
        db.init_db()
        from fastapi.testclient import TestClient

        from api.main import app

        logging.disable(logging.INFO)  # el servidor registra cada petición: sin ruido en la salida

        self.app = app
        self.client = TestClient(app)
        self.client.__enter__()
        self.db_path = db_path

    def pick_sections(self) -> List[Dict[str, Any]]:
        sections = json.loads((self.real / "sections.json").read_text())
        if self.args.max_sections:
            sections = sections[: self.args.max_sections]
        return sections

    # -- pasos -------------------------------------------------------------

    def build_sessions(self) -> None:
        db = self.db
        t0 = time.perf_counter()
        self.sid_a, self.sid_b = db.create_session(), db.create_session()
        sections = self.pick_sections()
        self.stats["sections"] = len(sections)
        settings = REAL_SETTINGS if not self.args.settings else json.loads(Path(self.args.settings).read_text())

        def upload(sid: str, kind: str) -> str:
            path = self.real / f"{'design' if kind == 'design' else 'topo'}.stl"
            with path.open("rb") as fh:
                resp = self.req("POST", "/meshes/upload", sid, files={"file": (path.name, fh, "application/octet-stream")}, data={"type": kind})
            return resp.json()["mesh_id"]

        self.design_a = upload(self.sid_a, "design")
        self.topo_a = upload(self.sid_a, "topo")
        self.design_b = upload(self.sid_b, "design")
        for sid in (self.sid_a, self.sid_b):
            self.req("POST", "/sections/manual", sid, json=sections)
            self.req("PUT", "/settings", sid, json=settings)
        self.save_hidden_process_settings(settings)
        self.tick("sesiones A/B: subida de mallas, secciones y ajustes", t0)

    def save_hidden_process_settings(self, settings: Dict[str, Any]) -> None:
        """``PUT /settings`` solo guarda ``resolution`` y los dos umbrales; el resto de ``process``
        (``max_berm_width``, ``max_single_bench_width``) se guarda directo en la BD, igual que una
        sesión que ya los trae. Sin esas claves en ``--settings`` no hace nada."""
        from api.schemas import ProcessSettings

        extra = {k: v for k, v in (settings.get("process") or {}).items() if k not in ProcessSettings.model_fields}
        if not extra:
            return
        for sid in (self.sid_a, self.sid_b):
            stored = self.db.get_settings(sid) or {}
            stored.setdefault("process", {}).update(extra)
            self.db.save_settings(sid, stored)
        self.stats["process_settings_extra"] = extra

    def run_engine_sync(self) -> None:
        """Navegador simulado: registra la huella, corta las secciones y sube perfiles y grilla."""
        t0 = time.perf_counter()
        emitter = Emitter(find_emitter(self.args.emitter), Path(os.environ.get("TOPO_WT", str(REPO_ROOT))))
        self.emitter = emitter
        sid = self.sid_b
        out = self.workdir / "emitted"
        out.mkdir(exist_ok=True)
        sent = {"profiles_bytes": 0, "grid_bytes": 0, "register_bytes": 0, "max_body": 0}
        try:
            info = emitter.call(op="load", topo=str(self.real / "topo.stl"), secure=True)
            self.stats["engine_load"] = {k: info[k] for k in ("sha256", "hashBackend", "sizeBytes", "nVertices", "nFaces", "ms")}
            self.sha = info["sha256"]
            self.topo_b = f"local:{self.sha}"
            register = {
                "sha256": self.sha, "filename": "topo.stl", "size_bytes": info["sizeBytes"],
                "n_vertices": info["nVertices"], "n_faces": info["nFaces"], "bounds": info["bounds"],
                "engine": {"kind": "wasm", "version": info["engine"]["version"], "fp_mode": info["engine"]["fpMode"]},
            }
            sent["register_bytes"] = len(json.dumps(register))
            reg = self.req("PUT", "/topo/local", sid, json=register).json()
            self.stats["register"] = reg
            tpf1 = {"Content-Type": "application/vnd.conciliacion.tpf1"}

            def put_profiles(kind: str, wires: List[Dict[str, Any]], sector: Optional[str] = None, step: Optional[float] = None) -> Dict[str, int]:
                tot = {"stored": 0, "rejected": 0, "ok": 0, "failed": 0, "nodes": 0, "batches": 0}
                for i in range(0, len(wires), PROFILE_BATCH_SIZE):
                    batch = wires[i:i + PROFILE_BATCH_SIZE]
                    path = out / f"{kind}_{i // PROFILE_BATCH_SIZE:04d}.tpf1"
                    res = emitter.call(op="cut", kind=kind, sections=batch, sector=sector, longitudinal_step=step, out=str(path))
                    body = path.read_bytes()
                    sent["profiles_bytes"] += len(body)
                    sent["max_body"] = max(sent["max_body"], len(body))
                    r = self.req("PUT", "/topo/local/profiles", sid, content=body, headers=tpf1).json()
                    tot["stored"] += r["stored"]
                    tot["rejected"] += len(r["rejected"])
                    tot["ok"] += res["ok"]
                    tot["failed"] += res["failed"]
                    tot["nodes"] += res["nodes"]
                    tot["batches"] += 1
                    if r["rejected"]:
                        self.errors.append(f"PUT profiles ({kind}) rechazó: {r['rejected'][:3]}")
                return tot

            pending = self.req("GET", "/topo/local/pending", sid, params={"kind": "section"}).json()
            self.stats["sections_cut"] = put_profiles("section", pending["sections"])
            self.stats["sections_cut"]["pending"] = len(pending["sections"])

            status = self.req("GET", "/topo/local/status", sid).json()
            self.stats["status_after_sections"] = {k: status[k] for k in ("sections_total", "sections_ready", "missing")}
            spec = status["plan_grid"]["spec"]
            self.stats["grid_spec"] = spec
            if spec is not None:
                gpath = out / "plan_grid.tpg1"
                res = emitter.call(op="grid", spec=spec, out=str(gpath))
                self.stats["grid_engine_ms"] = res["ms"]
                if not res["all_nan"]:
                    body = gpath.read_bytes()
                    sent["grid_bytes"] = len(body)
                    sent["max_body"] = max(sent["max_body"], len(body))
                    self.req("PUT", "/topo/local/plan-grid", sid, content=body, headers={"Content-Type": "application/vnd.conciliacion.tpg1"})
                else:
                    self.errors.append("la grilla de planta salió toda NaN")
            self.stats["sent"] = sent
        finally:
            self.tick(f"motor wasm real: carga, huella, {self.stats['sections']} cortes de sección y grilla de planta", t0)

    def run_stations(self) -> None:
        """Estaciones del mapa de calor que corta el navegador (``withStations``)."""
        t0 = time.perf_counter()
        sid = self.sid_b
        st = self.req("GET", "/topo/local/stations", sid, params={"longitudinal_step": HEATMAP_STEP}).json()
        wires = st["sections"]
        out = self.workdir / "emitted"
        tot = {"stored": 0, "rejected": 0, "ok": 0, "failed": 0, "nodes": 0, "batches": 0}
        tpf1 = {"Content-Type": "application/vnd.conciliacion.tpf1"}
        for i in range(0, len(wires), PROFILE_BATCH_SIZE):
            batch = wires[i:i + PROFILE_BATCH_SIZE]
            path = out / f"station_{i // PROFILE_BATCH_SIZE:04d}.tpf1"
            res = self.emitter.call(op="cut", kind="station", sections=batch, sector=st["sector"], longitudinal_step=st["longitudinal_step"], out=str(path))
            body = path.read_bytes()
            self.stats["sent"]["profiles_bytes"] += len(body)
            self.stats["sent"]["max_body"] = max(self.stats["sent"]["max_body"], len(body))
            r = self.req("PUT", "/topo/local/profiles", sid, content=body, headers=tpf1).json()
            tot["stored"] += r["stored"]
            tot["rejected"] += len(r["rejected"])
            tot["ok"] += res["ok"]
            tot["failed"] += res["failed"]
            tot["nodes"] += res["nodes"]
            tot["batches"] += 1
        tot["pending"] = len(wires)
        tot["sector"] = st["sector"]
        self.stats["stations_cut"] = tot
        self.tick(f"estaciones del mapa de calor: {len(wires)} cortes en el motor", t0)

    def local_state(self) -> None:
        """Comprobaciones de que B es realmente local: sin malla de topo en el servidor."""
        db = self.db
        rec = self.req("GET", "/session/recovery", self.sid_b).json()
        conn = db.get_connection()
        try:
            n_prof = conn.execute("SELECT COUNT(*), SUM(kind='section'), SUM(kind='station') FROM topo_profiles WHERE session_id=?", (self.sid_b,)).fetchone()
            n_mesh = conn.execute("SELECT COUNT(*) FROM meshes WHERE session_id=? AND type='topo'", (self.sid_b,)).fetchone()[0]
        finally:
            conn.close()
        self.stats["local_state"] = {
            "topo_meshes_en_servidor_B": n_mesh,
            "topo_mesh_id_recovery": rec.get("topo_mesh_id"),
            "topo_profiles": {"total": n_prof[0], "section": n_prof[1], "station": n_prof[2]},
            "plan_grid_guardada": db.get_plan_grid(self.sid_b, self.sha) is not None,
        }
        if n_mesh != 0 or rec.get("topo_mesh_id") != self.topo_b:
            self.errors.append(f"la sesión B no es local: {self.stats['local_state']}")

    def run_pipelines(self) -> None:
        for label, sid in (("A heredado", self.sid_a), ("B local", self.sid_b)):
            t0 = time.perf_counter()
            resp = self.req("POST", "/process", sid)
            self.stats[f"process_{label[0]}"] = {k: resp.json().get(k) for k in ("status", "sections_processed", "total_results") if isinstance(resp.json(), dict)}
            self.tick(f"POST /process ({label})", t0)

    def fetch_heatmaps(self) -> Tuple[Dict[str, Any], Dict[str, Any]]:
        t0 = time.perf_counter()
        pa = self.req("GET", f"/meshes/{self.topo_a}/horizontal-deviation", self.sid_a,
                      params={"design_mesh_id": self.design_a, "longitudinal_step": HEATMAP_STEP, "vertical_step": HEATMAP_VSTEP}).json()
        self.tick("mapa de calor A", t0)
        self.run_stations()
        t0 = time.perf_counter()
        pb = self.req("GET", f"/meshes/{self.topo_b}/horizontal-deviation", self.sid_b,
                      params={"design_mesh_id": self.design_b, "longitudinal_step": HEATMAP_STEP, "vertical_step": HEATMAP_VSTEP}).json()
        self.tick("mapa de calor B", t0)
        return pa, pb

    def freeze_generated_at(self) -> Callable[[], None]:
        import api.routers.export as export_router

        original = export_router._report_meta

        def frozen(*a: Any, **k: Any) -> Dict[str, Any]:
            meta = original(*a, **k)
            meta["generated_at"] = FROZEN_GENERATED_AT
            return meta

        export_router._report_meta = frozen  # type: ignore[assignment]
        return lambda: setattr(export_router, "_report_meta", original)

    def export(self, route: str, sid: str) -> bytes:
        params = {"project": "F6", "author": "paridad", "operation": "legado vs local", "phase": "F6.3"} if route in ("excel", "word", "pdf") else None
        return self.req("GET", f"/export/{route}", sid, params=params).content

    def plan_grid_report(self) -> None:
        import numpy as np

        from core import load_mesh
        from core.report_surface import plan_grid_spec, plan_surface_from_mesh, sections_bounds
        from core.section_cutter import configured_section_lines

        grid = self.db.get_plan_grid(self.sid_b, self.sha)
        if grid is None:
            self.plan_grid_info = {"error": "la sesión local no tiene grilla guardada"}
            return
        sections = self.db.get_sections(self.sid_b)
        spec = plan_grid_spec(sections_bounds(configured_section_lines(sections)))
        mesh = load_mesh(str(self.real / "topo.stl"))
        ref = plan_surface_from_mesh(mesh, bounds=spec.bounds)
        z_ref = np.asarray(ref.z, dtype=np.float64)
        z_loc = np.asarray(grid.z, dtype=np.float64)
        info: Dict[str, Any] = {"shape": tuple(z_loc.shape), "cell_m": grid.cell_m, "same_shape": z_ref.shape == z_loc.shape}
        if z_ref.shape == z_loc.shape:
            nan_ref, nan_loc = np.isnan(z_ref), np.isnan(z_loc)
            both = ~nan_ref & ~nan_loc
            info["nodes"] = int(z_ref.size)
            info["nan_ref"] = int(nan_ref.sum())
            info["nan_local"] = int(nan_loc.sum())
            info["nan_mask_mismatch"] = int((nan_ref != nan_loc).sum())
            info["nan_mask_match_pct"] = float(100.0 * (1.0 - (nan_ref != nan_loc).mean()))
            delta = np.abs(z_ref[both] - z_loc[both])
            info["compared"] = int(both.sum())
            info["delta_m"] = percentiles(delta)
            info["over_1e-3"] = int((delta > 1e-3).sum())
            info["c8_ok"] = bool(info["nan_mask_match_pct"] >= 99.9 and float(delta.max() if delta.size else 0.0) <= 1e-3)
        self.plan_grid_info = info

    def compare_all(self) -> None:
        db = self.db
        timing = time.perf_counter()
        rows_a, rows_b = db.get_results(self.sid_a), db.get_results(self.sid_b)
        self.artifacts.append(compare_results(rows_a, rows_b, 226 if not self.args.max_sections else None))
        sections = db.get_sections(self.sid_a)
        ext_a, ext_b = {}, {}
        for s in sections:
            for kind in ("design", "topo"):
                ext_a[(s["name"], kind)] = db.get_extraction(self.sid_a, s["name"], kind)
                ext_b[(s["name"], kind)] = db.get_extraction(self.sid_b, s["name"], kind)
        for k, v in list(ext_a.items()):
            if v is None:
                ext_a.pop(k)
        for k, v in list(ext_b.items()):
            if v is None:
                ext_b.pop(k)
        self.artifacts.append(compare_extraction(ext_a, ext_b))
        self.tick("comparación de BD", timing)

    def profiles_api(self) -> Artifact:
        """Perfiles que ve el dashboard (``GET /process/profiles/{i}``), 92 secciones."""
        art = Artifact("perfiles del dashboard (GET /process/profiles/{i})")
        t0 = time.perf_counter()
        n = len(self.db.get_sections(self.sid_a))
        diff = Diff()
        n_http = 0
        for i in range(n):
            ra = self.client.get(f"{API}/process/profiles/{i}", headers={"x-session-id": self.sid_a})
            rb = self.client.get(f"{API}/process/profiles/{i}", headers={"x-session-id": self.sid_b})
            if ra.status_code != rb.status_code:
                art.add(BLOCKING, f"sección {i}: HTTP {ra.status_code} vs {rb.status_code}")
                continue
            if ra.status_code != 200:
                n_http += 1
                if ra.text != rb.text:
                    art.add(BLOCKING, f"sección {i}: error distinto: {ra.text[:120]!r} vs {rb.text[:120]!r}")
                continue
            diff.compare(ra.json(), rb.json(), f"profile[{i}]", "")
        art.checked = f"{n} secciones ({n_http} con respuesta de error idéntica)"
        art.notes.append(f"{diff.compared_numbers} valores numéricos; máx |Δ| = {diff.max_abs:.3e}")
        add_diff(art, diff)
        self.tick(f"perfiles del dashboard ({n} × 2)", t0)
        return art

    def exports(self, pa: Dict[str, Any], pb: Dict[str, Any]) -> None:
        restore = self.freeze_generated_at()
        try:
            out = self.workdir / "exports"
            out.mkdir(exist_ok=True)
            jobs: List[Tuple[str, str, Callable[[bytes, bytes], Any]]] = [
                ("excel", "xlsx", compare_excel), ("word", "docx", compare_word), ("pdf", "pdf", compare_pdf),
                ("images", "zip", None), ("dxf", "dxf", compare_dxf),  # type: ignore[list-item]
            ]
            for route, ext, fn in jobs:
                if route in self.args.skip:
                    continue
                t0 = time.perf_counter()
                try:
                    a, b = self.export(route, self.sid_a), self.export(route, self.sid_b)
                except Exception as exc:
                    art = Artifact(route)
                    art.add(BLOCKING, f"la exportación falló: {exc}")
                    self.artifacts.append(art)
                    self.tick(f"export {route} (ERROR)", t0)
                    continue
                (out / f"legacy.{ext}").write_bytes(a)
                (out / f"local.{ext}").write_bytes(b)
                try:
                    if route == "images":
                        art, rows = compare_images(a, b)
                        self.image_rows = rows
                    else:
                        art = fn(a, b)
                except Exception as exc:
                    art = Artifact(route)
                    art.add(BLOCKING, f"la comparación falló: {exc}\n{traceback.format_exc(limit=3)}")
                art.notes.append(f"tamaño: heredado={len(a)} B, local={len(b)} B; byte a byte {'igual' if a == b else 'distinto'}")
                self.artifacts.append(art)
                self.tick(f"export {route} + comparación", t0)
        finally:
            restore()

    def dump_artifacts(self, pa: Dict[str, Any], pb: Dict[str, Any]) -> None:
        """``--dump DIR``: results, extraction_cache y mapa de calor de ambas sesiones, en JSON estable."""
        out = Path(self.args.dump)
        out.mkdir(parents=True, exist_ok=True)

        def write(name: str, payload: Any) -> None:
            (out / name).write_text(json.dumps(payload, sort_keys=True, indent=1, default=str), encoding="utf-8")

        sections = self.db.get_sections(self.sid_a)
        for label, sid, heat in (("legacy", self.sid_a, pa), ("local", self.sid_b, pb)):
            write(f"results_{label}.json", self.db.get_results(sid))
            write(f"extraction_{label}.json", {
                f"{s['name']}|{kind}": self.db.get_extraction(sid, s["name"], kind)
                for s in sections for kind in ("design", "topo")
            })
            write(f"heatmap_{label}.json", heat)

    def run(self) -> int:
        t_all = time.perf_counter()
        self.selftest = self_test()
        for name, ok, detail in self.selftest:
            if not ok:
                self.errors.append(f"autoprueba del comparador falló: {name} ({detail})")
        try:
            self.setup_app()
            self.build_sessions()
            self.run_engine_sync()
            self.local_state()
            self.run_pipelines()
            pa, pb = self.fetch_heatmaps()
            self.compare_all()
            self.artifacts.append(compare_heatmap(pa, pb))
            if "profiles" not in self.args.skip:
                self.artifacts.append(self.profiles_api())
            self.plan_grid_report()
            self.exports(pa, pb)
            if self.args.dump:
                self.dump_artifacts(pa, pb)
        except Exception as exc:
            self.errors.append(f"{type(exc).__name__}: {exc}")
            print(traceback.format_exc(), file=sys.stderr)
        finally:
            try:
                self.emitter.close()
            except Exception:
                pass
            try:
                self.client.__exit__(None, None, None)
            except Exception:
                pass
        self.timing["total"] = round(time.perf_counter() - t_all, 2)
        self.write_report()
        blocking = sum(a.blocking for a in self.artifacts) + len(self.errors)
        if not self.args.keep:
            shutil.rmtree(self.workdir, ignore_errors=True)
        print(f"\n{blocking} discrepancias bloqueantes ({sum(a.info for a in self.artifacts)} informativas); informe: {self.args.report}")
        if self.errors and not self.artifacts:
            return 2
        return 0 if blocking == 0 else 1

    # -- informe -----------------------------------------------------------

    def write_report(self) -> None:
        a = self.args
        blocking = sum(x.blocking for x in self.artifacts) + len(self.errors)
        info = sum(x.info for x in self.artifacts)
        try:
            commit = subprocess.run(["git", "-C", str(REPO_ROOT), "rev-parse", "--short", "HEAD"], capture_output=True, text=True).stdout.strip()
        except Exception:
            commit = "?"
        L: List[str] = []
        L.append("# F6.3 — Paridad heredado vs topografía local\n")
        L.append(f"- Generado: {datetime.now().isoformat(timespec='seconds')} · commit base `{commit}` (árbol de trabajo con cambios sin confirmar)")
        L.append(f"- Comando: `scripts/compare_legacy_vs_local.py --real {a.real}`" + (f" `--max-sections {a.max_sections}`" if a.max_sections else ""))
        L.append(f"- Datos: `design.stl`, `topo.stl`, `sections.json` de `{a.real}` (solo lectura); BD temporal aislada (`{getattr(self, 'db_path', '?')}`), nunca `data/conciliacion.db`.")
        L.append(f"- numpy de: `{getattr(self, 'numpy_file', '?')}`")
        L.append(f"- Tolerancia numérica: |Δ| ≤ {NUM_TOL:g}; `generated_at` congelado en `{FROZEN_GENERATED_AT}` (monkeypatch de `_report_meta`).")
        L.append("")
        L.append(f"## Veredicto: **{blocking} discrepancias bloqueantes** ({info} informativas)\n")
        if self.errors:
            L.append("### Errores de ejecución (bloqueantes)\n")
            L += [f"- {e}" for e in self.errors]
            L.append("")
        L.append("## Resumen\n")
        L.append("| Artefacto | Qué se comparó | Resultado | Discrepancias bloqueantes | Informativas |")
        L.append("|---|---|---|---|---|")
        for x in self.artifacts:
            res = "IGUAL" if x.blocking == 0 else "**DIFIERE**"
            L.append(f"| {x.name} | {x.checked} | {res} | {x.blocking} | {x.info} |")
        L.append("")
        L.append("## Detalle por artefacto\n")
        for x in self.artifacts:
            L.append(f"### {x.name}\n")
            L.append(f"- Alcance: {x.checked}")
            for n in x.notes:
                L.append(f"- {n}")
            if not x.findings:
                L.append("- Sin discrepancias.")
            for f in x.findings:
                L.append(f"- [{f.severity}] {f.message}")
            L.append("")
        if self.image_rows:
            L.append("### Imágenes con diferencia de píxeles (informativo)\n")
            L.append("| Imagen | Misma forma | Máx. dif. por canal | % píxeles distintos |")
            L.append("|---|---|---|---|")
            for r in self.image_rows[:60]:
                L.append(f"| {r['name']} | {r.get('same_shape')} | {r.get('max_diff', '—')} | {r.get('pct_pixels', 0.0):.3f} |"
                         if r.get("same_shape") else f"| {r['name']} | {r.get('same_shape')} | — | — ({r.get('shape_a')} vs {r.get('shape_b')} {r.get('note', '')}) |")
            if len(self.image_rows) > 60:
                L.append(f"\n…{len(self.image_rows) - 60} imágenes más.")
            L.append("")
        L.append("## Grilla de planta (TPG1 del motor) frente a `plan_surface_from_mesh` (informativo)\n")
        g = self.plan_grid_info
        if not g:
            L.append("- No calculada.")
        elif "error" in g:
            L.append(f"- {g['error']}")
        else:
            L.append(f"- Forma {g['shape']} (ny, nx), celda {g['cell_m']:.4f} m, misma forma que la referencia: {g['same_shape']}")
            if g.get("same_shape"):
                d = g["delta_m"]
                L.append(f"- Nodos: {g['nodes']}; NaN referencia={g['nan_ref']}, NaN local={g['nan_local']}; máscara distinta en {g['nan_mask_mismatch']} nodos ({g['nan_mask_match_pct']:.4f} % de coincidencia)")
                L.append(f"- |Δz| sobre {g['compared']} nodos comunes (m): p50={d['p50']:.2e}, p95={d['p95']:.2e}, p99={d['p99']:.2e}, máx={d['max']:.2e}; nodos con |Δz|>1e-3 m: {g['over_1e-3']}")
                L.append(f"- Criterio C8 (máscara ≥ 99,9 % y |Δz| ≤ 1e-3 m): {'cumple' if g['c8_ok'] else 'NO cumple'}")
        L.append("")
        L.append("## Lo que viajó desde el «navegador» (motor wasm real)\n")
        s = self.stats
        if "engine_load" in s:
            e = s["engine_load"]
            L.append(f"- Carga: {e['nFaces']} caras, huella `{e['sha256']}` ({e['hashBackend']}), {e['sizeBytes']} B, {e['ms']:.0f} ms")
        if "sections_cut" in s:
            c = s["sections_cut"]
            L.append(f"- Secciones: {c['pending']} pendientes → {c['ok']} ok, {c['failed']} fallidas en etapa A, {c['nodes']} nodos, {c['batches']} lotes TPF1; guardados {c['stored']}, rechazados {c['rejected']}")
        if "stations_cut" in s:
            c = s["stations_cut"]
            L.append(f"- Estaciones del mapa de calor (sector `{c['sector']!r}`, paso {HEATMAP_STEP} m): {c['pending']} pendientes → {c['ok']} ok, {c['failed']} fallidas, {c['nodes']} nodos, {c['batches']} lotes; guardados {c['stored']}, rechazados {c['rejected']}")
        if "sent" in s:
            L.append(f"- Bytes enviados: perfiles {s['sent']['profiles_bytes']} B, grilla {s['sent']['grid_bytes']} B, mayor cuerpo {s['sent']['max_body']} B (nunca el STL)")
        if "grid_spec" in s and s["grid_spec"]:
            gs = s["grid_spec"]
            L.append(f"- Grilla: nx={gs['nx']}, ny={gs['ny']}, celda={gs['cell_m']:.4f} m, motor {s.get('grid_engine_ms', 0):.0f} ms")
        L.append("")
        if "local_state" in s:
            ls = s["local_state"]
            L.append(f"- Sesión B: mallas de topo en el servidor = {ls['topo_meshes_en_servidor_B']}; `topo_mesh_id` de `/session/recovery` = `{ls['topo_mesh_id_recovery']}`; "
                     f"`topo_profiles` tras subir las secciones (antes de las estaciones) = {ls['topo_profiles']}; grilla de planta guardada = {ls['plan_grid_guardada']}")
        L.append("")
        L.append("## Autoprueba de los comparadores (control negativo)\n")
        L.append("Antes de comparar, cada comparador debe detectar una diferencia sembrada y aceptar una dentro de tolerancia.\n")
        for name, ok, detail in self.selftest:
            L.append(f"- {'OK' if ok else '**FALLA**'} — {name} ({detail})" if detail else f"- {'OK' if ok else '**FALLA**'} — {name}")
        L.append("")
        L.append("## Tiempos (s)\n")
        L.append("| Paso | s |")
        L.append("|---|---|")
        for k, v in self.timing.items():
            L.append(f"| {k} | {v} |")
        L.append("")
        L.append("## Criterios de gravedad\n")
        L.append("- **Bloqueante**: diferencia de estado de cumplimiento; de estructura (filas, claves, hojas, nombres o cantidad de imágenes, entidades); o de valor fuera de tolerancia en results, extraction_cache, Excel, Word, PDF, DXF y `cells`; o error de ejecución.")
        L.append("- **Informativa**: píxeles de imágenes (la planta sale de la grilla TPG1, decisión ya tomada), diferencias de la grilla en metros, vértices del parche del mapa de calor (`drape_source=client`), resto del payload del mapa, y en Word/PDF los bloques o páginas que solo difieren en fecha/hora impresa (`dd/mm/aaaa HH:MM`, `dd/mm/aaaa`, o `HH:MM` tras «generado»/«calculado»).")
        text = "\n".join(L) + "\n"
        Path(a.report).parent.mkdir(parents=True, exist_ok=True)
        Path(a.report).write_text(text, encoding="utf-8")


def default_report() -> Path:
    sandbox = REPO_ROOT.parent / "46-conciliacion-geo-v02" / ".sandbox" / "local-topo"
    return (sandbox if sandbox.is_dir() else Path.cwd()) / "F6-paridad.md"


def main(argv: Optional[Sequence[str]] = None) -> int:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("--real", default=os.environ.get("TOPO_REAL_DIR"), help="carpeta con design.stl, topo.stl y sections.json (por defecto $TOPO_REAL_DIR)")
    p.add_argument("--report", default=str(default_report()), help="ruta del informe Markdown")
    p.add_argument("--emitter", default=None, help="emit_engine.mjs (motor wasm real); ver .sandbox/local-topo/probes/F6/build_emitter.sh")
    p.add_argument("--settings", default=None, help="JSON de ajustes (por defecto los de la sesión real)")
    p.add_argument("--workdir", default=None, help="directorio de trabajo (BD temporal, cuerpos emitidos, exportes)")
    p.add_argument("--dump", default=None, help="directorio donde volcar results, extraction_cache y mapa de calor de ambas sesiones (JSON)")
    p.add_argument("--keep", action="store_true", help="no borrar el directorio de trabajo")
    p.add_argument("--self-test", action="store_true", help="solo la autoprueba de los comparadores (sin datos reales)")
    p.add_argument("--max-sections", type=int, default=0, help="solo las primeras N secciones (depuración; el informe lo anota)")
    p.add_argument("--skip", nargs="*", default=[], choices=["excel", "word", "pdf", "images", "dxf", "profiles"], help="omitir artefactos")
    args = p.parse_args(argv)
    if args.self_test:
        results = self_test()
        for name, ok, detail in results:
            print(f"{'OK   ' if ok else 'FALLA'} {name} ({detail})")
        return 0 if all(ok for _, ok, _ in results) else 1
    if not args.real or not Path(args.real).is_dir():
        p.error("--real (o $TOPO_REAL_DIR) debe apuntar a una carpeta con design.stl, topo.stl y sections.json")
    for f in ("design.stl", "topo.stl", "sections.json"):
        if not (Path(args.real) / f).is_file():
            p.error(f"falta {f} en {args.real}")
    return Runner(args).run()


if __name__ == "__main__":
    sys.exit(main())
