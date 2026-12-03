"""B5b: CURRENT/STALE/NOT_AVAILABLE reads and CAS-published recompute for instability crossings."""

from __future__ import annotations

import asyncio
import dataclasses
import hashlib
import json
import sqlite3
import time
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest

import api.database as db
from api import instability_adapter
from api import instability_db as idb
from api import instability_service as svc
from api import instability_worker as worker
from api import instability_worker_child as child
from api.instability_codec import (
    FILE_SCHEMA_VERSION,
    build_file_overlay,
    decode_instability_file,
    encode_instability_file,
)
from api.routers.process import _extraction_to_dict
from core import instability_crossing, instability_import
from core.instability_import import InstabilityFile, InstabilityPolygon, import_instability_dxf, plan_geometry
from core.profile_compliance import compare_design_vs_asbuilt
from core.profile_extract import BenchParams, ExtractionResult
from core.section_cutter import SectionLine
from tests.support import instability_dxf as synthetic

SYN_F12_ID = "3c9e1f2a-5b7d-4e8f-9a0b-1c2d3e4f5a6b"
SYN_F9_ID = "4d0f2a3b-6c8e-4f9a-8b1c-2d3e4f5a6b7c"
REAL_F12_ID = "6f1c0d4e-2b7a-4c1e-9a55-3d2e8f0b7c11"
REAL_F9_ID = "0b6f8f0e-7d3a-4f6e-8c21-5a9d4e3b2c10"
TOL = {"bench_height": {"neg": 1.0, "pos": 1.0}, "face_angle": {"neg": 1.0, "pos": 1.0}, "berm_width": {"min": 7.0}}
SECTION = {"name": "S1", "origin": [2.0, 2.0], "azimuth": 90.0, "length": 20.0, "length_up": None,
           "length_down": None, "sector": "N"}
EMPTY_FILES_REVISION = hashlib.sha256(b"[]").hexdigest()
K_EXTRA = '["S1","EXTRA",999,9,"3095"]'
K_M1 = '["S1","MATCH",1,1,"3090"]'
K_M2 = '["S1","MATCH",2,2,"3070"]'
SQUARE = ((0.0, 0.0, 3095.0), (4.0, 0.0, 3100.0), (4.0, 4.0, 3110.0), (0.0, 4.0, 3105.0))
FAR = ((100.0, 100.0, 3095.0), (104.0, 100.0, 3100.0), (104.0, 104.0, 3110.0), (100.0, 104.0, 3105.0))


def _bench(number: int, crest: float, toe: float, a: float, b: float) -> BenchParams:
    return BenchParams(number, crest, a, toe, b, crest - toe, 70, 8)


def _default_design() -> list:
    return [_bench(1, 3110, 3090, -2.0, 2.0), _bench(2, 3080, 3070, 3.0, 7.0)]


def _default_topo() -> list:
    return [_bench(1, 3110, 3090, -2.0, 2.0), _bench(2, 3080, 3070, 3.0, 7.0), _bench(9, 3100, 3095, -1.0, 1.0)]


def _extraction(name: str, benches: list) -> dict:
    return json.loads(json.dumps(_extraction_to_dict(ExtractionResult(name, "N", list(benches)))))


def _persisted(rows: list) -> list:
    return [
        json.loads(json.dumps({key: value for key, value in row.items() if key not in ("bench_design", "bench_real")}))
        for row in rows
    ]


def _polygon(source: str, index: int, vertices, level: float = 3095.0) -> InstabilityPolygon:
    zs = [v[2] for v in vertices]
    stem = Path(source).stem
    provisional = InstabilityPolygon(f"{stem}#{index}", source, "INES", index, tuple(vertices), min(zs), max(zs), 0.0,
                                     level)
    return replace(provisional, plan_area_m2=float(plan_geometry(provisional).area))


def _file_item(source: str, vertices_list, file_id: str, raw: bytes | None = None) -> dict:
    raw = source.encode("utf-8") if raw is None else raw
    polygons = tuple(_polygon(source, index, vertices) for index, vertices in enumerate(vertices_list, start=1))
    file = InstabilityFile(source, hashlib.sha256(raw).hexdigest(), 6, "F12", 3095.0, "filename", ("M18",),
                           polygons, (), ())
    return {
        "id": file_id,
        "source_file": source,
        "raw_data": raw,
        "importer_version": instability_import.IMPORTER_VERSION,
        "import_options": {"units": 6, "bench_level": 3095.0},
        "result": encode_instability_file(file),
        "overlay": build_file_overlay(file, file_id),
    }


def _default_files() -> list:
    return [_file_item("SYN_F12_B3095_M18.dxf", [SQUARE], SYN_F12_ID)]


def _real_item(path: Path, file: InstabilityFile, file_id: str) -> dict:
    return {
        "id": file_id,
        "source_file": path.name,
        "raw_data": path.read_bytes(),
        "importer_version": instability_import.IMPORTER_VERSION,
        "import_options": {"units": file.declared_units, "bench_level": file.declared_bench_level},
        "result": encode_instability_file(file),
        "overlay": build_file_overlay(file, file_id),
    }


def _raw_conn() -> sqlite3.Connection:
    conn = sqlite3.connect(str(db.DB_PATH))
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def _execute(sql: str, params: tuple = ()) -> None:
    conn = _raw_conn()
    try:
        conn.execute(sql, params)
        conn.commit()
    finally:
        conn.close()


def _rows(sql: str, params: tuple = ()) -> list:
    conn = _raw_conn()
    try:
        return [tuple(row) for row in conn.execute(sql, params).fetchall()]
    finally:
        conn.close()


def _scalar(sql: str, params: tuple = ()):
    return _rows(sql, params)[0][0]


def _table_counts() -> dict:
    names = [row[0] for row in _rows(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    )]
    return {name: _scalar(f"SELECT COUNT(*) FROM {name}") for name in names}


