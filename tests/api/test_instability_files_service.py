"""Servicio de archivos de inestabilidad: preview, apply atómico, lecturas y bajas.

Usa DXF sintéticos deterministas (F12 y F9, tests/support/instability_dxf.py) y DXF generados en tmp_path. Salvo el test de
integración con spawn real, el worker se sustituye por el despacho real del hijo
(``instability_worker_child._dispatch``) en el mismo proceso, para ejercitar el core y el codec
sin cambiar el contrato de payload ni de resultado.
"""

from __future__ import annotations

import asyncio
import dataclasses
import hashlib
import json
import re
import sqlite3
import uuid
from pathlib import Path

import ezdxf
import pytest

import api.database as db
from api import instability_db as idb
from api import instability_files as files
from api import instability_worker as worker
from api import instability_worker_child as child
from api.instability_files import InstabilityFilesError, InstabilityUploadItem
from api.instability_schemas import (
    InstabilityFilesResponse,
    InstabilityManifestEntry,
    InstabilityOverlayResponse,
    InstabilityPreviewResponse,
)
from api.instability_worker import InstabilityBusy, InstabilityTimeout, InstabilityWorkerError
from tests.support import instability_dxf as synthetic

DXF_F12 = synthetic.synthetic_f12_path()
DXF_F9 = synthetic.synthetic_f9_path()
F12_NAME = synthetic.F12_NAME
F9_NAME = synthetic.F9_NAME
EMPTY_REVISION = hashlib.sha256(b"[]").hexdigest()
SQUARE = ((0.0, 0.0, 100.0), (10.0, 0.0, 100.0), (10.0, 10.0, 101.0), (0.0, 10.0, 101.0))
WRITE_SQL = re.compile(r"\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP)\b", re.IGNORECASE)


# ---------------------------------------------------------------------------
# Helpers and fixtures
# ---------------------------------------------------------------------------


def _manifest(units=6, bench_level=None):
    return InstabilityManifestEntry(units=units, bench_level=bench_level)


def _write_dxf(directory: Path, rings=(SQUARE,), *, units=6, lines=0) -> bytes:
    doc = ezdxf.new("R2010")
    doc.header["$INSUNITS"] = units
    msp = doc.modelspace()
    for ring in rings:
        msp.add_polyline3d(list(ring), close=True)
    for _ in range(lines):
        msp.add_line((0, 0), (1, 1))
    target = directory / f"gen-{uuid.uuid4().hex}.dxf"
    doc.saveas(str(target))
    return target.read_bytes()


def _item(directory: Path, source: str, data: bytes) -> InstabilityUploadItem:
    path = directory / f"upload-{uuid.uuid4().hex}.bin"
    path.write_bytes(data)
    return InstabilityUploadItem(path=str(path), source_name=source)


def _real(directory: Path, which: str = "F12", source: str | None = None) -> InstabilityUploadItem:
    src = DXF_F12 if which == "F12" else DXF_F9
    return _item(directory, source or src.name, src.read_bytes())


def _issue_codes(issues) -> list[str]:
    return [issue.code if hasattr(issue, "code") else issue["code"] for issue in issues]


def _count(sql: str, params=()) -> int:
    conn = sqlite3.connect(str(db.DB_PATH))
    try:
        return conn.execute(sql, params).fetchone()[0]
    finally:
        conn.close()


def _run(coro):
    return asyncio.run(coro)


def _dispatch_inline(job) -> dict:
    worker._encode_job(job)
    try:
        result = child._dispatch({"operation": job.operation, "payload": job.payload})
    except Exception as exc:
        raise InstabilityWorkerError(child._code_of(exc)) from None
    return json.loads(json.dumps(result, allow_nan=False))


@pytest.fixture()
def inline_worker(monkeypatch):
    calls: list = []

    async def run(job, *, timeout_s=30.0, budget_wait_s=5.0):
        calls.append(job)
        return _dispatch_inline(job)

    monkeypatch.setattr(files, "run_instability_job", run)
    return calls


@pytest.fixture()
def no_worker(monkeypatch):
    async def run(job, *, timeout_s=30.0, budget_wait_s=5.0):
        raise AssertionError(f"el worker no debe ejecutarse: {job.operation}")

    monkeypatch.setattr(files, "run_instability_job", run)


def _seed_f9(directory: Path, sid: str):
    return _run(files.apply_files(sid, [_real(directory, "F9")], [_manifest(6)]))


def _db_item(source: str = "Otro.dxf") -> dict:
    return {
        "id": str(uuid.uuid4()),
        "source_file": source,
        "raw_data": uuid.uuid4().bytes,
        "importer_version": "instability-dxf.v2",
        "import_options": {"units": 6, "bench_level": None},
        "result": {"schema_version": "x", "importer_version": "x", "file": {}},
        "overlay": {"file_id": "x", "polygons": []},
    }


# ---------------------------------------------------------------------------
# Contracts of the error and the upload item
# ---------------------------------------------------------------------------


def test_files_error_is_value_error_with_uniform_attributes():
    error = InstabilityFilesError("INSTABILITY_X", 409, "conflicto")
    assert isinstance(error, ValueError)
    assert (error.code, error.status_code, error.message) == ("INSTABILITY_X", 409, "conflicto")
    assert error.issues == []


def test_files_error_issues_default_is_not_shared_between_instances():
    first = InstabilityFilesError("A", 422, "uno")
    first.issues.append({"index": 0, "source_file": None, "code": "C", "message": "m"})
    second = InstabilityFilesError("B", 409, "dos")
    assert second.issues == []


