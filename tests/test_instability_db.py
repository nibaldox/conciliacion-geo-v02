"""Tests for the SQLite store of instability DXF sources (B1)."""

import copy
import hashlib
import json
import sqlite3
import uuid

import pytest

import api.database as db
from api import instability_db as idb


def _new_item(source="Banco_1.dxf", raw=b"0\nSECTION\n0\nEOF\n", **overrides):
    item = {
        "id": str(uuid.uuid4()),
        "source_file": source,
        "raw_data": raw,
        "importer_version": "inestabilidad-1",
        "import_options": {"units": "m", "bench_level": 1500.5},
        "result": {
            "polygons": 1,
            "flags": [True, False, None],
            "zero": 0,
            "name": "Ñandú",
            "nested": {"empty": [], "neg": -0.5},
        },
        "overlay": {"vertices": [[1.5, -2.0], [3.0, 4.25]], "holes": [], "note": None},
    }
    item.update(overrides)
    return item


def _raw_conn():
    conn = sqlite3.connect(str(db.DB_PATH))
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def _count(sql, params=()):
    conn = _raw_conn()
    try:
        return conn.execute(sql, params).fetchone()[0]
    finally:
        conn.close()


def _ids(files):
    return [entry["id"] for entry in files]


def test_exception_types_are_value_errors():
    assert issubclass(idb.InstabilityRevisionConflict, ValueError)
    assert issubclass(idb.InstabilityDuplicateFile, ValueError)


def test_init_db_creates_instability_tables_and_is_idempotent(api_isolated_db):
    names = {
        row[0]
        for row in _raw_conn().execute(
            "SELECT name FROM sqlite_master WHERE type IN ('table', 'index')"
        )
    }
    assert {
        "instability_files",
        "instability_snapshots",
        "idx_instability_files_session",
    } <= names
    db.init_db()
    db.init_db()


def test_ensure_schema_migrates_legacy_sessions_db_and_cascades(tmp_path, monkeypatch):
    legacy = tmp_path / "legacy.db"
    raw = sqlite3.connect(str(legacy))
    raw.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, settings TEXT)")
    raw.execute("INSERT INTO sessions (id, settings) VALUES ('s-legacy', '{}')")
    raw.commit()
    raw.close()
    monkeypatch.setattr(db, "DB_PATH", legacy)

    conn = db.get_connection()
    try:
        idb.ensure_instability_schema(conn)
        idb.ensure_instability_schema(conn)
        conn.commit()
        assert conn.execute("SELECT settings FROM sessions").fetchone()[0] == "{}"
    finally:
        conn.close()

    idb.replace_files("s-legacy", [_new_item()])
    conn = db.get_connection()
    try:
        conn.execute(
            "INSERT INTO instability_snapshots "
            "(session_id, guard_fingerprint, crossing_fingerprint, payload_json) "
            "VALUES ('s-legacy', 'g', 'c', '{}')"
        )
        conn.commit()
        conn.execute("DELETE FROM sessions WHERE id = 's-legacy'")
        conn.commit()
    finally:
        conn.close()
    assert _count("SELECT COUNT(*) FROM instability_files") == 0
    assert _count("SELECT COUNT(*) FROM instability_snapshots") == 0


def test_session_delete_cascades_files_and_snapshot(api_isolated_db):
    sid = db.create_session()
    idb.replace_files(sid, [_new_item()])
    conn = _raw_conn()
    conn.execute(
        "INSERT INTO instability_snapshots "
        "(session_id, guard_fingerprint, crossing_fingerprint, payload_json) "
        "VALUES (?, 'g', 'c', '{}')",
        (sid,),
    )
    conn.execute("DELETE FROM sessions WHERE id = ?", (sid,))
    conn.commit()
    conn.close()
    assert _count("SELECT COUNT(*) FROM instability_files") == 0
    assert _count("SELECT COUNT(*) FROM instability_snapshots") == 0


def test_replace_then_list_returns_metadata_only_sorted_by_stem(api_isolated_db):
    sid = db.create_session()
    beta = _new_item("beta.dxf", b"B")
    alpha = _new_item("Alpha.DXF", b"A")
    result = idb.replace_files(sid, [beta, alpha])
    files = idb.list_files(sid)
    assert _ids(files) == [alpha["id"], beta["id"]]
    assert result["files"] == files
    assert set(files[0]) == {
        "id",
        "source_file",
        "stem_key",
        "sha256",
        "size_bytes",
        "importer_version",
        "import_options",
        "uploaded_at",
    }
    assert files[0]["source_file"] == "Alpha.DXF"
    assert files[0]["stem_key"] == "alpha"
    assert files[0]["sha256"] == hashlib.sha256(b"A").hexdigest()
    assert files[0]["size_bytes"] == 1


