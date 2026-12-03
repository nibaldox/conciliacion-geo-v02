"""Server races around the local topography (R27 F68A-01 / F68A-02 / F68B-01 / F68B-02 / F68B-04).

* F68A-01: with the pipeline running, the topography cannot be replaced or deleted
  (409 ``process_running`` checked in the same ``BEGIN IMMEDIATE`` that writes), and a
  pipeline whose topography is no longer the current one never saves its results.
* F68A-02: ``save_topo_profiles`` / ``save_plan_grid`` verify the registered fingerprint
  inside the transaction that writes.
* F68B-01/02/04: registration required before parsing, nodes inside the section window,
  small body limit for ``PUT /topo/local``.
"""
from __future__ import annotations

import io
import threading

import numpy as np
import pytest
from fastapi.testclient import TestClient

import api.database as db
import api.routers.process as process
from api.main import app
from api.topo_local_contract import CUTTER_VERSION, EngineInfo, PlanGrid, TopoLocalError, TpfBatch, TpfItem, encode_tpf1
from core.section_cutter import section_wire
from tests.api.test_process_local_topo import _register_local, _sections, _store_profiles, _upload

API = "/api/v1"
LOCAL = f"{API}/topo/local"
SHA = "b" * 64  # the one of ``_register_local``
SHA_OTHER = "c" * 64
SID = "topo-races"
ENGINE = EngineInfo(kind="wasm", version="0.1.0", fp_mode=26)


def _h(sid: str = SID) -> dict:
    return {"X-Session-ID": sid}


def _body(sha: str = SHA_OTHER, **over) -> dict:
    body = {
        "sha256": sha,
        "filename": "other.stl",
        "size_bytes": 1234,
        "n_vertices": 100,
        "n_faces": 200,
        "bounds": {"xmin": 0, "xmax": 10, "ymin": 0, "ymax": 20, "zmin": 1, "zmax": 5},
        "engine": {"kind": "wasm", "version": "0.1.0", "fp_mode": 26},
    }
    body.update(over)
    return body


def _count(table: str, sid: str = SID) -> int:
    conn = db.get_connection()
    try:
        return conn.execute(f"SELECT count(*) FROM {table} WHERE session_id = ?", (sid,)).fetchone()[0]
    finally:
        conn.close()


@pytest.fixture()
def client(api_isolated_db):
    with TestClient(app) as c:
        yield c


@pytest.fixture()
def local_session(client, pit_mesh_design, pit_mesh_asbuilt):
    """Local-topography session, ready to run: design mesh, record and profiles of every section."""
    sections = _sections()
    sid = db.create_session()
    _upload(client, sid, pit_mesh_design, "design")
    db.save_sections(sid, sections)
    _register_local(sid)
    _store_profiles(sid, pit_mesh_asbuilt, sections)
    return sid


def _stl(mesh) -> bytes:
    buf = io.BytesIO()
    mesh.export(buf, file_type="stl")
    return buf.getvalue()


class _Pause:
    """Stops the pipeline inside the design cut until ``release`` is called."""

    def __init__(self, monkeypatch) -> None:
        self.reached = threading.Event()
        self._go = threading.Event()
        original = process.cut_mesh_with_section_diagnostics

        def paused(*args, **kwargs):
            self.reached.set()
            assert self._go.wait(30), "pipeline never released"
            return original(*args, **kwargs)

        monkeypatch.setattr(process, "cut_mesh_with_section_diagnostics", paused)

    def release(self) -> None:
        self._go.set()


def _run_in_thread(client, sid):
    out: dict = {}

    def target() -> None:
        out["resp"] = client.post(f"{API}/process", headers=_h(sid))

    thread = threading.Thread(target=target)
    thread.start()
    return thread, out


# ------------------------------------------------------------ F68A-01: 409 while running


