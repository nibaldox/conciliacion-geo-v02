"""B4b: spawn-based cancelable worker for instability import and crossing jobs."""

from __future__ import annotations

import asyncio
import dataclasses
import json
import logging
import math
import multiprocessing
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from api import instability_worker as worker
from api import instability_worker_child as child
from api.instability_worker import (
    InstabilityBusy,
    InstabilityJob,
    InstabilityTimeout,
    InstabilityWorkerError,
    run_instability_job,
)
from tests.support import instability_dxf as synthetic

ROOT = Path(__file__).resolve().parents[2]
DXF_F12 = synthetic.synthetic_f12_path()
DXF_F9 = synthetic.synthetic_f9_path()
F12_ID = "6f1c0d4e-2b7a-4c1e-9a55-3d2e8f0b7c11"
F9_ID = "0b6f8f0e-7d3a-4f6e-8c21-5a9d4e3b2c10"
PIDFILE_ENV = "INSTABILITY_TEST_PIDFILE"
GATE_ENV = "INSTABILITY_TEST_GATE"
EMPTY_CROSSING = {"files": [], "sections": [], "comparisons": []}
GEOMETRY = {"crest_distance": -2.0, "toe_distance": 2.0, "crest_elevation": 3110.0, "toe_elevation": 3090.0}
DRIVER_CODE = (
    "import asyncio, sys; import tests.api.test_instability_worker as t; "
    "asyncio.run(t.driver_main(sys.argv[1], sys.argv[2], sys.argv[3] == '1'))"
)


def _publish_pid() -> None:
    target = os.environ.get(PIDFILE_ENV)
    if target is None:
        return
    tmp = target + ".tmp"
    Path(tmp).write_text(f"{os.getpid()} {os.getppid()}", encoding="utf-8")
    os.replace(tmp, target)


def _spin(_job: dict) -> dict:
    while True:
        pass


def spin_child(job_path, result_path, watch_conn=None):
    _publish_pid()
    child.serve_job(_spin, job_path, result_path, watch_conn)


def spin_without_watchdog(job_path, result_path, watch_conn=None):
    _publish_pid()
    while True:
        pass


def _repair_pathological(_job: dict) -> dict:
    import random

    import shapely
    from shapely.geometry import Polygon

    rng = random.Random(7)
    polygon = Polygon([(rng.uniform(0, 1000), rng.uniform(0, 1000)) for _ in range(600)])
    return {"valid": bool(shapely.is_valid(shapely.make_valid(polygon)))}


def geos_child(job_path, result_path, watch_conn=None):
    _publish_pid()
    child.serve_job(_repair_pathological, job_path, result_path, watch_conn)


def _wait_for_gate(_job: dict) -> dict:
    gate = os.environ[GATE_ENV]
    while not os.path.exists(gate):
        time.sleep(0.02)
    return {"done": True}


def gated_child(job_path, result_path, watch_conn=None):
    _publish_pid()
    child.serve_job(_wait_for_gate, job_path, result_path, watch_conn)


def crash_child(job_path, result_path, watch_conn=None):
    _publish_pid()
    os.kill(os.getpid(), signal.SIGKILL)


def silent_child(job_path, result_path, watch_conn=None):
    _publish_pid()


def oversized_child(job_path, result_path, watch_conn=None):
    Path(result_path).write_text(json.dumps({"ok": True, "result": {"blob": "x" * 4096}}), encoding="utf-8")


def malformed_child(job_path, result_path, watch_conn=None):
    Path(result_path).write_text("{not json", encoding="utf-8")


def nonfinite_literal_child(job_path, result_path, watch_conn=None):
    Path(result_path).write_text('{"ok": true, "result": {"value": NaN}}', encoding="utf-8")


def _raise_with_path(_job: dict) -> dict:
    raise ValueError("DXF_INVALID: /secret 'dir'/leak.dxf")


def leaking_error_child(job_path, result_path, watch_conn=None):
    child.serve_job(_raise_with_path, job_path, result_path, watch_conn)


def nonfinite_result_child(job_path, result_path, watch_conn=None):
    child.serve_job(lambda _job: {"value": math.nan}, job_path, result_path, watch_conn)


async def driver_main(pidfile: str, info_path: str, control: bool) -> None:
    worker._CHILD_TARGET = spin_without_watchdog if control else spin_child
    job = asyncio.ensure_future(
        run_instability_job(InstabilityJob("crossing", dict(EMPTY_CROSSING)), timeout_s=60)
    )
    while not os.path.exists(pidfile):
        await asyncio.sleep(0.02)
    child_pid = int(Path(pidfile).read_text(encoding="utf-8").split()[0])
    Path(info_path).write_text(json.dumps({"driver_pid": os.getpid(), "child_pid": child_pid}), encoding="utf-8")
    await job


