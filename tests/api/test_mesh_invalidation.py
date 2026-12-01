"""O3 (inherited bug B3): deleting or replacing a server mesh invalidates the session analysis.

``results``, ``extraction_cache`` and the persisted heatmaps are derived from the design and
topography surfaces but carry no source fingerprint, so a mesh that disappears or is replaced by
another of the same type leaves them stale. The invalidation runs in the same transaction as the
delete / insert. Uploading the FIRST mesh of a type, other sessions, the local topography record
(profiles, plan grid) on a design change and failed writes must stay untouched.
"""
from __future__ import annotations

import io
import sqlite3

import ezdxf
import numpy as np
import pytest
from fastapi.testclient import TestClient

import api.database as db
from api.topo_local_contract import CUTTER_VERSION, PlanGrid, TpfItem

SHA = "e" * 64
API = "/api/v1"
UPLOAD = f"{API}/meshes/upload"
LOCAL_BOUNDS = {"xmin": 0, "xmax": 500, "ymin": 0, "ymax": 500, "zmin": 3800, "zmax": 3900}
BOUNDS = {"xmin": 0, "xmax": 10, "ymin": 0, "ymax": 10, "zmin": 0, "zmax": 1}
DERIVED = ("results", "extraction_cache", "horizontal_deviation_results")


def _headers(sid: str) -> dict:
    return {"X-Session-ID": sid}


def _count(table: str, sid: str) -> int:
    conn = db.get_connection()
    try:
        return conn.execute(f"SELECT count(*) FROM {table} WHERE session_id = ?", (sid,)).fetchone()[0]
    finally:
        conn.close()


def _seed_analysis(sid: str) -> None:
    """One row of everything the invalidation must drop, and a finished pipeline status."""
    db.get_or_create_session(sid)
    db.save_results(sid, [{"section": "S-1", "x": 1}])
    db.save_extraction(sid, "S-1", "topo", {"a": 1})
    db.save_horizontal_deviation(sid, "sector", "k1", {"p": 1}, {"payload": 1})
    db.update_process_status(sid, "completed", 1, 1, 1)


def _seed_meshes(sid: str, *types: str) -> dict:
    db.get_or_create_session(sid)
    return {
        t: db.save_mesh(sid, t, f"{t}.stl", data=b"x", n_vertices=1, n_faces=1, bounds=BOUNDS)
        for t in types
    }


def _seed_session(sid: str, *types: str) -> dict:
    ids = _seed_meshes(sid, *types)
    _seed_analysis(sid)
    return ids


def _assert_analysis_gone(sid: str) -> None:
    for table in DERIVED:
        assert _count(table, sid) == 0, table
    assert db.get_process_status(sid)["status"] == "idle"


def _assert_analysis_intact(sid: str) -> None:
    for table in DERIVED:
        assert _count(table, sid) == 1, table
    assert db.get_process_status(sid)["status"] == "completed"


def _post_stl(client: TestClient, sid: str, payload: bytes, kind: str):
    return client.post(
        UPLOAD,
        headers=_headers(sid),
        files={"file": (f"{kind}.stl", payload, "application/octet-stream")},
        data={"type": kind},
    )


def _dxf_bytes() -> bytes:
    doc = ezdxf.new("R2010")
    doc.header["$INSUNITS"] = 6
    doc.layers.new("SURFACE")
    doc.modelspace().add_3dface(
        [(0, 0, 0), (10, 0, 0), (10, 10, 1), (0, 10, 1)], dxfattribs={"layer": "SURFACE"}
    )
    stream = io.StringIO()
    doc.write(stream)
    return stream.getvalue().encode("utf-8")


def _confirm_dxf(client: TestClient, sid: str, kind: str):
    inspected = client.post(
        f"{API}/meshes/dxf/inspect",
        files={"file": (f"{kind}.dxf", _dxf_bytes(), "application/dxf")},
        data={"type": kind},
        headers=_headers(sid),
    )
    assert inspected.status_code == 200, inspected.text
    return client.post(
        f"{API}/meshes/dxf/confirm",
        json={"upload_id": inspected.json()["upload_id"], "layers": ["SURFACE"], "units": 6},
        headers=_headers(sid),
    )


