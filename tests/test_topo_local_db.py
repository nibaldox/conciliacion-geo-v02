"""F3.1a: tablas de topografía local (C5), CRUD, regla de ``kind`` y retención."""

from __future__ import annotations

import sqlite3

import numpy as np
import pytest

import api.database as db
from api.topo_local_contract import (
    CUTTER_VERSION,
    EngineInfo,
    PlanGrid,
    TopoLocalRegister,
    TpfItem,
    plan_grid_key,
)

SHA_A = "a" * 64
SHA_B = "b" * 64
KEY_1 = "1" * 32
KEY_2 = "2" * 32
KEY_3 = "3" * 32
OLD = "2020-01-01 00:00:00"


@pytest.fixture()
def conn(api_isolated_db):
    c = db.get_connection()
    yield c
    c.close()


def _register(sha: str = SHA_A, filename: str = "topo.stl") -> dict:
    return {
        "sha256": sha,
        "filename": filename,
        "size_bytes": 1234,
        "n_vertices": 10,
        "n_faces": 20,
        "bounds": {"xmin": 0, "xmax": 1, "ymin": 2, "ymax": 3, "zmin": 4, "zmax": 5},
        "engine": {"kind": "wasm", "version": "0.1.0", "fp_mode": 26},
    }


def _item(key: str, n: int = 3, *, status: str = "ok", base: float = 0.0, warnings=None) -> TpfItem:
    if status == "failed":
        return TpfItem(section_key=key, status="failed", warnings=list(warnings or ["no_section_intersection"]))
    d = np.arange(n, dtype=np.float64) + base
    z = d * 2.0 + 100.0
    return TpfItem(section_key=key, status="ok", warnings=list(warnings or []), distances=d, elevations=z)


def _session(sid: str = "s1") -> str:
    return db.get_or_create_session(sid)


def _count(conn, table: str, sid: str = "s1") -> int:
    return conn.execute(f"SELECT count(*) FROM {table} WHERE session_id = ?", (sid,)).fetchone()[0]


def _seed_derived(sid: str = "s1") -> None:
    """results + extraction_cache + heatmap + profiles + grid."""
    db.save_results(sid, [{"section": "S-1", "x": 1}])
    db.save_extraction(sid, "S-1", "topo", {"a": 1})
    db.save_horizontal_deviation(sid, "sector", "k1", {"p": 1}, {"payload": 1})
    db.save_topo_profiles(sid, SHA_A, "section", [_item(KEY_1)], CUTTER_VERSION)
    grid = PlanGrid(SHA_A, "g" * 32, 0.0, 0.0, 1.0, 2, 2, np.zeros((2, 2), dtype=np.float32))
    db.save_plan_grid(sid, grid)
    db.update_process_status(sid, "completed", 1, 1, 1)


# ------------------------------------------------------------------ esquema


def test_schema_matches_c5(conn):
    names = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    assert {"topo_local", "topo_profiles", "topo_plan_grid"} <= names
    cols = {r["name"] for r in conn.execute("PRAGMA table_info(topo_local)")}
    assert cols == {"session_id", "sha256", "filename", "size_bytes", "n_vertices", "n_faces",
                    "bounds", "engine", "registered_at"}
    cols = {r["name"] for r in conn.execute("PRAGMA table_info(topo_profiles)")}
    assert cols == {"id", "session_id", "topo_sha256", "section_key", "kind", "section_name", "status",
                    "warnings", "n_nodes", "nodes", "cutter_version", "created_at"}
    cols = {r["name"] for r in conn.execute("PRAGMA table_info(topo_plan_grid)")}
    assert cols == {"session_id", "topo_sha256", "grid_key", "x0", "y0", "cell_m", "nx", "ny", "z", "created_at"}


def test_foreign_keys_enforced(conn):
    assert conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    with pytest.raises(sqlite3.IntegrityError):
        conn.execute(
            "INSERT INTO topo_local(session_id, sha256, filename, size_bytes, n_vertices, n_faces, bounds, engine) "
            "VALUES ('ghost', ?, 'f', 1, 1, 1, '{}', '{}')", (SHA_A,))