def _alive(pid: int) -> bool:
    try:
        with open(f"/proc/{pid}/stat", encoding="utf-8") as handle:
            state = handle.read().rsplit(") ", 1)[1].split()[0]
    except (FileNotFoundError, ProcessLookupError):
        return False
    return state != "Z"


def _ppid(pid: int) -> int:
    with open(f"/proc/{pid}/stat", encoding="utf-8") as handle:
        return int(handle.read().rsplit(") ", 1)[1].split()[1])


def _wait_for(predicate, timeout_s: float = 10.0) -> None:
    deadline = time.monotonic() + timeout_s
    while not predicate():
        if time.monotonic() >= deadline:
            raise AssertionError("condition not reached")
        time.sleep(0.02)


async def _await_for(predicate, timeout_s: float = 10.0) -> None:
    deadline = time.monotonic() + timeout_s
    while not predicate():
        if time.monotonic() >= deadline:
            raise AssertionError("condition not reached")
        await asyncio.sleep(0.02)


def _wait_dead(pid: int, timeout_s: float) -> bool:
    deadline = time.monotonic() + timeout_s
    while _alive(pid):
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.05)
    return True


def _budget_free(slots) -> bool:
    taken = [slots.acquire(blocking=False) for _ in range(2)]
    for acquired in taken:
        if acquired:
            slots.release()
    return all(taken)


def _json(value):
    return json.loads(json.dumps(value, allow_nan=False))


def _assert_same(actual, expected) -> None:
    if isinstance(expected, dict):
        assert isinstance(actual, dict) and actual.keys() == expected.keys()
        for key in expected:
            _assert_same(actual[key], expected[key])
    elif isinstance(expected, list):
        assert isinstance(actual, list) and len(actual) == len(expected)
        for left, right in zip(actual, expected):
            _assert_same(left, right)
    elif isinstance(expected, float):
        assert actual == pytest.approx(expected, rel=1e-12, abs=1e-12)
    else:
        assert actual == expected


def _import_item(path: object = DXF_F12, file_id: str = F12_ID, **overrides):
    item = {
        "path": str(path) if isinstance(path, Path) else path,
        "source_name": Path(str(path)).name,
        "units": None,
        "bench_level": None,
        "file_id": file_id,
    }
    item.update(overrides)
    return item


def _without(mapping: dict, key: str) -> dict:
    return {name: value for name, value in mapping.items() if name != key}


def _valid_import_job(path=DXF_F12, file_id=F12_ID) -> InstabilityJob:
    return InstabilityJob("import", {"files": [_import_item(path, file_id)]})


def _section(**overrides):
    section = {
        "name": "S1",
        "origin": [7.0, 2.0],
        "azimuth": 90.0,
        "length": 30.0,
        "sector": "N",
        "file_name": "S1.csv",
        "length_up": None,
        "length_down": None,
    }
    section.update(overrides)
    return section


def _row(**overrides):
    row = {
        "section": "S1",
        "bench_num": 1,
        "bench_num_topo": None,
        "type": "MISSING",
        "level": 3095.0,
        "bench_design": None,
        "bench_real": None,
    }
    row.update(overrides)
    return row


def _crossing(**overrides):
    payload = {"files": [], "sections": [_section()], "comparisons": [_row(bench_design=dict(GEOMETRY))]}
    payload.update(overrides)
    return payload


def _run(job, **kwargs):
    return asyncio.run(run_instability_job(job, **kwargs))


INVALID_IMPORT = [
    pytest.param({"files": []}, id="empty-files"),
    pytest.param({"files": [_import_item()], "extra": True}, id="unknown-top-key"),
    pytest.param({"files": [_without(_import_item(), "units")]}, id="missing-units"),
    pytest.param({"files": [_import_item(extra=1)]}, id="unknown-item-key"),
    pytest.param({"files": [_import_item(file_id=F12_ID.upper())]}, id="uppercase-file-id"),
    pytest.param({"files": [_import_item(file_id="file-1")]}, id="non-uuid-file-id"),
    pytest.param({"files": [_import_item(file_id=F12_ID.replace("-", ""))]}, id="compact-file-id"),
    pytest.param({"files": [_import_item(units=0)]}, id="units-zero"),
    pytest.param({"files": [_import_item(units=25)]}, id="units-above-range"),
    pytest.param({"files": [_import_item(units=True)]}, id="units-bool"),
    pytest.param({"files": [_import_item(units=6.0)]}, id="units-float"),
    pytest.param({"files": [_import_item(bench_level=math.nan)]}, id="bench-nan"),
    pytest.param({"files": [_import_item(bench_level=math.inf)]}, id="bench-inf"),
    pytest.param({"files": [_import_item(bench_level=True)]}, id="bench-bool"),
    pytest.param({"files": [_import_item(path=None)]}, id="path-not-text"),
    pytest.param({"files": [_import_item(source_name="")]}, id="empty-source-name"),
    pytest.param({"files": [_import_item(path=object())]}, id="non-json-object"),
]

