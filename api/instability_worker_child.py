"""Stdlib-only child entry for instability jobs; core and codecs load inside each operation."""

from __future__ import annotations

import dataclasses
import json
import os
import re
import threading
from types import SimpleNamespace

JOB_INVALID = "INSTABILITY_JOB_INVALID"
JOB_FAILED = "INSTABILITY_JOB_FAILED"
RESULT_INVALID = "INSTABILITY_RESULT_INVALID"
_CODE = re.compile(r"(DXF_[A-Z_]+|INSTABILITY_[A-Z_]+):")
_GEOMETRY_KEYS = ("crest_distance", "toe_distance", "crest_elevation", "toe_elevation")


class _JobError(ValueError):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def _reject_constant(name: str):
    raise ValueError(name)


def _start_watchdog(conn) -> None:
    def watch() -> None:
        try:
            conn.recv()
        except (EOFError, OSError):
            pass
        os._exit(3)

    threading.Thread(target=watch, name="instability-watchdog", daemon=True).start()


def _error(code: str, type_name: str) -> dict:
    return {"ok": False, "error": {"code": code, "type": type_name}}


def _code_of(exc: BaseException) -> str:
    if isinstance(exc, _JobError):
        return exc.code
    match = _CODE.match(str(exc))
    return match.group(1) if match else JOB_FAILED


def _load_job(job_path: str) -> object:
    try:
        with open(job_path, "r", encoding="utf-8") as handle:
            return json.load(handle, parse_constant=_reject_constant)
    except (OSError, ValueError):
        raise _JobError(JOB_INVALID) from None


def _run(dispatch, job_path: str) -> dict:
    try:
        return {"ok": True, "result": dispatch(_load_job(job_path))}
    except Exception as exc:
        return _error(_code_of(exc), type(exc).__name__)


def _write(result_path: str, envelope: dict) -> None:
    try:
        text = json.dumps(envelope, allow_nan=False)
    except (TypeError, ValueError):
        text = json.dumps(_error(RESULT_INVALID, "ValueError"))
    tmp = f"{result_path}.tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        handle.write(text)
    os.replace(tmp, result_path)


def _import_files(payload: dict) -> dict:
    from api.instability_codec import build_file_overlay, encode_instability_file
    from core.instability_import import import_instability_dxf

    files = []
    for item in payload["files"]:
        corefile = import_instability_dxf(
            item["path"], source_name=item["source_name"], bench_level=item["bench_level"], units=item["units"],
        )
        files.append({
            "file_id": item["file_id"],
            "encoded": encode_instability_file(corefile),
            "overlay": build_file_overlay(corefile, item["file_id"]),
        })
    return {"files": files}


def _section(item: dict):
    import numpy as np

    from core.section_cutter import SectionLine

    return SectionLine(
        name=item["name"],
        origin=np.asarray(item["origin"], dtype=np.float64),
        azimuth=item["azimuth"],
        length=item["length"],
        sector=item["sector"],
        file_name=item["file_name"],
        length_up=item["length_up"],
        length_down=item["length_down"],
    )


def _comparison(row: dict) -> dict:
    comparison = dict(row)
    for key in ("bench_design", "bench_real"):
        geometry = row[key]
        comparison[key] = None if geometry is None else SimpleNamespace(
            **{name: geometry[name] for name in _GEOMETRY_KEYS}
        )
    return comparison


def _crossing(payload: dict) -> dict:
    from api.instability_codec import decode_instability_file
    from core.instability_crossing import build_instability_crossing, summarize_instability_crossing

    files = [decode_instability_file(envelope) for envelope in payload["files"]]
    sections = [_section(item) for item in payload["sections"]]
    comparisons = [_comparison(row) for row in payload["comparisons"]]
    result = build_instability_crossing(sections, comparisons, files)
    summary = summarize_instability_crossing(result, comparisons, files)
    return {"result": dataclasses.asdict(result), "summary": summary}


def _dispatch(job: object) -> dict:
    if not isinstance(job, dict) or set(job) != {"operation", "payload"}:
        raise _JobError(JOB_INVALID)
    if job["operation"] == "import":
        return _import_files(job["payload"])
    if job["operation"] == "crossing":
        return _crossing(job["payload"])
    raise _JobError(JOB_INVALID)


def serve_job(dispatch, job_path: str, result_path: str, watch_conn=None) -> None:
    if watch_conn is not None:
        _start_watchdog(watch_conn)
    _write(result_path, _run(dispatch, job_path))


def run_job(job_path: str, result_path: str, watch_conn=None) -> None:
    serve_job(_dispatch, job_path, result_path, watch_conn)
