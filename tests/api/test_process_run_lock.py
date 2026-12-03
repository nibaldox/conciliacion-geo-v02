"""Closure of R28 F68: no session stays locked forever, and the lock is not dismantled.

* F68AC-02: orphan ``running``/``processing`` sessions go back to ``idle`` at startup, and
  the return to ``idle`` on failure / cancellation lives in the worker thread (a cancelled
  ASGI coroutine is ``asyncio.CancelledError``, not an ``Exception``).
* F68AC-03: a per-run token makes a stale run unable to touch the state of the new one, and
  replacing / deleting the DESIGN mesh while the pipeline runs is 409 ``process_running``.
* F68AC-05: ``save_topo_profiles`` prepares what does not depend on the database outside
  ``BEGIN IMMEDIATE``; ``get_connection`` waits for a busy database long enough.
* F68BC-01 / F68BC-03: non-UTF-8 ``PUT /topo/local`` body is 422; its 16 KiB cap has its own code.
"""
from __future__ import annotations

import asyncio
import json
import sqlite3
import threading
import time
from types import SimpleNamespace

import numpy as np
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

import api.ai_agent_write_handlers as write_handlers
import api.database as db
import api.routers.process as process
import api.routers.topo_local_upload as upload
from api.ai_agent_write_handlers import run_reconciliation
from api.main import app
from api.topo_local_contract import TpfItem
from core.section_cutter import section_wire
from tests.api.test_process_local_topo import _sections, _upload
from tests.api.test_topo_local_races import (  # noqa: F401  (fixtures)
    API,
    LOCAL,
    SHA,
    _body,
    _h,
    _stl,
    client,
    keyed,
    local_session,
)

from api.ai_agent_write_handlers import RunReconciliationArgs


def _status(sid: str) -> str:
    return db.get_process_status(sid)["status"]


def _run_id(sid: str):
    conn = db.get_connection()
    try:
        return conn.execute("SELECT process_run_id FROM sessions WHERE id = ?", (sid,)).fetchone()[0]
    finally:
        conn.close()


def _wait_for(predicate, timeout: float = 10.0) -> bool:
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if predicate():
            return True
        time.sleep(0.02)
    return predicate()


# ------------------------------------------------------------------ F68AC-02: restart


@pytest.mark.parametrize("status", ["running", "processing"])
def test_startup_resets_orphan_busy_sessions_to_idle(api_isolated_db, status):
    orphan = db.get_or_create_session("orphan")
    db.save_results(orphan, [{"section": "S-01"}])
    db.update_process_status(orphan, status, 1, 4, 1)
    done = db.get_or_create_session("done")
    db.update_process_status(done, "complete", 4, 4, 4)

    with TestClient(app):  # the lifespan runs: no previous thread can be alive
        pass

    assert db.get_process_status(orphan) == {
        "status": "idle", "current_section": 0, "total_sections": 0, "completed_sections": 0,
    }
    assert db.get_results_count(orphan) == 1  # only the lock is released
    assert _status(done) == "complete"


def test_reset_stale_process_runs_reports_how_many(api_isolated_db):
    for name, status in (("a", "running"), ("b", "processing"), ("c", "idle"), ("d", "complete")):
        db.get_or_create_session(name)
        db.update_process_status(name, status)
    assert db.reset_stale_process_runs() == 2
    assert db.reset_stale_process_runs() == 0


# ------------------------------------------------- F68AC-02: cancellation / worker reset


def _request(sid: str):
    return SimpleNamespace(state=SimpleNamespace(session_id=sid))