INVALID_CROSSING = [
    pytest.param({**EMPTY_CROSSING, "extra": 1}, id="unknown-top-key"),
    pytest.param(_crossing(files=["not-an-envelope"]), id="file-not-object"),
    pytest.param(_crossing(sections=[_without(_section(), "sector")]), id="section-missing-key"),
    pytest.param(_crossing(sections=[_section(origin=[2.0])]), id="origin-too-short"),
    pytest.param(_crossing(sections=[_section(origin=[2.0, math.nan])]), id="origin-nan"),
    pytest.param(_crossing(sections=[_section(length=math.inf)]), id="length-inf"),
    pytest.param(_crossing(sections=[_section(azimuth=True)]), id="azimuth-bool"),
    pytest.param(_crossing(sections=[_section(length_up="5")]), id="length-up-text"),
    pytest.param(_crossing(comparisons=[_row(bench_design={"crest_distance": -2.0})]), id="geometry-missing-field"),
    pytest.param(_crossing(comparisons=[_row(bench_design={**GEOMETRY, "extra": 1.0})]), id="geometry-extra-field"),
    pytest.param(_crossing(comparisons=[_row(bench_real={**GEOMETRY, "toe_distance": math.nan})]), id="geometry-nan"),
    pytest.param(_crossing(comparisons=[_row(bench_design=[1, 2, 3, 4])]), id="geometry-not-object"),
    pytest.param(
        _crossing(comparisons=[{"section": "S1", "bench_num": 1, "type": "MISSING", "level": 3095.0, "bench_design": None}]),
        id="row-missing-bench-real",
    ),
]


@pytest.fixture(autouse=True)
def scratch_root(monkeypatch, tmp_path):
    from api import dxf_uploads

    root = tmp_path / "scratch 'q' dir"
    root.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(root))
    monkeypatch.setattr(dxf_uploads, "_parse_slots", threading.BoundedSemaphore(2))
    return root


class _TrackedProcess:
    def __init__(self, proc, pids: list[int]):
        self._proc = proc
        self._pids = pids

    def start(self) -> None:
        self._proc.start()
        self._pids.append(self._proc.pid)

    def __getattr__(self, name: str):
        return getattr(self._proc, name)


@pytest.fixture()
def children(monkeypatch):
    original_spawn = worker._spawn
    pids: list[int] = []
    monkeypatch.setattr(worker, "_spawn", lambda target, args: _TrackedProcess(original_spawn(target, args), pids))
    return pids


@pytest.mark.parametrize("payload", INVALID_IMPORT)
def test_invalid_import_payload_is_rejected_before_spawn(payload, children):
    with pytest.raises(InstabilityWorkerError) as info:
        _run(InstabilityJob("import", payload))
    assert info.value.code == "INSTABILITY_JOB_INVALID"
    assert children == []


@pytest.mark.parametrize("payload", INVALID_CROSSING)
def test_invalid_crossing_payload_is_rejected_before_spawn(payload, children):
    with pytest.raises(InstabilityWorkerError) as info:
        _run(InstabilityJob("crossing", payload))
    assert info.value.code == "INSTABILITY_JOB_INVALID"
    assert children == []


def test_unknown_operation_is_rejected_before_spawn(children):
    with pytest.raises(InstabilityWorkerError) as info:
        _run(InstabilityJob("sleep", {}))
    assert info.value.code == "INSTABILITY_JOB_INVALID"
    assert children == []


def test_non_job_object_is_rejected_before_spawn(children):
    with pytest.raises(InstabilityWorkerError) as info:
        _run({"operation": "import", "payload": {}})
    assert info.value.code == "INSTABILITY_JOB_INVALID"
    assert children == []