def test_check_constraints_on_profiles(conn):
    _session()
    base = ("INSERT INTO topo_profiles(session_id, topo_sha256, section_key, kind, status, n_nodes, cutter_version) "
            "VALUES ('s1', ?, ?, ?, ?, 0, 'v')")
    with pytest.raises(sqlite3.IntegrityError):
        conn.execute(base, (SHA_A, KEY_1, "other", "ok"))
    with pytest.raises(sqlite3.IntegrityError):
        conn.execute(base, (SHA_A, KEY_1, "section", "bogus"))


def test_init_db_migrates_old_database(tmp_path, monkeypatch):
    path = tmp_path / "old.db"
    monkeypatch.setattr(db, "DB_PATH", path)
    raw = sqlite3.connect(str(path))
    raw.executescript("""
        CREATE TABLE sessions (id TEXT PRIMARY KEY, created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP, settings TEXT DEFAULT '{}', sections TEXT DEFAULT '[]',
            process_status TEXT DEFAULT 'idle', current_section INTEGER DEFAULT 0,
            total_sections INTEGER DEFAULT 0, completed_sections INTEGER DEFAULT 0);
        INSERT INTO sessions(id) VALUES ('legacy');
    """)
    raw.commit()
    raw.close()
    db.init_db()
    db.init_db()  # idempotente
    c = db.get_connection()
    try:
        names = {r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        assert {"topo_local", "topo_profiles", "topo_plan_grid"} <= names
        assert c.execute("SELECT count(*) FROM sessions").fetchone()[0] == 1
    finally:
        c.close()
    assert db.get_topo_local("legacy") is None


# ------------------------------------------------------------------ registro


def test_register_and_get_roundtrip(conn):
    _session()
    out = db.register_topo_local("s1", _register())
    assert out == {"registered": True, "changed": True, "invalidated": True}
    rec = db.get_topo_local("s1")
    assert rec["sha256"] == SHA_A and rec["filename"] == "topo.stl"
    assert rec["size_bytes"] == 1234 and rec["n_vertices"] == 10 and rec["n_faces"] == 20
    assert rec["bounds"] == {"xmin": 0, "xmax": 1, "ymin": 2, "ymax": 3, "zmin": 4, "zmax": 5}
    assert rec["engine"] == {"kind": "wasm", "version": "0.1.0", "fp_mode": 26}
    assert rec["registered_at"]
    assert db.get_topo_local("nope") is None


def test_register_accepts_pydantic_model_and_validates(conn):
    _session()
    db.register_topo_local("s1", TopoLocalRegister(**_register()))
    assert db.get_topo_local("s1")["sha256"] == SHA_A
    bad = _register()
    bad["sha256"] = "XYZ"
    with pytest.raises(ValueError):
        db.register_topo_local("s1", bad)


def test_register_requires_existing_session(conn):
    with pytest.raises(sqlite3.IntegrityError):
        db.register_topo_local("ghost", _register())


def test_register_same_sha_does_not_invalidate(conn):
    _session()
    db.register_topo_local("s1", _register())
    _seed_derived()
    out = db.register_topo_local("s1", _register(filename="renamed.stl"))
    assert out == {"registered": True, "changed": False, "invalidated": False}
    assert db.get_topo_local("s1")["filename"] == "topo.stl"  # registro intacto
    assert _count(conn, "topo_profiles") == 1
    assert _count(conn, "topo_plan_grid") == 1
    assert _count(conn, "horizontal_deviation_results") == 1
    assert _count(conn, "results") == 1
    assert _count(conn, "extraction_cache") == 1
    assert db.get_process_status("s1")["status"] == "completed"


def test_register_other_sha_invalidates_everything(conn):
    _session()
    db.register_topo_local("s1", _register())
    _seed_derived()
    other = _session("s2")
    db.register_topo_local("s2", _register())
    db.save_topo_profiles("s2", SHA_A, "section", [_item(KEY_1)], CUTTER_VERSION)

    out = db.register_topo_local("s1", _register(sha=SHA_B, filename="otra.stl"))
    assert out == {"registered": True, "changed": True, "invalidated": True}
    assert db.get_topo_local("s1")["sha256"] == SHA_B
    for table in ("topo_profiles", "topo_plan_grid", "horizontal_deviation_results", "results", "extraction_cache"):
        assert _count(conn, table) == 0, table
    assert db.get_process_status("s1")["status"] == "idle"
    # otra sesión intacta
    assert _count(conn, "topo_profiles", other) == 1


def _topo_mesh_ids(conn, sid: str = "s1") -> list[str]:
    return [r["id"] for r in conn.execute("SELECT id FROM meshes WHERE session_id = ? AND type = 'topo'", (sid,))]


def test_register_with_server_mesh_without_replace_conflicts_and_changes_nothing(conn):
    from api.topo_local_contract import TopoLocalError

    _session()
    _server_topo()
    _seed_derived()
    with pytest.raises(TopoLocalError) as exc:
        db.register_topo_local("s1", _register())
    assert exc.value.code == "topo_server_mesh_exists"
    assert exc.value.detail["mesh_id"] == "m-topo"
    assert db.get_topo_local("s1") is None
    assert _topo_mesh_ids(conn) == ["m-topo"]
    assert _count(conn, "results") == 1 and _count(conn, "topo_profiles") == 1


def test_register_replace_server_mesh_is_one_transaction(conn):
    _session()
    _server_topo()
    conn.execute("INSERT INTO meshes(id, session_id, type, filename, data, n_vertices, n_faces, bounds) "
                 "VALUES ('m-design', 's1', 'design', 'd.stl', x'00', 3, 1, '{}')")
    conn.commit()
    _seed_derived()
    out = db.register_topo_local("s1", _register(), replace_server_mesh=True)
    assert out == {"registered": True, "changed": True, "invalidated": True}
    assert _topo_mesh_ids(conn) == []
    assert conn.execute("SELECT id FROM meshes WHERE id = 'm-design'").fetchone() is not None
    assert db.get_topo_local("s1")["sha256"] == SHA_A
    for table in ("topo_profiles", "topo_plan_grid", "horizontal_deviation_results", "results", "extraction_cache"):
        assert _count(conn, table) == 0, table
    assert db.get_process_status("s1")["status"] == "idle"


def test_register_replace_server_mesh_rolls_back_everything_on_failure(conn, monkeypatch):
    _session()
    _server_topo()
    _seed_derived()

    real = db._invalidate_analysis_in

    def boom(*_a, **_k):
        raise RuntimeError("boom")

    monkeypatch.setattr(db, "_invalidate_analysis_in", boom)
    with pytest.raises(RuntimeError):
        db.register_topo_local("s1", _register(), replace_server_mesh=True)
    monkeypatch.setattr(db, "_invalidate_analysis_in", real)
    assert _topo_mesh_ids(conn) == ["m-topo"]
    assert db.get_topo_local("s1") is None
    for table in ("topo_profiles", "topo_plan_grid", "horizontal_deviation_results", "results", "extraction_cache"):
        assert _count(conn, table) == 1, table
    assert db.get_process_status("s1")["status"] == "completed"


def test_register_replace_without_server_mesh_behaves_as_before(conn):
    _session()
    out = db.register_topo_local("s1", _register(), replace_server_mesh=True)
    assert out == {"registered": True, "changed": True, "invalidated": True}
    again = db.register_topo_local("s1", _register(), replace_server_mesh=True)
    assert again == {"registered": True, "changed": False, "invalidated": False}


def test_delete_topo_local_clears_everything(conn):
    _session()
    db.register_topo_local("s1", _register())
    _seed_derived()
    assert db.delete_topo_local("s1") is True
    assert db.get_topo_local("s1") is None
    for table in ("topo_local", "topo_profiles", "topo_plan_grid", "horizontal_deviation_results",
                  "results", "extraction_cache"):
        assert _count(conn, table) == 0, table
    assert db.delete_topo_local("s1") is False
    assert db.session_exists("s1")


def test_delete_topo_local_on_legacy_session_keeps_derived(conn):
    """W1-01: sin registro local, borrar no toca resultados ni estado (sesión heredada)."""
    _session()
    _server_topo()  # heredada: malla topo en el servidor, sin topo_local
    db.save_results("s1", [{"section": "S-1", "x": 1}])
    db.save_extraction("s1", "S-1", "topo", {"a": 1})
    db.save_horizontal_deviation("s1", "sector", "k1", {"p": 1}, {"payload": 1})
    db.update_process_status("s1", "completed", 1, 1, 1)
    _age(conn, "s1")

    assert db.delete_topo_local("s1") is False
    assert _count(conn, "results") == 1
    assert _count(conn, "extraction_cache") == 1
    assert _count(conn, "horizontal_deviation_results") == 1
    assert _count(conn, "meshes") == 1
    assert db.get_process_status("s1") == {
        "status": "completed", "current_section": 1, "total_sections": 1, "completed_sections": 1,
    }
    assert conn.execute("SELECT updated_at FROM sessions WHERE id = 's1'").fetchone()[0] == OLD


def test_delete_topo_local_without_registration_keeps_profiles(conn):
    """W1-01: sin registro, borrar no elimina perfiles de la sesión ni de otra sesión."""
    _session()
    _session("s2")
    db.save_topo_profiles("s1", SHA_A, "section", [_item(KEY_1)], CUTTER_VERSION)
    db.save_topo_profiles("s2", SHA_A, "section", [_item(KEY_1)], CUTTER_VERSION)
    assert db.delete_topo_local("s1") is False
    assert _count(conn, "topo_profiles", "s1") == 1
    assert _count(conn, "topo_profiles", "s2") == 1


def test_list_recent_sessions_hides_sha_when_server_mesh_exists(conn):
    """W1-06: si coexisten malla del servidor y registro local, topo_sha256 es NULL."""
    _session()
    db.register_topo_local("s1", _register(filename="local.stl"))
    _server_topo()
    row = db.list_recent_sessions(10)[0]
    assert row["topo_filename"] == "srv.stl"
    assert row["topo_sha256"] is None


def test_cascade_on_session_delete(conn):
    _session()
    db.register_topo_local("s1", _register())
    _seed_derived()
    conn.execute("DELETE FROM sessions WHERE id = 's1'")
    conn.commit()
    for table in ("topo_local", "topo_profiles", "topo_plan_grid"):
        assert _count(conn, table) == 0, table


# ------------------------------------------------------------------ perfiles


def test_profiles_roundtrip_bytes_and_values(conn):
    _session()
    items = [_item(KEY_1, 4, base=0.5, warnings=["w"]), _item(KEY_2, status="failed")]
    stored = db.save_topo_profiles("s1", SHA_A, "section", items, CUTTER_VERSION,
                                   section_names={KEY_1: "S-01"})
    assert stored == 2
    row = conn.execute("SELECT nodes, n_nodes, section_name, warnings FROM topo_profiles "
                       "WHERE section_key = ?", (KEY_1,)).fetchone()
    expected = np.concatenate([items[0].distances, items[0].elevations]).astype("<f8").tobytes()
    assert bytes(row["nodes"]) == expected and row["n_nodes"] == 4 and row["section_name"] == "S-01"
    assert row["warnings"] == '["w"]'

    got = db.get_topo_profiles("s1", SHA_A, [KEY_1, KEY_2, KEY_3])
    assert set(got) == {KEY_1, KEY_2}
    p = got[KEY_1]
    assert p["status"] == "ok" and p["kind"] == "section" and p["warnings"] == ["w"]
    assert p["section_name"] == "S-01" and p["cutter_version"] == CUTTER_VERSION and p["n_nodes"] == 4
    np.testing.assert_array_equal(p["distances"], items[0].distances)
    np.testing.assert_array_equal(p["elevations"], items[0].elevations)
    f = got[KEY_2]
    assert f["status"] == "failed" and f["n_nodes"] == 0 and f["warnings"] == ["no_section_intersection"]
    assert len(f["distances"]) == 0 and len(f["elevations"]) == 0


def test_get_profiles_filters(conn):
    _session()
    db.save_topo_profiles("s1", SHA_A, "section", [_item(KEY_1)], CUTTER_VERSION)
    db.save_topo_profiles("s1", SHA_A, "station", [_item(KEY_2)], "old-cutter")
    assert set(db.get_topo_profiles("s1", SHA_A)) == {KEY_1, KEY_2}          # sin filtrar por kind
    assert set(db.get_topo_profiles("s1", SHA_A, [])) == set()
    assert set(db.get_topo_profiles("s1", SHA_B)) == set()                   # otra huella
    assert set(db.get_topo_profiles("other", SHA_A)) == set()                # otra sesión
    assert set(db.get_topo_profiles("s1", SHA_A, cutter_version=CUTTER_VERSION)) == {KEY_1}


def test_get_profiles_many_keys_beyond_sqlite_variable_limit(conn):
    _session()
    keys = [f"{i:032x}" for i in range(1200)]
    db.save_topo_profiles("s1", SHA_A, "station", [_item(k, 2) for k in keys], CUTTER_VERSION)
    got = db.get_topo_profiles("s1", SHA_A, keys + [KEY_3])
    assert len(got) == 1200
    assert db.count_topo_profiles("s1", SHA_A, keys=keys) == 1200


def test_profile_arrays_are_not_mutating_views_of_db(conn):
    _session()
    db.save_topo_profiles("s1", SHA_A, "section", [_item(KEY_1)], CUTTER_VERSION)
    p = db.get_topo_profiles("s1", SHA_A)[KEY_1]
    assert p["distances"].dtype == np.float64 and p["elevations"].dtype == np.float64
    assert not p["distances"].flags.writeable  # solo lectura, como np.frombuffer


def test_kind_section_never_degraded_by_station(conn):
    _session()
    db.save_topo_profiles("s1", SHA_A, "section", [_item(KEY_1)], CUTTER_VERSION, section_names={KEY_1: "S-01"})
    db.save_topo_profiles("s1", SHA_A, "station", [_item(KEY_1)], CUTTER_VERSION)
    row = db.get_topo_profiles("s1", SHA_A)[KEY_1]
    assert row["kind"] == "section" and row["section_name"] == "S-01"
    assert _count(conn, "topo_profiles") == 1


def test_kind_station_promoted_by_section(conn):
    _session()
    db.save_topo_profiles("s1", SHA_A, "station", [_item(KEY_1)], CUTTER_VERSION)
    assert db.get_topo_profiles("s1", SHA_A)[KEY_1]["kind"] == "station"
    db.save_topo_profiles("s1", SHA_A, "section", [_item(KEY_1)], CUTTER_VERSION, section_names={KEY_1: "S-07"})
    row = db.get_topo_profiles("s1", SHA_A)[KEY_1]
    assert row["kind"] == "section" and row["section_name"] == "S-07"
    assert _count(conn, "topo_profiles") == 1


def test_station_upsert_keeps_station_and_idempotent_retry(conn):
    _session()
    db.save_topo_profiles("s1", SHA_A, "station", [_item(KEY_1, 3)], CUTTER_VERSION)
    db.save_topo_profiles("s1", SHA_A, "station", [_item(KEY_1, 5)], CUTTER_VERSION)
    row = db.get_topo_profiles("s1", SHA_A)[KEY_1]
    assert row["kind"] == "station" and row["n_nodes"] == 5
    assert _count(conn, "topo_profiles") == 1


def test_failed_then_ok_retry_replaces_nodes(conn):
    _session()
    db.save_topo_profiles("s1", SHA_A, "section", [_item(KEY_1, status="failed")], CUTTER_VERSION)
    db.save_topo_profiles("s1", SHA_A, "section", [_item(KEY_1, 3)], CUTTER_VERSION)
    row = db.get_topo_profiles("s1", SHA_A)[KEY_1]
    assert row["status"] == "ok" and row["n_nodes"] == 3 and len(row["distances"]) == 3


# ----------------------------------------------- W5-C1: heatmaps vs. changed nodes


def _seed_heatmap(conn, sid: str = "s1") -> None:
    db.save_horizontal_deviation(sid, "sector", "k1", {"p": 1}, {"payload": 1})
    assert _count(conn, "horizontal_deviation_results", sid) == 1


def test_save_profiles_with_changed_nodes_drops_the_session_heatmaps(conn):
    _session()
    db.save_topo_profiles("s1", SHA_A, "section", [_item(KEY_1, 3), _item(KEY_2, 3)], CUTTER_VERSION)
    _seed_heatmap(conn)
    db.save_topo_profiles("s1", SHA_A, "station", [_item(KEY_1, 3, base=1.0)], CUTTER_VERSION)
    assert _count(conn, "horizontal_deviation_results") == 0
    assert db.get_topo_profiles("s1", SHA_A)[KEY_1]["distances"][0] == 1.0  # the upsert itself landed


def test_save_profiles_with_changed_status_or_warnings_drops_the_heatmaps(conn):
    _session()
    db.save_topo_profiles("s1", SHA_A, "section", [_item(KEY_1, 3), _item(KEY_2, 3)], CUTTER_VERSION)
    _seed_heatmap(conn)
    db.save_topo_profiles("s1", SHA_A, "section", [_item(KEY_1, status="failed")], CUTTER_VERSION)
    assert _count(conn, "horizontal_deviation_results") == 0
    _seed_heatmap(conn)
    db.save_topo_profiles("s1", SHA_A, "section", [_item(KEY_2, 3, warnings=["minor_profile_reversal_normalized"])], CUTTER_VERSION)
    assert _count(conn, "horizontal_deviation_results") == 0


def test_save_profiles_identical_keeps_the_heatmaps_even_with_another_kind(conn):
    _session()
    db.save_topo_profiles("s1", SHA_A, "station", [_item(KEY_1, 3), _item(KEY_2, status="failed")], CUTTER_VERSION)
    _seed_heatmap(conn)
    db.save_topo_profiles(
        "s1", SHA_A, "section", [_item(KEY_1, 3), _item(KEY_2, status="failed")], CUTTER_VERSION,
        section_names={KEY_1: "S-01"},
    )
    assert _count(conn, "horizontal_deviation_results") == 1


def test_save_profiles_with_only_new_keys_keeps_the_heatmaps(conn):
    _session()
    db.save_topo_profiles("s1", SHA_A, "station", [_item(KEY_1, 3)], CUTTER_VERSION)
    _seed_heatmap(conn)
    db.save_topo_profiles("s1", SHA_A, "station", [_item(KEY_2, 3), _item(KEY_3, 4)], CUTTER_VERSION)
    assert _count(conn, "horizontal_deviation_results") == 1


def test_save_profiles_change_only_touches_the_heatmaps_of_its_session(conn):
    _session("s1")
    _session("s2")
    db.save_topo_profiles("s1", SHA_A, "section", [_item(KEY_1, 3)], CUTTER_VERSION)
    _seed_heatmap(conn, "s1")
    _seed_heatmap(conn, "s2")
    db.save_topo_profiles("s1", SHA_A, "section", [_item(KEY_1, 3, base=5.0)], CUTTER_VERSION)
    assert _count(conn, "horizontal_deviation_results", "s1") == 0
    assert _count(conn, "horizontal_deviation_results", "s2") == 1


def test_save_profiles_failure_rolls_back_the_heatmap_drop(conn, monkeypatch):
    _session()
    db.save_topo_profiles("s1", SHA_A, "section", [_item(KEY_1, 3)], CUTTER_VERSION)
    _seed_heatmap(conn)
    real = db._PROFILE_UPSERT
    monkeypatch.setattr(db, "_PROFILE_UPSERT", real.replace("INSERT INTO topo_profiles", "INSERT INTO no_such_table"))
    with pytest.raises(sqlite3.OperationalError):
        db.save_topo_profiles("s1", SHA_A, "section", [_item(KEY_1, 3, base=9.0)], CUTTER_VERSION)
    assert _count(conn, "horizontal_deviation_results") == 1
    assert db.get_topo_profiles("s1", SHA_A)[KEY_1]["distances"][0] == 0.0


def test_save_profiles_rejects_bad_input_atomically(conn):
    _session()
    with pytest.raises(ValueError):
        db.save_topo_profiles("s1", SHA_A, "bogus", [_item(KEY_1)], CUTTER_VERSION)
    bad = _item(KEY_2)
    bad.elevations = bad.elevations[:-1]
    with pytest.raises(ValueError):
        db.save_topo_profiles("s1", SHA_A, "section", [_item(KEY_1), bad], CUTTER_VERSION)
    assert _count(conn, "topo_profiles") == 0  # nada a medias


def test_count_profiles(conn):
    _session()
    db.save_topo_profiles("s1", SHA_A, "section", [_item(KEY_1)], CUTTER_VERSION)
    db.save_topo_profiles("s1", SHA_A, "station", [_item(KEY_2)], "old-cutter")
    assert db.count_topo_profiles("s1", SHA_A) == 2
    assert db.count_topo_profiles("s1", SHA_A, cutter_version=CUTTER_VERSION) == 1
    assert db.count_topo_profiles("s1", SHA_A, keys=[KEY_2, KEY_3]) == 1
    assert db.count_topo_profiles("s1", SHA_B) == 0


# ------------------------------------------------------------------ grilla


def test_plan_grid_roundtrip_and_replace(conn):
    _session()
    z = np.array([[1.5, np.nan, 3.0], [4.0, 5.0, np.nan]], dtype=np.float32)
    key = plan_grid_key(SHA_A, 10.0, 20.0, 2.5, 3, 2)
    db.save_plan_grid("s1", PlanGrid(SHA_A, key, 10.0, 20.0, 2.5, 3, 2, z))
    g = db.get_plan_grid("s1")
    assert (g.topo_sha256, g.grid_key, g.x0, g.y0, g.cell_m, g.nx, g.ny) == (SHA_A, key, 10.0, 20.0, 2.5, 3, 2)
    assert g.z.shape == (2, 3) and g.z.dtype == np.float32
    np.testing.assert_array_equal(g.z, z)  # NaN en la misma posición
    assert db.get_plan_grid("s1", topo_sha256=SHA_B) is None
    assert db.get_plan_grid("nope") is None

    db.save_plan_grid("s1", PlanGrid(SHA_A, "k" * 32, 0.0, 0.0, 1.0, 1, 1, np.ones((1, 1), np.float32)))
    assert _count(conn, "topo_plan_grid") == 1
    assert db.get_plan_grid("s1").grid_key == "k" * 32


def test_plan_grid_rejects_shape_mismatch(conn):
    _session()
    with pytest.raises(ValueError):
        db.save_plan_grid("s1", PlanGrid(SHA_A, "k" * 32, 0.0, 0.0, 1.0, 3, 2, np.zeros((2, 2), np.float32)))
    assert _count(conn, "topo_plan_grid") == 0


# ------------------------------------------------------------------ mallas


def _server_topo(sid: str = "s1") -> None:
    conn = db.get_connection()
    conn.execute(
        "INSERT INTO meshes(id, session_id, type, filename, data, n_vertices, n_faces, bounds) "
        "VALUES ('m-topo', ?, 'topo', 'srv.stl', x'00', 3, 1, '{\"xmin\": 0}')", (sid,))
    conn.commit()
    conn.close()


def test_get_all_meshes_with_local_adds_synthetic_row(conn):
    _session()
    assert db.get_all_meshes_with_local("s1") == []
    db.register_topo_local("s1", _register())
    rows = db.get_all_meshes_with_local("s1")
    assert len(rows) == 1
    rec = db.get_topo_local("s1")
    row = rows[0]
    assert row["id"] == f"local:{SHA_A}" and row["type"] == "topo" and row["source"] == "local"
    assert row["filename"] == "topo.stl" and row["n_vertices"] == 10 and row["n_faces"] == 20
    assert row["bounds"] == rec["bounds"] and row["uploaded_at"] == rec["registered_at"]
    assert "data" not in row and "nodes" not in row
    assert not any(isinstance(v, (bytes, bytearray, memoryview)) for v in row.values())


def test_get_all_meshes_with_local_prefers_server_topo(conn):
    _session()
    db.register_topo_local("s1", _register())
    _server_topo()
    rows = db.get_all_meshes_with_local("s1")
    assert [r["id"] for r in rows] == ["m-topo"]
    assert "source" not in rows[0]


def test_get_all_meshes_with_local_keeps_design_mesh(conn):
    _session()
    conn.execute("INSERT INTO meshes(id, session_id, type, filename, n_vertices, n_faces, bounds) "
                 "VALUES ('m-des', 's1', 'design', 'd.stl', 3, 1, '{}')")
    conn.commit()
    db.register_topo_local("s1", _register())
    ids = sorted(r["id"] for r in db.get_all_meshes_with_local("s1"))
    assert ids == sorted(["m-des", f"local:{SHA_A}"])
    assert [r["id"] for r in db.get_all_meshes("s1")] == ["m-des"]  # get_all_meshes no cambia


# ------------------------------------------------------------------ retención


def _age(conn, sid: str, when: str = OLD) -> None:
    conn.execute("UPDATE sessions SET created_at = ?, updated_at = ? WHERE id = ?", (when, when, sid))
    conn.commit()


def test_cleanup_keeps_local_only_session_older_than_24h(conn, monkeypatch):
    from dataclasses import replace
    import core.config as config

    monkeypatch.setattr(config, "DEPLOY", replace(config.DEPLOY, session_ttl_days=36500))
    _session("empty")
    _session("local")
    db.register_topo_local("local", _register())
    _age(conn, "empty")
    _age(conn, "local")
    assert db.cleanup_old_sessions() == 1
    assert not db.session_exists("empty")
    assert db.session_exists("local")
    assert db.get_topo_local("local") is not None


def test_cleanup_ttl_removes_local_session_and_cascades(conn):
    _session("local")
    db.register_topo_local("local", _register())
    db.save_topo_profiles("local", SHA_A, "section", [_item(KEY_1)], CUTTER_VERSION)
    _age(conn, "local")
    assert db.cleanup_old_sessions(max_age_days=30) == 1
    for table in ("topo_local", "topo_profiles"):
        assert _count(conn, table, "local") == 0


def test_list_recent_sessions_includes_local_session(conn):
    _session("local")
    _session("empty")
    db.register_topo_local("local", _register(filename="local.stl"))
    rows = db.list_recent_sessions(10)
    assert [r["session_id"] for r in rows] == ["local"]
    assert rows[0]["topo_filename"] == "local.stl"
    assert rows[0]["topo_sha256"] == SHA_A
    assert rows[0]["design_filename"] is None


def test_list_recent_sessions_server_topo_has_no_sha(conn):
    _session()
    _server_topo()
    row = db.list_recent_sessions(10)[0]
    assert row["topo_filename"] == "srv.stl" and row["topo_sha256"] is None


# ------------------------------------------------------------------ config


def test_max_profile_body_mb_default_and_env(monkeypatch):
    import core.config as config

    monkeypatch.delenv("CONCILIACION_MAX_PROFILE_BODY_MB", raising=False)
    assert config.PipelineDefaults().max_profile_body_mb == 32
    monkeypatch.setenv("CONCILIACION_MAX_PROFILE_BODY_MB", "64")
    assert config.PipelineDefaults().max_profile_body_mb == 64
    for bad in ("0", "-3", "abc", "", "99999"):
        monkeypatch.setenv("CONCILIACION_MAX_PROFILE_BODY_MB", bad)
        assert config.PipelineDefaults().max_profile_body_mb == 32, bad
