"""Cancelable spawn worker for instability DXF import and crossing jobs."""

from __future__ import annotations

import asyncio
import contextlib
import json
import math
import multiprocessing
import shutil
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass
from pathlib import Path

from api import instability_worker_child

MIB = 1024 * 1024
MAX_PAYLOAD_BYTES = 128 * MIB
MAX_RESULT_BYTES = 64 * MIB
OPERATIONS = ("import", "crossing")
_CTX = multiprocessing.get_context("spawn")
_CHILD_TARGET = instability_worker_child.run_job
_POLL_S = 0.05
_KILL_JOIN_S = 3.0
_IMPORT_ITEM_KEYS = frozenset({"path", "source_name", "units", "bench_level", "file_id"})
_SECTION_KEYS = frozenset({"name", "origin", "azimuth", "length", "sector", "file_name", "length_up", "length_down"})
_GEOMETRY_KEYS = frozenset({"crest_distance", "toe_distance", "crest_elevation", "toe_elevation"})
_CROSSING_KEYS = frozenset({"files", "sections", "comparisons"})


class InstabilityBusy(ValueError):
    def __init__(self, code: str = "INSTABILITY_BUSY"):
        super().__init__(code)
        self.code = code


class InstabilityTimeout(TimeoutError):
    def __init__(self, code: str = "INSTABILITY_TIMEOUT"):
        super().__init__(code)
        self.code = code


class InstabilityWorkerError(ValueError):
    def __init__(self, code: str, detail: str = ""):
        super().__init__(f"{code}: {detail}" if detail else code)
        self.code = code


@dataclass(frozen=True)
class InstabilityJob:
    operation: str
    payload: dict


class _Cancelled(Exception):
    pass


def _invalid(detail: str) -> InstabilityWorkerError:
    return InstabilityWorkerError("INSTABILITY_JOB_INVALID", detail)


def _finite(value) -> bool:
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        return True
    return isinstance(value, float) and math.isfinite(value)


def _optional_finite(value) -> bool:
    return value is None or _finite(value)


def _text(value) -> bool:
    return isinstance(value, str) and value != ""


def _canonical_uuid(value) -> bool:
    if not isinstance(value, str):
        return False
    try:
        return str(uuid.UUID(value)) == value
    except ValueError:
        return False


def _keys(value, expected: frozenset, where: str) -> None:
    if not isinstance(value, dict) or set(value) != expected:
        raise _invalid(f"{where} has an unexpected shape")


def _list(value, where: str) -> list:
    if not isinstance(value, list):
        raise _invalid(f"{where} must be a list")
    return value


def _validate_import(payload: dict) -> None:
    _keys(payload, frozenset({"files"}), "payload")
    files = _list(payload["files"], "payload.files")
    if not files:
        raise _invalid("payload.files must not be empty")
    for item in files:
        _keys(item, _IMPORT_ITEM_KEYS, "payload.files[]")
        if not _text(item["path"]) or not _text(item["source_name"]):
            raise _invalid("payload.files[] path and source_name must be text")
        units = item["units"]
        if units is not None and (isinstance(units, bool) or not isinstance(units, int) or not 1 <= units <= 24):
            raise _invalid("payload.files[].units must be null or an integer from 1 to 24")
        if not _optional_finite(item["bench_level"]):
            raise _invalid("payload.files[].bench_level must be null or finite")
        if not _canonical_uuid(item["file_id"]):
            raise _invalid("payload.files[].file_id must be a canonical UUID")


def _validate_geometry(value, where: str) -> None:
    if value is None:
        return
    _keys(value, _GEOMETRY_KEYS, where)
    if not all(_finite(value[key]) for key in _GEOMETRY_KEYS):
        raise _invalid(f"{where} values must be finite")