def _seed(*, name: str = "S1", status: str = "complete", sections=None, results=None, files=None,
          design_benches=None, topo_benches=None, topo_extraction_benches=None) -> str:
    design = _default_design() if design_benches is None else design_benches
    topo = _default_topo() if topo_benches is None else topo_benches
    topo_stored = topo if topo_extraction_benches is None else topo_extraction_benches
    rows = compare_design_vs_asbuilt(ExtractionResult(name, "N", design), ExtractionResult(name, "N", topo), TOL)
    sid = db.create_session()
    db.save_sections(sid, [{**SECTION, "name": name}] if sections is None else sections)
    db.save_results(sid, _persisted(rows) if results is None else results)
    db.save_extraction(sid, name, "design", _extraction(name, design))
    db.save_extraction(sid, name, "topo", _extraction(name, topo_stored))
    db.update_process_status(sid, status, 1, 1, 1)
    idb.replace_files(sid, _default_files() if files is None else files)
    return sid


def _get(sid: str):
    return asyncio.run(svc.get_crossing_state(sid))


def _post(sid: str):
    return asyncio.run(svc.recompute_crossing(sid))


def _install_core_worker(monkeypatch, before=None, transform=None):
    calls: list = []

    async def run(job, **_kwargs):
        calls.append(job)
        if before is not None:
            before()
        worker._encode_job(job)
        payload = json.loads(json.dumps(job.payload, allow_nan=False))
        envelope = child._dispatch({"operation": job.operation, "payload": payload})
        envelope = json.loads(json.dumps(envelope, allow_nan=False))
        return envelope if transform is None else transform(envelope)

    monkeypatch.setattr(worker, "run_instability_job", run)
    return calls


def _forbid_worker(monkeypatch):
    async def run(job, **_kwargs):
        raise AssertionError("worker must not run")

    monkeypatch.setattr(worker, "run_instability_job", run)


def _publish_current(monkeypatch, sid: str | None = None, **seed) -> str:
    sid = _seed(**seed) if sid is None else sid
    _install_core_worker(monkeypatch)
    posted = _post(sid)
    assert posted.storage_state == "CURRENT"
    return sid


def _versions() -> dict:
    return {
        "importer": instability_import.IMPORTER_VERSION,
        "crossing": instability_crossing.CROSSING_VERSION,
        "storage": idb.STORAGE_VERSION,
    }


def _assert_no_payload(resp) -> None:
    assert resp.summary is None
    assert resp.bench_flags is None
    assert resp.crossings is None
    assert resp.row_bindings is None
    assert resp.fingerprint is None
    assert resp.unsampled_instability_ids == []
    assert resp.warnings == []


def _rewrite_file_result(sid: str, mutate) -> None:
    rows = _rows("SELECT id, result_json FROM instability_files WHERE session_id = ?", (sid,))
    for file_id, text in rows:
        _execute(
            "UPDATE instability_files SET result_json = ? WHERE id = ?",
            (json.dumps(mutate(json.loads(text))), file_id),
        )


def _ns(bench):
    return None if bench is None else SimpleNamespace(**dataclasses.asdict(bench))


def _section_line(item: dict) -> SectionLine:
    return SectionLine(
        name=item["name"],
        origin=np.asarray(item["origin"], dtype=np.float64),
        azimuth=item["azimuth"],
        length=item["length"],
        sector=item.get("sector", ""),
        file_name="",
        length_up=item.get("length_up"),
        length_down=item.get("length_down"),
    )


def _expected(sid: str):
    inputs = idb.read_analysis_inputs(sid)
    names = list(dict.fromkeys(row["section"] for row in inputs["results"]))
    stored = {item["name"]: item for item in inputs["sections"] if item["name"] in names}
    sections = [_section_line(stored[name]) for name in names]
    rows = instability_adapter.attach_bench_geometry(
        inputs["results"], inputs["design_extractions"], inputs["topo_extractions"]
    )
    comparisons = [{**row, "bench_design": _ns(row["bench_design"]), "bench_real": _ns(row["bench_real"])}
                   for row in rows]
    files = [decode_instability_file(item["result"]) for item in inputs["files"]]
    result = instability_crossing.build_instability_crossing(sections, comparisons, files)
    summary = instability_crossing.summarize_instability_crossing(result, comparisons, files)
    return inputs, result, summary


def _expected_flags(inputs: dict, result) -> list:
    return [
        {
            **dataclasses.asdict(flag),
            "instability_ids": list(flag.instability_ids),
            "row_key": instability_adapter.comparison_row_key(inputs["results"][flag.row_index]),
        }
        for flag in result.bench_flags
    ]


def _assert_matches_core(resp, sid: str) -> None:
    inputs, result, summary = _expected(sid)
    assert resp.storage_state == "CURRENT"
    assert resp.analysis_revision == inputs["guard_fingerprint"]
    assert resp.files_revision == inputs["files_revision"]
    assert resp.fingerprint == result.fingerprint
    assert resp.summary.model_dump() == summary
    assert [flag.model_dump() for flag in resp.bench_flags] == _expected_flags(inputs, result)
    assert [crossing.model_dump() for crossing in resp.crossings] == [
        dataclasses.asdict(crossing) for crossing in result.crossings
    ]
    assert resp.unsampled_instability_ids == list(result.unsampled_instability_ids)
    assert resp.warnings == list(result.warnings)
    assert resp.versions.model_dump() == _versions()


@pytest.fixture()
def forbid_worker(api_isolated_db, monkeypatch):
    _forbid_worker(monkeypatch)


