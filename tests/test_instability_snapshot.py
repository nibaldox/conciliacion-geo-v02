"""Tests for consistent analysis-input reads and the CAS-guarded snapshot store (B5a)."""

import json
import re
import sqlite3
import threading
import uuid

import pytest

import api.database as db
from api import instability_db as idb
from api.routers.process import _extraction_to_dict
from core import instability_crossing, instability_import
from core.profile_extract import BenchParams, ExtractionResult

HEX_A = "a" * 64
HEX_B = "b" * 64
SETTINGS_MARKER = "SETTINGS-BLOB-MARKER"
RAW_MARKER = b"RAW-BLOB-MARKER"
INPUT_KEYS = {
    "session_id",
    "process_status",
    "settings_version",
    "sections",
    "results",
    "design_extractions",
    "topo_extractions",
    "files",
    "files_revision",
    "guard_fingerprint",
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


def _new_item(source: str = "Banco_1.dxf", raw: bytes = RAW_MARKER + b"1", **overrides) -> dict:
    item = {
        "id": str(uuid.uuid4()),
        "source_file": source,
        "raw_data": raw,
        "importer_version": "instability-dxf.v2",
        "import_options": {"units": "m", "bench_level": 1500.5},
        "result": {"polygons": 1, "name": "Ñandú"},
        "overlay": {"vertices": [[1.5, -2.0]], "note": None},
    }
    item.update(overrides)
    return item


def _extraction(section: str, bench_number: int = 1) -> dict:
    params = BenchParams(bench_number, 3110.0, 1.0, 3095.0, 3.0, 15.0, 70.0, 8.0)
    return json.loads(json.dumps(_extraction_to_dict(ExtractionResult(section, "N", [params]))))


SEED_RESULTS = [
    {"section": "S1", "bench_num": 1, "type": "MATCH", "level": 3095.0},
    {"section": "S2", "bench_num": 2, "type": "EXTRA", "level": None},
]
SEED_SECTIONS = [
    {"name": "S1", "azimuth": 90.0},
    {"name": "S1", "azimuth": 90.0},
    {"name": "S2", "azimuth": 45.5},
]


def _seed(session_id: str) -> str:
    db.save_settings(session_id, {"process": {"step": 1}, "blob": SETTINGS_MARKER})
    db.save_sections(session_id, SEED_SECTIONS)
    db.save_results(session_id, SEED_RESULTS)
    db.save_extraction(session_id, "S1", "design", _extraction("S1"))
    db.save_extraction(session_id, "S1", "topo", _extraction("S1", 2))
    db.save_mesh(
        session_id,
        "design",
        "design.stl",
        data=RAW_MARKER * 4,
        n_vertices=3,
        n_faces=1,
        bounds={"x": 1.0},
        import_options={"units": "m"},
        import_report={"ok": True},
    )
    db.update_process_status(session_id, "complete", 2, 2, 2)
    idb.replace_files(
        session_id,
        [_new_item("Banco_1.dxf", RAW_MARKER + b"1"), _new_item("Banco_2.dxf", RAW_MARKER + b"2")],
    )
    return session_id


def _trace(monkeypatch) -> tuple[list, list]:
    statements: list = []
    opened: list = []
    real_get_connection = db.get_connection

    def traced():
        conn = real_get_connection()
        conn.set_trace_callback(statements.append)
        opened.append(conn)
        return conn

    monkeypatch.setattr(db, "get_connection", traced)
    return statements, opened


# The trace reports expanded SQL. Only the revision digest may mention overlay_json: it hashes the
# stored text to keep overlay changes covered, and never parses it.
_DIGEST_HEAD = idb._REVISION_SQL.split(" WHERE ")[0]


def _digest_statements(statements: list) -> list:
    return [s for s in statements if s.startswith(_DIGEST_HEAD)]


def _overlay_row_statements(statements: list) -> list:
    return [s for s in statements if "overlay_json" in s and not s.startswith(_DIGEST_HEAD)]


def _set_first_result(sid: str, _monkeypatch) -> None:
    _execute(
        "UPDATE results SET data = ? WHERE id = (SELECT MIN(id) FROM results WHERE session_id = ?)",
        (json.dumps({"section": "S1", "bench_num": 1, "type": "MISSING"}), sid),
    )


def _mutate_process_status(sid: str, _monkeypatch) -> None:
    db.update_process_status(sid, "running", 2, 2, 2)


def _mutate_process_progress(sid: str, _monkeypatch) -> None:
    db.update_process_status(sid, "complete", 1, 2, 1)


def _mutate_settings_version(sid: str, _monkeypatch) -> None:
    db.save_settings(sid, {"process": {"step": 1}, "blob": SETTINGS_MARKER})


def _mutate_sections(sid: str, _monkeypatch) -> None:
    db.save_sections(sid, [{"name": "S1", "azimuth": 91.0}])


def _mutate_results_reinserted(sid: str, _monkeypatch) -> None:
    db.save_results(sid, db.get_results(sid))


def _mutate_extraction_in_place(sid: str, _monkeypatch) -> None:
    _execute(
        "UPDATE extraction_cache SET data = ? WHERE session_id = ? AND type = 'design'",
        (json.dumps(_extraction("S1", 9)), sid),
    )


def _mutate_extraction_added(sid: str, _monkeypatch) -> None:
    db.save_extraction(sid, "S2", "topo", _extraction("S2"))


def _mutate_mesh_reuploaded(sid: str, _monkeypatch) -> None:
    db.save_mesh(
        sid,
        "design",
        "design.stl",
        data=RAW_MARKER * 4,
        n_vertices=3,
        n_faces=1,
        bounds={"x": 1.0},
        import_options={"units": "m"},
        import_report={"ok": True},
    )


def _mutate_mesh_options_in_place(sid: str, _monkeypatch) -> None:
    _execute(
        "UPDATE meshes SET import_options = ? WHERE session_id = ? AND type = 'design'",
        (json.dumps({"units": "ft"}), sid),
    )


def _mutate_mesh_report_in_place(sid: str, _monkeypatch) -> None:
    _execute(
        "UPDATE meshes SET import_report = ? WHERE session_id = ? AND type = 'design'",
        (json.dumps({"ok": False}), sid),
    )


def _mutate_mesh_uploaded_at_in_place(sid: str, _monkeypatch) -> None:
    _execute(
        "UPDATE meshes SET uploaded_at = '2030-01-01 00:00:00' WHERE session_id = ? AND type = 'design'",
        (sid,),
    )


def _mutate_mesh_length_in_place(sid: str, _monkeypatch) -> None:
    _execute("UPDATE meshes SET data = zeroblob(99) WHERE session_id = ? AND type = 'design'", (sid,))


def _mutate_files_replaced(sid: str, _monkeypatch) -> None:
    idb.replace_files(sid, [_new_item("Banco_3.dxf", b"C")])


def _mutate_file_result_in_place(sid: str, _monkeypatch) -> None:
    _execute(
        "UPDATE instability_files SET result_json = ? WHERE session_id = ? AND source_file = 'Banco_1.dxf'",
        (json.dumps({"polygons": 2}), sid),
    )


def _mutate_file_importer_in_place(sid: str, _monkeypatch) -> None:
    _execute(
        "UPDATE instability_files SET importer_version = 'instability-dxf.v3' WHERE session_id = ?",
        (sid,),
    )


def _mutate_importer_constant(_sid: str, monkeypatch) -> None:
    monkeypatch.setattr(instability_import, "IMPORTER_VERSION", "instability-dxf.v99")


def _mutate_crossing_constant(_sid: str, monkeypatch) -> None:
    monkeypatch.setattr(instability_crossing, "CROSSING_VERSION", "instability-crossing.v99")


def _mutate_storage_constant(_sid: str, monkeypatch) -> None:
    monkeypatch.setattr(idb, "STORAGE_VERSION", "instability-storage.v99")


MUTATIONS = [
    pytest.param(_set_first_result, id="result-row-updated-in-place"),
    pytest.param(_mutate_process_status, id="process-status"),
    pytest.param(_mutate_process_progress, id="process-progress"),
    pytest.param(_mutate_settings_version, id="settings-version"),
    pytest.param(_mutate_sections, id="sections"),
    pytest.param(_mutate_results_reinserted, id="results-reinserted"),
    pytest.param(_mutate_extraction_in_place, id="extraction-updated-in-place"),
    pytest.param(_mutate_extraction_added, id="extraction-added"),
    pytest.param(_mutate_mesh_reuploaded, id="mesh-reuploaded"),
    pytest.param(_mutate_mesh_options_in_place, id="mesh-import-options"),
    pytest.param(_mutate_mesh_report_in_place, id="mesh-import-report"),
    pytest.param(_mutate_mesh_uploaded_at_in_place, id="mesh-uploaded-at"),
    pytest.param(_mutate_mesh_length_in_place, id="mesh-data-length"),
    pytest.param(_mutate_files_replaced, id="files-replaced"),
    pytest.param(_mutate_file_result_in_place, id="file-result-in-place"),
    pytest.param(_mutate_file_importer_in_place, id="file-importer-in-place"),
    pytest.param(_mutate_importer_constant, id="importer-version-constant"),
    pytest.param(_mutate_crossing_constant, id="crossing-version-constant"),
    pytest.param(_mutate_storage_constant, id="storage-version-constant"),
]


def test_exception_types_and_storage_version_are_declared():
    assert issubclass(idb.InstabilityInputInvalid, ValueError)
    assert idb.INSTABILITY_INPUT_INVALID == "INSTABILITY_INPUT_INVALID"
    assert idb.STORAGE_VERSION == "instability-storage.v1"


def test_read_missing_session_returns_none_and_creates_nothing(api_isolated_db):
    _seed(db.create_session())
    before = _table_counts()
    assert idb.read_analysis_inputs("ghost") is None
    assert _table_counts() == before
    assert _scalar("SELECT COUNT(*) FROM sessions WHERE id = 'ghost'") == 0


def test_read_empty_session_returns_stable_empty_inputs(api_isolated_db):
    sid = db.create_session()
    inputs = idb.read_analysis_inputs(sid)
    assert set(inputs) == INPUT_KEYS
    assert inputs["process_status"] == "idle"
    assert inputs["settings_version"] == 0
    assert inputs["sections"] == []
    assert inputs["results"] == []
    assert inputs["design_extractions"] == {}
    assert inputs["topo_extractions"] == {}
    assert inputs["files"] == []
    assert inputs["files_revision"] == idb.files_revision(sid)
    assert len(inputs["guard_fingerprint"]) == 64
    assert idb.read_analysis_inputs(sid) == inputs


def test_read_returns_parsed_inputs_in_canonical_order(api_isolated_db):
    sid = _seed(db.create_session())
    inputs = idb.read_analysis_inputs(sid)
    assert set(inputs) == INPUT_KEYS
    assert inputs["session_id"] == sid
    assert inputs["process_status"] == "complete"
    assert inputs["settings_version"] == 1
    assert inputs["sections"] == SEED_SECTIONS
    assert inputs["results"] == SEED_RESULTS
    assert inputs["design_extractions"] == {"S1": _extraction("S1")}
    assert inputs["topo_extractions"] == {"S1": _extraction("S1", 2)}
    assert inputs["files_revision"] == idb.files_revision(sid)
    files = inputs["files"]
    assert [entry["source_file"] for entry in files] == ["Banco_1.dxf", "Banco_2.dxf"]
    assert [{k: v for k, v in entry.items() if k not in ("result", "overlay")} for entry in files] == (
        idb.list_files(sid)
    )
    assert all("raw_data" not in entry for entry in files)
    assert all("overlay" not in entry for entry in files)
    assert files[0]["result"] == {"polygons": 1, "name": "Ñandú"}
    with_overlay = idb.read_analysis_inputs(sid, include_overlay=True)
    assert with_overlay["files"][0]["overlay"] == {"vertices": [[1.5, -2.0]], "note": None}
    assert with_overlay["guard_fingerprint"] == inputs["guard_fingerprint"]


def test_read_is_one_snapshot_transaction_without_raw_or_settings_blobs(api_isolated_db, monkeypatch):
    sid = _seed(db.create_session())
    statements, opened = _trace(monkeypatch)
    inputs = idb.read_analysis_inputs(sid)
    assert len(opened) == 1
    assert statements[0] == "BEGIN"
    assert statements[-1] == "COMMIT"
    assert statements.count("BEGIN") == 1
    assert statements.count("COMMIT") == 1
    assert not any("raw_data" in statement for statement in statements)
    assert not any(re.search(r"\bsettings\b", s, re.IGNORECASE) for s in statements)
    assert not any(
        re.search(r"\bdata\b", statement.replace("length(data)", ""))
        for statement in statements
        if "FROM meshes" in statement
    )
    serialized = json.dumps(inputs)
    assert SETTINGS_MARKER not in serialized
    assert RAW_MARKER.decode() not in serialized


def test_default_analysis_read_never_selects_or_parses_overlay(api_isolated_db, monkeypatch):
    sid = _seed(db.create_session())
    statements, _opened = _trace(monkeypatch)
    inputs = idb.read_analysis_inputs(sid)
    assert _overlay_row_statements(statements) == []
    assert len(_digest_statements(statements)) == 1
    assert all("overlay" not in entry for entry in inputs["files"])


def test_corrupt_overlay_text_changes_guard_but_only_include_overlay_rejects_it(api_isolated_db):
    sid = _seed(db.create_session())
    guard = idb.read_analysis_inputs(sid)["guard_fingerprint"]
    _execute("UPDATE instability_files SET overlay_json = '{not json' WHERE session_id = ?", (sid,))
    lean = idb.read_analysis_inputs(sid)
    assert lean["guard_fingerprint"] != guard
    assert [entry["source_file"] for entry in lean["files"]] == ["Banco_1.dxf", "Banco_2.dxf"]
    with pytest.raises(idb.InstabilityInputInvalid, match="^INSTABILITY_INPUT_INVALID"):
        idb.read_analysis_inputs(sid, include_overlay=True)


def test_save_cas_under_lock_never_parses_overlay(api_isolated_db, monkeypatch):
    sid = _seed(db.create_session())
    _execute("UPDATE instability_files SET overlay_json = '{not json' WHERE session_id = ?", (sid,))
    guard = idb.read_analysis_inputs(sid)["guard_fingerprint"]
    statements, _opened = _trace(monkeypatch)
    saved = idb.save_snapshot(sid, expected_guard=guard, crossing_fingerprint=HEX_A, payload={"v": 1})
    assert saved["guard_fingerprint"] == guard
    assert statements[0] == "BEGIN IMMEDIATE" and statements[-1] == "COMMIT"
    assert _overlay_row_statements(statements) == []
    assert len(_digest_statements(statements)) == 1
    assert idb.load_snapshot(sid)["payload"] == {"v": 1}


def test_reads_leave_every_table_and_session_row_unchanged(api_isolated_db):
    sid = _seed(db.create_session())
    counts = _table_counts()
    session_row = _rows("SELECT * FROM sessions WHERE id = ?", (sid,))
    for _ in range(3):
        idb.read_analysis_inputs(sid)
    assert _table_counts() == counts
    assert _rows("SELECT * FROM sessions WHERE id = ?", (sid,)) == session_row


def test_read_guard_is_deterministic_for_unchanged_inputs(api_isolated_db):
    sid = _seed(db.create_session())
    assert idb.read_analysis_inputs(sid) == idb.read_analysis_inputs(sid)


def test_settings_blob_content_is_represented_only_by_settings_version(api_isolated_db):
    sid = _seed(db.create_session())
    guard = idb.read_analysis_inputs(sid)["guard_fingerprint"]
    _execute("UPDATE sessions SET settings = ? WHERE id = ?", ('{"changed": true}', sid))
    assert idb.read_analysis_inputs(sid)["guard_fingerprint"] == guard


@pytest.mark.parametrize("mutate", MUTATIONS)
def test_guard_changes_when_stored_input_changes(api_isolated_db, monkeypatch, mutate):
    sid = _seed(db.create_session())
    before = idb.read_analysis_inputs(sid)
    mutate(sid, monkeypatch)
    after = idb.read_analysis_inputs(sid)
    assert after["guard_fingerprint"] != before["guard_fingerprint"]


def test_other_session_changes_do_not_change_guard_or_snapshot(api_isolated_db):
    first = _seed(db.create_session())
    second = _seed(db.create_session())
    guard_first = idb.read_analysis_inputs(first)["guard_fingerprint"]
    guard_second = idb.read_analysis_inputs(second)["guard_fingerprint"]
    assert guard_first != guard_second
    idb.save_snapshot(first, expected_guard=guard_first, crossing_fingerprint=HEX_A, payload={"v": 1})
    db.save_results(second, [{"section": "S9"}])
    idb.replace_files(second, [])
    assert idb.read_analysis_inputs(first)["guard_fingerprint"] == guard_first
    assert idb.load_snapshot(first) is not None
    assert idb.read_analysis_inputs(second)["guard_fingerprint"] != guard_second


def test_save_publishes_current_guard_and_reads_back_exact_shape(api_isolated_db):
    sid = _seed(db.create_session())
    inputs = idb.read_analysis_inputs(sid)
    saved = idb.save_snapshot(
        sid,
        expected_guard=inputs["guard_fingerprint"],
        crossing_fingerprint=HEX_A,
        payload={"rows": [{"flag": None}], "n": 0},
    )
    assert set(saved) == {"session_id", "guard_fingerprint", "crossing_fingerprint", "payload", "created_at"}
    assert saved["session_id"] == sid
    assert saved["guard_fingerprint"] == inputs["guard_fingerprint"]
    assert saved["crossing_fingerprint"] == HEX_A
    assert saved["payload"] == {"rows": [{"flag": None}], "n": 0}
    assert saved["created_at"]
    assert idb.load_snapshot(sid) == saved


@pytest.mark.parametrize("mutate", MUTATIONS)
def test_save_rejects_stale_guard_and_keeps_previous_snapshot(api_isolated_db, monkeypatch, mutate):
    sid = _seed(db.create_session())
    guard = idb.read_analysis_inputs(sid)["guard_fingerprint"]
    previous = idb.save_snapshot(sid, expected_guard=guard, crossing_fingerprint=HEX_B, payload={"version": 1})
    mutate(sid, monkeypatch)
    with pytest.raises(idb.InstabilityRevisionConflict):
        idb.save_snapshot(sid, expected_guard=guard, crossing_fingerprint=HEX_A, payload={"version": 2})
    assert idb.load_snapshot(sid) == previous
    assert _scalar("SELECT COUNT(*) FROM instability_snapshots") == 1


def test_save_upserts_one_row_and_refreshes_created_at(api_isolated_db):
    sid = _seed(db.create_session())
    guard = idb.read_analysis_inputs(sid)["guard_fingerprint"]
    first = idb.save_snapshot(sid, expected_guard=guard, crossing_fingerprint=HEX_A, payload={"v": 1})
    _execute("UPDATE instability_snapshots SET created_at = '2001-01-01 00:00:00' WHERE session_id = ?", (sid,))
    second = idb.save_snapshot(sid, expected_guard=guard, crossing_fingerprint=HEX_B, payload={"v": 2})
    assert first["payload"] == {"v": 1}
    assert _scalar("SELECT COUNT(*) FROM instability_snapshots") == 1
    assert second["payload"] == {"v": 2}
    assert second["crossing_fingerprint"] == HEX_B
    assert second["created_at"] != "2001-01-01 00:00:00"
    assert idb.load_snapshot(sid) == second


def test_save_does_not_mutate_inputs_or_add_history(api_isolated_db):
    sid = _seed(db.create_session())
    inputs_before = idb.read_analysis_inputs(sid)
    counts_before = _table_counts()
    guard = inputs_before["guard_fingerprint"]
    idb.save_snapshot(sid, expected_guard=guard, crossing_fingerprint=HEX_A, payload={"v": 1})
    idb.save_snapshot(sid, expected_guard=guard, crossing_fingerprint=HEX_A, payload={"v": 2})
    assert _table_counts() == {**counts_before, "instability_snapshots": 1}
    assert idb.read_analysis_inputs(sid) == inputs_before


def test_save_uses_one_immediate_transaction_and_never_the_public_reader(api_isolated_db, monkeypatch):
    sid = _seed(db.create_session())
    guard = idb.read_analysis_inputs(sid)["guard_fingerprint"]

    def forbidden(*_args, **_kwargs):
        raise AssertionError("save_snapshot must not call read_analysis_inputs")

    monkeypatch.setattr(idb, "read_analysis_inputs", forbidden)
    statements, opened = _trace(monkeypatch)
    saved = idb.save_snapshot(sid, expected_guard=guard, crossing_fingerprint=HEX_A, payload={"v": 1})
    assert len(opened) == 1
    assert statements[0] == "BEGIN IMMEDIATE"
    assert statements[-1] == "COMMIT"
    assert statements.count("BEGIN IMMEDIATE") == 1
    assert statements.count("COMMIT") == 1
    assert saved["guard_fingerprint"] == guard


@pytest.mark.parametrize(
    "override",
    [
        pytest.param({"expected_guard": "A" * 64}, id="guard-uppercase"),
        pytest.param({"expected_guard": "a" * 63}, id="guard-short"),
        pytest.param({"expected_guard": "g" * 64}, id="guard-not-hex"),
        pytest.param({"expected_guard": None}, id="guard-none"),
        pytest.param({"crossing_fingerprint": "B" * 64}, id="crossing-uppercase"),
        pytest.param({"crossing_fingerprint": "b" * 65}, id="crossing-long"),
        pytest.param({"crossing_fingerprint": 123}, id="crossing-not-text"),
        pytest.param({"payload": {"x": float("nan")}}, id="payload-nan"),
        pytest.param({"payload": {"x": float("inf")}}, id="payload-inf"),
        pytest.param({"payload": {"x": {"y": -float("inf")}}}, id="payload-nested-inf"),
        pytest.param({"payload": [1, 2]}, id="payload-list"),
        pytest.param({"payload": {1: "int key"}}, id="payload-non-string-key"),
    ],
)
def test_save_rejects_invalid_arguments_before_writing(api_isolated_db, override):
    sid = _seed(db.create_session())
    args = {"expected_guard": HEX_A, "crossing_fingerprint": HEX_B, "payload": {"v": 1}}
    args.update(override)
    with pytest.raises(ValueError):
        idb.save_snapshot(sid, **args)
    assert idb.load_snapshot(sid) is None


def test_save_rejects_empty_session_id(api_isolated_db):
    with pytest.raises(ValueError):
        idb.save_snapshot("", expected_guard=HEX_A, crossing_fingerprint=HEX_B, payload={})


def test_save_to_missing_session_fails_without_creating_it(api_isolated_db):
    before = _table_counts()
    with pytest.raises(sqlite3.IntegrityError):
        idb.save_snapshot("ghost", expected_guard=HEX_A, crossing_fingerprint=HEX_B, payload={})
    assert _table_counts() == before


def test_deleting_session_removes_snapshot_and_files(api_isolated_db):
    sid = _seed(db.create_session())
    guard = idb.read_analysis_inputs(sid)["guard_fingerprint"]
    idb.save_snapshot(sid, expected_guard=guard, crossing_fingerprint=HEX_A, payload={"v": 1})
    _execute("DELETE FROM sessions WHERE id = ?", (sid,))
    assert _scalar("SELECT COUNT(*) FROM instability_snapshots") == 0
    assert _scalar("SELECT COUNT(*) FROM instability_files") == 0
    assert idb.read_analysis_inputs(sid) is None


@pytest.mark.parametrize(
    "corrupt",
    [
        pytest.param(
            "UPDATE results SET data = '{\"section\":\"S1\",\"v\":NaN}' "
            "WHERE id = (SELECT MIN(id) FROM results)",
            id="result-nan",
        ),
        pytest.param(
            "UPDATE results SET data = '{\"section\":\"S1\",\"v\":1e400}' "
            "WHERE id = (SELECT MIN(id) FROM results)",
            id="result-overflow",
        ),
        pytest.param(
            "UPDATE results SET data = '[1,2]' WHERE id = (SELECT MIN(id) FROM results)",
            id="result-not-object",
        ),
        pytest.param("UPDATE results SET data = '{not json' WHERE id = (SELECT MIN(id) FROM results)", id="malformed"),
        pytest.param("UPDATE extraction_cache SET data = '{\"v\":Infinity}' WHERE type = 'design'", id="extraction-inf"),
        pytest.param(
            "UPDATE sessions SET sections = '[{\"name\":\"S1\",\"a\":-Infinity}]'",
            id="sections-inf",
        ),
        pytest.param(
            "UPDATE instability_files SET result_json = '{\"polygons\":NaN}'",
            id="file-result-nan",
        ),
    ],
)
def test_legacy_non_strict_json_raises_input_invalid_and_never_publishes(api_isolated_db, corrupt):
    sid = _seed(db.create_session())
    _execute(corrupt)
    with pytest.raises(idb.InstabilityInputInvalid, match="^INSTABILITY_INPUT_INVALID"):
        idb.read_analysis_inputs(sid)
    with pytest.raises(idb.InstabilityInputInvalid):
        idb.save_snapshot(sid, expected_guard=HEX_A, crossing_fingerprint=HEX_B, payload={"v": 1})
    assert idb.load_snapshot(sid) is None


def test_writer_committed_between_read_and_save_is_rejected(api_isolated_db):
    sid = _seed(db.create_session())
    read_done = threading.Event()
    written = threading.Event()
    errors: list = []

    def writer() -> None:
        try:
            assert read_done.wait(10)
            db.save_results(sid, [{"section": "S1", "bench_num": 7}])
        except BaseException as exc:
            errors.append(exc)
        finally:
            written.set()

    thread = threading.Thread(target=writer)
    thread.start()
    try:
        guard = idb.read_analysis_inputs(sid)["guard_fingerprint"]
        read_done.set()
        assert written.wait(10)
    finally:
        thread.join(10)
    assert errors == []
    with pytest.raises(idb.InstabilityRevisionConflict):
        idb.save_snapshot(sid, expected_guard=guard, crossing_fingerprint=HEX_A, payload={"v": 1})
    assert idb.load_snapshot(sid) is None


def test_barrier_race_publishes_only_guard_current_at_commit(api_isolated_db):
    rounds = 12
    outcomes = []
    for _ in range(rounds):
        sid = _seed(db.create_session())
        guard = idb.read_analysis_inputs(sid)["guard_fingerprint"]
        barrier = threading.Barrier(2)
        result: dict = {}

        def publish() -> None:
            barrier.wait(10)
            try:
                result["saved"] = idb.save_snapshot(
                    sid, expected_guard=guard, crossing_fingerprint=HEX_A, payload={"v": 1}
                )
            except idb.InstabilityRevisionConflict as exc:
                result["conflict"] = exc
            except BaseException as exc:
                result["error"] = exc

        def mutate() -> None:
            barrier.wait(10)
            db.save_results(sid, [{"section": "S1", "bench_num": 8}])

        threads = [threading.Thread(target=publish), threading.Thread(target=mutate)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(30)
        assert not any(thread.is_alive() for thread in threads)
        assert "error" not in result
        assert len(result) == 1
        snapshot = idb.load_snapshot(sid)
        if "saved" in result:
            assert snapshot["guard_fingerprint"] == guard
            outcomes.append("saved")
        else:
            assert snapshot is None
            outcomes.append("conflict")
        assert idb.read_analysis_inputs(sid)["guard_fingerprint"] != guard
    assert len(outcomes) == rounds


def test_concurrent_reads_see_whole_result_batches_under_wal(api_isolated_db, monkeypatch):
    sid = _seed(db.create_session())
    assert _scalar("PRAGMA journal_mode") == "wal"
    opened: list = []
    real_get_connection = db.get_connection

    def tracked():
        conn = real_get_connection()
        opened.append(conn)
        return conn

    monkeypatch.setattr(db, "get_connection", tracked)
    failures: list = []
    observed: list = []
    lock = threading.Lock()

    def writer() -> None:
        try:
            for batch in range(20):
                db.save_results(sid, [{"section": "S1", "batch": batch, "i": i} for i in range(3)])
        except BaseException as exc:
            failures.append(exc)

    def reader() -> None:
        try:
            for _ in range(15):
                inputs = idb.read_analysis_inputs(sid)
                batches = {entry.get("batch") for entry in inputs["results"]}
                assert len(inputs["results"]) in (2, 3)
                assert len(batches) == 1
                assert len(inputs["guard_fingerprint"]) == 64
                with lock:
                    observed.append(inputs["guard_fingerprint"])
        except BaseException as exc:
            failures.append(exc)

    threads = [threading.Thread(target=writer)] + [threading.Thread(target=reader) for _ in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(60)
    assert not any(thread.is_alive() for thread in threads)
    assert failures == []
    assert len(observed) == 60
    for conn in opened:
        with pytest.raises(sqlite3.ProgrammingError):
            conn.execute("SELECT 1")