@pytest.mark.parametrize("status", ["running", "processing"])
def test_register_other_topo_is_409_while_busy(client, local_session, status):
    sid = local_session
    db.save_results(sid, [{"section": "S-01", "x": 1}])
    db.update_process_status(sid, status)

    resp = client.put(LOCAL, json=_body(), headers=_h(sid))

    assert resp.status_code == 409, resp.text
    assert resp.json()["detail"]["code"] == "process_running"
    assert db.get_topo_local(sid)["sha256"] == SHA
    assert _count("topo_profiles", sid) > 0 and _count("results", sid) == 1
    assert db.get_process_status(sid)["status"] == status


def test_register_same_topo_is_still_a_noop_while_busy(client, local_session):
    db.update_process_status(local_session, "running")
    resp = client.put(LOCAL, json=_body(SHA, filename="topo.stl"), headers=_h(local_session))
    assert resp.status_code == 200, resp.text
    assert resp.json() == {"registered": True, "changed": False, "invalidated": False}


@pytest.mark.parametrize("status", ["running", "processing"])
def test_delete_local_is_409_while_busy(client, local_session, status):
    sid = local_session
    db.update_process_status(sid, status)

    resp = client.delete(LOCAL, headers=_h(sid))

    assert resp.status_code == 409, resp.text
    assert resp.json()["detail"]["code"] == "process_running"
    assert db.get_topo_local(sid) is not None and _count("topo_profiles", sid) > 0


def test_delete_local_works_when_idle(client, local_session):
    resp = client.delete(LOCAL, headers=_h(local_session))
    assert resp.status_code == 200 and resp.json() == {"deleted": True}


def test_register_replacing_server_mesh_is_409_while_busy(client, pit_mesh_asbuilt):
    sid = db.create_session()
    mesh_id = _upload(client, sid, pit_mesh_asbuilt, "topo")
    db.update_process_status(sid, "running")

    resp = client.put(LOCAL, json=_body(), params={"replace": "true"}, headers=_h(sid))

    assert resp.status_code == 409, resp.text
    assert resp.json()["detail"]["code"] == "process_running"
    assert db.get_mesh(sid, "topo")["id"] == mesh_id and db.get_topo_local(sid) is None


@pytest.mark.parametrize("status", ["running", "processing"])
def test_manual_topo_upload_is_409_while_busy(client, local_session, pit_mesh_asbuilt, status):
    sid = local_session
    db.update_process_status(sid, status)

    resp = client.post(
        f"{API}/meshes/upload",
        files={"file": ("topo.stl", _stl(pit_mesh_asbuilt), "application/octet-stream")},
        data={"type": "topo"},
        headers=_h(sid),
    )

    assert resp.status_code == 409, resp.text
    assert resp.json()["detail"]["code"] == "process_running"
    assert db.get_topo_local(sid) is not None and db.get_mesh(sid, "topo") is None
    assert _count("topo_profiles", sid) > 0


def test_server_topo_replacement_and_delete_are_409_while_busy(client, pit_mesh_asbuilt):
    sid = db.create_session()
    mesh_id = _upload(client, sid, pit_mesh_asbuilt, "topo")
    db.save_results(sid, [{"section": "S-01", "x": 1}])
    db.update_process_status(sid, "processing")

    up = client.post(
        f"{API}/meshes/upload",
        files={"file": ("topo.stl", _stl(pit_mesh_asbuilt), "application/octet-stream")},
        data={"type": "topo"},
        headers=_h(sid),
    )
    rm = client.delete(f"{API}/meshes/{mesh_id}", headers=_h(sid))

    for resp in (up, rm):
        assert resp.status_code == 409, resp.text
        assert resp.json()["detail"]["code"] == "process_running"
    assert db.get_mesh(sid, "topo")["id"] == mesh_id and _count("results", sid) == 1


def test_dxf_topo_confirmation_is_409_while_busy(client, local_session):
    from tests.api.test_meshes_upload_local_conflict import _confirm_dxf

    sid = local_session
    db.update_process_status(sid, "running")

    resp = _confirm_dxf(client, sid, "topo")

    assert resp.status_code == 409, resp.text
    assert resp.json()["detail"]["code"] == "process_running"
    assert db.get_topo_local(sid) is not None and db.get_mesh(sid, "topo") is None