def test_get_file_roundtrips_bytes_and_json_values(api_isolated_db):
    sid = db.create_session()
    raw = bytes(range(256))
    item = _new_item("Banco 1.dxf", raw)
    idb.replace_files(sid, [item])
    got = idb.get_file(sid, item["id"])
    assert got["raw_data"] == raw
    assert got["result"] == item["result"]
    assert got["overlay"] == item["overlay"]
    assert got["import_options"] == item["import_options"]
    assert got["importer_version"] == item["importer_version"]
    assert got["size_bytes"] == 256
    assert got["result"]["flags"][1] is False
    assert got["result"]["flags"][2] is None
    assert got["result"]["zero"] == 0 and got["result"]["zero"] is not False
    assert got["overlay"]["holes"] == []


def test_get_file_missing_or_foreign_returns_none(api_isolated_db):
    sid = db.create_session()
    other = db.create_session()
    item = _new_item()
    idb.replace_files(sid, [item])
    assert idb.get_file(sid, str(uuid.uuid4())) is None
    assert idb.get_file(other, item["id"]) is None


def test_list_is_ordered_by_stem_key_then_id(api_isolated_db):
    sid = db.create_session()
    items = [_new_item("c.dxf", b"C"), _new_item("A.dxf", b"A"), _new_item("b.dxf", b"B")]
    idb.replace_files(sid, items)
    assert [entry["stem_key"] for entry in idb.list_files(sid)] == ["a", "b", "c"]


def test_replace_is_full_replacement(api_isolated_db):
    sid = db.create_session()
    idb.replace_files(sid, [_new_item("old.dxf", b"O")])
    fresh = _new_item("new.dxf", b"N")
    idb.replace_files(sid, [fresh])
    assert _ids(idb.list_files(sid)) == [fresh["id"]]


def test_delete_file_and_clear_files_report_outcome(api_isolated_db):
    sid = db.create_session()
    a = _new_item("a.dxf", b"A")
    b = _new_item("b.dxf", b"B")
    idb.replace_files(sid, [a, b])
    assert idb.delete_file(sid, a["id"]) is True
    assert idb.delete_file(sid, a["id"]) is False
    assert idb.clear_files(sid) == 1
    assert idb.clear_files(sid) == 0
    assert idb.list_files(sid) == []


def test_source_file_path_is_reduced_to_basename(api_isolated_db):
    sid = db.create_session()
    items = [
        _new_item("C:\\Obras\\Banco 1.DXF", b"1"),
        _new_item("dir/sub/Banco 2.dxf", b"2"),
        _new_item("Banco 3.dxf", b"3"),
    ]
    idb.replace_files(sid, items)
    got = {entry["source_file"]: entry["stem_key"] for entry in idb.list_files(sid)}
    assert got == {
        "Banco 1.DXF": "banco 1",
        "Banco 2.dxf": "banco 2",
        "Banco 3.dxf": "banco 3",
    }


def test_consistent_optional_metadata_is_accepted(api_isolated_db):
    sid = db.create_session()
    item = _new_item("Banco 9.dxf", b"NINE")
    item.update(
        sha256=hashlib.sha256(b"NINE").hexdigest(),
        size_bytes=4,
        stem_key="banco 9",
    )
    idb.replace_files(sid, [item])
    assert idb.get_file(sid, item["id"])["sha256"] == hashlib.sha256(b"NINE").hexdigest()


REJECTED_ITEM_OVERRIDES = [
    pytest.param({"raw_data": "texto"}, id="raw-str"),
    pytest.param({"raw_data": bytearray(b"x")}, id="raw-bytearray"),
    pytest.param({"id": "not-a-uuid"}, id="id-not-uuid"),
    pytest.param({"id": str(uuid.uuid4()).upper()}, id="id-not-canonical"),
    pytest.param({"id": 7}, id="id-int"),
    pytest.param({"unknown_field": 1}, id="unknown-field"),
    pytest.param({"importer_version": ""}, id="empty-importer-version"),
    pytest.param({"import_options": ["m"]}, id="options-not-dict"),
    pytest.param({"result": None}, id="result-none"),
    pytest.param({"overlay": "x"}, id="overlay-str"),
    pytest.param({"source_file": "dir/"}, id="source-without-basename"),
    pytest.param({"sha256": "0" * 64}, id="sha-mismatch"),
    pytest.param({"sha256": 123}, id="sha-not-str"),
    pytest.param({"size_bytes": 999}, id="size-mismatch"),
    pytest.param({"size_bytes": True, "raw_data": b"B"}, id="size-bool"),
    pytest.param({"stem_key": "otro"}, id="stem-mismatch"),
]


