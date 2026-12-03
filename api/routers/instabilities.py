"""HTTP routes for per-session instability DXF sources, overlays and crossing state.

Mounted under ``/api/v1/instabilities`` by ``api.main``. Routes validate the
canonical ``X-Session-ID`` header, bound multipart uploads while streaming, own
the temporary upload files until the service returns, and render every typed
failure with the ``InstabilityErrorResponse`` envelope.
"""

from __future__ import annotations

import json
import os
import sqlite3
import tempfile
import uuid
from collections.abc import AsyncIterator, Callable, Coroutine, Mapping, Sequence
from contextlib import asynccontextmanager
from typing import Annotated, Any

from fastapi import APIRouter, File, Form, Header, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response
from fastapi.routing import APIRoute
from pydantic import TypeAdapter, ValidationError
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.types import Message, Receive

import api.database as db
from api._async_db import run_db
from api.instability_db import InstabilityRevisionConflict
from api.instability_files import (
    InstabilityFilesError,
    InstabilityUploadItem,
    apply_files,
    get_files,
    get_overlay,
    preview_files,
    remove_all_files,
    remove_file,
)
from api.instability_schemas import (
    MAX_MANIFEST_ENTRIES,
    Hex64,
    InstabilityErrorResponse,
    InstabilityFilesResponse,
    InstabilityIssue,
    InstabilityOverlayResponse,
    InstabilityPreviewResponse,
    InstabilityStorageResponse,
    parse_manifest_entries,
)
from api.instability_service import InstabilityServiceError, get_crossing_state, recompute_crossing
from api.instability_worker import InstabilityBusy, InstabilityTimeout, InstabilityWorkerError
from core.config import DEFAULTS

MIB = 1024 * 1024
FILE_LIMIT_BYTES = 25 * MIB
BATCH_LIMIT_BYTES = min(100 * MIB, DEFAULTS.max_upload_mb * MIB)
BODY_OVERHEAD_BYTES = 2 * MIB
READ_CHUNK_BYTES = MIB
SESSION_HEADER = "X-Session-ID"
TEMP_PREFIX = "instability-upload-"
RETRY_AFTER_SECONDS = "5"

_REVISION = TypeAdapter(Hex64)

ERROR_SESSION = "INSTABILITY_SESSION_INVALID"
ERROR_VALIDATION = "INSTABILITY_VALIDATION_ERROR"
ERROR_MANIFEST = "INSTABILITY_MANIFEST_INVALID"
ERROR_FILE_TOO_LARGE = "INSTABILITY_FILE_TOO_LARGE"
ERROR_BATCH_TOO_LARGE = "INSTABILITY_BATCH_TOO_LARGE"
ERROR_FILE_NOT_FOUND = "INSTABILITY_FILE_NOT_FOUND"
ERROR_INPUTS_CHANGED = "INPUTS_CHANGED"
ERROR_BUSY = "INSTABILITY_BUSY"
WORKER_SIZE_CODES = frozenset({"INSTABILITY_PAYLOAD_TOO_LARGE", "INSTABILITY_RESULT_TOO_LARGE"})
SQLITE_BUSY_LOCKED_PRIMARY_CODES = frozenset({5, 6})  # SQLITE_BUSY, SQLITE_LOCKED (extended codes masked to primary)