def test_busy_check_lives_in_the_writing_transaction(client, local_session, pit_mesh_asbuilt):
    """The db layer itself refuses (no router pre-check can be raced past it)."""
    sid = local_session
    db.update_process_status(sid, "processing")
    with pytest.raises(db.ProcessRunningError):
        db.register_topo_local(sid, _body())
    with pytest.raises(db.ProcessRunningError):
        db.delete_topo_local(sid)
    with pytest.raises(db.ProcessRunningError):
        db.save_mesh(session_id=sid, mesh_type="topo", filename="t.stl", data=b"x", n_vertices=1, n_faces=1,
                     bounds={}, replace_local_topo=True)
    assert db.get_topo_local(sid)["sha256"] == SHA


# ------------------------------------------------- F68A-01: pipeline vs replaced topography


def test_replace_during_pipeline_is_refused_and_the_run_completes(client, local_session, monkeypatch):
    sid = local_session
    pause = _Pause(monkeypatch)
    thread, out = _run_in_thread(client, sid)
    try:
        assert pause.reached.wait(30)
        put = client.put(LOCAL, json=_body(), headers=_h(sid))
        delete = client.delete(LOCAL, headers=_h(sid))
        assert put.status_code == 409 and delete.status_code == 409
        assert put.json()["detail"]["code"] == "process_running"
    finally:
        pause.release()
        thread.join(60)
    assert out["resp"].status_code == 200, out["resp"].text
    assert db.get_topo_local(sid)["sha256"] == SHA
    assert db.get_process_status(sid)["status"] == "complete"
    assert _count("results", sid) > 0 and _count("extraction_cache", sid) > 0


def test_pipeline_discards_results_when_the_local_topo_changed(client, local_session, monkeypatch):
    """Something bypasses the 409 (stuck status reset): the stale run must not save anything."""
    sid = local_session
    pause = _Pause(monkeypatch)
    thread, out = _run_in_thread(client, sid)
    try:
        assert pause.reached.wait(30)
        db.update_process_status(sid, "idle")  # the guard is off: replace the topography
        assert client.put(LOCAL, json=_body(), headers=_h(sid)).status_code == 200
    finally:
        pause.release()
        thread.join(60)
    resp = out["resp"]
    assert resp.status_code == 409, resp.text
    # the change released the lock (R29 F68D-02): the run is superseded, whoever comes next
    assert resp.json()["detail"]["code"] == "process_superseded"
    assert db.get_topo_local(sid)["sha256"] == SHA_OTHER
    assert _count("results", sid) == 0 and _count("extraction_cache", sid) == 0
    assert db.get_process_status(sid)["status"] == "idle"


def test_pipeline_that_keeps_its_lock_discards_results_when_the_local_topo_changed(client, local_session, monkeypatch):
    """The topography identity check still guards a run whose token and busy state survived."""
    sid = local_session
    pause = _Pause(monkeypatch)
    thread, out = _run_in_thread(client, sid)
    try:
        assert pause.reached.wait(30)
        conn = db.get_connection()
        try:
            run_id = conn.execute("SELECT process_run_id FROM sessions WHERE id = ?", (sid,)).fetchone()[0]
        finally:
            conn.close()
        db.update_process_status(sid, "idle")  # the guard is off: replace the topography
        assert client.put(LOCAL, json=_body(), headers=_h(sid)).status_code == 200
        conn = db.get_connection()  # ...and the lock comes back under the same token
        try:
            conn.execute(
                "UPDATE sessions SET process_status = 'running', process_run_id = ? WHERE id = ?", (run_id, sid)
            )
            conn.commit()
        finally:
            conn.close()
    finally:
        pause.release()
        thread.join(60)
    resp = out["resp"]
    assert resp.status_code == 409, resp.text
    assert resp.json()["detail"]["code"] == "topo_changed_during_process"
    assert _count("results", sid) == 0 and _count("extraction_cache", sid) == 0