def test_non_strict_json_payload_is_rejected_before_spawn(children):
    payload = _crossing(comparisons=[_row(level={"unstable"})])
    with pytest.raises(InstabilityWorkerError) as info:
        _run(InstabilityJob("crossing", payload))
    assert info.value.code == "INSTABILITY_JOB_INVALID"
    assert children == []


def test_payload_over_limit_is_rejected_before_spawn(monkeypatch, children):
    monkeypatch.setattr(worker, "MAX_PAYLOAD_BYTES", 64)
    with pytest.raises(InstabilityWorkerError) as info:
        _run(_valid_import_job())
    assert info.value.code == "INSTABILITY_PAYLOAD_TOO_LARGE"
    assert children == []


@pytest.mark.parametrize("limits", [{"timeout_s": 0}, {"timeout_s": math.nan}, {"timeout_s": True}, {"budget_wait_s": -1}])
def test_invalid_limits_are_rejected_before_spawn(limits, children):
    with pytest.raises(InstabilityWorkerError) as info:
        _run(_valid_import_job(), **limits)
    assert info.value.code == "INSTABILITY_JOB_INVALID"
    assert children == []


def test_job_uses_the_shared_dxf_parse_budget(monkeypatch, children):
    from api import dxf_uploads

    held = threading.BoundedSemaphore(1)
    monkeypatch.setattr(dxf_uploads, "_parse_slots", held)
    held.acquire()
    with pytest.raises(InstabilityBusy):
        _run(_valid_import_job(), budget_wait_s=0.1)
    assert children == []
    held.release()


def test_child_writes_structured_error_for_unknown_operation(tmp_path):
    job_path = tmp_path / "job.json"
    result_path = tmp_path / "result.json"
    job_path.write_text(json.dumps({"operation": "sleep", "payload": {}}), encoding="utf-8")
    child.run_job(str(job_path), str(result_path))
    text = result_path.read_text(encoding="utf-8")
    envelope = json.loads(text)
    assert envelope["ok"] is False
    assert envelope["error"]["code"] == "INSTABILITY_JOB_INVALID"
    assert "Traceback" not in text
    assert str(job_path) not in text


def test_child_refuses_to_publish_non_finite_results(tmp_path):
    job_path = tmp_path / "job.json"
    result_path = tmp_path / "result.json"
    job_path.write_text("{}", encoding="utf-8")
    child.serve_job(lambda _job: {"value": math.nan}, str(job_path), str(result_path))
    envelope = json.loads(result_path.read_text(encoding="utf-8"))
    assert envelope == {"ok": False, "error": {"code": "INSTABILITY_RESULT_INVALID", "type": "ValueError"}}


def test_child_module_imports_only_stdlib_at_load():
    code = (
        "import sys, api.instability_worker_child as c; "
        "heavy = [m for m in ('core', 'numpy', 'shapely', 'ezdxf', 'trimesh', 'api.dxf_uploads', "
        "'api.instability_codec') if m in sys.modules]; print(heavy)"
    )
    output = subprocess.run([sys.executable, "-c", code], cwd=ROOT, capture_output=True, text=True, timeout=30)
    assert output.returncode == 0, output.stderr
    assert output.stdout.strip() == "[]"


def test_parent_module_import_does_not_load_dxf_uploads():
    code = (
        "import sys, api.instability_worker as w; "
        "print('api.dxf_uploads' in sys.modules, 'core' in sys.modules)"
    )
    output = subprocess.run([sys.executable, "-c", code], cwd=ROOT, capture_output=True, text=True, timeout=30)
    assert output.returncode == 0, output.stderr
    assert output.stdout.strip() == "False False"


@pytest.mark.parametrize("source", synthetic.SOURCES)
def test_real_import_job_round_trips_both_dxf_and_keeps_inputs(source, children, scratch_root, tmp_path):
    from api.instability_codec import build_file_overlay, encode_instability_file
    from core.instability_import import import_instability_dxf

    dxf_f12, dxf_f9 = synthetic.source_paths(source)
    copy_dir = tmp_path / "copied 'dxf' dir"
    copy_dir.mkdir()
    copy_f9 = copy_dir / dxf_f9.name
    shutil.copy2(dxf_f9, copy_f9)
    before = {path: path.read_bytes() for path in (dxf_f12, copy_f9)}
    payload = {"files": [_import_item(dxf_f12, F12_ID), _import_item(copy_f9, F9_ID)]}

    result = _run(InstabilityJob("import", payload), timeout_s=60)

    assert set(result) == {"files"}
    assert [item["file_id"] for item in result["files"]] == [F12_ID, F9_ID]
    for item, path in zip(result["files"], (dxf_f12, copy_f9)):
        assert set(item) == {"file_id", "encoded", "overlay"}
        expected_file = import_instability_dxf(str(path), source_name=path.name)
        _assert_same(item["encoded"], _json(encode_instability_file(expected_file)))
        _assert_same(item["overlay"], _json(build_file_overlay(expected_file, item["file_id"])))
    assert {path: path.read_bytes() for path in before} == before
    assert len(children) == 1
    assert children[0] != os.getpid()
    assert not _alive(children[0])
    assert list(scratch_root.iterdir()) == []


