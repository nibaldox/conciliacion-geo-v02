from __future__ import annotations

import dataclasses
import hashlib
import logging
import math
import os
import re
import tempfile
from collections import Counter
from dataclasses import dataclass
from typing import TYPE_CHECKING, Sequence

if TYPE_CHECKING:
    from core.instability_import import InstabilityFile

logger = logging.getLogger(__name__)

UPLOADER_LABEL = "Inestabilidades por banco (DXF, opcional)"
APPLY_LABEL = "Aplicar inestabilidades"
REMOVE_LABEL = "Quitar inestabilidades"
UNIT_OPTIONS: dict[str, tuple[int, str]] = {
    "m": (6, "metros"),
    "mm": (4, "milímetros"),
    "cm": (5, "centímetros"),
    "ft": (2, "pies"),
    "in": (1, "pulgadas"),
}
DECLARED_UNITS_TEXT: dict[int, str] = {
    1: "pulgadas",
    2: "pies",
    4: "milímetros",
    5: "centímetros",
    6: "metros",
}
WARNING_TEXTS: dict[str, str] = {
    "BENCH_LEVEL_UNKNOWN": "No se detectó el banco en el nombre del archivo; indica la cota del banco.",
    "UNITS_UNKNOWN": "El DXF no declara unidades; selecciona m, mm, cm, ft o in.",
    "PLAN_POLYGON_REPAIRED": "Geometría reparada: algún polígono tenía autointersecciones y se conservó su parte válida.",
    "NO_POLYGONS": "No contiene polígonos utilizables.",
    "UNSUPPORTED_ENTITY": "Se omitieron entidades que no son polilíneas (líneas, caras 3D, textos, etc.).",
    "OPEN_POLYLINE": "Se omitieron polilíneas abiertas.",
    "TOO_FEW_VERTICES": "Se omitieron polilíneas con menos de tres vértices.",
    "INVALID_PLAN_POLYGON": "Se omitieron polígonos sin área válida en planta.",
    "NON_FINITE_COORDINATES": "Se omitieron polilíneas con coordenadas no válidas.",
}
UNKNOWN_WARNING_TEXT = "Aviso de importación no reconocido; revisa el archivo de origen."

_UPLOADER_PREFIX = "instability_uploader_"
_GENERATION_KEY = "instability_uploader_generation"
_PARSE_CACHE_KEY = "instability_parse_cache"
_FLASH_KEY = "instability_flash"
_APPLY_KEY = "instability_apply"
_REMOVE_KEY = "instability_remove"
_UNITS_KEY_PREFIX = "instability_units"
_BENCH_KEY_PREFIX = "instability_bench"
_BENCH_UNKNOWN = "BENCH_LEVEL_UNKNOWN"
_UNITS_UNKNOWN = "UNITS_UNKNOWN"
_REPAIRED = "PLAN_POLYGON_REPAIRED"


@dataclass(frozen=True)
class StagedUpload:
    name: str
    sha256: str
    data: bytes


@dataclass(frozen=True)
class ResolvedUpload:
    name: str
    sha256: str
    file: InstabilityFile | None
    error: str | None
    units_missing: bool


def stage_upload(upload) -> StagedUpload:
    data = upload.getvalue()
    return StagedUpload(name=upload.name, sha256=hashlib.sha256(data).hexdigest(), data=data)


def bench_widget_key(staged: StagedUpload) -> str:
    return f"{_BENCH_KEY_PREFIX}:{staged.sha256}:{staged.name}"


def units_widget_key(staged: StagedUpload) -> str:
    return f"{_UNITS_KEY_PREFIX}:{staged.sha256}:{staged.name}"


def stem_of(name: str) -> str:
    return os.path.splitext(re.split(r"[\\/]", name)[-1])[0]


def parse_instability_bytes(data: bytes, source_name: str, units: int | None = None) -> InstabilityFile:
    from core.instability_import import import_instability_dxf

    fd, path = tempfile.mkstemp(suffix=".dxf")
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
        return import_instability_dxf(path, source_name=source_name, units=units)
    finally:
        if os.path.exists(path):
            os.unlink(path)


def _error_text(exc: Exception) -> str:
    text = str(exc)
    if text.startswith("DXF_UNITS_UNSUPPORTED"):
        return "Las unidades indicadas no son válidas."
    if text.startswith("DXF_INVALID"):
        return "No es un DXF válido o está dañado."
    return "No se pudo importar el archivo."