@pytest.mark.parametrize("override", REJECTED_ITEM_OVERRIDES)
def test_invalid_item_is_rejected_and_previous_bank_kept(api_isolated_db, override):
    sid = db.create_session()
    kept = _new_item("keep.dxf", b"K")
    idb.replace_files(sid, [kept])
    bad = _new_item("bad.dxf", b"B", **override)
    with pytest.raises(ValueError):
        idb.replace_files(sid, [bad])
    assert _ids(idb.list_files(sid)) == [kept["id"]]


def test_missing_required_field_is_rejected(api_isolated_db):
    sid = db.create_session()
    item = _new_item()
    del item["importer_version"]
    with pytest.raises(ValueError):
        idb.replace_files(sid, [item])


def test_items_must_be_a_list_of_mappings(api_isolated_db):
    sid = db.create_session()
    with pytest.raises(ValueError):
        idb.replace_files(sid, _new_item())
    with pytest.raises(ValueError):
        idb.replace_files(sid, ["not-a-mapping"])


def test_duplicate_stem_in_batch_is_rejected_and_previous_kept(api_isolated_db):
    sid = db.create_session()
    kept = _new_item("keep.dxf", b"K")
    idb.replace_files(sid, [kept])
    with pytest.raises(idb.InstabilityDuplicateFile):
        idb.replace_files(
            sid,
            [_new_item("Banco.dxf", b"1"), _new_item("banco.DXF", b"2")],
        )
    assert _ids(idb.list_files(sid)) == [kept["id"]]


def test_duplicate_sha_in_batch_is_rejected(api_isolated_db):
    sid = db.create_session()
    with pytest.raises(idb.InstabilityDuplicateFile):
        idb.replace_files(
            sid,
            [_new_item("uno.dxf", b"SAME"), _new_item("dos.dxf", b"SAME")],
        )
    assert idb.list_files(sid) == []


def test_duplicate_id_in_batch_is_rejected(api_isolated_db):
    sid = db.create_session()
    first = _new_item("uno.dxf", b"1")
    second = _new_item("dos.dxf", b"2", id=first["id"])
    with pytest.raises(ValueError):
        idb.replace_files(sid, [first, second])
    assert idb.list_files(sid) == []


def test_same_content_is_allowed_in_different_sessions(api_isolated_db):
    s1 = db.create_session()
    s2 = db.create_session()
    idb.replace_files(s1, [_new_item("Banco.dxf", b"same")])
    idb.replace_files(s2, [_new_item("Banco.dxf", b"same")])
    assert len(idb.list_files(s1)) == 1
    assert len(idb.list_files(s2)) == 1


def test_sessions_are_isolated_for_reads_and_deletes(api_isolated_db):
    s1 = db.create_session()
    s2 = db.create_session()
    a = _new_item("Banco.dxf", b"same")
    idb.replace_files(s1, [a])
    rev1 = idb.files_revision(s1)
    idb.replace_files(s2, [_new_item("Banco.dxf", b"same")])
    assert _ids(idb.list_files(s1)) == [a["id"]]
    assert idb.get_file(s2, a["id"]) is None
    assert idb.delete_file(s2, a["id"]) is False
    assert idb.clear_files(s2) == 1
    assert idb.files_revision(s1) == rev1
    assert idb.get_file(s1, a["id"])["raw_data"] == b"same"


@pytest.mark.parametrize("bad", [float("nan"), float("inf"), float("-inf")])
@pytest.mark.parametrize("field", ["result", "overlay", "import_options"])
def test_non_finite_json_is_rejected_before_delete(api_isolated_db, bad, field):
    sid = db.create_session()
    kept = _new_item("keep.dxf", b"K")
    idb.replace_files(sid, [kept])
    bad_item = _new_item("bad.dxf", b"B")
    bad_item[field] = {"nested": [1, {"x": bad}]}
    with pytest.raises(ValueError):
        idb.replace_files(sid, [bad_item])
    assert _ids(idb.list_files(sid)) == [kept["id"]]


