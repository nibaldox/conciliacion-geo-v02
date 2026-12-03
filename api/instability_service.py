"""Read and recompute the instability crossing snapshot of one session.

``get_crossing_state`` only classifies stored state and never runs the worker. ``recompute_crossing``
builds the worker payload from one consistent read, runs the cancellable worker, validates the core
output and publishes the snapshot only when the analysis guard still matches (compare-and-set).
"""

from __future__ import annotations

import dataclasses
import hashlib
import math
import sqlite3
from collections import Counter
from dataclasses import dataclass
from typing import Any

from pydantic import ValidationError

from api import instability_adapter
from api import instability_db
from api import instability_worker as worker
from api._async_db import run_db
from api.instability_codec import FILE_SCHEMA_VERSION, decode_instability_file
from api.instability_schemas import (
    InstabilityBenchFlag,
    InstabilityCrossing,
    InstabilityRowBinding,
    InstabilityStorageResponse,
    InstabilitySummary,
)
from core import instability_crossing, instability_import

_BUSY_STATUSES = frozenset({"running", "processing"})
_EMPTY_FILES_REVISION = hashlib.sha256(b"[]").hexdigest()
_KEY_FIELDS = ("section", "type", "bench_num", "bench_num_topo", "level")
_PAYLOAD_KEYS = frozenset({
    "summary", "bench_flags", "crossings", "row_bindings", "unsampled_instability_ids", "warnings", "versions",
})
_CORE_KEYS = frozenset({"status", "crossings", "bench_flags", "unsampled_instability_ids", "warnings", "fingerprint"})
_FLAG_KEYS = frozenset({
    "row_index", "section", "bench_num", "row_type", "level", "affected", "instability_ids", "overlap_m",
    "declared_level_matches",
})
_DOMAIN_WORKER_CODES = frozenset({"INSTABILITY_JOB_FAILED", "INSTABILITY_FILE_INVALID"})
_WORKER_SIZE_CODES = frozenset({"INSTABILITY_PAYLOAD_TOO_LARGE", "INSTABILITY_RESULT_TOO_LARGE"})
_SQLITE_BUSY_CODES = frozenset({5, 6})  # SQLITE_BUSY, SQLITE_LOCKED (código primario)