def _square_and_bowtie_file():
    from dataclasses import replace

    from core.instability_import import InstabilityFile, InstabilityPolygon, plan_geometry

    def polygon(index, vertices, level):
        zs = [v[2] for v in vertices]
        provisional = InstabilityPolygon(
            f"SYN_F12_B3095_M18#{index}", "SYN_F12_B3095_M18.dxf", "INES", index,
            tuple(vertices), min(zs), max(zs), 0.0, level,
        )
        return replace(provisional, plan_area_m2=float(plan_geometry(provisional).area))

    square = ((0.0, 0.0, 3095.0), (4.0, 0.0, 3100.0), (4.0, 4.0, 3110.0), (0.0, 4.0, 3105.0))
    bowtie = ((10.0, 0.0, 3100.0), (14.0, 4.0, 3115.0), (14.0, 0.0, 3100.0), (10.0, 4.0, 3115.0))
    return InstabilityFile(
        source_file="SYN_F12_B3095_M18.dxf", sha256="a" * 64, declared_units=6, phase="F12",
        declared_bench_level=3095.0, bench_level_source="filename", pattern_ids=("M18",),
        polygons=(polygon(1, square, 3095.0), polygon(2, bowtie, 3095.0)), skipped=(), warnings=(),
    )


def test_real_crossing_job_matches_in_process_core_on_strict_rows(children):
    import numpy as np

    from api.instability_codec import encode_instability_file, decode_instability_file
    from core.instability_crossing import build_instability_crossing, summarize_instability_crossing
    from core.section_cutter import SectionLine

    file = _square_and_bowtie_file()
    envelope = _json(encode_instability_file(file))
    rows = [
        _row(section="S1", bench_num=1, type="MATCH", bench_num_topo=1, bench_design=dict(GEOMETRY),
             bench_real=dict(GEOMETRY)),
        _row(section="S1", bench_num=2, type="MISSING", bench_num_topo=None, level=3080.0,
             bench_design={"crest_distance": 3.0, "toe_distance": 7.0, "crest_elevation": 3115.0,
                           "toe_elevation": 3100.0}),
        _row(section="S1", bench_num=3, type="MISSING", bench_num_topo=None, level=3060.0,
             bench_design={"crest_distance": 40.0, "toe_distance": 60.0, "crest_elevation": 3110.0,
                           "toe_elevation": 3090.0}),
        _row(section="S1", bench_num=4, type="MISSING", bench_num_topo=None, level=3050.0),
    ]
    payload = {"files": [envelope], "sections": [_section()], "comparisons": rows}

    actual = _run(InstabilityJob("crossing", payload), timeout_s=60)

    sections = [SectionLine(name="S1", origin=np.array([7.0, 2.0]), azimuth=90.0, length=30.0,
                            sector="N", file_name="S1.csv")]
    comparisons = [
        {**row, "bench_design": None if row["bench_design"] is None else SimpleNamespace(**row["bench_design"]),
         "bench_real": None if row["bench_real"] is None else SimpleNamespace(**row["bench_real"])}
        for row in rows
    ]
    decoded = [decode_instability_file(envelope)]
    result = build_instability_crossing(sections, comparisons, decoded)
    summary = summarize_instability_crossing(result, comparisons, decoded)
    expected = _json({"result": dataclasses.asdict(result), "summary": summary})

    _assert_same(actual, expected)
    assert actual["result"]["status"] == "AVAILABLE"
    assert len(actual["result"]["crossings"]) >= 2
    assert any(flag["affected"] for flag in actual["result"]["bench_flags"])
    assert len(children) == 1


def test_real_crossing_child_reports_bad_envelope_by_code_only(children):
    from api.instability_codec import encode_instability_file

    envelope = _json(encode_instability_file(_square_and_bowtie_file()))
    envelope["importer_version"] = "instability-dxf.v0"
    with pytest.raises(InstabilityWorkerError) as info:
        _run(InstabilityJob("crossing", {"files": [envelope], "sections": [], "comparisons": []}), timeout_s=60)
    assert info.value.code == "INSTABILITY_FILE_INVALID"
    assert str(info.value) == "INSTABILITY_FILE_INVALID"
    assert len(children) == 1