@pytest.mark.parametrize(
    "value",
    [{1: "x"}, {"b": b"raw"}, {"s": {1, 2}}],
    ids=["int-key", "bytes-value", "set-value"],
)
def test_non_json_values_are_rejected_before_delete(api_isolated_db, value):
    sid = db.create_session()
    kept = _new_item("keep.dxf", b"K")
    idb.replace_files(sid, [kept])
    bad_item = _new_item("bad.dxf", b"B", result=value)
    with pytest.raises(ValueError):
        idb.replace_files(sid, [bad_item])
    assert _ids(idb.list_files(sid)) == [kept["id"]]


def test_stale_expected_revision_conflicts_and_keeps_rows(api_isolated_db):
    sid = db.create_session()
    rev = idb.replace_files(sid, [_new_item("a.dxf", b"A")])["revision"]
    idb.replace_files(sid, [_new_item("b.dxf", b"B")])
    before = idb.list_files(sid)
    with pytest.raises(idb.InstabilityRevisionConflict):
        idb.replace_files(sid, [_new_item("c.dxf", b"C")], expected_revision=rev)
    assert idb.list_files(sid) == before


def test_stale_revision_blocks_delete_and_clear(api_isolated_db):
    sid = db.create_session()
    a = _new_item("a.dxf", b"A")
    idb.replace_files(sid, [a])
    rev = idb.files_revision(sid)
    idb.replace_files(sid, [a, _new_item("b.dxf", b"B")])
    before = idb.list_files(sid)
    with pytest.raises(idb.InstabilityRevisionConflict):
        idb.delete_file(sid, a["id"], expected_revision=rev)
    with pytest.raises(idb.InstabilityRevisionConflict):
        idb.clear_files(sid, expected_revision=rev)
    assert idb.list_files(sid) == before


def test_current_expected_revision_allows_writes(api_isolated_db):
    sid = db.create_session()
    a = _new_item("a.dxf", b"A")
    idb.replace_files(sid, [a])
    assert idb.delete_file(sid, a["id"], expected_revision=idb.files_revision(sid)) is True
    idb.replace_files(sid, [_new_item("b.dxf", b"B")], expected_revision=idb.files_revision(sid))
    assert idb.clear_files(sid, expected_revision=idb.files_revision(sid)) == 1


@pytest.mark.parametrize(
    "change",
    [
        pytest.param(lambda it: it["import_options"].update(units="ft"), id="units"),
        pytest.param(lambda it: it["import_options"].update(bench_level=1510.0), id="bench"),
        pytest.param(lambda it: it["result"].update(polygons=2), id="result"),
        pytest.param(lambda it: it["overlay"]["vertices"].append([0.0, 0.0]), id="overlay"),
        pytest.param(lambda it: it.update(source_file="Otro.dxf"), id="name"),
        pytest.param(lambda it: it.update(id=str(uuid.uuid4())), id="id"),
    ],
)
def test_revision_changes_when_stored_inputs_change(api_isolated_db, change):
    sid = db.create_session()
    base = _new_item()
    rev0 = idb.replace_files(sid, [base])["revision"]
    changed = copy.deepcopy(base)
    change(changed)
    rev1 = idb.replace_files(sid, [changed])["revision"]
    assert rev1 != rev0
    assert rev1 == idb.files_revision(sid)


def test_identical_replace_keeps_revision_and_empty_revision_is_stable(api_isolated_db):
    sid = db.create_session()
    other = db.create_session()
    empty = idb.files_revision(sid)
    assert len(empty) == 64
    assert empty == idb.files_revision(other)
    assert idb.replace_files(sid, [])["revision"] == empty
    item = _new_item()
    rev = idb.replace_files(sid, [item])["revision"]
    assert idb.replace_files(sid, [item])["revision"] == rev == idb.files_revision(sid)
    assert idb.replace_files(sid, [])["revision"] == empty


def test_revision_hashes_overlay_text_without_parsing_it(api_isolated_db):
    sid = db.create_session()
    item = _new_item("Banco.dxf", b"O")
    rev = idb.replace_files(sid, [item])["revision"]
    conn = _raw_conn()
    conn.execute("UPDATE instability_files SET overlay_json = '{broken' WHERE session_id = ?", (sid,))
    conn.commit()
    conn.close()
    assert idb.files_revision(sid) != rev
    assert _ids(idb.list_files(sid)) == [item["id"]]