MESSAGE_SESSION = "X-Session-ID debe ser un UUID canónico."
MESSAGE_VALIDATION = "La solicitud no cumple el contrato de instabilidades."
MESSAGE_MANIFEST = "El manifiesto debe ser JSON válido sin constantes NaN ni Infinity."
MESSAGE_MANIFEST_COUNT = "El manifiesto debe tener una entrada por archivo."
MESSAGE_FILE_COUNT = f"Se admiten de 1 a {MAX_MANIFEST_ENTRIES} archivos por lote."
MESSAGE_SOURCE_NAME = "El nombre de archivo no es válido."
MESSAGE_REVISION = "expected_revision debe ser SHA-256 hexadecimal minúscula de 64 caracteres."
MESSAGE_FILE_NOT_FOUND = "Archivo de inestabilidad no encontrado."
MESSAGE_INPUTS_CHANGED = "Las entradas cambiaron desde la revisión esperada."
MESSAGE_BUSY = "El cálculo de inestabilidades está ocupado; reintente en unos segundos."
MESSAGE_DB_BUSY = "El almacenamiento de inestabilidades está ocupado; reintente en unos segundos."
MESSAGE_WORKER_SIZE = "El cálculo excede el tamaño máximo permitido."
MESSAGE_TIMEOUT = "El cálculo de inestabilidades excedió el tiempo límite."
MESSAGE_WORKER = "El cálculo no pudo completarse con las entradas actuales."
MESSAGE_VALIDATION_MISSING = "Campo obligatorio ausente."
MESSAGE_VALIDATION_VALUE = "Valor no válido."