def test_pipeline_discards_results_when_the_server_topo_mesh_changed(client, pit_mesh_design, pit_mesh_asbuilt, monkeypatch):
    sid = db.create_session()
    _upload(client, sid, pit_mesh_design, "design")
    _upload(client, sid, pit_mesh_asbuilt, "topo")
    db.save_sections(sid, _sections())
    pause = _Pause(monkeypatch)
    thread, out = _run_in_thread(client, sid)
    try:
        assert pause.reached.wait(30)
        db.update_process_status(sid, "idle")
        _upload(client, sid, pit_mesh_asbuilt, "topo")  # new mesh id
    finally:
        pause.release()
        thread.join(60)
    resp = out["resp"]
    assert resp.status_code == 409, resp.text
    assert resp.json()["detail"]["code"] == "process_superseded"
    assert _count("results", sid) == 0 and _count("extraction_cache", sid) == 0
    assert db.get_process_status(sid)["status"] == "idle"


def test_pipeline_saves_when_the_topography_is_unchanged(client, local_session):
    resp = client.post(f"{API}/process", headers=_h(local_session))
    assert resp.status_code == 200, resp.text
    assert db.get_process_status(local_session)["status"] == "complete"


# ----------------------------------------------------- F68A-02: TOCTOU on profiles / grid


def _profile(key: str, lo: float = 0.0, hi: float = 10.0) -> TpfItem:
    return TpfItem(key, "ok", [], np.linspace(lo, hi, 4), 100.0 + np.arange(4.0))


@pytest.fixture()
def keyed(client):
    sid = "toctou"
    sections = [{"name": "S-1", "origin": [100.0, 200.0], "azimuth": 90.0, "length": 200.0, "sector": "S1"}]
    db.get_or_create_session(sid)
    db.register_topo_local(sid, _body(SHA, filename="a.stl"))
    db.save_sections(sid, sections)
    key = section_wire(process._section_from_dict(sections[0]))["section_key"]
    return sid, key


def test_save_profiles_of_a_stale_fingerprint_is_409_and_does_not_touch_the_new_one(keyed):
    sid, key = keyed
    db.register_topo_local(sid, _body(SHA_OTHER, filename="b.stl"))  # replaced: sha A is stale now
    db.save_topo_profiles(sid, SHA_OTHER, "section", [_profile(key, 0.0, 5.0)], CUTTER_VERSION)
    before = db.get_topo_profiles(sid, SHA_OTHER)[key]["distances"].tolist()

    with pytest.raises(TopoLocalError) as info:
        db.save_topo_profiles(sid, SHA, "section", [_profile(key)], CUTTER_VERSION, expected_sha256=SHA)

    assert info.value.code == "topo_fingerprint_mismatch"
    assert db.get_topo_profiles(sid, SHA) == {}
    assert db.get_topo_profiles(sid, SHA_OTHER)[key]["distances"].tolist() == before


def test_save_profiles_after_delete_does_not_resurrect_rows(keyed):
    sid, key = keyed
    db.delete_topo_local(sid)
    with pytest.raises(TopoLocalError) as info:
        db.save_topo_profiles(sid, SHA, "section", [_profile(key)], CUTTER_VERSION, expected_sha256=SHA)
    assert info.value.code == "topo_local_not_registered"
    assert _count("topo_profiles", sid) == 0


def test_save_profiles_resolves_the_sections_inside_the_transaction(keyed):
    sid, key = keyed
    seen: list = []

    def authorize(sections):
        seen.append(sections)
        return [_profile(key)], {key: "S-1"}

    assert db.save_topo_profiles(sid, SHA, "section", [], CUTTER_VERSION, expected_sha256=SHA, authorize=authorize) == 1
    assert seen and seen[0][0]["name"] == "S-1"