def test_upload_item_is_frozen_dataclass():
    item = InstabilityUploadItem(path="/tmp/x", source_name="Banco.dxf")
    assert dataclasses.is_dataclass(item)
    with pytest.raises(dataclasses.FrozenInstanceError):
        item.path = "/otro"  # type: ignore[misc]


# ---------------------------------------------------------------------------
# read_file_bank (B1 extension): one read transaction, no writes, no session creation
# ---------------------------------------------------------------------------


def test_read_file_bank_missing_session_is_empty_and_creates_nothing(api_isolated_db):
    ghost = str(uuid.uuid4())
    assert idb.read_file_bank(ghost) == {"revision": EMPTY_REVISION, "files": []}
    assert db.session_exists(ghost) is False


def test_read_file_bank_orders_by_stem_then_id_and_omits_raw_data(api_isolated_db):
    sid = db.create_session()
    idb.replace_files(sid, [_db_item("b.dxf"), _db_item("A.dxf")])
    bank = idb.read_file_bank(sid)
    assert [entry["stem_key"] for entry in bank["files"]] == ["a", "b"]
    assert bank["revision"] == idb.files_revision(sid)
    for entry in bank["files"]:
        assert "raw_data" not in entry
        assert set(entry) == {
            "id", "source_file", "stem_key", "sha256", "size_bytes", "importer_version",
            "import_options", "result", "overlay", "uploaded_at",
        }


def test_read_file_bank_rejects_non_strict_stored_json(api_isolated_db):
    from api.instability_db import InstabilityInputInvalid

    sid = db.create_session()
    idb.replace_files(sid, [_db_item()])
    conn = sqlite3.connect(str(db.DB_PATH))
    conn.execute("UPDATE instability_files SET result_json = '{\"x\": NaN}' WHERE session_id = ?", (sid,))
    conn.commit()
    conn.close()
    with pytest.raises(InstabilityInputInvalid):
        idb.read_file_bank(sid)


def test_read_file_bank_is_read_only(api_isolated_db, monkeypatch):
    sid = db.create_session()
    idb.replace_files(sid, [_db_item()])
    statements: list[str] = []
    original = db.get_connection

    def traced():
        conn = original()
        conn.set_trace_callback(statements.append)
        return conn

    monkeypatch.setattr(db, "get_connection", traced)
    idb.read_file_bank(sid)
    assert statements and not any(WRITE_SQL.match(text) for text in statements)


def test_read_file_bank_opt_out_drops_overlay_key_and_keeps_revision(api_isolated_db):
    sid = db.create_session()
    idb.replace_files(sid, [_db_item("a.dxf")])
    full = idb.read_file_bank(sid)
    lean = idb.read_file_bank(sid, include_overlay=False)
    assert all("overlay" in entry for entry in full["files"])
    assert all("overlay" not in entry for entry in lean["files"])
    assert lean["revision"] == full["revision"]
    assert lean["files"] == [{k: v for k, v in entry.items() if k != "overlay"} for entry in full["files"]]


# ---------------------------------------------------------------------------
# Preview
# ---------------------------------------------------------------------------