def test_missing_session_is_not_available_and_creates_nothing(api_isolated_db, forbid_worker):
    _seed()
    before = _table_counts()
    resp = _get("ghost")
    assert resp.storage_state == "NOT_AVAILABLE"
    assert resp.reasons == ["SESSION_NOT_FOUND"]
    assert resp.files_revision == EMPTY_FILES_REVISION
    assert resp.analysis_revision is None
    _assert_no_payload(resp)
    assert resp.versions.model_dump() == _versions()
    assert _table_counts() == before
    assert _scalar("SELECT COUNT(*) FROM sessions WHERE id = 'ghost'") == 0


def test_cold_session_is_not_available_without_snapshot_and_never_runs_worker(api_isolated_db, forbid_worker):
    sid = _seed()
    resp = _get(sid)
    assert resp.storage_state == "NOT_AVAILABLE"
    assert resp.reasons == ["NO_SNAPSHOT"]
    assert resp.files_revision == idb.files_revision(sid)
    assert resp.analysis_revision == idb.read_analysis_inputs(sid)["guard_fingerprint"]
    _assert_no_payload(resp)


@pytest.mark.parametrize(
    ("kwargs", "reason"),
    [
        pytest.param({"files": []}, "NO_FILES", id="no-files"),
        pytest.param({"results": []}, "NO_RESULTS", id="no-results"),
        pytest.param({"status": "idle"}, "ANALYSIS_NOT_COMPLETE", id="idle-not-complete"),
        pytest.param({"status": "running"}, "PROCESS_BUSY", id="running-busy"),
        pytest.param({"status": "processing"}, "PROCESS_BUSY", id="processing-busy"),
    ],
)
def test_gate_without_snapshot_is_not_available(api_isolated_db, forbid_worker, kwargs, reason):
    sid = _seed(**kwargs)
    resp = _get(sid)
    assert resp.storage_state == "NOT_AVAILABLE"
    assert resp.reasons == [reason]
    _assert_no_payload(resp)


def test_no_results_stays_not_available_even_with_snapshot(api_isolated_db, monkeypatch):
    sid = _publish_current(monkeypatch)
    db.save_results(sid, [])
    resp = _get(sid)
    assert resp.storage_state == "NOT_AVAILABLE"
    assert resp.reasons == ["NO_RESULTS"]
    _assert_no_payload(resp)


@pytest.mark.parametrize(
    ("status", "reason"),
    [
        pytest.param("running", "PROCESS_BUSY", id="running"),
        pytest.param("processing", "PROCESS_BUSY", id="processing"),
        pytest.param("idle", "ANALYSIS_NOT_COMPLETE", id="idle"),
    ],
)
def test_busy_or_incomplete_with_snapshot_is_stale_without_payload(api_isolated_db, monkeypatch, status, reason):
    sid = _publish_current(monkeypatch)
    db.update_process_status(sid, status, 1, 1, 1)
    resp = _get(sid)
    assert resp.storage_state == "STALE"
    assert resp.reasons == [reason]
    assert resp.analysis_revision == idb.read_analysis_inputs(sid)["guard_fingerprint"]
    _assert_no_payload(resp)


def test_unknown_importer_in_stored_envelope_requires_reimport(api_isolated_db, forbid_worker):
    sid = _seed()

    def older(envelope):
        return {**envelope, "importer_version": "instability-dxf.v1"}

    _rewrite_file_result(sid, older)
    resp = _get(sid)
    assert resp.storage_state == "NOT_AVAILABLE"
    assert resp.reasons == ["REIMPORT_REQUIRED"]
    _assert_no_payload(resp)


def test_corrupt_stored_envelope_is_invalid_stored_input(api_isolated_db, forbid_worker):
    sid = _seed()
    _rewrite_file_result(sid, lambda _envelope: {
        "schema_version": FILE_SCHEMA_VERSION,
        "importer_version": instability_import.IMPORTER_VERSION,
        "file": {},
    })
    resp = _get(sid)
    assert resp.storage_state == "NOT_AVAILABLE"
    assert resp.reasons == ["INVALID_STORED_INPUT"]
    _assert_no_payload(resp)


def test_non_strict_stored_json_is_invalid_input_without_500(api_isolated_db, forbid_worker):
    sid = _seed()
    _execute("UPDATE instability_files SET result_json = '{\"polygons\":NaN}' WHERE session_id = ?", (sid,))
    resp = _get(sid)
    assert resp.storage_state == "NOT_AVAILABLE"
    assert resp.reasons == ["INVALID_STORED_INPUT"]
    assert resp.analysis_revision is None
    assert resp.files_revision == idb.files_revision(sid)
    _assert_no_payload(resp)


def test_non_strict_stored_json_with_snapshot_is_stale_without_payload(api_isolated_db, monkeypatch):
    sid = _publish_current(monkeypatch)
    _execute("UPDATE instability_files SET result_json = '{\"polygons\":NaN}' WHERE session_id = ?", (sid,))
    resp = _get(sid)
    assert resp.storage_state == "STALE"
    assert resp.reasons == ["INVALID_STORED_INPUT"]
    assert resp.analysis_revision is None
    _assert_no_payload(resp)


def _alter_results(sid: str) -> None:
    db.save_results(sid, _persisted(compare_design_vs_asbuilt(
        ExtractionResult("S1", "N", _default_design()), ExtractionResult("S1", "N", _default_topo()), TOL
    ))[::-1])


def _alter_sections(sid: str) -> None:
    db.save_sections(sid, [{**SECTION, "azimuth": 91.0}])


def _alter_settings(sid: str) -> None:
    db.save_settings(sid, {"process": {"step": 2}})


def _alter_mesh(sid: str) -> None:
    db.save_mesh(sid, "design", "design.stl", data=b"MESH" * 4, n_vertices=3, n_faces=1, bounds={"x": 1.0},
                 import_options={"units": "m"}, import_report={"ok": True})


def _alter_files(sid: str) -> None:
    idb.replace_files(sid, [_file_item("SYN_F9_B2930_M33.dxf", [FAR], SYN_F9_ID)])