def test_real_import_of_missing_dxf_reports_code_without_path(children, tmp_path):
    missing = tmp_path / "no 'such' dir" / "INES_F12_B3095_M18.dxf"
    job = InstabilityJob("import", {"files": [_import_item(missing, F12_ID)]})
    with pytest.raises(InstabilityWorkerError) as info:
        _run(job, timeout_s=60)
    assert info.value.code == "DXF_INVALID"
    assert str(missing) not in str(info.value)
    assert "Traceback" not in str(info.value)
    assert len(children) == 1


def test_child_error_exposes_code_and_never_the_raw_message(monkeypatch, children):
    monkeypatch.setattr(worker, "_CHILD_TARGET", leaking_error_child)
    with pytest.raises(InstabilityWorkerError) as info:
        _run(_valid_import_job(), timeout_s=30)
    assert info.value.code == "DXF_INVALID"
    assert str(info.value) == "DXF_INVALID"
    assert "secret" not in str(info.value)
    assert len(children) == 1


def test_child_non_finite_result_is_refused_by_parent_with_code(monkeypatch, children):
    monkeypatch.setattr(worker, "_CHILD_TARGET", nonfinite_result_child)
    with pytest.raises(InstabilityWorkerError) as info:
        _run(_valid_import_job(), timeout_s=30)
    assert info.value.code == "INSTABILITY_RESULT_INVALID"


def test_nonfinite_literal_in_result_file_is_refused(monkeypatch, children):
    monkeypatch.setattr(worker, "_CHILD_TARGET", nonfinite_literal_child)
    with pytest.raises(InstabilityWorkerError) as info:
        _run(_valid_import_job(), timeout_s=30)
    assert info.value.code == "INSTABILITY_RESULT_INVALID"


def test_malformed_result_file_is_refused(monkeypatch, children):
    monkeypatch.setattr(worker, "_CHILD_TARGET", malformed_child)
    with pytest.raises(InstabilityWorkerError) as info:
        _run(_valid_import_job(), timeout_s=30)
    assert info.value.code == "INSTABILITY_RESULT_INVALID"


def test_oversized_result_file_is_refused_by_cap(monkeypatch, children):
    monkeypatch.setattr(worker, "MAX_RESULT_BYTES", 1024)
    monkeypatch.setattr(worker, "_CHILD_TARGET", oversized_child)
    with pytest.raises(InstabilityWorkerError) as info:
        _run(_valid_import_job(), timeout_s=30)
    assert info.value.code == "INSTABILITY_RESULT_TOO_LARGE"


def test_child_exit_without_result_is_refused(monkeypatch, children):
    monkeypatch.setattr(worker, "_CHILD_TARGET", silent_child)
    with pytest.raises(InstabilityWorkerError) as info:
        _run(_valid_import_job(), timeout_s=30)
    assert info.value.code == "INSTABILITY_RESULT_MISSING"


def test_sigkilled_child_is_reported_as_abrupt_exit(monkeypatch, children, scratch_root):
    monkeypatch.setattr(worker, "_CHILD_TARGET", crash_child)
    with pytest.raises(InstabilityWorkerError) as info:
        _run(_valid_import_job(), timeout_s=30)
    assert info.value.code == "INSTABILITY_WORKER_EXITED"
    assert not _alive(children[0])
    assert list(scratch_root.iterdir()) == []


def test_spawn_failure_is_reported_with_code_and_releases_budget(monkeypatch, scratch_root):
    from api import dxf_uploads

    class _UnstartableProcess:
        def start(self) -> None:
            raise OSError("cannot create child")

        def is_alive(self) -> bool:
            return False

        def close(self) -> None:
            return None

    monkeypatch.setattr(worker, "_spawn", lambda target, args: _UnstartableProcess())
    with pytest.raises(InstabilityWorkerError) as info:
        _run(_valid_import_job(), timeout_s=5)
    assert info.value.code == "INSTABILITY_SPAWN_FAILED"
    assert _budget_free(dxf_uploads._parse_slots)
    assert list(scratch_root.iterdir()) == []