def parse_cached(cache: dict, staged: StagedUpload, units: int | None) -> tuple[InstabilityFile | None, str | None]:
    from core.instability_import import IMPORTER_VERSION

    key = (staged.sha256, staged.name, units, IMPORTER_VERSION)
    if key not in cache:
        try:
            cache[key] = (parse_instability_bytes(staged.data, staged.name, units), None)
        except Exception as exc:
            if not isinstance(exc, ValueError):
                logger.exception("Instability DXF import failed")
            cache[key] = (None, _error_text(exc))
    return cache[key]


def with_bench_level(file: InstabilityFile, bench: float | None) -> InstabilityFile:
    level = None if bench is None else float(bench)
    if level is not None and not math.isfinite(level):
        level = None
    if level == file.declared_bench_level:
        return file
    warnings = tuple(code for code in file.warnings if code != _BENCH_UNKNOWN)
    if level is None:
        warnings = warnings + (_BENCH_UNKNOWN,)
    return dataclasses.replace(
        file,
        declared_bench_level=level,
        bench_level_source=None if level is None else "user",
        polygons=tuple(dataclasses.replace(polygon, declared_bench_level=level) for polygon in file.polygons),
        warnings=warnings,
    )


def warning_texts(codes: Sequence[str]) -> list[str]:
    texts: list[str] = []
    for code in codes:
        text = WARNING_TEXTS.get(code, UNKNOWN_WARNING_TEXT)
        if text not in texts:
            texts.append(text)
    return texts


def selection_problems(resolved: Sequence[ResolvedUpload]) -> list[str]:
    if not resolved:
        return ["No hay archivos DXF cargados."]
    problems: list[str] = []
    for item in resolved:
        if item.error is not None:
            problems.append(f"«{item.name}»: {item.error}")
        elif item.units_missing:
            problems.append(f"«{item.name}»: selecciona las unidades del DXF.")
        elif item.file is None or not item.file.polygons:
            problems.append(f"«{item.name}»: no contiene polígonos utilizables.")
    stems = Counter(stem_of(item.name).casefold() for item in resolved)
    clashing = [item.name for item in resolved if stems[stem_of(item.name).casefold()] > 1]
    if clashing:
        problems.append(
            "Nombres base repetidos (generan identificadores iguales): "
            + ", ".join(f"«{name}»" for name in clashing) + ". Renombra o quita los duplicados.")
    digests = Counter(item.sha256 for item in resolved)
    identical = [item.name for item in resolved if digests[item.sha256] > 1]
    if identical:
        problems.append(
            "Contenido idéntico en varios archivos: "
            + ", ".join(f"«{name}»" for name in identical) + ". Quita los duplicados.")
    return problems


def render_instability_upload() -> None:
    import streamlit as st

    from ui.instability_state import get_instability_files, set_instability_files

    _show_flash(st)
    applied = list(get_instability_files() or [])
    generation = st.session_state.get(_GENERATION_KEY, 0)
    uploaded = st.file_uploader(
        UPLOADER_LABEL, type=["dxf"], accept_multiple_files=True,
        key=f"{_UPLOADER_PREFIX}{generation}")
    staged = [stage_upload(item) for item in (uploaded or [])]

    cache = dict(st.session_state.get(_PARSE_CACHE_KEY) or {})
    resolved: list[ResolvedUpload] = []
    seen_keys: set[str] = set()
    for item in staged:
        widget_key = bench_widget_key(item)
        if widget_key in seen_keys:
            resolved.append(ResolvedUpload(item.name, item.sha256, None, "archivo repetido en la selección.", False))
            continue
        seen_keys.add(widget_key)
        resolved.append(_render_upload(st, item, cache))
    live = {item.sha256 for item in staged}
    st.session_state[_PARSE_CACHE_KEY] = {key: value for key, value in cache.items() if key[0] in live}

    problems = selection_problems(resolved)
    if problems and staged:
        st.error(_bulleted("La selección actual no puede aplicarse:", problems))
    apply_clicked = st.button(APPLY_LABEL, key=_APPLY_KEY, type="primary")
    remove_clicked = st.button(REMOVE_LABEL, key=_REMOVE_KEY, disabled=not (applied or staged))

    if remove_clicked:
        set_instability_files([])
        st.session_state[_GENERATION_KEY] = generation + 1
        st.session_state[_FLASH_KEY] = ("info", "Inestabilidades quitadas.")
        st.rerun()
    if apply_clicked:
        _apply(st, resolved, problems, set_instability_files)
    _show_applied_status(st, list(get_instability_files() or []))