class TestPreview:
    def test_real_batch_reports_summaries_and_overlays_without_writes(
        self, tmp_path, inline_worker, api_isolated_db
    ):
        items = [_real(tmp_path, "F12"), _real(tmp_path, "F9")]
        resp = _run(files.preview_files(items, [_manifest(6), _manifest(6)]))

        assert isinstance(resp, InstabilityPreviewResponse)
        assert resp.can_apply is True and resp.issues == []
        assert [part.file.source_file for part in resp.files] == [F12_NAME, F9_NAME]
        assert [part.file.n_polygons for part in resp.files] == [4, 5]
        assert [len(part.overlay) for part in resp.files] == [4, 5]
        assert [part.file.sha256 for part in resp.files] == [
            hashlib.sha256(DXF_F12.read_bytes()).hexdigest(),
            hashlib.sha256(DXF_F9.read_bytes()).hexdigest(),
        ]
        assert [part.file.size_bytes for part in resp.files] == [DXF_F12.stat().st_size, DXF_F9.stat().st_size]
        for part in resp.files:
            assert part.file.uploaded_at is None
            assert part.file.import_options == _manifest(6)
            assert {polygon.file_id for polygon in part.overlay} == {part.file.id}
        assert len(inline_worker) == 1 and inline_worker[0].operation == "import"
        assert _count("SELECT COUNT(*) FROM instability_files") == 0

    def test_real_dxf_batch_reports_real_polygon_counts(self, tmp_path, inline_worker, api_isolated_db):
        f12, f9 = synthetic.source_paths("real")
        items = [_item(tmp_path, path.name, path.read_bytes()) for path in (f12, f9)]
        resp = _run(files.preview_files(items, [_manifest(6), _manifest(6)]))

        assert resp.can_apply is True and resp.issues == []
        assert [part.file.source_file for part in resp.files] == [F12_NAME, F9_NAME]
        assert [part.file.n_polygons for part in resp.files] == [4, 5]
        assert [len(part.overlay) for part in resp.files] == [4, 5]
        assert _count("SELECT COUNT(*) FROM instability_files") == 0

    def test_units_none_blocks_with_units_required_and_shows_declared_units(
        self, tmp_path, inline_worker
    ):
        declared = ezdxf.readfile(str(DXF_F9)).header.get("$INSUNITS")
        resp = _run(files.preview_files([_real(tmp_path, "F9")], [_manifest(None)]))
        part = resp.files[0]
        assert resp.can_apply is False and resp.issues == []
        assert part.can_apply is False
        assert part.overlay is None
        assert part.file.declared_units == declared
        assert _issue_codes(part.issues) == ["INSTABILITY_UNITS_REQUIRED"]

    def test_bench_level_null_without_name_token_warns_and_keeps_null(self, tmp_path, inline_worker):
        data = _write_dxf(tmp_path)
        resp = _run(files.preview_files([_item(tmp_path, "Banco_plano.dxf", data)], [_manifest(6, None)]))
        part = resp.files[0]
        assert resp.can_apply is True
        assert part.file.declared_bench_level is None
        assert "BENCH_LEVEL_UNKNOWN" in part.file.warnings
        assert all(polygon.declared_bench_level is None for polygon in part.overlay)

    @pytest.mark.parametrize(
        "source, accepted, expected",
        [
            ("C:\\datos\\Banco_A.DXF", True, "Banco_A.DXF"),
            ("carpeta/Banco_B.dxf", True, "Banco_B.dxf"),
            ("Banco_C.txt", False, None),
            (".dxf", False, None),
            ("", False, None),
            ("Banco\x00D.dxf", False, None),
            ("carpeta/", False, None),
        ],
    )
    def test_source_names_use_basename_and_reject_bad_names(
        self, tmp_path, inline_worker, source, accepted, expected
    ):
        data = _write_dxf(tmp_path)
        resp = _run(files.preview_files([_item(tmp_path, source, data)], [_manifest(6)]))
        if accepted:
            assert resp.can_apply is True
            assert resp.files[0].file.source_file == expected
        else:
            assert resp.can_apply is False
            assert "INSTABILITY_SOURCE_NAME_INVALID" in _issue_codes(resp.files[0].issues)
            assert inline_worker == []

    def test_limits_and_manifest_types_return_can_apply_false_without_worker(
        self, tmp_path, no_worker
    ):
        data = _write_dxf(tmp_path)
        one = _item(tmp_path, "Banco.dxf", data)
        too_many = [one] * 17
        resp = _run(files.preview_files(too_many, [_manifest(6)] * 17))
        assert resp.can_apply is False and resp.files == []
        assert _issue_codes(resp.issues) == ["INSTABILITY_TOO_MANY_FILES"]

        resp = _run(files.preview_files([one], [_manifest(6), _manifest(6)]))
        assert resp.can_apply is False and _issue_codes(resp.issues) == ["INSTABILITY_MANIFEST_MISMATCH"]

        resp = _run(files.preview_files([], []))
        assert resp.can_apply is False and _issue_codes(resp.issues) == ["INSTABILITY_BATCH_EMPTY"]

        bad_types = [
            InstabilityManifestEntry.model_construct(units="6", bench_level=None),
            {"units": 6, "bench_level": True},
        ]
        resp = _run(files.preview_files(
            [_item(tmp_path, "A.dxf", b"uno"), _item(tmp_path, "B.dxf", b"dos")], bad_types
        ))
        assert resp.can_apply is False
        assert [_issue_codes(part.issues) for part in resp.files] == [
            ["INSTABILITY_MANIFEST_INVALID"],
            ["INSTABILITY_MANIFEST_INVALID"],
        ]

    def test_duplicate_stem_casefold_and_content_reject_batch(self, tmp_path, no_worker):
        data = _write_dxf(tmp_path)
        resp = _run(files.preview_files(
            [_item(tmp_path, "Banco.dxf", data), _item(tmp_path, "banco.DXF", data)],
            [_manifest(6), _manifest(6)],
        ))
        assert resp.can_apply is False
        assert _issue_codes(resp.files[1].issues) == ["INSTABILITY_DUPLICATE_STEM", "INSTABILITY_DUPLICATE_CONTENT"]
        assert resp.files[0].issues == []

        resp = _run(files.preview_files(
            [_item(tmp_path, "Banco_1.dxf", data), _item(tmp_path, "Banco_2.dxf", data)],
            [_manifest(6), _manifest(6)],
        ))
        assert resp.can_apply is False
        assert _issue_codes(resp.files[1].issues) == ["INSTABILITY_DUPLICATE_CONTENT"]

    def test_zero_byte_and_oversized_files_are_rejected_before_worker(
        self, tmp_path, no_worker, monkeypatch
    ):
        empty = _item(tmp_path, "Vacio.dxf", b"")
        resp = _run(files.preview_files([empty], [_manifest(6)]))
        assert resp.can_apply is False
        assert _issue_codes(resp.files[0].issues) == ["INSTABILITY_FILE_EMPTY"]

        monkeypatch.setattr(files, "MAX_FILE_BYTES", 100)
        big = _item(tmp_path, "Grande.dxf", _write_dxf(tmp_path))
        resp = _run(files.preview_files([big], [_manifest(6)]))
        assert resp.can_apply is False
        assert _issue_codes(resp.files[0].issues) == ["INSTABILITY_FILE_TOO_LARGE"]

    def test_total_bytes_limit_is_a_global_issue(self, tmp_path, no_worker, monkeypatch):
        data = _write_dxf(tmp_path)
        monkeypatch.setattr(files, "MAX_TOTAL_BYTES", 1000)
        items = [_item(tmp_path, "Uno.dxf", data), _item(tmp_path, "Dos.dxf", data)]
        resp = _run(files.preview_files(items, [_manifest(6), _manifest(6)]))
        assert resp.can_apply is False and resp.files == []
        assert _issue_codes(resp.issues) == ["INSTABILITY_BATCH_TOO_LARGE"]

    def test_worker_domain_failure_is_global_issue_without_partial_parts(self, tmp_path, monkeypatch):
        async def failing(job, *, timeout_s=30.0, budget_wait_s=5.0):
            raise InstabilityWorkerError("DXF_INVALID", "archivo ilegible")

        monkeypatch.setattr(files, "run_instability_job", failing)
        resp = _run(files.preview_files([_real(tmp_path, "F12"), _real(tmp_path, "F9")], [_manifest(6)] * 2))
        assert resp.can_apply is False
        assert [(i.index, i.source_file, i.code) for i in resp.issues] == [(0, None, "DXF_INVALID")]
        for part in resp.files:
            assert part.file is None and part.overlay is None
            assert part.issues == [] and part.can_apply is False

    def test_worker_timeout_and_busy_propagate_as_typed_exceptions(self, tmp_path, monkeypatch):
        async def timeout(job, *, timeout_s=30.0, budget_wait_s=5.0):
            raise InstabilityTimeout()

        async def busy(job, *, timeout_s=30.0, budget_wait_s=5.0):
            raise InstabilityBusy()

        items = [_real(tmp_path, "F9")]
        monkeypatch.setattr(files, "run_instability_job", timeout)
        with pytest.raises(InstabilityTimeout):
            _run(files.preview_files(items, [_manifest(6)]))
        monkeypatch.setattr(files, "run_instability_job", busy)
        with pytest.raises(InstabilityBusy):
            _run(files.preview_files(items, [_manifest(6)]))

    def test_system_worker_errors_and_programming_errors_are_not_converted(self, tmp_path, monkeypatch):
        async def spawn_failed(job, *, timeout_s=30.0, budget_wait_s=5.0):
            raise InstabilityWorkerError("INSTABILITY_SPAWN_FAILED")

        async def broken(job, *, timeout_s=30.0, budget_wait_s=5.0):
            raise RuntimeError("bug de programación")

        items = [_real(tmp_path, "F9")]
        monkeypatch.setattr(files, "run_instability_job", spawn_failed)
        with pytest.raises(InstabilityWorkerError) as caught:
            _run(files.preview_files(items, [_manifest(6)]))
        assert caught.value.code == "INSTABILITY_SPAWN_FAILED"
        monkeypatch.setattr(files, "run_instability_job", broken)
        with pytest.raises(RuntimeError):
            _run(files.preview_files(items, [_manifest(6)]))

    @pytest.mark.parametrize("mutation", ["file_id", "sha256", "source_file"])
    def test_worker_result_that_disagrees_with_input_is_result_invalid(self, tmp_path, monkeypatch, mutation):
        async def tampered(job, *, timeout_s=30.0, budget_wait_s=5.0):
            result = _dispatch_inline(job)
            record = result["files"][0]
            if mutation == "file_id":
                record["file_id"] = str(uuid.uuid4())
            elif mutation == "sha256":
                record["encoded"]["file"]["sha256"] = "0" * 64
            else:
                record["encoded"]["file"]["source_file"] = "Otro.dxf"
            return result

        monkeypatch.setattr(files, "run_instability_job", tampered)
        with pytest.raises(InstabilityWorkerError) as caught:
            _run(files.preview_files([_real(tmp_path, "F9")], [_manifest(6)]))
        assert caught.value.code == "INSTABILITY_RESULT_INVALID"

    def test_worker_payload_uses_basename_units_bench_and_fresh_uuids(self, tmp_path, inline_worker):
        items = [_item(tmp_path, "C:\\datos\\Banco_A.DXF", _write_dxf(tmp_path))]
        _run(files.preview_files(items, [_manifest(6, 3000.0)]))
        payload = inline_worker[0].payload["files"][0]
        assert set(payload) == {"path", "source_name", "units", "bench_level", "file_id"}
        assert payload["path"] == items[0].path
        assert payload["source_name"] == "Banco_A.DXF"
        assert (payload["units"], payload["bench_level"]) == (6, 3000.0)
        assert str(uuid.UUID(payload["file_id"])) == payload["file_id"]