def _alter_importer_column(sid: str) -> None:
    _execute("UPDATE instability_files SET importer_version = 'instability-dxf.v3' WHERE session_id = ?", (sid,))


@pytest.mark.parametrize(
    ("alter", "reason"),
    [
        pytest.param(_alter_results, "INPUTS_CHANGED", id="results"),
        pytest.param(_alter_sections, "INPUTS_CHANGED", id="sections"),
        pytest.param(_alter_settings, "INPUTS_CHANGED", id="settings"),
        pytest.param(_alter_mesh, "INPUTS_CHANGED", id="mesh"),
        pytest.param(_alter_files, "INPUTS_CHANGED", id="files-replaced"),
        pytest.param(_alter_importer_column, "INPUTS_CHANGED", id="file-importer-column"),
    ],
)
def test_input_drift_with_snapshot_is_stale_and_publishes_no_old_payload(api_isolated_db, monkeypatch, alter, reason):
    sid = _publish_current(monkeypatch)
    alter(sid)
    resp = _get(sid)
    assert resp.storage_state == "STALE"
    assert resp.reasons == [reason]
    assert resp.analysis_revision == idb.read_analysis_inputs(sid)["guard_fingerprint"]
    _assert_no_payload(resp)


def test_constant_drift_makes_snapshot_stale(api_isolated_db, monkeypatch):
    sid = _publish_current(monkeypatch)
    monkeypatch.setattr(instability_crossing, "CROSSING_VERSION", "instability-crossing.v99")
    resp = _get(sid)
    assert resp.storage_state == "STALE"
    assert resp.reasons == ["INPUTS_CHANGED"]
    _assert_no_payload(resp)


def test_importer_constant_drift_requires_reimport_for_stored_envelope(api_isolated_db, monkeypatch):
    sid = _publish_current(monkeypatch)
    monkeypatch.setattr(instability_import, "IMPORTER_VERSION", "instability-dxf.v99")
    resp = _get(sid)
    assert resp.storage_state == "STALE"
    assert resp.reasons == ["REIMPORT_REQUIRED"]
    _assert_no_payload(resp)


def test_corrupt_snapshot_payload_is_stale_not_500(api_isolated_db, monkeypatch):
    sid = _publish_current(monkeypatch)
    _execute("UPDATE instability_snapshots SET payload_json = '{\"summary\": 1}' WHERE session_id = ?", (sid,))
    resp = _get(sid)
    assert resp.storage_state == "STALE"
    assert resp.reasons == ["INVALID_STORED_SNAPSHOT"]
    _assert_no_payload(resp)


def test_current_read_returns_exactly_the_published_payload_without_worker(api_isolated_db, monkeypatch):
    sid = _publish_current(monkeypatch)
    _forbid_worker(monkeypatch)
    resp = _get(sid)
    assert resp.storage_state == "CURRENT"
    assert resp.reasons == []
    _assert_matches_core(resp, sid)


def test_change_between_guard_check_and_return_downgrades_to_stale(api_isolated_db, monkeypatch):
    sid = _publish_current(monkeypatch)
    real_read = idb.read_analysis_inputs
    reads = {"count": 0}

    def mutating_read(session_id):
        reads["count"] += 1
        if reads["count"] == 2:
            db.save_results(session_id, _persisted(compare_design_vs_asbuilt(
                ExtractionResult("S1", "N", _default_design()), ExtractionResult("S1", "N", _default_topo()), TOL
            ))[::-1])
        return real_read(session_id)

    monkeypatch.setattr(idb, "read_analysis_inputs", mutating_read)
    resp = _get(sid)
    assert reads["count"] == 2
    assert resp.storage_state == "STALE"
    assert resp.reasons == ["INPUTS_CHANGED"]
    _assert_no_payload(resp)


def test_recompute_missing_session_is_404_without_worker(api_isolated_db, forbid_worker):
    with pytest.raises(svc.InstabilityServiceError) as info:
        _post("ghost")
    assert info.value.status_code == 404
    assert info.value.code == "SESSION_NOT_FOUND"
    assert _scalar("SELECT COUNT(*) FROM sessions WHERE id = 'ghost'") == 0


@pytest.mark.parametrize("status", ["running", "processing"])
def test_recompute_while_busy_is_409_without_worker(api_isolated_db, forbid_worker, status):
    sid = _seed(status=status)
    with pytest.raises(svc.InstabilityServiceError) as info:
        _post(sid)
    assert info.value.status_code == 409
    assert info.value.code == "PROCESS_BUSY"
    assert idb.load_snapshot(sid) is None


@pytest.mark.parametrize(
    ("kwargs", "reason"),
    [
        pytest.param({"files": []}, "NO_FILES", id="no-files"),
        pytest.param({"results": []}, "NO_RESULTS", id="no-results"),
        pytest.param({"status": "idle"}, "ANALYSIS_NOT_COMPLETE", id="idle"),
    ],
)
def test_recompute_without_inputs_returns_state_without_worker(api_isolated_db, forbid_worker, kwargs, reason):
    sid = _seed(**kwargs)
    resp = _post(sid)
    assert resp.storage_state == "NOT_AVAILABLE"
    assert resp.reasons == [reason]
    assert idb.load_snapshot(sid) is None


