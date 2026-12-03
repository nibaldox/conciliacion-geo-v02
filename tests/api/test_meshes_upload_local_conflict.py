"""F5.1: manual upload of a topography replaces the local record (C5) and reports its SHA-256.

A session has the server topography mesh OR the local record, never both. Uploading a topo
(STL through ``/meshes/upload`` or DXF through ``/meshes/dxf/confirm``) therefore drops the
registration with its profiles, plan grid, heatmaps and results. A design upload leaves the
record alone, and ``confirm_dxf`` measures the XY overlap against the local bounds too.
"""
from __future__ import annotations

import hashlib
import io
import sqlite3

import ezdxf
import numpy as np
import pytest
from fastapi.testclient import TestClient

import api.database as db
from api.topo_local_contract import CUTTER_VERSION, PlanGrid, TpfItem

SHA = "d" * 64
API = "/api/v1"
UPLOAD = f"{API}/meshes/upload"
LOCAL = f"{API}/topo/local"
KEY = "1" * 32
# Local bounds cover x 0..500, y 0..500.
LOCAL_BOUNDS = {"xmin": 0, "xmax": 500, "ymin": 0, "ymax": 500, "zmin": 3800, "zmax": 3900}


def _headers(sid: str) -> dict:
    return {"X-Session-ID": sid}


def _count(table: str, sid: str) -> int:
    conn = db.get_connection()
    try:
        return conn.execute(f"SELECT count(*) FROM {table} WHERE session_id = ?", (sid,)).fetchone()[0]
    finally:
        conn.close()


def _seed_local(sid: str) -> None:
    """Registration + profile + plan grid + heatmap + results + extraction cache."""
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
        section_key=KEY,
        status="ok",
        warnings=[],
        distances=np.array([0.0, 1.0, 2.0]),
        elevations=np.array([10.0, 11.0, 12.0]),
    )
    db.save_topo_profiles(sid, SHA, "section", [item], CUTTER_VERSION)
    db.save_plan_grid(sid, PlanGrid(SHA, "g" * 32, 0.0, 0.0, 1.0, 2, 2, np.zeros((2, 2), dtype=np.float32)))
    db.save_horizontal_deviation(sid, "sector", "k1", {"p": 1}, {"payload": 1})
    db.save_results(sid, [{"section": "S-1", "x": 1}])
    db.save_extraction(sid, "S-1", "topo", {"a": 1})
    assert db.get_topo_local(sid) is not None


def _assert_local_gone(client: TestClient, sid: str) -> None:
    assert client.get(LOCAL, headers=_headers(sid)).status_code == 404
    assert db.get_topo_local(sid) is None
    for table in (
        "topo_local",
        "topo_profiles",
        "topo_plan_grid",
        "horizontal_deviation_results",
        "results",
        "extraction_cache",
    ):
        assert _count(table, sid) == 0, table


def _assert_local_intact(client: TestClient, sid: str) -> None:
    assert client.get(LOCAL, headers=_headers(sid)).status_code == 200
    for table in ("topo_local", "topo_profiles", "topo_plan_grid", "horizontal_deviation_results", "results"):
        assert _count(table, sid) == 1, table


def _post_stl(client: TestClient, sid: str, payload: bytes, kind: str):
    return client.post(
        UPLOAD,
        headers=_headers(sid),
        files={"file": (f"{kind}.stl", payload, "application/octet-stream")},
        data={"type": kind},
    )


def _dxf_bytes(x_offset: float = 0.0) -> bytes:
    doc = ezdxf.new("R2010")
    doc.header["$INSUNITS"] = 6
    doc.layers.new("SURFACE")
    msp = doc.modelspace()
    msp.add_3dface(
        [(x_offset, 0, 0), (x_offset + 10, 0, 0), (x_offset + 10, 10, 1), (x_offset, 10, 1)],
        dxfattribs={"layer": "SURFACE"},
    )
    stream = io.StringIO()
    doc.write(stream)
    return stream.getvalue().encode("utf-8")


def _confirm_dxf(client: TestClient, sid: str, kind: str, x_offset: float = 0.0):
    inspected = client.post(
        f"{API}/meshes/dxf/inspect",
        files={"file": (f"{kind}.dxf", _dxf_bytes(x_offset), "application/dxf")},
        data={"type": kind},
        headers=_headers(sid),
    )
    assert inspected.status_code == 200, inspected.text
    return client.post(
        f"{API}/meshes/dxf/confirm",
        json={"upload_id": inspected.json()["upload_id"], "layers": ["SURFACE"], "units": 6},
        headers=_headers(sid),
    )


# ------------------------------------------------------------------ STL upload


def test_manual_stl_topo_replaces_the_local_record(client: TestClient, stl_bytes: bytes) -> None:
    sid = "f51-stl-topo"
    _seed_local(sid)

    resp = _post_stl(client, sid, stl_bytes, "topo")

    assert resp.status_code == 200, resp.text
    _assert_local_gone(client, sid)
    # the pipeline now works on the uploaded mesh (legacy path), not on a synthetic local row
    topo_rows = [m for m in db.get_all_meshes_with_local(sid) if m["type"] == "topo"]
    assert [m["id"] for m in topo_rows] == [resp.json()["mesh_id"]]
    assert topo_rows[0].get("source") != "local"


def test_manual_stl_design_leaves_the_local_record(client: TestClient, stl_bytes: bytes) -> None:
    sid = "f51-stl-design"
    _seed_local(sid)

    resp = _post_stl(client, sid, stl_bytes, "design")

    assert resp.status_code == 200, resp.text
    _assert_local_intact(client, sid)