# ---------------------------------------------------------------------------
# Apply, reads and removals
# ---------------------------------------------------------------------------


class TestApplyAndRead:
    def test_apply_roundtrip_stores_exact_bytes_and_serves_nine_polygons(
        self, tmp_path, inline_worker, api_isolated_db
    ):
        sid = db.create_session()
        items = [_real(tmp_path, "F12"), _real(tmp_path, "F9")]
        manifests = [_manifest(6), _manifest(6)]
        preview = _run(files.preview_files(items, manifests))
        applied = _run(files.apply_files(sid, items, manifests))

        assert isinstance(applied, InstabilityFilesResponse)
        assert [entry.source_file for entry in applied.files] == [F12_NAME, F9_NAME]
        for expected, actual in zip(preview.files, applied.files):
            assert actual.model_dump(exclude={"id", "uploaded_at"}) == expected.file.model_dump(
                exclude={"id", "uploaded_at"}
            )
            assert actual.uploaded_at is not None

        listed = _run(files.get_files(sid))
        assert listed.revision == applied.revision
        assert listed.model_dump() == applied.model_dump()

        overlay = _run(files.get_overlay(sid))
        assert isinstance(overlay, InstabilityOverlayResponse)
        assert overlay.revision == applied.revision
        assert len(overlay.polygons) == 9
        assert {polygon.file_id for polygon in overlay.polygons} == {entry.id for entry in applied.files}

        for entry, path in zip(applied.files, (DXF_F12, DXF_F9)):
            stored = idb.get_file(sid, entry.id)
            assert stored["raw_data"] == path.read_bytes()
            assert stored["sha256"] == hashlib.sha256(path.read_bytes()).hexdigest()
        assert len(inline_worker) == 2  # una vez por preview y una por apply

    def test_apply_overrides_bench_level_on_summary_and_every_polygon(self, tmp_path, inline_worker, api_isolated_db):
        sid = db.create_session()
        applied = _run(files.apply_files(sid, [_real(tmp_path, "F12")], [_manifest(6, 3000.0)]))
        entry = applied.files[0]
        assert entry.declared_bench_level == 3000.0
        assert entry.bench_level_source == "user"
        overlay = _run(files.get_overlay(sid))
        assert {polygon.declared_bench_level for polygon in overlay.polygons} == {3000.0}

    def test_apply_null_bench_level_is_visible_null_with_warning(self, tmp_path, inline_worker, api_isolated_db):
        sid = db.create_session()
        data = _write_dxf(tmp_path)
        applied = _run(files.apply_files(sid, [_item(tmp_path, "Banco_plano.dxf", data)], [_manifest(6, None)]))
        assert applied.files[0].declared_bench_level is None
        assert "BENCH_LEVEL_UNKNOWN" in applied.files[0].warnings
        overlay = _run(files.get_overlay(sid))
        assert all(polygon.declared_bench_level is None for polygon in overlay.polygons)

    def test_apply_units_none_is_422_without_persisting_or_running_worker(
        self, tmp_path, inline_worker, api_isolated_db
    ):
        sid = db.create_session()
        with pytest.raises(InstabilityFilesError) as caught:
            _run(files.apply_files(sid, [_real(tmp_path, "F9")], [_manifest(None)]))
        assert caught.value.status_code == 422
        assert [issue["code"] for issue in caught.value.issues] == ["INSTABILITY_UNITS_REQUIRED"]
        assert caught.value.issues[0]["index"] == 0 and caught.value.issues[0]["source_file"] == F9_NAME
        assert inline_worker == []
        assert idb.list_files(sid) == []

    def test_apply_rejects_duplicate_batch_and_preserves_previous_bank(
        self, tmp_path, inline_worker, api_isolated_db
    ):
        sid = db.create_session()
        seeded = _seed_f9(tmp_path, sid)
        before = _run(files.get_files(sid))
        same = DXF_F12.read_bytes()
        items = [_item(tmp_path, "INES_F12_B3095_M18_M19.dxf", same),
                 _item(tmp_path, "ines_f12_b3095_m18_m19.DXF", same)]
        with pytest.raises(InstabilityFilesError) as caught:
            _run(files.apply_files(sid, items, [_manifest(6), _manifest(6)]))
        assert caught.value.status_code == 422
        after = _run(files.get_files(sid))
        assert after.revision == seeded.revision == before.revision
        assert after.model_dump() == before.model_dump()

    def test_apply_worker_domain_failure_is_422_and_keeps_previous_bank(
        self, tmp_path, monkeypatch, inline_worker, api_isolated_db
    ):
        sid = db.create_session()
        _seed_f9(tmp_path, sid)
        revision_before = _run(files.get_files(sid)).revision

        async def failing(job, *, timeout_s=30.0, budget_wait_s=5.0):
            raise InstabilityWorkerError("DXF_INVALID", "roto")

        monkeypatch.setattr(files, "run_instability_job", failing)
        with pytest.raises(InstabilityFilesError) as caught:
            _run(files.apply_files(sid, [_real(tmp_path, "F12")], [_manifest(6)]))
        assert caught.value.status_code == 422
        assert [(i["index"], i["source_file"], i["code"]) for i in caught.value.issues] == [(0, None, "DXF_INVALID")]
        assert _run(files.get_files(sid)).revision == revision_before

    def test_apply_without_polygons_is_422_and_persists_nothing(self, tmp_path, inline_worker, api_isolated_db):
        sid = db.create_session()
        data = _write_dxf(tmp_path, rings=(), lines=1)
        with pytest.raises(InstabilityFilesError) as caught:
            _run(files.apply_files(sid, [_item(tmp_path, "Sin_poligonos.dxf", data)], [_manifest(6)]))
        assert caught.value.status_code == 422
        assert "INSTABILITY_NO_POLYGONS" in [issue["code"] for issue in caught.value.issues]
        assert idb.list_files(sid) == []

    def test_apply_stale_expected_revision_is_409_before_worker(self, tmp_path, inline_worker, api_isolated_db):
        sid = db.create_session()
        _seed_f9(tmp_path, sid)
        inline_worker.clear()
        with pytest.raises(InstabilityFilesError) as caught:
            _run(files.apply_files(sid, [_real(tmp_path, "F12")], [_manifest(6)], expected_revision="0" * 64))
        assert caught.value.status_code == 409
        assert caught.value.code == "INPUTS_CHANGED"
        assert inline_worker == []

    def test_concurrent_write_during_import_is_detected_as_409_at_commit(
        self, tmp_path, monkeypatch, inline_worker, api_isolated_db
    ):
        sid = db.create_session()
        seeded = _seed_f9(tmp_path, sid)
        other = _db_item("Concurrente.dxf")

        async def racing(job, *, timeout_s=30.0, budget_wait_s=5.0):
            idb.replace_files(sid, [other])  # otro escritor confirma mientras importamos
            return _dispatch_inline(job)

        monkeypatch.setattr(files, "run_instability_job", racing)
        with pytest.raises(InstabilityFilesError) as caught:
            _run(files.apply_files(sid, [_real(tmp_path, "F12")], [_manifest(6)], expected_revision=seeded.revision))
        assert caught.value.status_code == 409
        assert [entry["id"] for entry in idb.list_files(sid)] == [other["id"]]

    @pytest.mark.parametrize("status", ["running", "processing"])
    def test_busy_pipeline_is_409_before_worker_and_persist(self, tmp_path, inline_worker, api_isolated_db, status):
        sid = db.create_session()
        _seed_f9(tmp_path, sid)
        db.update_process_status(sid, status)
        inline_worker.clear()
        before = _run(files.get_files(sid)).revision
        with pytest.raises(InstabilityFilesError) as caught:
            _run(files.apply_files(sid, [_real(tmp_path, "F12")], [_manifest(6)]))
        assert caught.value.status_code == 409
        assert caught.value.code == "INSTABILITY_PROCESS_BUSY"
        assert inline_worker == []
        assert _run(files.get_files(sid)).revision == before

    def test_missing_session_is_404_and_no_session_is_created(self, tmp_path, inline_worker, api_isolated_db):
        ghost = str(uuid.uuid4())
        with pytest.raises(InstabilityFilesError) as apply_error:
            _run(files.apply_files(ghost, [_real(tmp_path, "F9")], [_manifest(6)]))
        assert apply_error.value.status_code == 404
        with pytest.raises(InstabilityFilesError) as get_error:
            _run(files.get_files(ghost))
        assert get_error.value.status_code == 404
        with pytest.raises(InstabilityFilesError) as overlay_error:
            _run(files.get_overlay(ghost))
        assert overlay_error.value.status_code == 404
        with pytest.raises(InstabilityFilesError) as clear_error:
            _run(files.remove_all_files(ghost))
        assert clear_error.value.status_code == 404
        assert db.session_exists(ghost) is False

    def test_reads_never_call_worker_geometry_or_write_sql(self, tmp_path, inline_worker, api_isolated_db, monkeypatch):
        import shapely

        sid = db.create_session()
        _seed_f9(tmp_path, sid)
        inline_worker.clear()

        async def forbidden(job, *, timeout_s=30.0, budget_wait_s=5.0):
            raise AssertionError("GET no debe lanzar el worker")

        def no_geometry(*args, **kwargs):
            raise AssertionError("GET no debe triangular ni reparar geometría")

        monkeypatch.setattr(files, "run_instability_job", forbidden)
        monkeypatch.setattr(shapely, "constrained_delaunay_triangles", no_geometry)
        monkeypatch.setattr("api.instability_codec.plan_geometry", no_geometry)
        monkeypatch.setattr("api.instability_codec.build_file_overlay", no_geometry)

        statements: list[str] = []
        original = db.get_connection

        def traced():
            conn = original()
            conn.set_trace_callback(statements.append)
            return conn

        monkeypatch.setattr(db, "get_connection", traced)
        files_resp = _run(files.get_files(sid))
        overlay_resp = _run(files.get_overlay(sid))
        assert len(files_resp.files) == 1 and len(overlay_resp.polygons) == 5
        assert statements and not any(WRITE_SQL.match(text) for text in statements)

    def test_get_is_scoped_to_session_and_foreign_ids_are_indistinguishable(self, tmp_path, inline_worker, api_isolated_db):
        owner = db.create_session()
        other = db.create_session()
        applied = _seed_f9(tmp_path, owner)
        file_id = applied.files[0].id

        empty = _run(files.get_files(other))
        assert empty.files == [] and empty.revision == EMPTY_REVISION
        assert _run(files.get_overlay(other)).polygons == []

        with pytest.raises(InstabilityFilesError) as foreign:
            _run(files.remove_file(other, file_id))
        with pytest.raises(InstabilityFilesError) as unknown:
            _run(files.remove_file(other, str(uuid.uuid4())))
        assert (foreign.value.status_code, foreign.value.message) == (404, unknown.value.message)
        assert foreign.value.status_code == 404
        assert len(_run(files.get_files(owner)).files) == 1

    def test_remove_file_and_remove_all_return_state_and_honour_revision(self, tmp_path, inline_worker, api_isolated_db):
        sid = db.create_session()
        applied = _run(files.apply_files(sid, [_real(tmp_path, "F12"), _real(tmp_path, "F9")],
                                         [_manifest(6), _manifest(6)]))
        f9_id = next(entry.id for entry in applied.files if entry.source_file == F9_NAME)

        after_remove = _run(files.remove_file(sid, f9_id, expected_revision=applied.revision))
        assert [entry.source_file for entry in after_remove.files] == [F12_NAME]
        assert after_remove.revision != applied.revision
        assert _run(files.get_overlay(sid)).revision == after_remove.revision

        with pytest.raises(InstabilityFilesError) as stale:
            _run(files.remove_file(sid, applied.files[0].id, expected_revision=applied.revision))
        assert stale.value.status_code == 409

        cleared = _run(files.remove_all_files(sid, expected_revision=after_remove.revision))
        assert cleared.files == [] and cleared.revision == EMPTY_REVISION
        with pytest.raises(InstabilityFilesError) as stale_all:
            _run(files.remove_all_files(sid, expected_revision=after_remove.revision))
        assert stale_all.value.status_code == 409

    @pytest.mark.parametrize("column, value", [("result_json", "{"), ("sha256", "0" * 64)])
    def test_corrupt_or_mismatched_rows_require_reimport_on_every_read(
        self, tmp_path, inline_worker, api_isolated_db, column, value
    ):
        sid = db.create_session()
        applied = _seed_f9(tmp_path, sid)
        conn = sqlite3.connect(str(db.DB_PATH))
        conn.execute(f"UPDATE instability_files SET {column} = ? WHERE session_id = ?", (value, sid))
        conn.commit()
        conn.close()
        with pytest.raises(InstabilityFilesError) as listed:
            _run(files.get_files(sid))
        assert (listed.value.status_code, listed.value.code) == (422, "INSTABILITY_REIMPORT_REQUIRED")
        with pytest.raises(InstabilityFilesError) as overlay:
            _run(files.get_overlay(sid))
        assert overlay.value.code == "INSTABILITY_REIMPORT_REQUIRED"
        assert applied.files

    def test_legacy_importer_envelope_requires_reimport_not_silent_current(self, tmp_path, inline_worker, api_isolated_db):
        sid = db.create_session()
        applied = _seed_f9(tmp_path, sid)
        legacy = idb.get_file(sid, applied.files[0].id)["result"]
        legacy["importer_version"] = "instability-dxf.v1"
        conn = sqlite3.connect(str(db.DB_PATH))
        conn.execute("UPDATE instability_files SET result_json = ? WHERE session_id = ?",
                     (json.dumps(legacy), sid))
        conn.commit()
        conn.close()
        with pytest.raises(InstabilityFilesError) as caught:
            _run(files.get_files(sid))
        assert caught.value.code == "INSTABILITY_REIMPORT_REQUIRED"

    def test_overlay_with_invalid_polygon_shape_requires_reimport(self, tmp_path, inline_worker, api_isolated_db):
        sid = db.create_session()
        applied = _seed_f9(tmp_path, sid)
        broken = {"file_id": applied.files[0].id, "polygons": [{"instability_id": "x"}]}
        conn = sqlite3.connect(str(db.DB_PATH))
        conn.execute("UPDATE instability_files SET overlay_json = ? WHERE session_id = ?",
                     (json.dumps(broken), sid))
        conn.commit()
        conn.close()
        with pytest.raises(InstabilityFilesError) as caught:
            _run(files.get_overlay(sid))
        assert caught.value.code == "INSTABILITY_REIMPORT_REQUIRED"

    def test_stored_sources_survive_removal_of_caller_temp_files(self, tmp_path, inline_worker, api_isolated_db):
        sid = db.create_session()
        items = [_real(tmp_path, "F12"), _real(tmp_path, "F9")]
        _run(files.apply_files(sid, items, [_manifest(6), _manifest(6)]))
        for item in items:
            assert Path(item.path).exists()  # el servicio nunca borra temporales del llamador
            Path(item.path).unlink()
        listed = _run(files.get_files(sid))
        assert len(listed.files) == 2
        assert len(_run(files.get_overlay(sid)).polygons) == 9

    def test_real_spawn_worker_integration_single_file(self, tmp_path, api_isolated_db):
        sid = db.create_session()
        applied = _run(files.apply_files(sid, [_real(tmp_path, "F9")], [_manifest(6)]))
        assert applied.files[0].n_polygons == 5
        assert len(_run(files.get_overlay(sid)).polygons) == 5
        assert idb.get_file(sid, applied.files[0].id)["raw_data"] == DXF_F9.read_bytes()