def _validate_crossing(payload: dict) -> None:
    _keys(payload, _CROSSING_KEYS, "payload")
    for envelope in _list(payload["files"], "payload.files"):
        if not isinstance(envelope, dict):
            raise _invalid("payload.files[] must be objects")
    for item in _list(payload["sections"], "payload.sections"):
        _keys(item, _SECTION_KEYS, "payload.sections[]")
        if not all(isinstance(item[key], str) for key in ("name", "sector", "file_name")):
            raise _invalid("payload.sections[] text fields must be strings")
        origin = item["origin"]
        if not isinstance(origin, list) or len(origin) < 2 or not all(_finite(v) for v in origin):
            raise _invalid("payload.sections[].origin must hold at least two finite numbers")
        if not _finite(item["azimuth"]) or not _finite(item["length"]):
            raise _invalid("payload.sections[] azimuth and length must be finite")
        if not _optional_finite(item["length_up"]) or not _optional_finite(item["length_down"]):
            raise _invalid("payload.sections[] length_up and length_down must be null or finite")
    for row in _list(payload["comparisons"], "payload.comparisons"):
        if not isinstance(row, dict) or not all(isinstance(key, str) for key in row):
            raise _invalid("payload.comparisons[] must be objects")
        if "bench_design" not in row or "bench_real" not in row:
            raise _invalid("payload.comparisons[] must carry bench_design and bench_real")
        _validate_geometry(row["bench_design"], "payload.comparisons[].bench_design")
        _validate_geometry(row["bench_real"], "payload.comparisons[].bench_real")


_VALIDATORS = {"import": _validate_import, "crossing": _validate_crossing}


def _encode_job(job: object) -> bytes:
    if not isinstance(job, InstabilityJob):
        raise _invalid("job must be an InstabilityJob")
    if job.operation not in OPERATIONS:
        raise _invalid("unknown operation")
    if not isinstance(job.payload, dict):
        raise _invalid("payload must be an object")
    _VALIDATORS[job.operation](job.payload)
    try:
        encoded = json.dumps(
            {"operation": job.operation, "payload": job.payload}, allow_nan=False, separators=(",", ":"),
        ).encode("utf-8")
    except (TypeError, ValueError):
        raise _invalid("payload is not strict JSON") from None
    if len(encoded) > MAX_PAYLOAD_BYTES:
        raise InstabilityWorkerError("INSTABILITY_PAYLOAD_TOO_LARGE")
    return encoded


def _check_limits(timeout_s: float, budget_wait_s: float) -> None:
    if not _finite(timeout_s) or timeout_s <= 0:
        raise _invalid("timeout_s must be a positive finite number")
    if not _finite(budget_wait_s) or budget_wait_s < 0:
        raise _invalid("budget_wait_s must be a non-negative finite number")


def _spawn(target, args):
    return _CTX.Process(target=target, args=args, daemon=True)


def _acquire_budget(slots, budget_wait_s: float, cancel: threading.Event) -> None:
    end = time.monotonic() + budget_wait_s
    while True:
        if cancel.is_set():
            raise _Cancelled()
        remaining = end - time.monotonic()
        if slots.acquire(timeout=min(_POLL_S, max(remaining, 0.0))):
            return
        if remaining <= 0:
            raise InstabilityBusy()


def _supervise(proc, deadline: float, cancel: threading.Event) -> str:
    while proc.is_alive():
        if cancel.is_set():
            return "cancelled"
        if time.monotonic() >= deadline:
            return "timeout"
        proc.join(_POLL_S)
    return "exited"


def _stop(proc) -> None:
    if proc.is_alive():
        proc.terminate()
        proc.join(_KILL_JOIN_S)
    if proc.is_alive():
        proc.kill()
        proc.join(_KILL_JOIN_S)
    if not proc.is_alive():
        proc.close()


def _reject_constant(name: str):
    raise ValueError(name)


