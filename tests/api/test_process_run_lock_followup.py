"""Second closure of R28 F68 (R29 F68D-01 … F68D-05).

* F68D-01: the startup reset of orphan runs only happens when this process gets an exclusive
  non-blocking ``flock`` next to the database; a shared one is then held for the whole
  ``lifespan`` so another server process (more uvicorn workers, overlapped Docker restart)
  never frees a run that is alive. Without ``fcntl`` it resets only with one configured worker.
* F68D-02: a run whose lock was released (sections changed) cannot save results even when no
  other run took over; ``complete`` / invalidation clear ``process_run_id``.
* F68D-03: ``POST /process`` creates the session off the event loop.
* F68D-04: the ``process_run_id`` migration tolerates a concurrent ``ALTER``.
* F68D-05: ``POST /process`` 409 carries ``code``; the agent reports the structured 409 codes.
* F68E-01: a filesystem that refuses ``flock`` (``ENOLCK``, ``EOPNOTSUPP``, ...) is not a peer:
  no wait for one, a truthful warning, reset only with one worker. Only ``EAGAIN`` /
  ``EWOULDBLOCK`` / ``EACCES`` are contention.
* F68E-02: a lock file that exists but is not writable is locked through a read-only descriptor.
"""
from __future__ import annotations

import dataclasses
import errno
import fcntl
import logging
import os
import sqlite3
import subprocess
import sys
import textwrap
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

import api.ai_agent_write_handlers as write_handlers
import api.database as db
import api.main as main
import api.routers.process as process
from api.ai_agent_write_handlers import RunReconciliationArgs, run_reconciliation
from api.main import app
from tests.api.test_process_local_topo import _sections


def _status(sid: str) -> str:
    return db.get_process_status(sid)["status"]


def _run_id(sid: str):
    conn = db.get_connection()
    try:
        return conn.execute("SELECT process_run_id FROM sessions WHERE id = ?", (sid,)).fetchone()[0]
    finally:
        conn.close()


def _lock_path() -> Path:
    return Path(str(db.DB_PATH) + ".lifespan.lock")


def _orphan(name: str = "orphan", status: str = "running") -> str:
    sid = db.get_or_create_session(name)
    db.update_process_status(sid, status, 1, 4, 1)
    return sid


@pytest.fixture()
def other_process_lock(api_isolated_db):
    """A file descriptor holding a shared lock, as a live server process on the same database."""
    fd = os.open(_lock_path(), os.O_RDWR | os.O_CREAT, 0o644)
    fcntl.flock(fd, fcntl.LOCK_SH)
    try:
        yield fd
    finally:
        os.close(fd)


# ----------------------------------------------------------------------- F68D-01


def test_startup_does_not_reset_when_another_process_holds_the_lock(other_process_lock):
    sid = _orphan()
    with TestClient(app):
        assert _status(sid) == "running"  # the other process may be running it
    assert _status(sid) == "running"


def test_startup_without_other_process_still_resets(api_isolated_db):
    sid = _orphan()
    with TestClient(app):
        assert _status(sid) == "idle"
        assert _run_id(sid) is None


def test_startup_does_not_reset_when_a_subprocess_holds_the_lock(api_isolated_db):
    script = textwrap.dedent(
        """
        import fcntl, os, sys
        fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o644)
        fcntl.flock(fd, fcntl.LOCK_SH)
        print("ready", flush=True)
        sys.stdin.readline()
        """
    )
    proc = subprocess.Popen(
        [sys.executable, "-c", script, str(_lock_path())],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
    )
    try:
        assert proc.stdout.readline().strip() == "ready"
        sid = _orphan()
        with TestClient(app):
            assert _status(sid) == "running"
        proc.stdin.write("\n")
        proc.stdin.flush()
        proc.wait(timeout=30)
        with TestClient(app):  # the other process is gone: this one may reset
            assert _status(sid) == "idle"
    finally:
        if proc.poll() is None:
            proc.kill()
        proc.wait()


def test_second_server_process_does_not_free_the_run_of_the_first(api_isolated_db):
    """Two lifespans on the same database (two workers): the second never resets the first's run."""
    with TestClient(app):
        sid = _orphan("live")  # a run claimed by the first "process" after its startup
        with TestClient(app):
            assert _status(sid) == "running"
        assert _status(sid) == "running"