def _seed_local_topo(sid: str) -> None:
    """Session with a local topography record, its profile and plan grid, and design mesh."""
    db.get_or_create_session(sid)
    db.register_topo_local(
        sid,
        {
            "sha256": SHA,
            "filename": "topo-local.stl",
            "size_bytes": 1000,
            "n_vertices": 10,
            "n_faces": 10,
            "bounds": LOCAL_BOUNDS,
            "engine": {"kind": "wasm", "version": "0.1.0", "fp_mode": 26},
        },
    )
    item = TpfItem(
        section_key="1" * 32,
        status="ok",
        warnings=[],
        distances=np.array([0.0, 1.0, 2.0]),
        elevations=np.array([10.0, 11.0, 12.0]),
    )
    db.save_topo_profiles(sid, SHA, "section", [item], CUTTER_VERSION)
    db.save_plan_grid(sid, PlanGrid(SHA, "g" * 32, 0.0, 0.0, 1.0, 2, 2, np.zeros((2, 2), dtype=np.float32)))
    db.save_mesh(sid, "design", "design.stl", data=b"x", n_vertices=1, n_faces=1, bounds=LOCAL_BOUNDS)
    _seed_analysis(sid)


# ------------------------------------------------------------------ DELETE /meshes/{id}


@pytest.mark.parametrize("kind", ["design", "topo"])
def test_delete_mesh_invalidates_the_analysis(client: TestClient, kind: str) -> None:
    sid = f"o3-del-{kind}"
    ids = _seed_session(sid, "design", "topo")

    resp = client.delete(f"{API}/meshes/{ids[kind]}", headers=_headers(sid))

    assert resp.status_code == 200, resp.text
    _assert_analysis_gone(sid)
    assert db.get_mesh(sid, kind) is None
    other = "topo" if kind == "design" else "design"
    assert db.get_mesh(sid, other) is not None


def test_delete_mesh_leaves_other_sessions_alone(client: TestClient) -> None:
    ids = _seed_session("o3-del-a", "design", "topo")
    _seed_session("o3-del-b", "design", "topo")

    assert client.delete(f"{API}/meshes/{ids['topo']}", headers=_headers("o3-del-a")).status_code == 200

    _assert_analysis_gone("o3-del-a")
    _assert_analysis_intact("o3-del-b")


def test_delete_mesh_of_another_session_changes_nothing(client: TestClient) -> None:
    ids = _seed_session("o3-own-a", "design", "topo")
    _seed_session("o3-own-b", "design", "topo")

    resp = client.delete(f"{API}/meshes/{ids['topo']}", headers=_headers("o3-own-b"))

    assert resp.status_code in (403, 404)
    _assert_analysis_intact("o3-own-a")
    _assert_analysis_intact("o3-own-b")


def test_delete_unknown_mesh_changes_nothing(client: TestClient) -> None:
    _seed_session("o3-del-404", "design", "topo")

    resp = client.delete(f"{API}/meshes/not-a-mesh", headers=_headers("o3-del-404"))

    assert resp.status_code in (403, 404)
    _assert_analysis_intact("o3-del-404")


def test_delete_design_keeps_the_local_topography(client: TestClient) -> None:
    sid = "o3-del-design-local"
    _seed_local_topo(sid)
    design_id = db.get_mesh(sid, "design")["id"]

    resp = client.delete(f"{API}/meshes/{design_id}", headers=_headers(sid))

    assert resp.status_code == 200, resp.text
    _assert_analysis_gone(sid)
    assert db.get_topo_local(sid) is not None
    assert _count("topo_profiles", sid) == 1
    assert _count("topo_plan_grid", sid) == 1


# ------------------------------------------------------------------ POST /meshes/upload


@pytest.mark.parametrize("kind", ["design", "topo"])
def test_replacing_a_mesh_by_upload_invalidates_the_analysis(
    client: TestClient, stl_bytes: bytes, kind: str
) -> None:
    sid = f"o3-up-{kind}"
    ids = _seed_session(sid, "design", "topo")

    resp = _post_stl(client, sid, stl_bytes, kind)

    assert resp.status_code == 200, resp.text
    _assert_analysis_gone(sid)
    new_id = db.get_mesh(sid, kind)["id"]
    assert new_id == resp.json()["mesh_id"] != ids[kind]


@pytest.mark.parametrize("kind", ["design", "topo"])
def test_first_mesh_of_a_type_does_not_invalidate(client: TestClient, stl_bytes: bytes, kind: str) -> None:
    sid = f"o3-first-{kind}"
    other = "topo" if kind == "design" else "design"
    _seed_session(sid, other)

    resp = _post_stl(client, sid, stl_bytes, kind)

    assert resp.status_code == 200, resp.text
    _assert_analysis_intact(sid)


def test_replacing_the_design_keeps_the_local_topography(client: TestClient, stl_bytes: bytes) -> None:
    sid = "o3-up-design-local"
    _seed_local_topo(sid)

    resp = _post_stl(client, sid, stl_bytes, "design")

    assert resp.status_code == 200, resp.text
    _assert_analysis_gone(sid)
    assert db.get_topo_local(sid) is not None
    assert _count("topo_profiles", sid) == 1
    assert _count("topo_plan_grid", sid) == 1