class InstabilityServiceError(ValueError):
    def __init__(self, code: str, status_code: int, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.status_code = status_code
        self.message = message


@dataclass(frozen=True)
class _Plan:
    guard: str
    files_revision: str
    rows: list
    row_keys: list
    payload: dict
    key_counts: Counter
    section_names: frozenset
    polygon_ids: frozenset


@dataclass(frozen=True)
class _Core:
    status: str
    fingerprint: str
    summary: dict
    crossings: list
    flags: list
    bindings: list
    unsampled: list
    warnings: list


async def get_crossing_state(session_id: str) -> InstabilityStorageResponse:
    """Classify the stored crossing of a session without recomputing anything."""
    return await run_db(_read_state, session_id)


async def recompute_crossing(session_id: str) -> InstabilityStorageResponse:
    """Recompute the crossing through the worker and publish it under a guard CAS."""
    if not _valid_session_id(session_id):
        raise _session_not_found()
    plan = await run_db(_plan, session_id)
    if isinstance(plan, InstabilityStorageResponse):
        return plan
    try:
        envelope = await worker.run_instability_job(worker.InstabilityJob("crossing", plan.payload))
    except worker.InstabilityBusy as exc:
        raise InstabilityServiceError(
            "INSTABILITY_BUSY", 503, "el cálculo de inestabilidades está ocupado; reintente en unos segundos"
        ) from exc
    except worker.InstabilityTimeout as exc:
        raise InstabilityServiceError(
            "INSTABILITY_TIMEOUT", 408, "el cálculo de inestabilidades excedió el tiempo"
        ) from exc
    except worker.InstabilityWorkerError as exc:
        raise _worker_failure(exc) from exc
    return await run_db(_publish, session_id, plan, envelope)


def _read_state(session_id: str) -> InstabilityStorageResponse:
    if not _valid_session_id(session_id):
        return _not_found_state()
    exists, snapshot = _stored_snapshot(session_id)
    try:
        inputs = instability_db.read_analysis_inputs(session_id)
    except instability_db.InstabilityInputInvalid:
        return _unpublished(["INVALID_STORED_INPUT"], stale=exists,
                            files_revision=instability_db.files_revision(session_id), analysis_revision=None)
    if inputs is None:
        return _not_found_state()
    files_revision, guard = inputs["files_revision"], inputs["guard_fingerprint"]
    gate = _gate(inputs)
    if gate is not None:
        reason, may_be_stale = gate
        return _unpublished([reason], stale=exists and may_be_stale, files_revision=files_revision,
                            analysis_revision=guard)
    file_reason = _stored_file_reason(inputs["files"])
    if file_reason is not None:
        return _unpublished([file_reason], stale=exists, files_revision=files_revision, analysis_revision=guard)
    if not exists:
        return _unpublished(["NO_SNAPSHOT"], stale=False, files_revision=files_revision, analysis_revision=guard)
    if snapshot is None:
        return _unpublished(["INVALID_STORED_SNAPSHOT"], stale=True, files_revision=files_revision,
                            analysis_revision=guard)
    if snapshot["guard_fingerprint"] != guard:
        return _unpublished(["INPUTS_CHANGED"], stale=True, files_revision=files_revision, analysis_revision=guard)
    try:
        current = _current_from_snapshot(snapshot, inputs)
    except (ValueError, TypeError, KeyError):
        return _unpublished(["INVALID_STORED_SNAPSHOT"], stale=True, files_revision=files_revision,
                            analysis_revision=guard)
    if _guard_now(session_id) != guard:
        return _unpublished(["INPUTS_CHANGED"], stale=True, files_revision=files_revision, analysis_revision=guard)
    return current


def _plan(session_id: str) -> _Plan | InstabilityStorageResponse:
    try:
        inputs = instability_db.read_analysis_inputs(session_id)
    except instability_db.InstabilityInputInvalid:
        return _read_state(session_id)
    if inputs is None:
        raise _session_not_found()
    if inputs["process_status"] in _BUSY_STATUSES:
        raise InstabilityServiceError("PROCESS_BUSY", 409, "el análisis está en curso; espere a que termine")
    if _gate(inputs) is not None or _stored_file_reason(inputs["files"]) is not None:
        return _read_state(session_id)
    return _build_plan(inputs)


def _build_plan(inputs: dict) -> _Plan:
    rows = [dict(row) for row in inputs["results"]]
    row_keys = [_row_key(row) for row in rows]
    sections = _section_payloads(inputs["sections"], rows)
    adapted = instability_adapter.attach_bench_geometry(rows, inputs["design_extractions"], inputs["topo_extractions"])
    comparisons = [
        {**row, "bench_design": _geometry(row["bench_design"]), "bench_real": _geometry(row["bench_real"])}
        for row in adapted
    ]
    payload = {
        "files": [entry["result"] for entry in inputs["files"]],
        "sections": sections,
        "comparisons": comparisons,
    }
    polygon_ids = frozenset(
        polygon["instability_id"] for entry in inputs["files"] for polygon in entry["result"]["file"]["polygons"]
    )
    return _Plan(
        inputs["guard_fingerprint"], inputs["files_revision"], rows, row_keys, payload,
        key_counts=Counter(row_keys),
        section_names=frozenset(section["name"] for section in sections),
        polygon_ids=polygon_ids,
    )


def _publish(session_id: str, plan: _Plan, envelope: Any) -> InstabilityStorageResponse:
    try:
        core = _parse_core(envelope, plan)
        if core.status != "AVAILABLE":
            return _unpublished(["NO_POLYGONS"], stale=False, files_revision=plan.files_revision,
                                analysis_revision=plan.guard)
        payload = {
            "summary": core.summary,
            "bench_flags": core.flags,
            "crossings": core.crossings,
            "row_bindings": core.bindings,
            "unsampled_instability_ids": core.unsampled,
            "warnings": core.warnings,
            "versions": _versions(),
        }
        _response(
            storage_state="CURRENT", reasons=[], files_revision=plan.files_revision, analysis_revision=plan.guard,
            fingerprint=core.fingerprint, summary=core.summary, bench_flags=core.flags, crossings=core.crossings,
            row_bindings=core.bindings, unsampled=core.unsampled, warnings=core.warnings,
        )
    except ValidationError as exc:
        raise _result_invalid() from exc
    try:
        instability_db.save_snapshot(
            session_id, expected_guard=plan.guard, crossing_fingerprint=core.fingerprint, payload=payload,
        )
    except instability_db.InstabilityRevisionConflict as exc:
        raise InstabilityServiceError("INPUTS_CHANGED", 409, "los insumos cambiaron durante el cálculo") from exc
    except sqlite3.OperationalError as exc:
        if _is_sqlite_busy(exc):
            raise InstabilityServiceError(
                "INSTABILITY_BUSY", 503, "la base de datos está ocupada; reintente en unos segundos"
            ) from exc
        raise
    except sqlite3.IntegrityError as exc:
        raise _session_not_found() from exc
    return _read_state(session_id)


def _parse_core(envelope: Any, plan: _Plan) -> _Core:
    if not isinstance(envelope, dict) or set(envelope) != {"result", "summary"}:
        raise _result_invalid()
    core = envelope["result"]
    if not isinstance(core, dict) or set(core) != _CORE_KEYS:
        raise _result_invalid()
    summary = InstabilitySummary.model_validate(envelope["summary"]).model_dump()
    if summary["status"] != core["status"]:
        raise _result_invalid()
    if core["status"] == "NOT_AVAILABLE":
        if core["crossings"] or core["bench_flags"] or core["unsampled_instability_ids"] or core["warnings"]:
            raise _result_invalid()
        return _Core("NOT_AVAILABLE", core["fingerprint"], summary, [], [], [], [], [])
    if core["status"] != "AVAILABLE":
        raise _result_invalid()
    crossings = [InstabilityCrossing.model_validate(item).model_dump() for item in _items(core["crossings"])]
    _check_crossing_sources(crossings, plan)
    flags = _flags(core["bench_flags"], plan, crossings)
    bindings = _bindings(plan, flags)
    return _Core("AVAILABLE", core["fingerprint"], summary, crossings, flags, bindings,
                 core["unsampled_instability_ids"], core["warnings"])


def _flags(raw_flags: Any, plan: _Plan, crossings: list) -> list:
    known = {(crossing["section"], crossing["instability_id"]) for crossing in crossings}
    flags = []
    seen: set = set()
    for raw in _items(raw_flags):
        if not isinstance(raw, dict) or set(raw) != _FLAG_KEYS:
            raise _result_invalid()
        index = raw["row_index"]
        if not _is_int(index) or not 0 <= index < len(plan.rows) or index in seen:
            raise _result_invalid()
        seen.add(index)
        key = plan.row_keys[index]
        if plan.key_counts[key] > 1:
            raise _result_invalid()
        _check_flag_source(index, plan.rows[index], raw)
        flag = InstabilityBenchFlag.model_validate({**raw, "row_key": key}).model_dump()
        if any((flag["section"], instability_id) not in known for instability_id in flag["instability_ids"]):
            raise _result_invalid()
        flags.append(flag)
    return flags


def _check_flag_source(index: int, source: dict, raw: dict) -> None:
    if not (isinstance(source.get("section"), str) and isinstance(source.get("type"), str)
            and _is_int(source.get("bench_num")) and isinstance(source.get("level"), str)):
        raise _input_invalid(f"fila {index}: sección, tipo, banco o cota no textuales o numéricos válidos")
    expected = (source["section"], source["bench_num"], source["type"], source["level"])
    if (raw["section"], raw["bench_num"], raw["row_type"], raw["level"]) != expected:
        raise _result_invalid()


def _bindings(plan: _Plan, flags: list) -> list:
    flagged = {flag["row_index"] for flag in flags}
    bindings = []
    for index, row in enumerate(plan.rows):
        key = plan.row_keys[index]
        if plan.key_counts[key] > 1:
            state = "AMBIGUOUS"
        elif index in flagged:
            state = "EVALUATED"
        else:
            state = "UNEVALUABLE"
        identity = {name: row.get(name) for name in _KEY_FIELDS}
        bindings.append(InstabilityRowBinding.model_validate({
            "row_index": index, "row_key": key, "identity": identity, "evaluation_state": state,
        }).model_dump())
    return bindings


def _gate(inputs: dict) -> tuple[str, bool] | None:
    if not inputs["files"]:
        return "NO_FILES", False
    if not inputs["results"]:
        return "NO_RESULTS", False
    if inputs["process_status"] in _BUSY_STATUSES:
        return "PROCESS_BUSY", True
    if inputs["process_status"] != "complete":
        return "ANALYSIS_NOT_COMPLETE", True
    return None


def _stored_file_reason(files: list) -> str | None:
    for entry in files:
        envelope = entry["result"]
        if (envelope.get("schema_version") != FILE_SCHEMA_VERSION
                or envelope.get("importer_version") != instability_import.IMPORTER_VERSION):
            return "REIMPORT_REQUIRED"
        try:
            decode_instability_file(envelope)
        except (ValueError, TypeError):
            return "INVALID_STORED_INPUT"
    return None


def _stored_snapshot(session_id: str) -> tuple[bool, dict | None]:
    try:
        snapshot = instability_db.load_snapshot(session_id)
    except ValueError:
        return True, None
    return snapshot is not None, snapshot


def _guard_now(session_id: str) -> str | None:
    try:
        inputs = instability_db.read_analysis_inputs(session_id)
    except instability_db.InstabilityInputInvalid:
        return None
    return None if inputs is None else inputs["guard_fingerprint"]


def _current_from_snapshot(snapshot: dict, inputs: dict) -> InstabilityStorageResponse:
    payload = snapshot["payload"]
    if not isinstance(payload, dict) or set(payload) != _PAYLOAD_KEYS:
        raise ValueError("stored snapshot payload has an unexpected shape")
    if payload["versions"] != _versions():
        raise ValueError("stored snapshot was published by other versions")
    return _response(
        storage_state="CURRENT", reasons=[], files_revision=inputs["files_revision"],
        analysis_revision=snapshot["guard_fingerprint"], fingerprint=snapshot["crossing_fingerprint"],
        summary=payload["summary"], bench_flags=payload["bench_flags"], crossings=payload["crossings"],
        row_bindings=payload["row_bindings"], unsampled=payload["unsampled_instability_ids"],
        warnings=payload["warnings"],
    )


def _section_payloads(sections: list, rows: list) -> list:
    names = []
    for row in rows:
        name = row.get("section")
        if not isinstance(name, str):
            raise _input_invalid("una fila de resultados no tiene sección textual")
        names.append(name)
    by_name: dict = {}
    for item in sections:
        if isinstance(item, dict) and isinstance(item.get("name"), str):
            by_name.setdefault(item["name"], []).append(item)
    payloads = []
    for name in dict.fromkeys(names):
        matches = by_name.get(name, [])
        if len(matches) != 1:
            raise _input_invalid(f"la sección {name!r} debe existir exactamente una vez")
        payloads.append(_section_payload(name, matches[0]))
    return payloads


def _section_payload(name: str, item: dict) -> dict:
    origin = item.get("origin")
    if not isinstance(origin, list) or len(origin) < 2 or not all(_is_real(value) for value in origin):
        raise _input_invalid(f"la sección {name!r} tiene un origen no válido")
    if not _is_real(item.get("azimuth")) or not _is_real(item.get("length")):
        raise _input_invalid(f"la sección {name!r} tiene azimut o longitud no válidos")
    length_up, length_down = item.get("length_up"), item.get("length_down")
    if not all(value is None or _is_real(value) for value in (length_up, length_down)):
        raise _input_invalid(f"la sección {name!r} tiene extensiones no válidas")
    sector, file_name = item.get("sector", ""), item.get("file_name", "")
    if not isinstance(sector, str) or not isinstance(file_name, str):
        raise _input_invalid(f"la sección {name!r} tiene sector o archivo no textuales")
    return {
        "name": name,
        "origin": list(origin),
        "azimuth": item["azimuth"],
        "length": item["length"],
        "sector": sector,
        "file_name": file_name,
        "length_up": length_up,
        "length_down": length_down,
    }


def _row_key(row: dict) -> str:
    try:
        return instability_adapter.comparison_row_key(row)
    except (TypeError, ValueError):
        raise _input_invalid("la identidad de una fila de comparación no es válida") from None


def _geometry(bench: Any) -> dict | None:
    return None if bench is None else dataclasses.asdict(bench)


def _response(
    *,
    storage_state: str,
    reasons: list,
    files_revision: str,
    analysis_revision: str | None,
    fingerprint: str | None = None,
    summary: dict | None = None,
    bench_flags: list | None = None,
    crossings: list | None = None,
    row_bindings: list | None = None,
    unsampled: list | tuple = (),
    warnings: list | tuple = (),
) -> InstabilityStorageResponse:
    return InstabilityStorageResponse.model_validate({
        "storage_state": storage_state,
        "reasons": list(reasons),
        "files_revision": files_revision,
        "analysis_revision": analysis_revision,
        "fingerprint": fingerprint,
        "summary": summary,
        "bench_flags": bench_flags,
        "crossings": crossings,
        "row_bindings": row_bindings,
        "unsampled_instability_ids": list(unsampled),
        "warnings": list(warnings),
        "versions": _versions(),
    })


def _unpublished(reasons: list, *, stale: bool, files_revision: str, analysis_revision: str | None):
    return _response(
        storage_state="STALE" if stale else "NOT_AVAILABLE",
        reasons=reasons,
        files_revision=files_revision,
        analysis_revision=analysis_revision,
    )


def _not_found_state() -> InstabilityStorageResponse:
    return _unpublished(["SESSION_NOT_FOUND"], stale=False, files_revision=_EMPTY_FILES_REVISION,
                        analysis_revision=None)


def _versions() -> dict:
    return {
        "importer": instability_import.IMPORTER_VERSION,
        "crossing": instability_crossing.CROSSING_VERSION,
        "storage": instability_db.STORAGE_VERSION,
    }


def _worker_failure(exc: worker.InstabilityWorkerError) -> InstabilityServiceError:
    if exc.code in _WORKER_SIZE_CODES:
        return InstabilityServiceError(exc.code, 413, "el cálculo excede el tamaño máximo permitido")
    if (exc.code == "INSTABILITY_JOB_INVALID" or exc.code.startswith("DXF_")
            or exc.code in _DOMAIN_WORKER_CODES):
        return _input_invalid("los insumos no pueden procesarse en el cálculo de inestabilidades")
    return InstabilityServiceError(exc.code, 500, "el cálculo de inestabilidades falló")


def _check_crossing_sources(crossings: list, plan: _Plan) -> None:
    for crossing in crossings:
        if crossing["section"] not in plan.section_names or crossing["instability_id"] not in plan.polygon_ids:
            raise _result_invalid()


def _is_sqlite_busy(exc: sqlite3.OperationalError) -> bool:
    code = getattr(exc, "sqlite_errorcode", None)
    return isinstance(code, int) and (code & 255) in _SQLITE_BUSY_CODES


def _result_invalid() -> InstabilityServiceError:
    return InstabilityServiceError("INSTABILITY_RESULT_INVALID", 500, "el resultado del cálculo no es válido")


def _input_invalid(detail: str) -> InstabilityServiceError:
    return InstabilityServiceError("INSTABILITY_INPUT_INVALID", 422, detail)


def _session_not_found() -> InstabilityServiceError:
    return InstabilityServiceError("SESSION_NOT_FOUND", 404, "sesión no encontrada")


def _valid_session_id(session_id: Any) -> bool:
    return isinstance(session_id, str) and bool(session_id)


def _items(value: Any) -> list:
    if not isinstance(value, list):
        raise _result_invalid()
    return value


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_real(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    return not isinstance(value, float) or math.isfinite(value)