def _grid(sid: str, sha: str) -> PlanGrid:
    return PlanGrid(sha, "g" * 32, 0.0, 0.0, 1.0, 2, 2, np.zeros((2, 2), dtype=np.float32))


def test_save_plan_grid_of_a_stale_fingerprint_is_409_and_keeps_the_new_one(keyed):
    sid, _ = keyed
    db.register_topo_local(sid, _body(SHA_OTHER, filename="b.stl"))
    db.save_plan_grid(sid, _grid(sid, SHA_OTHER))
    with pytest.raises(TopoLocalError) as info:
        db.save_plan_grid(sid, _grid(sid, SHA), expected_sha256=SHA)
    assert info.value.code == "topo_fingerprint_mismatch"
    assert db.get_plan_grid(sid).topo_sha256 == SHA_OTHER


def test_save_plan_grid_after_delete_does_not_resurrect_it(keyed):
    sid, _ = keyed
    db.delete_topo_local(sid)
    with pytest.raises(TopoLocalError) as info:
        db.save_plan_grid(sid, _grid(sid, SHA), expected_sha256=SHA)
    assert info.value.code == "topo_local_not_registered"
    assert db.get_plan_grid(sid) is None


def test_save_plan_grid_runs_the_spec_check_in_the_transaction(keyed):
    sid, _ = keyed
    def authorize(sections):
        seen.append(sections)
        raise TopoLocalError("plan_grid_spec_mismatch", reason="stub")

    seen: list = []
    with pytest.raises(TopoLocalError) as info:
        db.save_plan_grid(sid, _grid(sid, SHA), expected_sha256=SHA, authorize=authorize)
    assert seen and seen[0][0]["name"] == "S-1"
    assert info.value.code == "plan_grid_spec_mismatch"
    assert db.get_plan_grid(sid) is None


def test_router_put_profiles_cannot_overwrite_after_the_topo_changed(client, keyed, monkeypatch):
    """The topography changes between the router's read and the write: nothing is written."""
    import api.routers.topo_local_upload as upload

    sid, key = keyed
    real = db.save_topo_profiles

    def replaced_first(*args, **kwargs):
        db.register_topo_local(sid, _body(SHA_OTHER, filename="b.stl"))
        return real(*args, **kwargs)

    monkeypatch.setattr(upload.db, "save_topo_profiles", replaced_first)
    body = encode_tpf1(TpfBatch(kind="section", topo_sha256=SHA, cutter_version=CUTTER_VERSION, engine=ENGINE,
                                items=[_profile(key)]))
    resp = client.put(f"{LOCAL}/profiles", content=body, headers={**_h(sid), "Content-Type": "application/octet-stream"})
    assert resp.status_code == 409, resp.text
    assert resp.json()["detail"]["code"] == "topo_fingerprint_mismatch"
    assert _count("topo_profiles", sid) == 0


# ----------------------------------------------------------- F68B-01: register before parse


def test_unregistered_session_gets_404_before_the_body_is_parsed(client):
    for path in ("profiles", "plan-grid"):
        resp = client.put(f"{LOCAL}/{path}", content=b"\x00" * 64, headers=_h("never-registered"))
        assert resp.status_code == 404, resp.text
        assert resp.json()["detail"]["code"] == "topo_local_not_registered"


def test_parse_is_not_reached_without_registration(client, monkeypatch):
    import api.routers.topo_local_upload as upload

    def boom(*args, **kwargs):
        raise AssertionError("parse_tpf1 must not run before the registration check")

    monkeypatch.setattr(upload, "parse_tpf1", boom)
    resp = client.put(f"{LOCAL}/profiles", content=b"TPF1", headers=_h("never-registered-2"))
    assert resp.status_code == 404


# ----------------------------------------------------------- F68B-02: nodes inside the window


def _put_profiles(client, sid, items, kind="section"):
    body = encode_tpf1(TpfBatch(kind=kind, topo_sha256=SHA, cutter_version=CUTTER_VERSION, engine=ENGINE, items=items))
    return client.put(f"{LOCAL}/profiles", content=body, headers={**_h(sid), "Content-Type": "application/octet-stream"})