def test_lifespan_keeps_a_shared_lock_and_releases_it_on_shutdown(api_isolated_db):
    probe = os.open(_lock_path(), os.O_RDWR | os.O_CREAT, 0o644)
    try:
        with TestClient(app):
            with pytest.raises(BlockingIOError):
                fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)  # held (shared) during the lifespan
            fcntl.flock(probe, fcntl.LOCK_SH | fcntl.LOCK_NB)  # but shareable with other processes
            fcntl.flock(probe, fcntl.LOCK_UN)
        fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)  # released at shutdown
    finally:
        os.close(probe)


def test_skipped_reset_is_logged(other_process_lock, caplog):
    _orphan()
    with caplog.at_level("INFO", logger="api.main"), TestClient(app):
        pass
    assert any("another server process" in r.getMessage() for r in caplog.records)


@pytest.mark.parametrize("workers, resets", [(1, True), (2, False)])
def test_without_fcntl_resets_only_with_a_single_worker(api_isolated_db, monkeypatch, workers, resets):
    monkeypatch.setattr(main, "fcntl", None)
    monkeypatch.setattr(main, "DEPLOY", dataclasses.replace(main.DEPLOY, workers=workers))
    sid = _orphan()
    with TestClient(app):
        assert _status(sid) == ("idle" if resets else "running")


def test_lock_file_that_cannot_be_opened_falls_back_to_the_worker_rule(api_isolated_db, monkeypatch):
    def refuse(*args, **kwargs):
        raise PermissionError("read-only")

    monkeypatch.setattr(main.os, "open", refuse)
    monkeypatch.setattr(main, "DEPLOY", dataclasses.replace(main.DEPLOY, workers=3))
    sid = _orphan()
    with TestClient(app):
        assert _status(sid) == "running"


# ----------------------------------------------------------------------- F68D-02


def test_run_invalidated_by_a_section_change_saves_nothing_even_without_a_new_run(api_isolated_db):
    sid = db.get_or_create_session("invalidated")
    run = db.begin_process_run(sid)
    assert run and _run_id(sid) == run
    db.save_sections(sid, _sections())
    db.invalidate_analysis(sid)  # sections change: the lock is released, no new run
    assert _status(sid) == "idle" and _run_id(sid) is None

    with pytest.raises(db.StaleProcessRunError):
        db.commit_pipeline_results(sid, db.get_topo_identity(sid), [], [{"section": "S-01"}], 1, run_id=run)

    assert db.get_results_count(sid) == 0
    assert _status(sid) == "idle"


def test_invalidate_analysis_clears_the_run_token(api_isolated_db):
    sid = db.get_or_create_session("token-cleared")
    db.begin_process_run(sid)
    db.invalidate_analysis(sid)
    assert _run_id(sid) is None and _status(sid) == "idle"


def test_complete_clears_the_run_token_and_a_second_commit_is_refused(api_isolated_db):
    sid = db.get_or_create_session("complete")
    run = db.begin_process_run(sid)
    topo = db.get_topo_identity(sid)
    db.commit_pipeline_results(sid, topo, [], [{"section": "S-01"}], 1, run_id=run)
    assert _status(sid) == "complete" and _run_id(sid) is None
    assert db.get_results_count(sid) == 1
    with pytest.raises(db.StaleProcessRunError):
        db.commit_pipeline_results(sid, topo, [], [{"section": "S-02"}], 1, run_id=run)
    assert db.get_results_count(sid) == 1


def test_commit_requires_the_busy_state_even_with_a_matching_token(api_isolated_db):
    sid = db.get_or_create_session("not-busy")
    run = db.begin_process_run(sid)
    db.update_process_status(sid, "idle")  # released elsewhere; the token is still there
    assert _run_id(sid) == run
    with pytest.raises(db.StaleProcessRunError):
        db.commit_pipeline_results(sid, db.get_topo_identity(sid), [], [{"section": "S"}], 1, run_id=run)
    assert db.get_results_count(sid) == 0