# ---------------------------------------------------------------------------
# Overlay split: get_files never selects or parses overlay_json; get_overlay still does
# ---------------------------------------------------------------------------

# The trace reports expanded SQL. The revision digest is the only statement allowed to name
# overlay_json on a file read: it hashes the stored text and never parses it.
_DIGEST_HEAD = idb._REVISION_SQL.split(" WHERE ")[0]


def _trace_statements(monkeypatch) -> list[str]:
    statements: list[str] = []
    original = db.get_connection

    def traced():
        conn = original()
        conn.set_trace_callback(statements.append)
        return conn

    monkeypatch.setattr(db, "get_connection", traced)
    return statements


def _overlay_row_statements(statements: list[str]) -> list[str]:
    return [text for text in statements if "overlay_json" in text and not text.startswith(_DIGEST_HEAD)]


def _set_overlay_text(sid: str, text: str) -> None:
    conn = sqlite3.connect(str(db.DB_PATH))
    conn.execute("UPDATE instability_files SET overlay_json = ? WHERE session_id = ?", (text, sid))
    conn.commit()
    conn.close()


class TestOverlaySplit:
    def test_get_files_skips_overlay_sql_while_get_overlay_serves_nine(
        self, tmp_path, inline_worker, api_isolated_db, monkeypatch
    ):
        sid = db.create_session()
        _run(files.apply_files(sid, [_real(tmp_path, "F12"), _real(tmp_path, "F9")],
                               [_manifest(6), _manifest(6)]))
        statements = _trace_statements(monkeypatch)

        listed = _run(files.get_files(sid))
        assert len(listed.files) == 2
        assert _overlay_row_statements(statements) == []
        assert len([text for text in statements if text.startswith(_DIGEST_HEAD)]) == 1

        statements.clear()
        overlay = _run(files.get_overlay(sid))
        assert len(overlay.polygons) == 9
        assert len(_overlay_row_statements(statements)) == 1  # control: the trace does see overlay reads

    def test_invalid_overlay_json_is_not_parsed_by_get_files_but_get_overlay_rejects_it(
        self, tmp_path, inline_worker, api_isolated_db
    ):
        sid = db.create_session()
        applied = _run(files.apply_files(sid, [_real(tmp_path, "F12"), _real(tmp_path, "F9")],
                                         [_manifest(6), _manifest(6)]))
        _set_overlay_text(sid, "{not json")
        listed = _run(files.get_files(sid))
        assert [entry.source_file for entry in listed.files] == [F12_NAME, F9_NAME]
        with pytest.raises(InstabilityFilesError) as caught:
            _run(files.get_overlay(sid))
        assert (caught.value.status_code, caught.value.code) == (422, "INSTABILITY_REIMPORT_REQUIRED")
        # Mutations do not parse the overlay either: removing F9 leaves F12 with a corrupt overlay.
        f9_id = next(entry.id for entry in applied.files if entry.source_file == F9_NAME)
        after = _run(files.remove_file(sid, f9_id))
        assert [entry.source_file for entry in after.files] == [F12_NAME]