@pytest.mark.parametrize("lo,hi", [(-1e9, 1e9), (0.0, 100.02), (-100.5, 0.0), (1e12, 1e12 + 5)])
def test_nodes_outside_the_section_window_are_422(client, keyed, lo, hi):
    sid, key = keyed  # window of the section: [-100, 100]
    resp = _put_profiles(client, sid, [_profile(key, lo, hi)])
    assert resp.status_code == 422, resp.text
    assert resp.json()["detail"]["code"] == "profile_batch_invalid"
    assert _count("topo_profiles", sid) == 0


def test_a_bad_node_rejects_the_whole_batch(client, keyed):
    sid, key = keyed
    sections = db.get_sections(sid) + [
        {"name": "S-2", "origin": [150.0, 260.0], "azimuth": 45.0, "length": 120.0, "sector": "S1"}
    ]
    db.save_sections(sid, sections)
    key2 = section_wire(process._section_from_dict(sections[1]))["section_key"]
    resp = _put_profiles(client, sid, [_profile(key, 0.0, 10.0), _profile(key2, 0.0, 500.0)])
    assert resp.status_code == 422
    assert _count("topo_profiles", sid) == 0


@pytest.mark.parametrize("lo,hi", [(-100.0, 100.0), (-100.004, 100.004), (-99.9, 99.9)])
def test_nodes_on_the_window_edge_pass(client, keyed, lo, hi):
    sid, key = keyed
    resp = _put_profiles(client, sid, [_profile(key, lo, hi)])
    assert resp.status_code == 200, resp.text
    assert resp.json() == {"stored": 1, "rejected": []}


def test_failed_items_have_no_nodes_and_still_pass(client, keyed):
    sid, key = keyed
    resp = _put_profiles(client, sid, [TpfItem(key, "failed", ["no_section_intersection"])])
    assert resp.status_code == 200 and resp.json()["stored"] == 1


def test_real_engine_profiles_pass_the_window_check(client, local_session, pit_mesh_asbuilt):
    """Profiles cut by the real stage A (rounded to 3 decimals) are inside every window."""
    from core.section_cutter import cut_section_nodes, section_line_from_dict

    sid = local_session
    items = []
    for raw in _sections():
        sec = section_line_from_dict(raw)
        nodes = cut_section_nodes(pit_mesh_asbuilt, sec)
        key = section_wire(sec)["section_key"]
        items.append(TpfItem(key, "ok", [], nodes.distances, nodes.elevations) if not nodes.warnings
                     else TpfItem(key, "failed", list(nodes.warnings)))
    resp = _put_profiles(client, sid, items)
    assert resp.status_code == 200, resp.text
    assert resp.json() == {"stored": len(items), "rejected": []}


# ---------------------------------------------------------------- F68B-04: register body cap


def test_register_body_over_the_cap_is_413(client):
    huge = _body(filename="x" * 100) | {"padding": "y" * (64 * 1024)}
    resp = client.put(LOCAL, content=__import__("json").dumps(huge), headers={**_h(), "Content-Type": "application/json"})
    assert resp.status_code == 413, resp.text
    assert resp.json()["detail"]["code"] == "register_body_too_large"
    assert db.get_topo_local(SID) is None


def test_register_chunked_body_over_the_cap_is_413(client):
    payload = __import__("json").dumps(_body() | {"padding": "y" * (64 * 1024)}).encode()

    def chunks():
        for i in range(0, len(payload), 4096):
            yield payload[i : i + 4096]

    resp = client.put(LOCAL, content=chunks(), headers={**_h(), "Content-Type": "application/json"})
    assert resp.status_code == 413, resp.text
    assert resp.json()["detail"]["code"] == "register_body_too_large"


def test_a_normal_register_body_is_far_below_the_cap(client):
    resp = client.put(LOCAL, json=_body(filename="n" * 255), headers=_h())
    assert resp.status_code == 200, resp.text