@pytest.mark.asyncio
async def test_run_invalidated_midway_saves_nothing_through_the_worker(api_isolated_db, monkeypatch):
    sid = db.get_or_create_session("midway")
    db.save_sections(sid, _sections())

    def pipeline(session_id, sections_raw, overrides):
        db.save_sections(session_id, _sections())
        db.invalidate_analysis(session_id)  # the user edits the sections while it runs
        run_id = process._CURRENT_RUN_ID.get()
        db.commit_pipeline_results(
            session_id, db.get_topo_identity(session_id), [], [{"section": "S-01"}], 1, run_id=run_id
        )
        return {"status": "complete"}

    with pytest.raises(db.StaleProcessRunError):
        await process._run_in_executor(process.claim_and_run_pipeline_sync, sid, {}, pipeline)
    assert db.get_results_count(sid) == 0
    assert _status(sid) == "idle"


# ----------------------------------------------------------------------- F68D-03


@pytest.mark.asyncio
async def test_run_process_creates_the_session_off_the_event_loop(api_isolated_db, monkeypatch):
    loop_thread = threading.get_ident()
    seen: list[int] = []
    original = db.get_or_create_session

    def tracking(session_id=None):
        seen.append(threading.get_ident())
        return original(session_id)

    monkeypatch.setattr(db, "get_or_create_session", tracking)
    request = SimpleNamespace(state=SimpleNamespace(session_id="fresh-session"))
    with pytest.raises(HTTPException) as caught:
        await process.run_process(request)  # no sections -> 400
    assert caught.value.status_code == 400
    assert seen and all(t != loop_thread for t in seen)


# ----------------------------------------------------------------------- F68D-04


class _AlterRaces:
    """Connection proxy: the column looks absent, but a concurrent process adds it first."""

    def __init__(self, conn, error: str) -> None:
        self._conn, self._error = conn, error

    def execute(self, sql, *args):
        if sql.startswith("ALTER TABLE sessions ADD COLUMN process_run_id"):
            raise sqlite3.OperationalError(self._error)
        cursor = self._conn.execute(sql, *args)
        if sql.startswith("PRAGMA table_info"):
            rows = [r for r in cursor.fetchall() if r["name"] != "process_run_id"]
            return rows
        return cursor


def test_process_run_column_migration_tolerates_duplicate_column(api_isolated_db):
    conn = db.get_connection()
    try:
        db._ensure_process_run_column(_AlterRaces(conn, "duplicate column name: process_run_id"))
    finally:
        conn.close()


def test_process_run_column_migration_still_raises_other_operational_errors(api_isolated_db):
    conn = db.get_connection()
    try:
        with pytest.raises(sqlite3.OperationalError, match="disk I/O error"):
            db._ensure_process_run_column(_AlterRaces(conn, "disk I/O error"))
    finally:
        conn.close()


# ----------------------------------------------------------------------- F68D-05


def test_post_process_409_carries_the_code(api_isolated_db, monkeypatch):
    sid = db.get_or_create_session("busy-post")
    with TestClient(app) as client:
        db.update_process_status(sid, "running")  # after the startup reset
        resp = client.post("/api/v1/process", headers={"X-Session-ID": sid})
    assert resp.status_code == 409
    assert resp.json()["detail"] == {"code": "process_running", "message": process._MSG_PROCESS_RUNNING}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "code", ["process_superseded", "topo_changed_during_process", "process_running"]
)
async def test_agent_reports_the_code_of_a_structured_409(api_isolated_db, monkeypatch, code):
    sid = db.get_or_create_session("agent-409")
    db.save_sections(sid, _sections())

    def rejected(session_id, sections_raw, overrides):
        raise HTTPException(409, detail={"code": code, "message": f"mensaje {code}"})

    monkeypatch.setattr(write_handlers, "_run_pipeline_sync", rejected)
    result = await run_reconciliation(sid, RunReconciliationArgs())

    assert result == {"ok": False, "error": code, "message": f"mensaje {code}"}
    assert _status(sid) == "idle"


@pytest.mark.asyncio
async def test_agent_keeps_pipeline_rejected_for_other_errors(api_isolated_db, monkeypatch):
    sid = db.get_or_create_session("agent-400")
    db.save_sections(sid, _sections())

    def rejected(session_id, sections_raw, overrides):
        raise HTTPException(400, "design mesh not uploaded")

    monkeypatch.setattr(write_handlers, "_run_pipeline_sync", rejected)
    result = await run_reconciliation(sid, RunReconciliationArgs())
    assert result["error"] == "pipeline_rejected" and "design mesh" in result["message"]


# ----------------------------------------------------------------------- F68E-01