def test_recompute_publishes_current_matching_core_and_reads_back(api_isolated_db, monkeypatch):
    sid = _seed()
    calls = _install_core_worker(monkeypatch)
    posted = _post(sid)
    assert len(calls) == 1
    _assert_matches_core(posted, sid)
    assert posted.model_dump() == _get(sid).model_dump()
    assert [binding.row_key for binding in posted.row_bindings] == [K_EXTRA, K_M1, K_M2]
    assert [binding.evaluation_state for binding in posted.row_bindings] == ["EVALUATED"] * 3
    assert [(flag.row_index, flag.affected) for flag in posted.bench_flags] == [(0, True), (1, True), (2, False)]
    assert posted.crossings[0].instability_id == "SYN_F12_B3095_M18#1"
    assert posted.summary.n_benches_affected == 2
    assert posted.summary.n_benches_evaluated == 3
    stored = idb.load_snapshot(sid)
    assert stored["crossing_fingerprint"] == posted.fingerprint
    assert stored["guard_fingerprint"] == posted.analysis_revision


def test_recompute_is_deterministic_for_unchanged_inputs(api_isolated_db, monkeypatch):
    sid = _seed()
    _install_core_worker(monkeypatch)
    first = _post(sid)
    second = _post(sid)
    assert first.model_dump() == second.model_dump()


def test_recompute_without_polygons_is_not_available_and_persists_nothing(api_isolated_db, monkeypatch):
    sid = _seed(files=[_file_item("SYN_F12_B3095_M18.dxf", [], SYN_F12_ID)])
    calls = _install_core_worker(monkeypatch)
    resp = _post(sid)
    assert len(calls) == 1
    assert resp.storage_state == "NOT_AVAILABLE"
    assert resp.reasons == ["NO_POLYGONS"]
    assert resp.analysis_revision == idb.read_analysis_inputs(sid)["guard_fingerprint"]
    _assert_no_payload(resp)
    assert idb.load_snapshot(sid) is None


def test_results_changed_during_worker_is_409_and_keeps_previous_snapshot(api_isolated_db, monkeypatch):
    sid = _publish_current(monkeypatch)
    previous = idb.load_snapshot(sid)
    reversed_rows = _persisted(compare_design_vs_asbuilt(
        ExtractionResult("S1", "N", _default_design()), ExtractionResult("S1", "N", _default_topo()), TOL
    ))[::-1]
    _install_core_worker(monkeypatch, before=lambda: db.save_results(sid, reversed_rows))
    with pytest.raises(svc.InstabilityServiceError) as info:
        _post(sid)
    assert info.value.status_code == 409
    assert info.value.code == "INPUTS_CHANGED"
    assert idb.load_snapshot(sid) == previous
    assert _scalar("SELECT COUNT(*) FROM instability_snapshots") == 1


@pytest.mark.parametrize(
    ("error", "status", "code"),
    [
        pytest.param(worker.InstabilityBusy(), 503, "INSTABILITY_BUSY", id="busy"),
        pytest.param(worker.InstabilityTimeout(), 408, "INSTABILITY_TIMEOUT", id="timeout"),
        pytest.param(worker.InstabilityWorkerError("INSTABILITY_JOB_INVALID"), 422, "INSTABILITY_INPUT_INVALID",
                     id="job-invalid"),
        pytest.param(worker.InstabilityWorkerError("DXF_INVALID", "/tmp/private/leak.dxf"), 422,
                     "INSTABILITY_INPUT_INVALID", id="domain-invalid"),
        pytest.param(worker.InstabilityWorkerError("INSTABILITY_WORKER_EXITED", "/tmp/private/job.json"), 500,
                     "INSTABILITY_WORKER_EXITED", id="worker-exited"),
    ],
)
def test_worker_failures_map_to_typed_errors_and_keep_previous_snapshot(api_isolated_db, monkeypatch, error, status,
                                                                         code):
    sid = _publish_current(monkeypatch)
    previous = idb.load_snapshot(sid)

    async def failing(job, **_kwargs):
        raise error

    monkeypatch.setattr(worker, "run_instability_job", failing)
    with pytest.raises(svc.InstabilityServiceError) as info:
        _post(sid)
    assert info.value.status_code == status
    assert info.value.code == code
    assert "/tmp/private" not in info.value.message
    assert idb.load_snapshot(sid) == previous


@pytest.mark.parametrize(
    "code",
    [
        pytest.param("INSTABILITY_PAYLOAD_TOO_LARGE", id="payload-too-large"),
        pytest.param("INSTABILITY_RESULT_TOO_LARGE", id="result-too-large"),
    ],
)
def test_worker_size_failure_is_413_with_same_code_and_no_false_current(api_isolated_db, monkeypatch, code):
    sid = _publish_current(monkeypatch)
    previous = idb.load_snapshot(sid)
    state_before = asyncio.run(svc.get_crossing_state(sid))
    assert state_before.storage_state == "CURRENT"

    async def failing(job, **_kwargs):
        raise worker.InstabilityWorkerError(code, "/tmp/private/job.json")

    monkeypatch.setattr(worker, "run_instability_job", failing)
    with pytest.raises(svc.InstabilityServiceError) as info:
        _post(sid)
    assert (info.value.status_code, info.value.code) == (413, code)
    assert "/tmp/private" not in info.value.message
    assert idb.load_snapshot(sid) == previous
    assert asyncio.run(svc.get_crossing_state(sid)) == state_before


def test_session_deleted_during_worker_is_404_and_persists_nothing(api_isolated_db, monkeypatch):
    sid = _seed()
    _install_core_worker(monkeypatch, before=lambda: _execute("DELETE FROM sessions WHERE id = ?", (sid,)))
    with pytest.raises(svc.InstabilityServiceError) as info:
        _post(sid)
    assert info.value.status_code == 404
    assert info.value.code == "SESSION_NOT_FOUND"
    assert _scalar("SELECT COUNT(*) FROM instability_snapshots") == 0


def test_invalid_core_result_is_500_and_persists_nothing(api_isolated_db, monkeypatch):
    sid = _seed()

    def duplicate_flag(envelope):
        envelope["result"]["bench_flags"].append(dict(envelope["result"]["bench_flags"][0]))
        return envelope

    _install_core_worker(monkeypatch, transform=duplicate_flag)
    with pytest.raises(svc.InstabilityServiceError) as info:
        _post(sid)
    assert info.value.status_code == 500
    assert info.value.code == "INSTABILITY_RESULT_INVALID"
    assert idb.load_snapshot(sid) is None