def test_database_failure_mid_batch_rolls_back_previous_bank(api_isolated_db):
    sid = db.create_session()
    kept = _new_item("keep.dxf", b"K")
    idb.replace_files(sid, [kept])
    before = idb.list_files(sid)
    conn = _raw_conn()
    conn.execute(
        "CREATE TRIGGER fail_bank BEFORE INSERT ON instability_files "
        "WHEN NEW.source_file = 'fail.dxf' "
        "BEGIN SELECT RAISE(ABORT, 'forced'); END"
    )
    conn.commit()
    conn.close()
    with pytest.raises(sqlite3.Error):
        idb.replace_files(
            sid,
            [_new_item("ok.dxf", b"O"), _new_item("fail.dxf", b"F")],
        )
    assert idb.list_files(sid) == before
    assert idb.get_file(sid, kept["id"])["raw_data"] == b"K"


def test_writes_to_missing_session_fail_without_creating_it(api_isolated_db):
    with pytest.raises(sqlite3.IntegrityError):
        idb.replace_files("ghost", [_new_item()])
    with pytest.raises(sqlite3.IntegrityError):
        idb.replace_files("ghost", [])
    assert _count("SELECT COUNT(*) FROM sessions WHERE id = ?", ("ghost",)) == 0
    assert _count("SELECT COUNT(*) FROM instability_files") == 0


def test_reads_and_missing_session_deletes_do_not_create_sessions(api_isolated_db):
    existing = db.create_session()
    sessions_before = _count("SELECT COUNT(*) FROM sessions")
    assert idb.list_files("ghost") == []
    assert idb.get_file("ghost", str(uuid.uuid4())) is None
    assert idb.files_revision("ghost") == idb.files_revision(existing)
    assert idb.load_snapshot("ghost") is None
    assert idb.delete_file("ghost", str(uuid.uuid4())) is False
    assert idb.clear_files("ghost") == 0
    assert _count("SELECT COUNT(*) FROM sessions") == sessions_before
    assert _count("SELECT COUNT(*) FROM sessions WHERE id = ?", ("ghost",)) == 0


def test_file_writes_never_touch_snapshot(api_isolated_db):
    sid = db.create_session()
    conn = _raw_conn()
    conn.execute(
        "INSERT INTO instability_snapshots "
        "(session_id, guard_fingerprint, crossing_fingerprint, payload_json) "
        "VALUES (?, 'g1', 'c1', '{\"a\": 1}')",
        (sid,),
    )
    conn.commit()
    conn.close()
    idb.replace_files(sid, [_new_item()])
    idb.clear_files(sid)
    snap = idb.load_snapshot(sid)
    assert snap["guard_fingerprint"] == "g1"
    assert snap["payload"] == {"a": 1}


def test_load_snapshot_is_none_without_row_and_decodes_payload(api_isolated_db):
    sid = db.create_session()
    assert idb.load_snapshot(sid) is None
    conn = _raw_conn()
    conn.execute(
        "INSERT INTO instability_snapshots "
        "(session_id, guard_fingerprint, crossing_fingerprint, payload_json) "
        "VALUES (?, 'g1', 'c1', ?)",
        (sid, json.dumps({"a": [1, None, False, 0]})),
    )
    conn.commit()
    conn.close()
    snap = idb.load_snapshot(sid)
    assert snap["session_id"] == sid
    assert snap["guard_fingerprint"] == "g1"
    assert snap["crossing_fingerprint"] == "c1"
    assert snap["created_at"]
    assert snap["payload"] == {"a": [1, None, False, 0]}
    assert snap["payload"]["a"][2] is False


def test_data_persists_on_disk_as_blob_and_survives_reopen(api_isolated_db):
    sid = db.create_session()
    item = _new_item("Banco 4.dxf", b"\x00\xff")
    idb.replace_files(sid, [item])
    conn = _raw_conn()
    try:
        assert conn.execute("SELECT typeof(raw_data) FROM instability_files").fetchone()[0] == "blob"
    finally:
        conn.close()
    assert idb.get_file(sid, item["id"])["raw_data"] == b"\x00\xff"


def test_get_results_returns_rows_in_id_order_after_reinsertion(api_isolated_db):
    sid = db.create_session()
    db.save_results(sid, [{"section": "A", "v": 1}, {"section": "B", "v": 2}])
    conn = db.get_connection()
    try:
        conn.execute("DELETE FROM results WHERE session_id = ? AND section_name = 'A'", (sid,))
        conn.execute(
            "INSERT INTO results (id, session_id, section_name, data) VALUES (1000, ?, 'A', ?)",
            (sid, json.dumps({"section": "A", "v": 3})),
        )
        conn.commit()
    finally:
        conn.close()
    assert db.get_results(sid) == [{"section": "B", "v": 2}, {"section": "A", "v": 3}]
    assert db.get_results(sid, "A") == [{"section": "A", "v": 3}]