async def _cancel_then_fail(coroutine_factory, module, sid: str) -> None:
    started, go = threading.Event(), threading.Event()

    def failing_pipeline(session_id, sections_raw, body_overrides):
        started.set()
        assert go.wait(30), "pipeline never released"
        raise RuntimeError("pipeline exploded after the client left")

    setattr(module, "_run_pipeline_sync", failing_pipeline)
    task = asyncio.create_task(coroutine_factory())
    assert await asyncio.to_thread(started.wait, 30)
    assert _status(sid) == "running"
    task.cancel()  # the ASGI coroutine is cancelled (client disconnect, server shutdown)
    with pytest.raises(asyncio.CancelledError):
        await task
    assert _status(sid) == "running"  # the worker is still alive: the lock is legitimate
    go.set()
    assert await asyncio.to_thread(_wait_for, lambda: _status(sid) == "idle")


@pytest.mark.asyncio
async def test_run_process_cancelled_then_failing_pipeline_returns_to_idle(api_isolated_db, monkeypatch):
    sid = db.get_or_create_session("cancel-process")
    db.save_sections(sid, _sections())
    monkeypatch.setattr(process, "_run_pipeline_sync", process._run_pipeline_sync)  # restored on teardown
    await _cancel_then_fail(lambda: process.run_process(_request(sid)), process, sid)


@pytest.mark.asyncio
async def test_agent_run_reconciliation_cancelled_then_failing_pipeline_returns_to_idle(api_isolated_db, monkeypatch):
    sid = db.get_or_create_session("cancel-agent")
    db.save_sections(sid, _sections())
    monkeypatch.setattr(write_handlers, "_run_pipeline_sync", write_handlers._run_pipeline_sync)
    await _cancel_then_fail(lambda: run_reconciliation(sid, RunReconciliationArgs()), write_handlers, sid)