def _unwrap(envelope: object) -> dict:
    if not isinstance(envelope, dict):
        raise InstabilityWorkerError("INSTABILITY_RESULT_INVALID")
    if set(envelope) == {"ok", "result"} and envelope["ok"] is True and isinstance(envelope["result"], dict):
        return envelope["result"]
    if set(envelope) == {"ok", "error"} and envelope["ok"] is False and isinstance(envelope["error"], dict):
        code = envelope["error"].get("code")
        if isinstance(code, str):
            raise InstabilityWorkerError(code)
    raise InstabilityWorkerError("INSTABILITY_RESULT_INVALID")


def _read_result(path: Path) -> dict:
    try:
        size = path.stat().st_size
    except FileNotFoundError:
        raise InstabilityWorkerError("INSTABILITY_RESULT_MISSING") from None
    if size > MAX_RESULT_BYTES:
        raise InstabilityWorkerError("INSTABILITY_RESULT_TOO_LARGE")
    with open(path, "rb") as handle:
        raw = handle.read(MAX_RESULT_BYTES + 1)
    if len(raw) > MAX_RESULT_BYTES:
        raise InstabilityWorkerError("INSTABILITY_RESULT_TOO_LARGE")
    try:
        envelope = json.loads(raw.decode("utf-8"), parse_constant=_reject_constant)
    except (ValueError, RecursionError):
        raise InstabilityWorkerError("INSTABILITY_RESULT_INVALID") from None
    return _unwrap(envelope)


def _run_child(encoded: bytes, timeout_s: float, cancel: threading.Event) -> dict:
    workdir = Path(tempfile.mkdtemp(prefix="instability-job-"))
    proc = None
    watch_r = watch_w = None
    try:
        job_path = workdir / "job.json"
        result_path = workdir / "result.json"
        job_path.write_bytes(encoded)
        watch_r, watch_w = _CTX.Pipe(duplex=False)
        proc = _spawn(_CHILD_TARGET, (str(job_path), str(result_path), watch_r))
        deadline = time.monotonic() + timeout_s
        try:
            proc.start()
        except OSError:
            raise InstabilityWorkerError("INSTABILITY_SPAWN_FAILED") from None
        watch_r.close()
        watch_r = None
        outcome = _supervise(proc, deadline, cancel)
        if outcome == "cancelled":
            raise _Cancelled()
        if outcome == "timeout":
            raise InstabilityTimeout()
        if proc.exitcode != 0:
            raise InstabilityWorkerError("INSTABILITY_WORKER_EXITED", f"exit code {proc.exitcode}")
        return _read_result(result_path)
    finally:
        if proc is not None:
            _stop(proc)
        if watch_r is not None:
            watch_r.close()
        if watch_w is not None:
            watch_w.close()
        shutil.rmtree(workdir, ignore_errors=True)


def _run_admitted(job: object, timeout_s: float, budget_wait_s: float, cancel: threading.Event) -> dict:
    encoded = _encode_job(job)
    from api import dxf_uploads

    slots = dxf_uploads._parse_slots
    _acquire_budget(slots, budget_wait_s, cancel)
    try:
        return _run_child(encoded, timeout_s, cancel)
    finally:
        slots.release()


def _run_blocking(job: object, timeout_s: float, budget_wait_s: float, cancel: threading.Event) -> dict | None:
    try:
        return _run_admitted(job, timeout_s, budget_wait_s, cancel)
    except Exception:
        if cancel.is_set():
            return None
        raise


async def _settle(future: asyncio.Future) -> None:
    while not future.done():
        with contextlib.suppress(asyncio.CancelledError):
            await asyncio.wait((future,))
    if not future.cancelled():
        future.exception()


async def run_instability_job(job: InstabilityJob, *, timeout_s: float = 30.0, budget_wait_s: float = 5.0) -> dict:
    _check_limits(timeout_s, budget_wait_s)
    cancel = threading.Event()
    future = asyncio.ensure_future(asyncio.to_thread(_run_blocking, job, timeout_s, budget_wait_s, cancel))
    try:
        outcome = await asyncio.shield(future)
    except asyncio.CancelledError:
        cancel.set()
        await _settle(future)
        raise
    if outcome is None:
        raise asyncio.CancelledError()
    return outcome