def test_missing_relevant_section_is_422_before_worker(api_isolated_db, forbid_worker):
    sid = _seed(sections=[])
    with pytest.raises(svc.InstabilityServiceError) as info:
        _post(sid)
    assert info.value.status_code == 422
    assert info.value.code == "INSTABILITY_INPUT_INVALID"
    assert idb.load_snapshot(sid) is None


def test_duplicate_relevant_section_is_422_and_never_picks_first(api_isolated_db, forbid_worker):
    sid = _seed(sections=[{**SECTION}, {**SECTION, "azimuth": 45.0}])
    with pytest.raises(svc.InstabilityServiceError) as info:
        _post(sid)
    assert info.value.status_code == 422
    assert info.value.code == "INSTABILITY_INPUT_INVALID"


def test_duplicate_unrelated_section_is_ignored(api_isolated_db, monkeypatch):
    unrelated = [{**SECTION, "name": "S9", "origin": [99.0, 99.0]}, {**SECTION, "name": "S9", "origin": [98.0, 1.0]}]
    sid = _seed(sections=[SECTION, *unrelated])
    _install_core_worker(monkeypatch)
    _assert_matches_core(_post(sid), sid)


@pytest.mark.parametrize(
    "mutate_row",
    [
        pytest.param(lambda row: {**row, "bench_num": "2"}, id="text-bench-number"),
        pytest.param(lambda row: {**row, "level": {"unstable": True}}, id="object-level"),
    ],
)
def test_invalid_row_identity_is_422_before_worker(api_isolated_db, forbid_worker, mutate_row):
    rows = _persisted(compare_design_vs_asbuilt(
        ExtractionResult("S1", "N", _default_design()), ExtractionResult("S1", "N", _default_topo()), TOL
    ))
    rows[-1] = mutate_row(rows[-1])
    sid = _seed(results=rows)
    with pytest.raises(svc.InstabilityServiceError) as info:
        _post(sid)
    assert info.value.status_code == 422
    assert info.value.code == "INSTABILITY_INPUT_INVALID"


def test_flagged_row_with_numeric_level_is_422_and_persists_nothing(api_isolated_db, monkeypatch):
    rows = _persisted(compare_design_vs_asbuilt(
        ExtractionResult("S1", "N", _default_design()), ExtractionResult("S1", "N", _default_topo()), TOL
    ))
    rows[1] = {**rows[1], "level": 3090}
    sid = _seed(results=rows)
    _install_core_worker(monkeypatch)
    with pytest.raises(svc.InstabilityServiceError) as info:
        _post(sid)
    assert info.value.status_code == 422
    assert info.value.code == "INSTABILITY_INPUT_INVALID"
    assert idb.load_snapshot(sid) is None


def test_row_bindings_mark_duplicate_keys_ambiguous(api_isolated_db, monkeypatch):
    rows = _persisted(compare_design_vs_asbuilt(
        ExtractionResult("S1", "N", _default_design()), ExtractionResult("S1", "N", _default_topo()), TOL
    ))
    rows.append(dict(rows[2]))
    sid = _seed(results=rows)
    _install_core_worker(monkeypatch)
    posted = _post(sid)
    assert [binding.row_key for binding in posted.row_bindings] == [K_EXTRA, K_M1, K_M2, K_M2]
    assert [binding.evaluation_state for binding in posted.row_bindings] == [
        "EVALUATED", "EVALUATED", "AMBIGUOUS", "AMBIGUOUS",
    ]
    assert [flag.row_index for flag in posted.bench_flags] == [0, 1]
    assert [flag.affected for flag in posted.bench_flags] == [True, True]


def test_duplicate_key_rows_lose_geometry_so_they_are_never_flagged(api_isolated_db, monkeypatch):
    rows = _persisted(compare_design_vs_asbuilt(
        ExtractionResult("S1", "N", _default_design()), ExtractionResult("S1", "N", _default_topo()), TOL
    ))
    rows.append(dict(rows[2]))
    sid = _seed(results=rows)
    _install_core_worker(monkeypatch)
    posted = _post(sid)
    assert all(flag.row_key not in (K_M2,) for flag in posted.bench_flags)
    assert "ROW_WITHOUT_BENCH_GEOMETRY" in posted.warnings


def test_row_without_topo_geometry_is_unevaluable_and_has_no_flag(api_isolated_db, monkeypatch):
    sid = _seed(topo_extraction_benches=[_bench(1, 3110, 3090, -2.0, 2.0), _bench(9, 3100, 3095, -1.0, 1.0)])
    _install_core_worker(monkeypatch)
    posted = _post(sid)
    assert [binding.evaluation_state for binding in posted.row_bindings] == ["EVALUATED", "EVALUATED", "UNEVALUABLE"]
    assert [flag.row_index for flag in posted.bench_flags] == [0, 1]
    assert posted.row_bindings[2].identity.model_dump() == {
        "section": "S1", "type": "MATCH", "bench_num": 2, "bench_num_topo": 2, "level": "3070",
    }


def test_flat_footprint_rows_in_contact_are_unevaluable_not_unaffected(api_isolated_db, monkeypatch):
    flat = ((0.0, 0.0, 3100.0), (4.0, 0.0, 3100.0), (4.0, 4.0, 3100.0), (0.0, 4.0, 3100.0))
    sid = _seed(files=[_file_item("SYN_F12_B3095_M18.dxf", [flat], SYN_F12_ID)])
    _install_core_worker(monkeypatch)
    posted = _post(sid)
    assert posted.storage_state == "CURRENT"
    assert [flag.row_index for flag in posted.bench_flags] == [2]
    assert posted.bench_flags[0].affected is False
    assert [binding.evaluation_state for binding in posted.row_bindings] == [
        "UNEVALUABLE", "UNEVALUABLE", "EVALUATED",
    ]
    assert "UNEVALUABLE_FLAT_FOOTPRINT" in posted.warnings
    assert "FLAT_INSTABILITY_GEOMETRY" in posted.warnings
    _assert_matches_core(posted, sid)