def test_failed_topo_upload_keeps_the_local_record(client: TestClient) -> None:
    sid = "f51-stl-bad"
    _seed_local(sid)

    resp = _post_stl(client, sid, b"this is not a mesh", "topo")

    assert resp.status_code == 400
    _assert_local_intact(client, sid)


def test_failed_save_keeps_the_local_record(client: TestClient, stl_bytes: bytes, monkeypatch) -> None:
    sid = "f51-stl-save-fails"
    _seed_local(sid)

    def boom(*args, **kwargs):
        raise sqlite3.OperationalError("disk full")

    monkeypatch.setattr(db, "save_mesh", boom)
    resp = _post_stl(client, sid, stl_bytes, "topo")

    assert resp.status_code == 400
    _assert_local_intact(client, sid)


def test_topo_upload_without_local_record_is_unchanged(client: TestClient, stl_bytes: bytes) -> None:
    sid = "f51-stl-legacy"
    db.get_or_create_session(sid)
    db.save_results(sid, [{"section": "S-1", "x": 1}])

    resp = _post_stl(client, sid, stl_bytes, "topo")

    assert resp.status_code == 200, resp.text
    assert _count("results", sid) == 1  # legacy sessions are not invalidated by this change


# ------------------------------------------------------------------ sha256


@pytest.mark.parametrize("kind", ["design", "topo"])
def test_upload_returns_the_sha256_of_the_received_file(client: TestClient, stl_bytes: bytes, kind: str) -> None:
    resp = _post_stl(client, f"f51-sha-{kind}", stl_bytes, kind)

    assert resp.status_code == 200, resp.text
    assert resp.json()["sha256"] == hashlib.sha256(stl_bytes).hexdigest()


def test_sha256_is_computed_while_writing_not_by_rereading(
    client: TestClient, larger_stl_bytes: bytes, monkeypatch
) -> None:
    import api.routers.meshes as meshes_router

    monkeypatch.setattr(meshes_router, "_UPLOAD_CHUNK_BYTES", 4096)  # force several chunks
    resp = _post_stl(client, "f51-sha-chunks", larger_stl_bytes, "topo")

    assert resp.status_code == 200, resp.text
    assert resp.json()["sha256"] == hashlib.sha256(larger_stl_bytes).hexdigest()


# ------------------------------------------------------------------ DXF confirm


def test_confirmed_dxf_topo_replaces_the_local_record(client: TestClient) -> None:
    sid = "f51-dxf-topo"
    _seed_local(sid)

    resp = _confirm_dxf(client, sid, "topo", x_offset=100)

    assert resp.status_code == 200, resp.text
    _assert_local_gone(client, sid)
    topo_rows = [m for m in db.get_all_meshes_with_local(sid) if m["type"] == "topo"]
    assert [m["id"] for m in topo_rows] == [resp.json()["mesh_id"]]


def test_confirmed_dxf_design_leaves_the_local_record(client: TestClient) -> None:
    sid = "f51-dxf-design"
    _seed_local(sid)

    resp = _confirm_dxf(client, sid, "design", x_offset=100)

    assert resp.status_code == 200, resp.text
    _assert_local_intact(client, sid)


def test_confirmed_dxf_design_without_xy_overlap_with_the_local_topo_warns(client: TestClient) -> None:
    sid = "f51-dxf-no-overlap"
    _seed_local(sid)

    resp = _confirm_dxf(client, sid, "design", x_offset=5000)  # local topo spans x 0..500

    assert resp.status_code == 200, resp.text
    assert "SURFACES_NO_XY_OVERLAP" in resp.json()["import_report"]["warnings"]
    _assert_local_intact(client, sid)


def test_confirmed_dxf_design_overlapping_the_local_topo_does_not_warn(client: TestClient) -> None:
    sid = "f51-dxf-overlap"
    _seed_local(sid)

    resp = _confirm_dxf(client, sid, "design", x_offset=100)

    assert resp.status_code == 200, resp.text
    assert "SURFACES_NO_XY_OVERLAP" not in resp.json()["import_report"].get("warnings", [])


def test_failed_dxf_confirm_keeps_the_local_record(client: TestClient, monkeypatch) -> None:
    sid = "f51-dxf-save-fails"
    _seed_local(sid)

    def boom(*args, **kwargs):
        raise sqlite3.OperationalError("disk full")

    monkeypatch.setattr(db, "save_mesh", boom)
    resp = _confirm_dxf(client, sid, "topo", x_offset=100)

    assert resp.status_code == 422
    _assert_local_intact(client, sid)


# ------------------------------------------------------------------ database transaction


def test_save_mesh_replacement_is_one_transaction(client: TestClient, tmp_path) -> None:
    sid = "f51-db-atomic"
    _seed_local(sid)

    with pytest.raises(OSError):  # the blob source is missing: fails after the record was deleted
        db.save_mesh(
            sid, "topo", "gone.stl", data_path=str(tmp_path / "missing.stl"), n_vertices=1, n_faces=1,
            bounds=LOCAL_BOUNDS, replace_local_topo=True,
        )

    _assert_local_intact(client, sid)


def test_save_mesh_keeps_the_local_record_unless_asked(client: TestClient) -> None:
    sid = "f51-db-default"
    _seed_local(sid)

    db.save_mesh(sid, "topo", "t.stl", data=b"x", n_vertices=1, n_faces=1, bounds=LOCAL_BOUNDS)

    assert db.get_topo_local(sid) is not None