class _RouteError(Exception):
    """Failure rendered by the route wrapper with the standard envelope."""

    def __init__(
        self,
        status_code: int,
        code: str,
        message: str,
        issues: list[InstabilityIssue] | None = None,
        headers: dict[str, str] | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.issues = issues or []
        self.headers = headers


class _ManifestJsonError(Exception):
    """The manifest form field is not JSON, or contains a non-finite constant."""


def _reject_constant(name: str) -> None:
    raise ValueError(f"constante JSON no finita: {name}")


def _is_canonical_uuid(value: str) -> bool:
    try:
        return str(uuid.UUID(value)) == value
    except ValueError:
        return False


def _session_id(request: Request) -> str:
    raw = request.headers.get(SESSION_HEADER)
    if raw is None or not _is_canonical_uuid(raw):
        raise _RouteError(400, ERROR_SESSION, MESSAGE_SESSION)
    return raw


async def _ensure_session(session_id: str) -> None:
    await run_db(db.get_or_create_session, session_id)


def _optional_revision(value: str | None) -> str | None:
    if value is None:
        return None
    try:
        return _REVISION.validate_python(value)
    except ValidationError as exc:
        raise _RouteError(422, ERROR_VALIDATION, MESSAGE_REVISION) from exc


def _load_manifest(raw: str) -> Any:
    try:
        return json.loads(raw, parse_constant=_reject_constant)
    except (ValueError, RecursionError) as exc:
        raise _ManifestJsonError() from exc


def _manifest_entries(raw: str, file_count: int) -> list:
    if file_count > MAX_MANIFEST_ENTRIES:
        raise _RouteError(422, ERROR_VALIDATION, MESSAGE_FILE_COUNT)
    entries = parse_manifest_entries(_load_manifest(raw))
    if len(entries) != file_count:
        raise _RouteError(
            422,
            ERROR_VALIDATION,
            MESSAGE_MANIFEST_COUNT,
            [InstabilityIssue(index=0, source_file=None, code="MANIFEST_COUNT", message=MESSAGE_MANIFEST_COUNT)],
        )
    return entries


def _source_name(filename: str | None) -> str:
    name = (filename or "").replace("\\", "/").rsplit("/", 1)[-1]
    if name in ("", ".", ".."):
        raise _RouteError(422, ERROR_VALIDATION, MESSAGE_SOURCE_NAME)
    return name


def _body_limit() -> int:
    return BATCH_LIMIT_BYTES + BODY_OVERHEAD_BYTES


class _BodyLimitExceeded(Exception):
    """The request body grew beyond the bounded read budget."""


class _BoundedReceive:
    """ASGI receive wrapper that stops the body stream once it exceeds ``limit``."""

    def __init__(self, receive: Receive, limit: int) -> None:
        self._receive = receive
        self._limit = limit
        self._received = 0
        self.exceeded = False

    async def __call__(self) -> Message:
        message = await self._receive()
        if message["type"] == "http.request":
            self._received += len(message.get("body", b""))
            if self._received > self._limit:
                self.exceeded = True
                raise _BodyLimitExceeded()
        return message


def _batch_message() -> str:
    return f"El lote supera el límite de {BATCH_LIMIT_BYTES // MIB} MiB."


def _batch_too_large() -> JSONResponse:
    return _envelope(413, ERROR_BATCH_TOO_LARGE, _batch_message())


def _is_sqlite_busy(exc: sqlite3.OperationalError) -> bool:
    code = getattr(exc, "sqlite_errorcode", None)
    return isinstance(code, int) and (code & 255) in SQLITE_BUSY_LOCKED_PRIMARY_CODES


async def _spool(uploads: list[UploadFile], directory: str) -> list[InstabilityUploadItem]:
    items: list[InstabilityUploadItem] = []
    total = 0
    for index, upload in enumerate(uploads):
        source_name = _source_name(upload.filename)
        path = os.path.join(directory, f"item-{index:02d}.upload")
        size = 0
        with open(path, "xb") as target:
            while chunk := await upload.read(READ_CHUNK_BYTES):
                size += len(chunk)
                total += len(chunk)
                if size > FILE_LIMIT_BYTES:
                    raise _RouteError(
                        413,
                        ERROR_FILE_TOO_LARGE,
                        f"El archivo supera el límite de {FILE_LIMIT_BYTES // MIB} MiB.",
                    )
                if total > BATCH_LIMIT_BYTES:
                    raise _RouteError(413, ERROR_BATCH_TOO_LARGE, _batch_message())
                target.write(chunk)
        items.append(InstabilityUploadItem(path=path, source_name=source_name))
    return items


@asynccontextmanager
async def _spooled_items(uploads: list[UploadFile]) -> AsyncIterator[list[InstabilityUploadItem]]:
    try:
        with tempfile.TemporaryDirectory(prefix=TEMP_PREFIX) as directory:
            yield await _spool(uploads, directory)
    finally:
        for upload in uploads:
            await upload.close()


def _error_index(error: Mapping[str, Any]) -> int:
    for part in error.get("loc", ()):
        if isinstance(part, int) and not isinstance(part, bool) and part >= 0:
            return part
    return 0


def _validation_issues(errors: Sequence[Mapping[str, Any]]) -> list[InstabilityIssue]:
    return [
        InstabilityIssue(
            index=_error_index(error),
            source_file=None,
            code=str(error.get("type", "invalid")),
            message=MESSAGE_VALIDATION_MISSING if error.get("type") == "missing" else MESSAGE_VALIDATION_VALUE,
        )
        for error in errors
    ]


def _envelope(
    status_code: int,
    code: str,
    message: str,
    issues: list | None = None,
    headers: dict[str, str] | None = None,
) -> JSONResponse:
    body = InstabilityErrorResponse(code=code, message=message, issues=list(issues or []))
    return JSONResponse(status_code=status_code, content=body.model_dump(mode="json"), headers=headers)


class _InstabilityRoute(APIRoute):
    """Route class that renders this router's failures with the standard envelope."""

    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        endpoint = super().get_route_handler()

        async def handle(request: Request) -> Response:
            bounded = _BoundedReceive(request.receive, _body_limit())
            try:
                content_length = request.headers.get("content-length", "")
                if content_length.isdigit() and int(content_length) > _body_limit():
                    raise _BodyLimitExceeded()
                return await endpoint(Request(request.scope, receive=bounded))
            except _BodyLimitExceeded:
                return _batch_too_large()
            except StarletteHTTPException:
                if bounded.exceeded:
                    return _batch_too_large()
                raise
            except RequestValidationError as exc:
                return _envelope(422, ERROR_VALIDATION, MESSAGE_VALIDATION, _validation_issues(exc.errors()))
            except _RouteError as exc:
                return _envelope(exc.status_code, exc.code, exc.message, exc.issues, exc.headers)
            except ValidationError as exc:
                return _envelope(422, ERROR_VALIDATION, MESSAGE_VALIDATION, _validation_issues(exc.errors()))
            except _ManifestJsonError:
                return _envelope(422, ERROR_MANIFEST, MESSAGE_MANIFEST)
            except (InstabilityFilesError, InstabilityServiceError) as exc:
                headers = {"Retry-After": RETRY_AFTER_SECONDS} if (
                    exc.status_code == 503 and exc.code == "INSTABILITY_BUSY"
                ) else None
                return _envelope(exc.status_code, exc.code, exc.message, getattr(exc, "issues", None), headers)
            except InstabilityRevisionConflict:
                return _envelope(409, ERROR_INPUTS_CHANGED, MESSAGE_INPUTS_CHANGED)
            except InstabilityBusy as exc:
                return _envelope(503, exc.code, MESSAGE_BUSY, headers={"Retry-After": RETRY_AFTER_SECONDS})
            except InstabilityTimeout as exc:
                return _envelope(408, exc.code, MESSAGE_TIMEOUT)
            except InstabilityWorkerError as exc:
                if exc.code in WORKER_SIZE_CODES:
                    return _envelope(413, exc.code, MESSAGE_WORKER_SIZE)
                return _envelope(500, exc.code, MESSAGE_WORKER)
            except sqlite3.OperationalError as exc:
                if not _is_sqlite_busy(exc):
                    raise
                return _envelope(
                    503, ERROR_BUSY, MESSAGE_DB_BUSY, headers={"Retry-After": RETRY_AFTER_SECONDS},
                )

        return handle


router = APIRouter(prefix="/instabilities", tags=["instabilities"], route_class=_InstabilityRoute)


@router.post("/preview", response_model=InstabilityPreviewResponse)
async def preview_instability_files(
    request: Request,
    files: Annotated[list[UploadFile], File(...)],
    manifest: Annotated[str, Form(...)],
) -> Any:
    _session_id(request)
    entries = _manifest_entries(manifest, len(files))
    async with _spooled_items(files) as items:
        return await preview_files(items, entries)


@router.get("/files", response_model=InstabilityFilesResponse)
async def list_instability_files(request: Request) -> Any:
    return await get_files(_session_id(request))


@router.put("/files", response_model=InstabilityFilesResponse)
async def replace_instability_files(
    request: Request,
    files: Annotated[list[UploadFile], File(...)],
    manifest: Annotated[str, Form(...)],
    expected_revision: Annotated[str | None, Form()] = None,
) -> Any:
    session_id = _session_id(request)
    revision = _optional_revision(expected_revision)
    entries = _manifest_entries(manifest, len(files))
    async with _spooled_items(files) as items:
        await _ensure_session(session_id)
        return await apply_files(session_id, items, entries, expected_revision=revision)


@router.delete("/files", response_model=InstabilityFilesResponse)
async def clear_instability_files(
    request: Request,
    if_match: Annotated[str | None, Header(alias="If-Match")] = None,
) -> Any:
    session_id = _session_id(request)
    revision = _optional_revision(if_match)
    await _ensure_session(session_id)
    return await remove_all_files(session_id, expected_revision=revision)


@router.delete("/files/{file_id}", response_model=InstabilityFilesResponse)
async def remove_instability_file(
    request: Request,
    file_id: str,
    if_match: Annotated[str | None, Header(alias="If-Match")] = None,
) -> Any:
    session_id = _session_id(request)
    revision = _optional_revision(if_match)
    if not _is_canonical_uuid(file_id):
        raise _RouteError(404, ERROR_FILE_NOT_FOUND, MESSAGE_FILE_NOT_FOUND)
    await _ensure_session(session_id)
    return await remove_file(session_id, file_id, expected_revision=revision)


@router.get("/overlay", response_model=InstabilityOverlayResponse)
async def read_instability_overlay(request: Request) -> Any:
    return await get_overlay(_session_id(request))


@router.post("/recompute", response_model=InstabilityStorageResponse)
async def recompute_instability_crossing(request: Request) -> Any:
    session_id = _session_id(request)
    await _ensure_session(session_id)
    return await recompute_crossing(session_id)


@router.get("/crossing", response_model=InstabilityStorageResponse)
async def read_instability_crossing(request: Request) -> Any:
    return await get_crossing_state(_session_id(request))