def test_timeout_kills_cpu_loop_child_and_removes_workdir(monkeypatch, tmp_path, children, scratch_root):
    from api import dxf_uploads

    pidfile = tmp_path / "spin.pid"
    monkeypatch.setenv(PIDFILE_ENV, str(pidfile))
    monkeypatch.setattr(worker, "_CHILD_TARGET", spin_child)
    started = time.monotonic()
    with pytest.raises(InstabilityTimeout) as info:
        _run(_valid_import_job(), timeout_s=1.5)
    elapsed = time.monotonic() - started
    assert info.value.code == "INSTABILITY_TIMEOUT"
    assert 1.5 <= elapsed < 6.0
    child_pid, child_ppid = (int(part) for part in pidfile.read_text(encoding="utf-8").split())
    assert child_ppid == os.getpid()
    assert children == [child_pid]
    assert not _alive(child_pid)
    assert _budget_free(dxf_uploads._parse_slots)
    assert list(scratch_root.iterdir()) == []


def test_timeout_includes_child_startup(monkeypatch, children):
    monkeypatch.setattr(worker, "_CHILD_TARGET", spin_child)
    started = time.monotonic()
    with pytest.raises(InstabilityTimeout):
        _run(_valid_import_job(), timeout_s=0.05)
    assert time.monotonic() - started < 6.0
    assert all(not _alive(pid) for pid in children)


def test_timeout_kills_c_level_geos_child(monkeypatch, tmp_path, children):
    pidfile = tmp_path / "geos.pid"
    monkeypatch.setenv(PIDFILE_ENV, str(pidfile))
    monkeypatch.setattr(worker, "_CHILD_TARGET", geos_child)
    with pytest.raises(InstabilityTimeout):
        _run(_valid_import_job(), timeout_s=3.0)
    child_pid = int(pidfile.read_text(encoding="utf-8").split()[0])
    assert children == [child_pid]
    assert not _alive(child_pid)


def test_repeated_failed_jobs_leave_no_children_or_workdirs(monkeypatch, children, scratch_root):
    for _ in range(2):
        monkeypatch.setattr(worker, "_CHILD_TARGET", crash_child)
        with pytest.raises(InstabilityWorkerError):
            _run(_valid_import_job(), timeout_s=10)
        monkeypatch.setattr(worker, "_CHILD_TARGET", silent_child)
        with pytest.raises(InstabilityWorkerError):
            _run(_valid_import_job(), timeout_s=10)
    monkeypatch.setattr(worker, "_CHILD_TARGET", spin_child)
    with pytest.raises(InstabilityTimeout):
        _run(_valid_import_job(), timeout_s=1.0)
    assert len(children) == 5
    assert all(not _alive(pid) for pid in children)
    assert multiprocessing.active_children() == []
    assert list(scratch_root.iterdir()) == []


def test_third_job_waits_then_reports_busy_while_two_children_hold_budget(monkeypatch, tmp_path, children):
    gate = tmp_path / "gate"
    monkeypatch.setenv(GATE_ENV, str(gate))
    monkeypatch.setattr(worker, "_CHILD_TARGET", gated_child)

    async def scenario():
        holders = [
            asyncio.ensure_future(run_instability_job(_valid_import_job(), timeout_s=30, budget_wait_s=0))
            for _ in range(2)
        ]
        await _await_for(lambda: len(children) == 2)
        started = time.monotonic()
        with pytest.raises(InstabilityBusy):
            await run_instability_job(_valid_import_job(), timeout_s=30, budget_wait_s=0.3)
        waited = time.monotonic() - started
        gate.touch()
        results = await asyncio.gather(*holders)
        return waited, results

    waited, results = asyncio.run(scenario())
    assert 0.25 <= waited < 3.0
    assert results == [{"done": True}, {"done": True}]
    assert len(children) == 2


def test_event_loop_keeps_ticking_while_child_holds_the_job(monkeypatch, tmp_path, children):
    gate = tmp_path / "gate"
    monkeypatch.setenv(GATE_ENV, str(gate))
    monkeypatch.setattr(worker, "_CHILD_TARGET", gated_child)

    async def scenario():
        gaps: list[float] = []
        running = True

        async def ticker():
            last = time.perf_counter()
            while running:
                await asyncio.sleep(0.02)
                now = time.perf_counter()
                gaps.append(now - last)
                last = now

        tick = asyncio.ensure_future(ticker())
        job = asyncio.ensure_future(run_instability_job(_valid_import_job(), timeout_s=30))
        await asyncio.sleep(1.5)
        gate.touch()
        result = await job
        running = False
        await tick
        return result, gaps

    result, gaps = asyncio.run(scenario())
    assert result == {"done": True}
    assert len(gaps) >= 50
    assert max(gaps) < 0.2