def test_reordered_results_are_stale_then_republished_with_same_keys(api_isolated_db, monkeypatch):
    sid = _publish_current(monkeypatch)
    rows = _persisted(compare_design_vs_asbuilt(
        ExtractionResult("S1", "N", _default_design()), ExtractionResult("S1", "N", _default_topo()), TOL
    ))
    db.save_results(sid, rows[::-1])
    assert _get(sid).storage_state == "STALE"
    republished = _post(sid)
    assert republished.storage_state == "CURRENT"
    assert sorted(binding.row_key for binding in republished.row_bindings) == sorted([K_EXTRA, K_M1, K_M2])
    assert {binding.row_key: binding.row_index for binding in republished.row_bindings} == {
        K_M2: 0, K_M1: 1, K_EXTRA: 2,
    }


def test_utf8_section_names_survive_keys_and_payload(api_isolated_db, monkeypatch):
    sid = _seed(name="Ñandú")
    _install_core_worker(monkeypatch)
    posted = _post(sid)
    assert posted.storage_state == "CURRENT"
    assert posted.row_bindings[0].identity.section == "Ñandú"
    assert posted.row_bindings[0].row_key == '["Ñandú","EXTRA",999,9,"3095"]'


def test_recompute_lists_unsampled_instabilities_with_warning(api_isolated_db, monkeypatch):
    files = [
        _file_item("SYN_F12_B3095_M18.dxf", [SQUARE], SYN_F12_ID),
        _file_item("SYN_F9_B2930_M33.dxf", [FAR], SYN_F9_ID),
    ]
    sid = _seed(files=files)
    _install_core_worker(monkeypatch)
    posted = _post(sid)
    assert posted.unsampled_instability_ids == ["SYN_F9_B2930_M33#1"]
    assert "INSTABILITY_NOT_SAMPLED" in posted.warnings
    _assert_matches_core(posted, sid)


def test_worker_payload_carries_only_four_geometry_fields_and_no_meshes(api_isolated_db, monkeypatch):
    sid = _seed()
    calls = _install_core_worker(monkeypatch)
    _post(sid)
    payload = calls[0].payload
    assert set(payload) == {"files", "sections", "comparisons"}
    for row in payload["comparisons"]:
        for key in ("bench_design", "bench_real"):
            geometry = row[key]
            assert geometry is None or set(geometry) == {
                "crest_distance", "toe_distance", "crest_elevation", "toe_elevation",
            }
    assert "mesh" not in json.dumps(payload["files"])
    assert all(set(section) == {"name", "origin", "azimuth", "length", "sector", "file_name", "length_up",
                                 "length_down"} for section in payload["sections"])
    assert payload["sections"][0]["file_name"] == ""


def test_recompute_keeps_inputs_and_creates_no_sessions(api_isolated_db, monkeypatch):
    sid = _seed()
    before_results = _rows("SELECT id, section_name, data FROM results ORDER BY id")
    before_sections = _rows("SELECT sections, settings_version, process_status FROM sessions WHERE id = ?", (sid,))
    before_counts = {name: count for name, count in _table_counts().items() if name != "instability_snapshots"}
    _install_core_worker(monkeypatch)
    _post(sid)
    _get(sid)
    assert _rows("SELECT id, section_name, data FROM results ORDER BY id") == before_results
    assert _rows("SELECT sections, settings_version, process_status FROM sessions WHERE id = ?", (sid,)) == (
        before_sections
    )
    counts = _table_counts()
    assert counts["instability_snapshots"] == 1
    assert {name: count for name, count in counts.items() if name != "instability_snapshots"} == before_counts


def test_recompute_after_version_constant_change_reports_new_versions(api_isolated_db, monkeypatch):
    sid = _publish_current(monkeypatch)
    monkeypatch.setattr(instability_crossing, "CROSSING_VERSION", "instability-crossing.v99")
    assert _get(sid).storage_state == "STALE"
    _install_core_worker(monkeypatch)
    republished = _post(sid)
    assert republished.storage_state == "CURRENT"
    assert republished.versions.crossing == "instability-crossing.v99"


def test_snapshot_publishes_summary_from_worker_without_recomputing_it(api_isolated_db, monkeypatch):
    sid = _seed()

    def inflated(envelope):
        envelope["summary"]["n_files"] = 41
        return envelope

    _install_core_worker(monkeypatch, transform=inflated)
    posted = _post(sid)
    assert posted.summary.n_files == 41


@pytest.mark.parametrize("source", synthetic.SOURCES)
def test_real_spawn_worker_publishes_two_dxf_crossing_and_reads_back(source, api_isolated_db):
    from core.instability_crossing import cross_sections_with_instabilities

    f12_path, f9_path = synthetic.source_paths(source)
    f12 = import_instability_dxf(str(f12_path), source_name=f12_path.name)
    f9 = import_instability_dxf(str(f9_path), source_name=f9_path.name)
    polygon = f12.polygons[2]
    point = plan_geometry(polygon).representative_point()
    line = SectionLine("S1", np.array([point.x, point.y]), 30, 400)
    hit = next(c for c in cross_sections_with_instabilities([line], [polygon]) if c.d_start < 0 < c.d_end)
    a, b = hit.d_start / 2, hit.d_end / 2
    benches = [_bench(1, 3110, 3095, a, b), _bench(2, 3125, 3110, a, b)]
    section = {"name": "S1", "origin": [float(point.x), float(point.y)], "azimuth": 30.0, "length": 400.0,
               "length_up": None, "length_down": None, "sector": "N"}
    files = [
        _real_item(f12_path, f12, REAL_F12_ID),
        _real_item(f9_path, f9, REAL_F9_ID),
    ]
    sid = _seed(sections=[section], design_benches=benches, topo_benches=benches, files=files)
    posted = asyncio.run(svc.recompute_crossing(sid))
    assert posted.storage_state == "CURRENT"
    assert any(flag.affected for flag in posted.bench_flags)
    assert posted.unsampled_instability_ids
    _assert_matches_core(posted, sid)
    assert asyncio.run(svc.get_crossing_state(sid)).model_dump() == posted.model_dump()