@pytest.mark.asyncio
async def test_cancellation_before_the_worker_starts_never_claims_the_session(api_isolated_db, monkeypatch):
    """The claim is made by the worker itself: no window between the claim and the thread."""
    from concurrent.futures import ThreadPoolExecutor

    sid = db.get_or_create_session("cancel-early")
    db.save_sections(sid, _sections())
    calls: list = []
    monkeypatch.setattr(process, "_run_pipeline_sync", lambda *a: calls.append(a))
    gate = threading.Event()
    loop = asyncio.get_running_loop()
    pool = ThreadPoolExecutor(max_workers=1)
    loop.set_default_executor(pool)
    blocker = loop.run_in_executor(None, gate.wait, 30)  # the only worker is busy: the job queues
    try:
        task = asyncio.create_task(process.run_process(_request(sid)))
        await asyncio.sleep(0.2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    finally:
        gate.set()
        await blocker
        pool.shutdown(wait=True)
    assert _status(sid) == "idle" and calls == []


# ----------------------------------------------------------------- F68AC-03: run token


def test_stale_run_cannot_touch_the_state_of_the_new_one(api_isolated_db):
    sid = db.get_or_create_session("tokens")
    run_a = db.begin_process_run(sid)
    assert run_a and db.begin_process_run(sid) is None  # still the only owner
    db.update_process_status(sid, "idle")  # the guard went away (sections changed, ...)
    run_b = db.begin_process_run(sid)
    assert run_b and run_b != run_a and _run_id(sid) == run_b

    db.update_process_status(sid, "processing", 1, 3, 1, run_a)  # stale progress: ignored
    db.update_process_status(sid, "idle", 0, 0, 0, run_a)  # stale return to idle: ignored
    assert db.get_process_status(sid)["status"] == "running"

    db.update_process_status(sid, "processing", 2, 3, 2, run_b)
    assert db.get_process_status(sid) == {
        "status": "processing", "current_section": 2, "total_sections": 3, "completed_sections": 2,
    }
    db.update_process_status(sid, "idle", 0, 0, 0, run_b)
    assert _status(sid) == "idle"


def test_progress_of_a_run_after_it_was_reset_does_not_reopen_the_lock(api_isolated_db):
    sid = db.get_or_create_session("no-reopen")
    run = db.begin_process_run(sid)
    db.update_process_status(sid, "idle")  # something released the session
    db.update_process_status(sid, "processing", 1, 3, 1, run)
    assert _status(sid) == "idle"


def test_try_begin_process_keeps_returning_a_bool(api_isolated_db):
    sid = db.get_or_create_session("bool")
    assert db.try_begin_process(sid) is True and db.try_begin_process(sid) is False


@pytest.mark.asyncio
async def test_failing_stale_worker_does_not_idle_the_new_run(api_isolated_db, monkeypatch):
    sid = db.get_or_create_session("stale-worker")
    db.save_sections(sid, _sections())
    seen = {}

    def stale_then_fail(session_id, sections_raw, body_overrides):
        db.update_process_status(session_id, "idle")  # the lock was dropped under this run...
        seen["b"] = db.begin_process_run(session_id)  # ...and a new run took the session
        raise RuntimeError("the old run fails afterwards")

    monkeypatch.setattr(process, "_run_pipeline_sync", stale_then_fail)
    with pytest.raises(HTTPException) as caught:
        await process.run_process(_request(sid))
    assert caught.value.status_code == 500
    assert seen["b"] and _run_id(sid) == seen["b"]
    assert _status(sid) == "running"  # the new run keeps its state


# --------------------------------------------------------- F68AC-03: design mesh is locked


@pytest.mark.parametrize("status", ["running", "processing"])
def test_design_upload_is_409_while_busy(client, local_session, pit_mesh_design, status):
    sid = local_session
    before = db.get_mesh(sid, "design")["id"]
    db.save_results(sid, [{"section": "S-01", "x": 1}])
    db.update_process_status(sid, status)

    resp = client.post(
        f"{API}/meshes/upload",
        files={"file": ("design.stl", _stl(pit_mesh_design), "application/octet-stream")},
        data={"type": "design"},
        headers=_h(sid),
    )

    assert resp.status_code == 409, resp.text
    assert resp.json()["detail"]["code"] == "process_running"
    assert db.get_mesh(sid, "design")["id"] == before
    assert db.get_results_count(sid) == 1
    assert _status(sid) == status


@pytest.mark.parametrize("status", ["running", "processing"])
def test_design_mesh_delete_is_409_while_busy(client, pit_mesh_design, status):
    sid = db.create_session()
    mesh_id = _upload(client, sid, pit_mesh_design, "design")
    db.update_process_status(sid, status)

    resp = client.delete(f"{API}/meshes/{mesh_id}", headers=_h(sid))

    assert resp.status_code == 409, resp.text
    assert resp.json()["detail"]["code"] == "process_running"
    assert db.get_mesh(sid, "design")["id"] == mesh_id
    assert _status(sid) == status


def test_design_guard_lives_in_the_writing_transaction(client, pit_mesh_design):
    sid = db.create_session()
    mesh_id = _upload(client, sid, pit_mesh_design, "design")
    db.update_process_status(sid, "running")
    with pytest.raises(db.ProcessRunningError):
        db.save_mesh(session_id=sid, mesh_type="design", filename="d.stl", data=b"x", n_vertices=1, n_faces=1, bounds={})
    with pytest.raises(db.ProcessRunningError):
        db.delete_mesh(mesh_id)
    assert db.get_mesh(sid, "design")["id"] == mesh_id


def test_design_upload_and_delete_work_when_idle(client, pit_mesh_design):
    sid = db.create_session()
    mesh_id = _upload(client, sid, pit_mesh_design, "design")
    assert client.delete(f"{API}/meshes/{mesh_id}", headers=_h(sid)).status_code == 200
    assert _upload(client, sid, pit_mesh_design, "design")


# --------------------------------------------------- F68AC-05: shorter lock, busy timeout


def test_get_connection_waits_for_a_busy_database_long_enough(api_isolated_db):
    conn = db.get_connection()
    try:
        timeout_ms = conn.execute("PRAGMA busy_timeout").fetchone()[0]
    finally:
        conn.close()
    assert timeout_ms == int(db.SQLITE_BUSY_TIMEOUT_S * 1000) >= 30_000


class _TxProbe:
    """Records whether a ``BEGIN IMMEDIATE`` transaction is open each time a hook is hit."""

    def __init__(self, monkeypatch) -> None:
        self.conns: list[sqlite3.Connection] = []
        original = db.get_connection

        def tracked():
            conn = original()
            self.conns.append(conn)
            return conn

        monkeypatch.setattr(db, "get_connection", tracked)

    def in_tx(self) -> bool:
        return any(not _closed(c) and c.in_transaction for c in self.conns)


def _closed(conn: sqlite3.Connection) -> bool:
    try:
        conn.execute("SELECT 1")
    except sqlite3.ProgrammingError:
        return True
    return False


def test_profile_payloads_are_built_outside_the_write_transaction(keyed, monkeypatch):
    sid, key = keyed
    probe = _TxProbe(monkeypatch)
    during: list[bool] = []
    original = db._prepare_profile_payload

    def watching(item):
        during.append(probe.in_tx())
        return original(item)

    monkeypatch.setattr(db, "_prepare_profile_payload", watching)
    items = [TpfItem(key, "ok", [], np.linspace(0.0, 10.0, 4), 100.0 + np.arange(4.0))]

    stored = db.save_topo_profiles(
        sid, SHA, "section", items, "v", expected_sha256=SHA,
        authorize=lambda sections: (items, {key: "S-1"}),
    )

    assert stored == 1
    assert during == [False]  # prepared once, before BEGIN IMMEDIATE
    saved = db.get_topo_profiles(sid, SHA, [key], cutter_version="v")
    assert np.allclose(saved[key]["distances"], np.linspace(0.0, 10.0, 4))


def test_malformed_unaccepted_item_does_not_fail_the_batch(keyed):
    """An item the authorisation rejects is never validated for storage (as before)."""
    sid, key = keyed
    bad = TpfItem("unknown-key", "ok", [], np.array([0.0]), np.array([1.0]))  # n < 2
    good = TpfItem(key, "ok", [], np.linspace(0.0, 10.0, 4), 100.0 + np.arange(4.0))
    stored = db.save_topo_profiles(
        sid, SHA, "section", [bad, good], "v", expected_sha256=SHA,
        authorize=lambda sections: ([good], {key: "S-1"}),
    )
    assert stored == 1


def test_malformed_accepted_item_is_still_a_value_error_and_writes_nothing(keyed):
    sid, key = keyed
    bad = TpfItem(key, "ok", [], np.array([0.0]), np.array([1.0]))
    with pytest.raises(ValueError):
        db.save_topo_profiles(
            sid, SHA, "section", [bad], "v", expected_sha256=SHA,
            authorize=lambda sections: ([bad], {key: "S-1"}),
        )
    assert db.get_topo_profiles(sid, SHA, [key]) == {}


def _put_batch(client, sid, batch):
    from api.topo_local_contract import encode_tpf1

    return client.put(f"{LOCAL}/profiles", content=encode_tpf1(batch), headers={
        **_h(sid), "Content-Type": "application/octet-stream"})


def test_station_wires_are_not_recomputed_inside_the_lock(client, local_session, monkeypatch):
    """The router resolves the authorised keys on a snapshot of the sections, outside the lock."""
    from api.topo_local_contract import CUTTER_VERSION, TpfBatch
    from api.topo_local_service import resolve_heatmap_sector
    from tests.api.test_topo_local_races import ENGINE

    sid = local_session
    db.save_sections(sid, _sections()[:4])  # the symmetric ones: the heatmap needs a plain azimuth/length
    sections = db.get_sections(sid)
    sector = resolve_heatmap_sector(sections, None)
    original = upload.heatmap_station_wires
    wires = original(sections, sector, 5.0)
    items = [TpfItem(w["section_key"], "failed", ["no_section_intersection"]) for w in wires[:2]]
    batch = TpfBatch(kind="station", topo_sha256=SHA, cutter_version=CUTTER_VERSION, engine=ENGINE,
                     items=items, sector=sector, longitudinal_step=5.0)
    probe = _TxProbe(monkeypatch)
    during: list[bool] = []

    def watching(*args, **kwargs):
        during.append(probe.in_tx())
        return original(*args, **kwargs)

    monkeypatch.setattr(upload, "heatmap_station_wires", watching)

    resp = _put_batch(client, sid, batch)

    assert resp.status_code == 200, resp.text
    assert resp.json()["stored"] == 2 and resp.json()["rejected"] == []
    assert during == [False]  # once, on the snapshot, outside BEGIN IMMEDIATE


def test_authorisation_is_recomputed_when_the_sections_changed_in_between(client, keyed, monkeypatch):
    """The snapshot is only reused when the sections read inside the transaction are identical."""
    from api.topo_local_contract import CUTTER_VERSION, TpfBatch
    from tests.api.test_topo_local_races import ENGINE

    sid, key = keyed
    batch = TpfBatch(kind="section", topo_sha256=SHA, cutter_version=CUTTER_VERSION, engine=ENGINE,
                     items=[TpfItem(key, "failed", ["no_section_intersection"])])
    original = db.get_sections
    state = {"calls": 0}

    def changing(session_id):
        rows = original(session_id)
        state["calls"] += 1
        if state["calls"] == 1:  # right after the snapshot is taken the sections are replaced
            db.save_sections(session_id, [])
        return rows

    monkeypatch.setattr(db, "get_sections", changing)
    resp = _put_batch(client, sid, batch)

    assert resp.status_code == 200, resp.text
    assert resp.json()["stored"] == 0 and resp.json()["rejected"][0]["section_key"] == key


# ---------------------------------------------------------- F68BC-01 / F68BC-03: register


@pytest.mark.parametrize("raw", [b"\xff\xfe", b"\xc3\x28", b'{"sha256": "\xff"}'])
def test_register_non_utf8_body_is_422(client, raw):
    resp = client.put(LOCAL, content=raw, headers={**_h(), "Content-Type": "application/json"})
    assert resp.status_code == 422, resp.text
    errors = resp.json()["detail"]
    assert errors and errors[0]["type"] == "json_invalid"
    assert errors[0]["loc"][0] == "body"
    json.dumps(errors)  # serialisable
    assert db.get_topo_local(_h()["X-Session-ID"]) is None


def test_register_invalid_json_keeps_answering_422(client):
    resp = client.put(LOCAL, content=b"{not json", headers={**_h(), "Content-Type": "application/json"})
    assert resp.status_code == 422, resp.text


def test_register_17_kib_body_is_413_with_its_own_code(client):
    payload = json.dumps(_body() | {"padding": "y" * (17 * 1024)}).encode()
    assert len(payload) > 16 * 1024
    resp = client.put(LOCAL, content=payload, headers={**_h(), "Content-Type": "application/json"})
    assert resp.status_code == 413, resp.text
    detail = resp.json()["detail"]
    assert detail["code"] == "register_body_too_large"
    assert detail["max_bytes"] == 16 * 1024


def test_register_chunked_17_kib_body_is_413_with_its_own_code(client):
    payload = json.dumps(_body() | {"padding": "y" * (17 * 1024)}).encode()

    def chunks():
        for i in range(0, len(payload), 2048):
            yield payload[i : i + 2048]

    resp = client.put(LOCAL, content=chunks(), headers={**_h(), "Content-Type": "application/json"})
    assert resp.status_code == 413, resp.text
    assert resp.json()["detail"]["code"] == "register_body_too_large"


def test_profile_batches_keep_profile_body_too_large(client, keyed, monkeypatch):
    """The profile endpoints are not affected by the register code."""
    sid, _ = keyed
    monkeypatch.setattr(upload, "_limit_bytes", lambda: 1024)
    resp = client.put(f"{LOCAL}/profiles", content=b"x" * 4096, headers={
        **_h(sid), "Content-Type": "application/octet-stream"})
    assert resp.status_code == 413
    assert resp.json()["detail"]["code"] == "profile_body_too_large"