def _render_upload(st, staged: StagedUpload, cache: dict) -> ResolvedUpload:
    base, base_error = parse_cached(cache, staged, None)
    with st.container(border=True):
        st.markdown(f"**{staged.name}**")
        if base is None:
            st.error(f"«{staged.name}»: {base_error}")
            return ResolvedUpload(staged.name, staged.sha256, None, base_error, False)
        file = base
        units_missing = False
        units_text = _declared_units_text(base.declared_units)
        if _UNITS_UNKNOWN in base.warnings:
            choice = st.selectbox(
                "Unidades del DXF (no declaradas)", list(UNIT_OPTIONS), index=None,
                format_func=_unit_label, placeholder="Selecciona unidades",
                key=units_widget_key(staged))
            if choice is None:
                units_missing = True
                units_text = "sin seleccionar"
            else:
                scaled, error = parse_cached(cache, staged, UNIT_OPTIONS[choice][0])
                if scaled is None:
                    return ResolvedUpload(staged.name, staged.sha256, None, error, False)
                file = scaled
                units_text = f"{_unit_label(choice)}, seleccionadas"
        bench = st.number_input(
            "Cota del banco (m)", value=file.declared_bench_level, step=1.0, format="%.1f",
            key=bench_widget_key(staged))
        effective = with_bench_level(file, bench)
        _render_preview(st, effective, units_text, units_missing)
        return ResolvedUpload(staged.name, staged.sha256, effective, None, units_missing)


def _render_preview(st, file: InstabilityFile, units_text: str, units_missing: bool) -> None:
    lines = [
        f"Fase: {file.phase or 'sin dato'}",
        f"Mallas: {', '.join(file.pattern_ids) or 'sin dato'}",
        f"Unidades: {units_text}",
        f"Polígonos: {len(file.polygons)}",
    ]
    if units_missing:
        lines.append("Área en planta y rango Z: pendientes de unidades")
    else:
        area = sum(polygon.plan_area_m2 for polygon in file.polygons)
        lines.append(f"Área en planta: {area:,.1f} m²")
        if file.polygons:
            z_min = min(polygon.z_min for polygon in file.polygons)
            z_max = max(polygon.z_max for polygon in file.polygons)
            lines.append(f"Rango Z: {z_min:.1f} a {z_max:.1f} m")
        else:
            lines.append("Rango Z: sin polígonos")
    st.markdown("\n".join(f"- {line}" for line in lines))
    for text in warning_texts(file.warnings):
        st.warning(text)


def _apply(st, resolved: list[ResolvedUpload], problems: list[str], set_instability_files) -> None:
    if problems:
        st.error(_bulleted("No se aplicó la selección; las inestabilidades anteriores se conservan.", problems))
        return
    files = [item.file for item in resolved]
    set_instability_files(files)
    polygons = sum(len(file.polygons) for file in files)
    st.success(f"Inestabilidades aplicadas: {len(files)} archivo(s), {polygons} polígono(s).")
    repaired = [item.name for item in resolved if _REPAIRED in item.file.warnings]
    if repaired:
        st.warning("Geometría reparada en: " + ", ".join(f"«{name}»" for name in repaired) + ".")


def _show_flash(st) -> None:
    flash = st.session_state.get(_FLASH_KEY)
    if flash:
        level, text = flash
        getattr(st, level)(text)
        st.session_state[_FLASH_KEY] = None


def _show_applied_status(st, applied: list[InstabilityFile]) -> None:
    if not applied:
        st.caption("Sin inestabilidades aplicadas (opcional).")
        return
    polygons = sum(len(file.polygons) for file in applied)
    names = ", ".join(file.source_file for file in applied)
    st.caption(f"Aplicadas: {len(applied)} archivo(s), {polygons} polígono(s) ({names}).")


def _bulleted(header: str, items: Sequence[str]) -> str:
    return "\n".join([header, *(f"- {item}" for item in items)])


def _unit_label(code: str) -> str:
    return f"{code} ({UNIT_OPTIONS[code][1]})"


def _declared_units_text(declared: int) -> str:
    if declared == 0:
        return "no declaradas"
    if declared in DECLARED_UNITS_TEXT:
        return f"{DECLARED_UNITS_TEXT[declared]} (declaradas en el DXF)"
    return "declaradas en el DXF"