def test_error_type_exposes_code_status_and_message():
    error = svc.InstabilityServiceError("PROCESS_BUSY", 409, "busy")
    assert isinstance(error, ValueError)
    assert (error.code, error.status_code, error.message) == ("PROCESS_BUSY", 409, "busy")
    assert str(error) == "busy"


VALID_ID = "SYN_F12_B3095_M18#1"
FAKE_ID = "FAKE#1"
SECTION_S2 = {**SECTION, "name": "S2", "origin": [-50.0, -50.0]}


def _base_rows() -> list:
    return _persisted(compare_design_vs_asbuilt(
        ExtractionResult("S1", "N", _default_design()), ExtractionResult("S1", "N", _default_topo()), TOL,
    ))


def _duplicate_rows() -> list:
    rows = _base_rows()
    return rows + [dict(rows[2])]


def _two_section_rows() -> list:
    return _base_rows() + [{**row, "section": "S2"} for row in _base_rows()]


def _m2_flag(row_index: int, ids: list) -> dict:
    return {
        "row_index": row_index, "section": "S1", "bench_num": 2, "row_type": "MATCH", "level": "3070",
        "affected": True, "instability_ids": ids, "overlap_m": 1.0, "declared_level_matches": None,
    }


def _append_flag(flag: dict):
    def transform(envelope):
        envelope["result"]["bench_flags"].append(flag)
        return envelope

    return transform


def _forge_first_flag_ids(envelope):
    envelope["result"]["bench_flags"][0]["instability_ids"] = [FAKE_ID]
    return envelope


def _drop_crossings(envelope):
    envelope["result"]["crossings"] = []
    return envelope


def _relabel_first_crossing_section(envelope):
    envelope["result"]["crossings"][0]["section"] = "S2"
    return envelope


INJECTED_FLAG_CASES = [
    pytest.param(lambda: {"results": _duplicate_rows()}, _append_flag(_m2_flag(3, [VALID_ID])),
                 id="ambiguous-row-flag-with-valid-ids"),
    pytest.param(lambda: {"results": _duplicate_rows()}, _append_flag(_m2_flag(2, [FAKE_ID])),
                 id="ambiguous-row-flag-with-fake-id"),
    pytest.param(lambda: {}, _forge_first_flag_ids, id="foreign-id-on-unique-row"),
    pytest.param(lambda: {}, _drop_crossings, id="flag-id-missing-from-crossings"),
    pytest.param(lambda: {"sections": [SECTION, SECTION_S2], "results": _two_section_rows()},
                 _relabel_first_crossing_section, id="flag-id-in-other-section"),
]


@pytest.mark.parametrize(("seed", "transform"), INJECTED_FLAG_CASES)
def test_injected_invalid_flags_are_rejected_and_keep_previous_snapshot(api_isolated_db, monkeypatch, seed,
                                                                         transform):
    sid = _publish_current(monkeypatch, **seed())
    before = _get(sid)
    previous = idb.load_snapshot(sid)
    _install_core_worker(monkeypatch, transform=transform)
    with pytest.raises(svc.InstabilityServiceError) as info:
        _post(sid)
    assert info.value.status_code == 500
    assert info.value.code == "INSTABILITY_RESULT_INVALID"
    assert idb.load_snapshot(sid) == previous
    assert _get(sid).model_dump() == before.model_dump()


@pytest.fixture()
def short_busy_timeout(monkeypatch):
    real_get_connection = db.get_connection

    def get_connection():
        conn = real_get_connection()
        conn.execute("PRAGMA busy_timeout = 50")
        return conn

    monkeypatch.setattr(db, "get_connection", get_connection)


def test_snapshot_write_locked_is_503_busy_and_previous_snapshot_survives(api_isolated_db, monkeypatch,
                                                                         short_busy_timeout):
    sid = _publish_current(monkeypatch)
    previous = idb.load_snapshot(sid)
    holder = sqlite3.connect(str(db.DB_PATH), isolation_level=None)
    try:
        holder.execute("BEGIN IMMEDIATE")
        started = time.monotonic()
        with pytest.raises(svc.InstabilityServiceError) as info:
            _post(sid)
        elapsed = time.monotonic() - started
    finally:
        holder.execute("ROLLBACK")
        holder.close()
    assert (info.value.status_code, info.value.code) == (503, "INSTABILITY_BUSY")
    assert elapsed < 2.0
    assert idb.load_snapshot(sid) == previous
    retried = _post(sid)
    assert retried.storage_state == "CURRENT"
    _assert_matches_core(retried, sid)


def test_non_busy_operational_error_is_not_masked(api_isolated_db, monkeypatch):
    sid = _publish_current(monkeypatch)
    previous = idb.load_snapshot(sid)

    def broken_save(*_args, **_kwargs):
        sqlite3.connect(":memory:").execute("SELECT * FROM missing_table")

    monkeypatch.setattr(idb, "save_snapshot", broken_save)
    with pytest.raises(sqlite3.OperationalError):
        _post(sid)
    assert idb.load_snapshot(sid) == previous