def _os_error(code: int) -> OSError:
    return OSError(code, os.strerror(code))


@pytest.mark.parametrize("code", [errno.ENOLCK, errno.EOPNOTSUPP, errno.ENOSYS])
def test_filesystem_without_locks_is_not_taken_for_a_peer(api_isolated_db, monkeypatch, caplog, code):
    """No contention wait: one exclusive attempt, a truthful warning, and no reset with 2 workers."""
    calls: list[int] = []

    def refuse(fd, operation):
        calls.append(operation)
        raise _os_error(code)

    monkeypatch.setattr(main.fcntl, "flock", refuse)
    monkeypatch.setattr(main, "DEPLOY", dataclasses.replace(main.DEPLOY, workers=2))
    sid = _orphan()
    started = time.monotonic()
    with caplog.at_level(logging.WARNING, logger="api.main"), TestClient(app):
        assert _status(sid) == "running"  # no lock and several workers: never reset
    assert len(calls) == 1  # the exclusive attempt only: no shared-lock retries
    assert time.monotonic() - started < main._LOCK_SHARED_WAIT_S
    messages = [r.getMessage() for r in caplog.records if r.name == "api.main"]
    assert not any("another server process" in m for m in messages)
    assert any("lifespan lock" in m and os.strerror(code) in m for m in messages)


@pytest.mark.parametrize("code", [errno.ENOLCK, errno.EOPNOTSUPP, errno.ENOSYS])
def test_filesystem_without_locks_resets_only_with_a_single_worker(api_isolated_db, monkeypatch, code):
    def refuse(fd, operation):
        raise _os_error(code)

    monkeypatch.setattr(main.fcntl, "flock", refuse)
    monkeypatch.setattr(main, "DEPLOY", dataclasses.replace(main.DEPLOY, workers=1))
    sid = _orphan()
    with TestClient(app):
        assert _status(sid) == "idle"


@pytest.mark.parametrize("code", [errno.EAGAIN, errno.EWOULDBLOCK, errno.EACCES])
def test_real_contention_still_waits_for_the_peer(api_isolated_db, monkeypatch, code):
    calls: list[int] = []

    def busy(fd, operation):
        calls.append(operation)
        raise _os_error(code)

    monkeypatch.setattr(main.fcntl, "flock", busy)
    monkeypatch.setattr(main, "_LOCK_SHARED_WAIT_S", 0.3)
    monkeypatch.setattr(main, "DEPLOY", dataclasses.replace(main.DEPLOY, workers=2))
    sid = _orphan()
    with TestClient(app):
        assert _status(sid) == "running"
    assert len(calls) > 2  # the shared lock is retried until the deadline


def test_shared_lock_refused_by_the_filesystem_does_not_wait(api_isolated_db, monkeypatch):
    real_flock = fcntl.flock
    calls: list[int] = []

    def flaky(fd, operation):
        calls.append(operation)
        if operation & fcntl.LOCK_SH:
            raise _os_error(errno.ENOLCK)
        return real_flock(fd, operation)

    monkeypatch.setattr(main.fcntl, "flock", flaky)
    sid = _orphan()
    with TestClient(app):
        assert _status(sid) == "idle"  # the exclusive lock was taken: the reset is legitimate
    assert len(calls) == 2  # exclusive, then one shared attempt: no retries


# ----------------------------------------------------------------------- F68E-02


def _make_read_only_lock_file() -> None:
    path = _lock_path()
    path.touch()
    path.chmod(0o444)
    try:
        fd = os.open(path, os.O_RDWR)
    except PermissionError:
        return
    os.close(fd)
    pytest.skip("the lock file stays writable for this user (root?)")


def test_read_only_lock_file_is_locked_through_a_read_only_descriptor(api_isolated_db, monkeypatch):
    _make_read_only_lock_file()
    monkeypatch.setattr(main, "DEPLOY", dataclasses.replace(main.DEPLOY, workers=3))
    sid = _orphan()
    with TestClient(app):
        assert _status(sid) == "idle"  # locked read-only: this process may reset
        probe = os.open(_lock_path(), os.O_RDONLY)
        try:
            with pytest.raises(BlockingIOError):
                fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)  # held during the lifespan
        finally:
            os.close(probe)
    assert os.stat(_lock_path()).st_mode & 0o777 == 0o444  # the file itself is not touched