# ---------------------------------------------------------------------------
# SQLite contention: real BEGIN IMMEDIATE writer, short connector timeout, typed 503
# ---------------------------------------------------------------------------


def _short_timeout_connection() -> sqlite3.Connection:
    conn = sqlite3.connect(str(db.DB_PATH), timeout=0.05)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


class TestSqliteContention:
    @pytest.mark.parametrize("operation", ["remove_file", "remove_all", "apply"])
    def test_real_writer_lock_is_busy_503_bank_intact_and_retry_succeeds(
        self, tmp_path, inline_worker, api_isolated_db, monkeypatch, operation
    ):
        sid = db.create_session()
        seeded = _seed_f9(tmp_path, sid)
        before = _run(files.get_files(sid))
        file_id = seeded.files[0].id
        raw_before = idb.get_file(sid, file_id)["raw_data"]
        calls = {
            "remove_file": lambda: files.remove_file(sid, file_id, expected_revision=before.revision),
            "remove_all": lambda: files.remove_all_files(sid, expected_revision=before.revision),
            "apply": lambda: files.apply_files(
                sid, [_real(tmp_path, "F12")], [_manifest(6)], expected_revision=before.revision
            ),
        }
        expected_after = {"remove_file": [], "remove_all": [], "apply": [F12_NAME]}
        monkeypatch.setattr(db, "get_connection", _short_timeout_connection)

        writer = sqlite3.connect(str(db.DB_PATH), isolation_level=None)
        writer.execute("BEGIN IMMEDIATE")
        try:
            with pytest.raises(InstabilityFilesError) as caught:
                _run(calls[operation]())
            assert (caught.value.code, caught.value.status_code) == ("INSTABILITY_BUSY", 503)
            assert idb.files_revision(sid) == before.revision
            assert idb.get_file(sid, file_id)["raw_data"] == raw_before
        finally:
            writer.execute("ROLLBACK")
            writer.close()

        after = _run(calls[operation]())
        assert [entry.source_file for entry in after.files] == expected_after[operation]
        assert after.revision != before.revision

    def test_contention_after_commit_is_not_reported_as_retryable_busy(
        self, tmp_path, inline_worker, api_isolated_db, monkeypatch
    ):
        # The removal committed; a failing response read must not turn into a retryable 503.
        sid = db.create_session()
        seeded = _seed_f9(tmp_path, sid)

        def locked_read(_response):
            raise sqlite3.OperationalError("database is locked")

        monkeypatch.setattr(files, "_files_response", locked_read)
        with pytest.raises(sqlite3.OperationalError, match="database is locked"):
            _run(files.remove_file(sid, seeded.files[0].id))
        assert idb.list_files(sid) == []

    @pytest.mark.parametrize(
        "message, typed",
        [
            pytest.param("database is locked", True, id="busy-message"),
            pytest.param("database table is locked", True, id="locked-message"),
            pytest.param("disk I/O error", False, id="other-failure-propagates"),
        ],
    )
    def test_only_lock_contention_is_typed_other_operational_errors_propagate(
        self, tmp_path, inline_worker, api_isolated_db, monkeypatch, message, typed
    ):
        sid = db.create_session()
        seeded = _seed_f9(tmp_path, sid)

        def failing(*_args, **_kwargs):
            raise sqlite3.OperationalError(message)

        monkeypatch.setattr(idb, "delete_file", failing)
        if typed:
            with pytest.raises(InstabilityFilesError) as caught:
                _run(files.remove_file(sid, seeded.files[0].id))
            assert (caught.value.code, caught.value.status_code) == ("INSTABILITY_BUSY", 503)
        else:
            with pytest.raises(sqlite3.OperationalError, match="disk I/O error"):
                _run(files.remove_file(sid, seeded.files[0].id))
        assert len(idb.list_files(sid)) == 1
