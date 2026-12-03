"""Servicio de archivos DXF de inestabilidad: preview, apply atómico, lecturas y bajas.

Sin HTTP ni Streamlit. ``preview_files`` y ``apply_files`` lanzan un único trabajo ``import`` por
lote en el worker acotado; ``apply_files`` reimporta todo y solo persiste si el lote entero es
aplicable. Las lecturas (``get_files``, ``get_overlay``) decodifican JSON almacenado: nunca importan
DXF, trianguian, llaman al worker ni escriben.
"""

from __future__ import annotations

import asyncio
import hashlib
import os
import re
import sqlite3
import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any

from pydantic import ValidationError

import api.database as db
from api import instability_db as idb
from api._async_db import run_db
from api.instability_codec import decode_instability_file
from api.instability_schemas import (
    InstabilityFilesResponse,
    InstabilityFileSummary,
    InstabilityIssue,
    InstabilityManifestEntry,
    InstabilityOverlayResponse,
    InstabilityPolygonOverlay,
    InstabilityPreviewFile,
    InstabilityPreviewResponse,
    InstabilitySkipped,
)
from api.instability_worker import InstabilityJob, InstabilityWorkerError, run_instability_job
from core.instability_import import IMPORTER_VERSION, InstabilityFile

MIB = 1024 * 1024
MAX_FILES = 16
MAX_FILE_BYTES = 25 * MIB
MAX_TOTAL_BYTES = 100 * MIB
_READ_CHUNK = MIB
_BUSY_STATUSES = frozenset({"running", "processing"})
_SOURCE_SUFFIX = ".dxf"
_SEPARATORS = re.compile(r"[\\/]")
_DOMAIN_CODES = frozenset({"INSTABILITY_JOB_FAILED", "INSTABILITY_FILE_INVALID"})
_BATCH_REJECTED = "INSTABILITY_BATCH_REJECTED"


@dataclass(frozen=True)
class InstabilityUploadItem:
    """Archivo temporal propiedad del llamador; el servicio lo lee pero nunca lo borra."""

    path: str
    source_name: str