def test_cancel_kills_running_child_and_releases_budget(monkeypatch, tmp_path, children, scratch_root):
    from api import dxf_uploads

    pidfile = tmp_path / "cancel.pid"
    monkeypatch.setenv(PIDFILE_ENV, str(pidfile))
    monkeypatch.setattr(worker, "_CHILD_TARGET", spin_child)

    async def scenario():
        task = asyncio.ensure_future(run_instability_job(_valid_import_job(), timeout_s=30))
        await _await_for(pidfile.exists)
        child_pid = int(pidfile.read_text(encoding="utf-8").split()[0])
        assert _alive(child_pid)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        return child_pid

    child_pid = asyncio.run(scenario())
    assert not _alive(child_pid)
    assert _budget_free(dxf_uploads._parse_slots)
    assert list(scratch_root.iterdir()) == []


def test_cancel_logs_no_shielded_future_exception(monkeypatch, tmp_path, children, caplog):
    pidfile = tmp_path / "quiet.pid"
    monkeypatch.setenv(PIDFILE_ENV, str(pidfile))
    monkeypatch.setattr(worker, "_CHILD_TARGET", spin_child)
    caplog.set_level(logging.ERROR)

    async def scenario():
        task = asyncio.ensure_future(run_instability_job(_valid_import_job(), timeout_s=30))
        await _await_for(pidfile.exists)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(scenario())
    assert [record.getMessage() for record in caplog.records if record.levelno >= logging.ERROR] == []


def test_cancel_while_waiting_for_budget_spawns_nothing(monkeypatch, children):
    from api import dxf_uploads

    held = threading.BoundedSemaphore(1)
    monkeypatch.setattr(dxf_uploads, "_parse_slots", held)
    held.acquire()

    async def scenario():
        task = asyncio.ensure_future(run_instability_job(_valid_import_job(), timeout_s=30, budget_wait_s=30))
        await asyncio.sleep(0.2)
        started = time.monotonic()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        return time.monotonic() - started

    cancel_s = asyncio.run(scenario())
    assert cancel_s < 2.0
    assert children == []
    assert not held.acquire(blocking=False)
    held.release()


def test_cancelled_job_frees_slot_for_a_waiting_job(monkeypatch, tmp_path, children):
    gate = tmp_path / "gate"
    monkeypatch.setenv(GATE_ENV, str(gate))
    monkeypatch.setattr(worker, "_CHILD_TARGET", gated_child)

    async def scenario():
        first = asyncio.ensure_future(run_instability_job(_valid_import_job(), timeout_s=30, budget_wait_s=0))
        second = asyncio.ensure_future(run_instability_job(_valid_import_job(), timeout_s=30, budget_wait_s=0))
        await _await_for(lambda: len(children) == 2)
        third = asyncio.ensure_future(run_instability_job(_valid_import_job(), timeout_s=30, budget_wait_s=20))
        await asyncio.sleep(0.3)
        assert len(children) == 2
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        await _await_for(lambda: len(children) == 3)
        alive_after_cancel = sum(_alive(pid) for pid in children[:2])
        gate.touch()
        results = await asyncio.gather(second, third)
        return alive_after_cancel, results

    alive_after_cancel, results = asyncio.run(scenario())
    assert alive_after_cancel == 1
    assert results == [{"done": True}, {"done": True}]


def test_child_exits_when_parent_is_sigkilled_with_watchdog(tmp_path):
    child_pid = _run_driver_and_kill(tmp_path, control=False)
    assert _wait_dead(child_pid, 3.0)


def test_control_child_without_watchdog_survives_parent_sigkill(tmp_path):
    child_pid = _run_driver_and_kill(tmp_path, control=True)
    try:
        assert not _wait_dead(child_pid, 1.5)
    finally:
        try:
            os.kill(child_pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


def _run_driver_and_kill(tmp_path: Path, *, control: bool) -> int:
    pidfile = tmp_path / "driver child.pid"
    info = tmp_path / "driver info.json"
    env = {**os.environ, PIDFILE_ENV: str(pidfile), "PYTHONPATH": str(ROOT)}
    driver = subprocess.Popen(
        [sys.executable, "-c", DRIVER_CODE, str(pidfile), str(info), "1" if control else "0"],
        cwd=ROOT, env=env,
    )
    try:
        _wait_for(info.exists, timeout_s=20)
        data = json.loads(info.read_text(encoding="utf-8"))
    finally:
        os.kill(driver.pid, signal.SIGKILL)
        driver.wait(timeout=10)
    return int(data["child_pid"])