def test_failed_upload_keeps_the_analysis(client: TestClient) -> None:
    sid = "o3-up-bad"
    _seed_session(sid, "design", "topo")

    resp = _post_stl(client, sid, b"this is not a mesh", "topo")

    assert resp.status_code == 400
    _assert_analysis_intact(sid)


# ------------------------------------------------------------------ POST /meshes/dxf/confirm


@pytest.mark.parametrize("kind", ["design", "topo"])
def test_replacing_a_mesh_by_dxf_invalidates_the_analysis(client: TestClient, kind: str) -> None:
    sid = f"o3-dxf-{kind}"
    ids = _seed_session(sid, "design", "topo")

    resp = _confirm_dxf(client, sid, kind)

    assert resp.status_code == 200, resp.text
    _assert_analysis_gone(sid)
    assert db.get_mesh(sid, kind)["id"] == resp.json()["mesh_id"] != ids[kind]


@pytest.mark.parametrize("kind", ["design", "topo"])
def test_first_dxf_of_a_type_does_not_invalidate(client: TestClient, kind: str) -> None:
    sid = f"o3-dxf-first-{kind}"
    other = "topo" if kind == "design" else "design"
    _seed_session(sid, other)

    resp = _confirm_dxf(client, sid, kind)

    assert resp.status_code == 200, resp.text
    _assert_analysis_intact(sid)


# ------------------------------------------------------------------ database layer (one transaction)


def test_save_mesh_replacement_is_atomic_with_the_invalidation(tmp_path, client: TestClient) -> None:
    sid = "o3-db-atomic"
    _seed_session(sid, "design", "topo")
    old_id = db.get_mesh(sid, "topo")["id"]

    with pytest.raises(OSError):  # blob source missing: fails after the old mesh was deleted
        db.save_mesh(
            sid, "topo", "gone.stl", data_path=str(tmp_path / "missing.stl"),
            n_vertices=1, n_faces=1, bounds=BOUNDS,
        )

    _assert_analysis_intact(sid)
    assert db.get_mesh(sid, "topo")["id"] == old_id


class _SpyConnection:
    """Forwards to a real connection; records the SQL run and every explicit rollback."""

    def __init__(self, conn: sqlite3.Connection, fail_on: str) -> None:
        self._conn = conn
        self._fail_on = fail_on
        self.statements: list[str] = []
        self.rollbacks_in_transaction: list[bool] = []

    def execute(self, sql: str, params: tuple = ()):
        self.statements.append(sql)
        if sql.startswith(self._fail_on):
            raise sqlite3.OperationalError("simulated write failure")
        return self._conn.execute(sql, params)

    def rollback(self) -> None:
        self.rollbacks_in_transaction.append(self._conn.in_transaction)
        self._conn.rollback()

    def __getattr__(self, name: str):
        return getattr(self._conn, name)


def test_save_mesh_rolls_back_explicitly_when_the_write_fails_after_the_invalidation(
    client: TestClient, monkeypatch
) -> None:
    sid = "o3-db-explicit-rollback"
    _seed_session(sid, "design", "topo")
    old_id = db.get_mesh(sid, "topo")["id"]
    real_get_connection = db.get_connection
    spies: list[_SpyConnection] = []

    def spy_get_connection():
        spy = _SpyConnection(real_get_connection(), fail_on="INSERT INTO meshes")
        spies.append(spy)
        return spy

    with monkeypatch.context() as mp:  # scoped: the isolated data dir patches must stay in place
        mp.setattr(db, "get_connection", spy_get_connection)
        with pytest.raises(sqlite3.OperationalError):
            db.save_mesh(sid, "topo", "new.stl", data=b"x", n_vertices=1, n_faces=1, bounds=BOUNDS)

    (spy,) = spies
    assert spy.statements[0] == "BEGIN IMMEDIATE"
    assert any(s.startswith("DELETE FROM results") for s in spy.statements)  # invalidated before the failure
    assert spy.rollbacks_in_transaction == [True]  # explicit rollback while the transaction was open
    _assert_analysis_intact(sid)
    assert db.get_mesh(sid, "topo")["id"] == old_id


def test_save_mesh_first_of_its_type_keeps_the_analysis(client: TestClient) -> None:
    sid = "o3-db-first"
    _seed_session(sid, "design")

    db.save_mesh(sid, "topo", "t.stl", data=b"x", n_vertices=1, n_faces=1, bounds=BOUNDS)

    _assert_analysis_intact(sid)


def test_db_delete_mesh_invalidates_and_reports_missing(client: TestClient) -> None:
    sid = "o3-db-del"
    ids = _seed_session(sid, "design", "topo")

    assert db.delete_mesh("missing-id") is False
    _assert_analysis_intact(sid)

    assert db.delete_mesh(ids["design"]) is True
    _assert_analysis_gone(sid)