class InstabilityFilesError(ValueError):
    """Fallo de negocio con código, estado HTTP y diagnósticos por archivo."""

    def __init__(
        self,
        code: str,
        status_code: int,
        message: str,
        issues: list[dict] | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.status_code = status_code
        self.message = message
        self.issues: list[dict] = [dict(issue) for issue in issues] if issues else []


@dataclass
class _Source:
    index: int
    item: InstabilityUploadItem
    entry: InstabilityManifestEntry | None = None
    source_name: str | None = None
    stem_key: str | None = None
    sha256: str | None = None
    size_bytes: int = 0
    raw: bytes | None = None
    issues: list[dict] = field(default_factory=list)


@dataclass(frozen=True)
class _Read:
    sha256: str | None
    size_bytes: int
    raw: bytes | None
    error: tuple[str, str] | None


@dataclass(frozen=True)
class _Built:
    source: _Source
    file_id: str
    encoded: dict
    overlay: dict
    summary: InstabilityFileSummary
    polygons: tuple[InstabilityPolygonOverlay, ...]


# ---------------------------------------------------------------------------
# Issues and errors
# ---------------------------------------------------------------------------


def _issue(index: int, source_file: str | None, code: str, message: str) -> dict:
    return {"index": index, "source_file": source_file, "code": code, "message": message}


def _global(code: str, message: str) -> dict:
    return _issue(0, None, code, message)


def _rejected(issues: list[dict]) -> InstabilityFilesError:
    codes = {issue["code"] for issue in issues}
    code = codes.pop() if len(codes) == 1 else _BATCH_REJECTED
    return InstabilityFilesError(
        code, 422, "El lote no se aplicó; ningún archivo cambió.", issues
    )


def _session_missing() -> InstabilityFilesError:
    return InstabilityFilesError("INSTABILITY_SESSION_NOT_FOUND", 404, "La sesión no existe.")


def _file_not_found() -> InstabilityFilesError:
    return InstabilityFilesError(
        "INSTABILITY_FILE_NOT_FOUND", 404, "Archivo de inestabilidad no encontrado."
    )


def _revision_conflict() -> InstabilityFilesError:
    return InstabilityFilesError(
        "INPUTS_CHANGED", 409, "Las entradas cambiaron desde la revisión esperada."
    )


def _busy() -> InstabilityFilesError:
    return InstabilityFilesError(
        "INSTABILITY_PROCESS_BUSY", 409, "La sesión tiene un cálculo en curso; reintente al terminar."
    )


def _reimport() -> InstabilityFilesError:
    return InstabilityFilesError(
        "INSTABILITY_REIMPORT_REQUIRED",
        422,
        "Los datos almacenados no son válidos o son de una versión anterior; reimporte los DXF.",
    )


def _result_invalid() -> InstabilityWorkerError:
    return InstabilityWorkerError("INSTABILITY_RESULT_INVALID", "el worker no coincide con la entrada")


def _check_session_id(session_id: Any) -> None:
    if not isinstance(session_id, str) or not session_id:
        raise ValueError("session_id must be a non-empty string")


def _check_expected(expected_revision: Any) -> None:
    if expected_revision is not None and not isinstance(expected_revision, str):
        raise ValueError("expected_revision must be a string or None")


def _check_batch_types(items: Any, manifest: Any) -> None:
    if not isinstance(items, (list, tuple)) or not isinstance(manifest, (list, tuple)):
        raise TypeError("items y manifest deben ser listas")
    if not all(isinstance(item, InstabilityUploadItem) for item in items):
        raise TypeError("items debe contener InstabilityUploadItem")


# ---------------------------------------------------------------------------
# Staging: names, manifest entries and bytes (no DXF parsing)
# ---------------------------------------------------------------------------


def _batch_issues(items: list, manifest: list) -> list[dict]:
    if not items:
        return [_global("INSTABILITY_BATCH_EMPTY", "Debe enviar al menos un archivo.")]
    if len(items) > MAX_FILES:
        return [_global("INSTABILITY_TOO_MANY_FILES", f"Se admiten hasta {MAX_FILES} archivos por lote.")]
    if len(manifest) != len(items):
        return [_global("INSTABILITY_MANIFEST_MISMATCH", "El manifiesto debe tener una entrada por archivo.")]
    return []


def _source_name(raw: Any) -> tuple[str | None, str | None]:
    """Basename on either separator. Names are never repaired: only the .dxf suffix is required."""
    if not isinstance(raw, str) or "\x00" in raw:
        return None, "El nombre de archivo no es texto válido."
    base = _SEPARATORS.split(raw)[-1]
    stem, suffix = os.path.splitext(base)
    if not stem or suffix.casefold() != _SOURCE_SUFFIX:
        return None, "El nombre debe ser un archivo .dxf con nombre base."
    return base, None


def _manifest_entry(raw: Any) -> InstabilityManifestEntry | None:
    if isinstance(raw, InstabilityManifestEntry):
        data: Any = {"units": getattr(raw, "units", None), "bench_level": getattr(raw, "bench_level", None)}
    elif isinstance(raw, Mapping):
        data = dict(raw)
    else:
        return None
    try:
        return InstabilityManifestEntry.model_validate(data)
    except ValidationError:
        return None


def _read_source(path: Any, keep: bool) -> _Read:
    unreadable = ("INSTABILITY_FILE_UNREADABLE", "El archivo temporal no se puede leer.")
    if not isinstance(path, str) or not path or "\x00" in path:
        return _Read(None, 0, None, unreadable)
    digest = hashlib.sha256()
    size = 0
    chunks: list[bytes] = []
    try:
        with open(path, "rb") as handle:
            while block := handle.read(_READ_CHUNK):
                size += len(block)
                if size > MAX_FILE_BYTES:
                    return _Read(
                        None, size, None,
                        ("INSTABILITY_FILE_TOO_LARGE", f"El archivo supera {MAX_FILE_BYTES // MIB} MiB."),
                    )
                digest.update(block)
                if keep:
                    chunks.append(block)
    except OSError:
        return _Read(None, 0, None, unreadable)
    if size == 0:
        return _Read(None, 0, None, ("INSTABILITY_FILE_EMPTY", "El archivo está vacío."))
    return _Read(digest.hexdigest(), size, b"".join(chunks) if keep else None, None)


def _stage(items: list, manifest: list, keep: bool) -> tuple[list[_Source], list[dict]]:
    sources: list[_Source] = []
    total = 0
    for index, (item, raw_entry) in enumerate(zip(items, manifest)):
        source = _Source(index=index, item=item)
        name, name_error = _source_name(item.source_name)
        source.source_name = name
        if name_error is not None:
            source.issues.append(_issue(index, None, "INSTABILITY_SOURCE_NAME_INVALID", name_error))
        else:
            source.stem_key = os.path.splitext(name)[0].casefold()
        source.entry = _manifest_entry(raw_entry)
        if source.entry is None:
            source.issues.append(_issue(
                index, name, "INSTABILITY_MANIFEST_INVALID",
                "La entrada de manifiesto no es válida: unidades enteras 1..24 o null, banco finito o null.",
            ))
        if name_error is None:
            read = _read_source(item.path, keep)
            if read.error is not None:
                source.issues.append(_issue(index, name, read.error[0], read.error[1]))
            else:
                source.sha256, source.size_bytes, source.raw = read.sha256, read.size_bytes, read.raw
                total += read.size_bytes
                if total > MAX_TOTAL_BYTES:
                    return [], [_global(
                        "INSTABILITY_BATCH_TOO_LARGE",
                        f"El lote supera {MAX_TOTAL_BYTES // MIB} MiB agregados.",
                    )]
        sources.append(source)
    return sources, []


def _duplicate_issues(sources: list[_Source]) -> None:
    stems: dict[str, int] = {}
    digests: dict[str, int] = {}
    for source in sources:
        if source.stem_key is None or source.sha256 is None:
            continue
        if source.stem_key in stems:
            source.issues.append(_issue(
                source.index, source.source_name, "INSTABILITY_DUPLICATE_STEM",
                f"Mismo nombre base sin distinguir mayúsculas que la posición {stems[source.stem_key]}.",
            ))
        else:
            stems[source.stem_key] = source.index
        if source.sha256 in digests:
            source.issues.append(_issue(
                source.index, source.source_name, "INSTABILITY_DUPLICATE_CONTENT",
                f"Mismo contenido que la posición {digests[source.sha256]}.",
            ))
        else:
            digests[source.sha256] = source.index


async def _stage_batch(items: list, manifest: list, *, keep: bool) -> tuple[list[_Source], list[dict]]:
    """Return (sources, issues). No sources means a batch-level (global) rejection."""
    early = _batch_issues(items, manifest)
    if early:
        return [], early
    sources, global_issues = await asyncio.to_thread(_stage, items, manifest, keep)
    if global_issues:
        return [], global_issues
    _duplicate_issues(sources)
    return sources, [issue for source in sources for issue in source.issues]


# ---------------------------------------------------------------------------
# Worker call and strict verification of its output
# ---------------------------------------------------------------------------


def _summarize(
    *,
    file_id: str,
    source_file: str,
    size_bytes: int,
    sha256: str,
    importer_version: str,
    import_options: InstabilityManifestEntry,
    encoded: Any,
    uploaded_at: str | None,
) -> tuple[InstabilityFileSummary, InstabilityFile]:
    """Build the public summary from strict JSON. Raises ValueError on any mismatch; no geometry."""
    decoded = decode_instability_file(encoded)
    if decoded.source_file != source_file:
        raise ValueError("source_file almacenado no coincide con el archivo")
    if decoded.sha256 != sha256:
        raise ValueError("sha256 almacenado no coincide con el contenido")
    if importer_version != IMPORTER_VERSION:
        raise ValueError("importer_version distinta")
    summary = InstabilityFileSummary(
        id=file_id,
        source_file=decoded.source_file,
        sha256=decoded.sha256,
        size_bytes=size_bytes,
        importer_version=importer_version,
        import_options=import_options,
        phase=decoded.phase,
        pattern_ids=list(decoded.pattern_ids),
        declared_units=decoded.declared_units,
        declared_bench_level=decoded.declared_bench_level,
        bench_level_source=decoded.bench_level_source,
        n_polygons=len(decoded.polygons),
        plan_area_m2_total=sum(polygon.plan_area_m2 for polygon in decoded.polygons),
        warnings=list(decoded.warnings),
        skipped=[InstabilitySkipped(**item) for item in decoded.skipped],
        uploaded_at=uploaded_at,
    )
    return summary, decoded


def _overlay_models(overlay: Any, file_id: str, polygon_count: int) -> tuple[InstabilityPolygonOverlay, ...]:
    if not isinstance(overlay, dict) or set(overlay) != {"file_id", "polygons"}:
        raise ValueError("overlay con forma desconocida")
    polygons = overlay["polygons"]
    if overlay["file_id"] != file_id or not isinstance(polygons, list) or len(polygons) != polygon_count:
        raise ValueError("overlay no coincide con el archivo")
    models = tuple(InstabilityPolygonOverlay.model_validate(polygon) for polygon in polygons)
    if any(model.file_id != file_id for model in models):
        raise ValueError("polígono de otro file_id")
    return models


def _verify_batch(sources: list[_Source], file_ids: list[str], result: Any) -> list[_Built]:
    if not isinstance(result, dict) or set(result) != {"files"}:
        raise _result_invalid()
    records = result["files"]
    if not isinstance(records, list) or len(records) != len(sources):
        raise _result_invalid()
    built: list[_Built] = []
    for source, file_id, record in zip(sources, file_ids, records):
        if not isinstance(record, dict) or set(record) != {"file_id", "encoded", "overlay"}:
            raise _result_invalid()
        if record["file_id"] != file_id or not isinstance(record["encoded"], dict):
            raise _result_invalid()
        encoded = record["encoded"]
        try:
            summary, decoded = _summarize(
                file_id=file_id,
                source_file=source.source_name,
                size_bytes=source.size_bytes,
                sha256=source.sha256,
                importer_version=encoded.get("importer_version"),
                import_options=source.entry,
                encoded=encoded,
                uploaded_at=None,
            )
            polygons = _overlay_models(record["overlay"], file_id, len(decoded.polygons))
        except ValueError as exc:
            raise _result_invalid() from exc
        built.append(_Built(source, file_id, encoded, record["overlay"], summary, polygons))
    return built


async def _import_batch(sources: list[_Source]) -> list[_Built]:
    file_ids = [str(uuid.uuid4()) for _ in sources]
    payload = {
        "files": [
            {
                "path": source.item.path,
                "source_name": source.source_name,
                "units": source.entry.units,
                "bench_level": source.entry.bench_level,
                "file_id": file_id,
            }
            for source, file_id in zip(sources, file_ids)
        ]
    }
    result = await run_instability_job(InstabilityJob("import", payload))
    return _verify_batch(sources, file_ids, result)


def _is_domain_failure(exc: InstabilityWorkerError) -> bool:
    return exc.code.startswith("DXF_") or exc.code in _DOMAIN_CODES


def _domain_issue(exc: InstabilityWorkerError) -> dict:
    return _global(exc.code, "El worker rechazó el lote; el error no identifica un archivo concreto.")


def _assess(built: _Built) -> list[dict]:
    issues: list[dict] = []
    source = built.source
    if source.entry.units is None:
        issues.append(_issue(
            source.index, source.source_name, "INSTABILITY_UNITS_REQUIRED",
            "Confirme las unidades del archivo; no se asumen metros.",
        ))
    if built.summary.n_polygons == 0:
        issues.append(_issue(
            source.index, source.source_name, "INSTABILITY_NO_POLYGONS",
            "El archivo no contiene polígonos de inestabilidad válidos.",
        ))
    return issues


# ---------------------------------------------------------------------------
# Preview (no session, no persistence)
# ---------------------------------------------------------------------------


def _preview_response(parts: list[InstabilityPreviewFile], global_issues: list[dict]) -> InstabilityPreviewResponse:
    can_apply = not global_issues and bool(parts) and all(part.can_apply for part in parts)
    return InstabilityPreviewResponse(
        files=parts,
        issues=[InstabilityIssue(**issue) for issue in global_issues],
        can_apply=can_apply,
    )


def _blocked_part(source: _Source) -> InstabilityPreviewFile:
    return InstabilityPreviewFile(
        index=source.index,
        file=None,
        overlay=None,
        issues=[InstabilityIssue(**issue) for issue in source.issues],
        can_apply=False,
    )


def _built_part(built: _Built) -> InstabilityPreviewFile:
    issues = _assess(built)
    overlay = None if built.source.entry.units is None else list(built.polygons)
    return InstabilityPreviewFile(
        index=built.source.index,
        file=built.summary,
        overlay=overlay,
        issues=[InstabilityIssue(**issue) for issue in issues],
        can_apply=not issues,
    )


async def preview_files(
    items: list[InstabilityUploadItem],
    manifest: list[InstabilityManifestEntry],
) -> InstabilityPreviewResponse:
    _check_batch_types(items, manifest)
    sources, issues = await _stage_batch(items, manifest, keep=False)
    if not sources:
        return _preview_response([], issues)
    if issues:
        return _preview_response([_blocked_part(source) for source in sources], [])
    try:
        built = await _import_batch(sources)
    except InstabilityWorkerError as exc:
        if not _is_domain_failure(exc):
            raise
        parts = [_blocked_part(source) for source in sources]
        return _preview_response(parts, [_domain_issue(exc)])
    return _preview_response([_built_part(item) for item in built], [])


# ---------------------------------------------------------------------------
# Session-scoped reads and writes
# ---------------------------------------------------------------------------


def _require_writable(session_id: str, expected_revision: str | None) -> None:
    if not db.session_exists(session_id):
        raise _session_missing()
    if db.get_process_status(session_id)["status"] in _BUSY_STATUSES:
        raise _busy()
    if expected_revision is not None and idb.files_revision(session_id) != expected_revision:
        raise _revision_conflict()


def _read_bank(session_id: str, *, include_overlay: bool) -> dict:
    try:
        return idb.read_file_bank(session_id, include_overlay=include_overlay)
    except idb.InstabilityInputInvalid as exc:
        raise _reimport() from exc


def _stored_file(entry: dict) -> tuple[InstabilityFileSummary, InstabilityFile]:
    try:
        return _summarize(
            file_id=entry["id"],
            source_file=entry["source_file"],
            size_bytes=entry["size_bytes"],
            sha256=entry["sha256"],
            importer_version=entry["importer_version"],
            import_options=InstabilityManifestEntry.model_validate(entry["import_options"]),
            encoded=entry["result"],
            uploaded_at=entry["uploaded_at"],
        )
    except ValueError as exc:
        raise _reimport() from exc


def _files_response(bank: dict) -> InstabilityFilesResponse:
    try:
        summaries = [_stored_file(entry)[0] for entry in bank["files"]]
        return InstabilityFilesResponse(revision=bank["revision"], files=summaries)
    except ValueError as exc:
        raise _reimport() from exc


def _overlay_response(bank: dict) -> InstabilityOverlayResponse:
    polygons: list[InstabilityPolygonOverlay] = []
    try:
        for entry in bank["files"]:
            _, decoded = _stored_file(entry)
            polygons.extend(_overlay_models(entry["overlay"], entry["id"], len(decoded.polygons)))
        return InstabilityOverlayResponse(revision=bank["revision"], polygons=polygons)
    except ValueError as exc:
        raise _reimport() from exc


def _row(built: _Built) -> dict:
    source = built.source
    return {
        "id": built.file_id,
        "source_file": source.source_name,
        "stem_key": source.stem_key,
        "sha256": source.sha256,
        "size_bytes": source.size_bytes,
        "raw_data": source.raw,
        "importer_version": built.encoded["importer_version"],
        "import_options": {"units": source.entry.units, "bench_level": source.entry.bench_level},
        "result": built.encoded,
        "overlay": built.overlay,
    }


def _mutate_sync(
    session_id: str,
    expected_revision: str | None,
    action: Callable[[], Any],
) -> InstabilityFilesResponse:
    # The revision CAS is enforced inside the DB write transaction (BEGIN IMMEDIATE), never by a
    # separate pre-read: a pre-read here would leave a window between check and write.
    try:
        _require_writable(session_id, None)
        action()
    except idb.InstabilityRevisionConflict as exc:
        raise _revision_conflict() from exc
    except idb.InstabilityDuplicateFile as exc:
        raise _rejected([_global("INSTABILITY_DUPLICATE_FILE", "Dos archivos del lote son duplicados.")]) from exc
    except sqlite3.IntegrityError as exc:
        if not db.session_exists(session_id):
            raise _session_missing() from exc
        raise
    except sqlite3.OperationalError as exc:
        # The write transaction already rolled back. Only lock contention is typed; other
        # OperationalErrors keep their original identity.
        if _is_contention(exc):
            raise _storage_busy() from exc
        raise
    # The write is committed at this point: a read failure here must not become a retryable
    # 503, because a client retry would replay an operation that already happened.
    return _files_response(_read_bank(session_id, include_overlay=False))


def _read_sync(session_id: str, render: Callable[[dict], Any], *, include_overlay: bool) -> Any:
    bank = _read_bank(session_id, include_overlay=include_overlay)
    if not db.session_exists(session_id):
        raise _session_missing()
    return render(bank)


# SQLITE_BUSY=5 and SQLITE_LOCKED=6 (extended codes are masked to their primary code).
_SQLITE_CONTENTION_CODES = frozenset({5, 6})
_SQLITE_CONTENTION_MESSAGES = frozenset({
    "database is locked", "database table is locked", "database schema is locked",
})


def _is_contention(exc: sqlite3.OperationalError) -> bool:
    """True only for lock contention. The SQLite code decides; the exact message is the fallback."""
    code = getattr(exc, "sqlite_errorcode", None)
    if isinstance(code, int):
        return (code & 0xFF) in _SQLITE_CONTENTION_CODES
    return str(exc) in _SQLITE_CONTENTION_MESSAGES


def _storage_busy() -> InstabilityFilesError:
    return InstabilityFilesError(
        "INSTABILITY_BUSY", 503, "La base de datos está ocupada; reintente en unos segundos."
    )


def _delete_one(session_id: str, file_id: Any, expected_revision: str | None) -> None:
    if not isinstance(file_id, str) or not idb.delete_file(session_id, file_id, expected_revision=expected_revision):
        raise _file_not_found()


async def get_files(session_id: str) -> InstabilityFilesResponse:
    _check_session_id(session_id)
    return await run_db(_read_sync, session_id, _files_response, include_overlay=False)


async def get_overlay(session_id: str) -> InstabilityOverlayResponse:
    _check_session_id(session_id)
    return await run_db(_read_sync, session_id, _overlay_response, include_overlay=True)


async def apply_files(
    session_id: str,
    items: list[InstabilityUploadItem],
    manifest: list[InstabilityManifestEntry],
    *,
    expected_revision: str | None = None,
) -> InstabilityFilesResponse:
    _check_session_id(session_id)
    _check_expected(expected_revision)
    _check_batch_types(items, manifest)
    sources, issues = await _stage_batch(items, manifest, keep=True)
    if issues:
        raise _rejected(issues)
    units_issues = [
        _issue(source.index, source.source_name, "INSTABILITY_UNITS_REQUIRED",
               "Confirme las unidades del archivo; no se asumen metros.")
        for source in sources if source.entry.units is None
    ]
    if units_issues:
        raise _rejected(units_issues)
    await run_db(_require_writable, session_id, expected_revision)
    try:
        built = await _import_batch(sources)
    except InstabilityWorkerError as exc:
        if not _is_domain_failure(exc):
            raise
        raise _rejected([_domain_issue(exc)]) from exc
    blocked = [issue for item in built for issue in _assess(item)]
    if blocked:
        raise _rejected(blocked)
    rows = [_row(item) for item in built]

    def write() -> None:
        idb.replace_files(session_id, rows, expected_revision=expected_revision)

    return await run_db(_mutate_sync, session_id, expected_revision, write)


async def remove_file(
    session_id: str,
    file_id: str,
    *,
    expected_revision: str | None = None,
) -> InstabilityFilesResponse:
    _check_session_id(session_id)
    _check_expected(expected_revision)
    return await run_db(
        _mutate_sync,
        session_id,
        expected_revision,
        lambda: _delete_one(session_id, file_id, expected_revision),
    )


async def remove_all_files(
    session_id: str,
    *,
    expected_revision: str | None = None,
) -> InstabilityFilesResponse:
    _check_session_id(session_id)
    _check_expected(expected_revision)
    return await run_db(
        _mutate_sync,
        session_id,
        expected_revision,
        lambda: idb.clear_files(session_id, expected_revision=expected_revision),
    )
