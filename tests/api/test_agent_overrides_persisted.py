"""O12-02 / O12C-01: the overrides of ``run_reconciliation`` are saved WITH the run's results, atomically.

A run launched by the agent with ``resolution`` / ``face_threshold`` / ``berm_threshold`` used those
values without saving them, so profiles, heatmap, exports and ``PUT .../reconciled`` read other
settings than the results. Now the EXPLICIT (non-``None``) overrides go to ``settings.process``
in the ``BEGIN IMMEDIATE`` transaction of ``db.commit_pipeline_results`` (one ``settings_version``
bump), after the run id, busy status, topography and detection settings were checked. A run that is
rejected (``process_running``, invalid setting, no sections, missing meshes or local profiles) or
fails late (``process_superseded``, ``topo_changed_during_process``, error) changes nothing; a
process-settings change made while it ran supersedes it. The tool result lists what was saved under
``saved_settings`` only when it really was.
"""

from __future__ import annotations

import copy

import pytest

import api.database as db
from api.ai_agent_write_handlers import run_reconciliation
from core.ai_v2.agent.models import RunReconciliationArgs

from .test_process_detection_params import (  # noqa: F401  (fixtures)
    API,
    SECTIONS,
    _clear_heatmap_cache,
    client,
    heatmap,
    world,
)
from .test_process_local_topo import _h


def _snapshot(sid: str):
    return db.read_settings_version(sid), copy.deepcopy(db.get_settings(sid))


@pytest.mark.parametrize("which", ["a", "b"])
@pytest.mark.asyncio
async def test_accepted_run_saves_only_the_explicit_overrides(world, which) -> None:
    sid = world[which]
    db.save_settings(sid, {"process": {"berm_threshold": 12.0, "max_berm_width": 20.0}, "tolerances": {"x": 1}})
    version = db.read_settings_version(sid)

    result = await run_reconciliation(sid, RunReconciliationArgs(resolution=0.5, face_threshold=40))

    assert result["ok"] is True, result
    assert result["saved_settings"] == {"resolution": 0.5, "face_threshold": 40.0}
    assert db.get_settings(sid) == {
        "process": {"berm_threshold": 12.0, "max_berm_width": 20.0, "resolution": 0.5, "face_threshold": 40.0},
        "tolerances": {"x": 1},
    }
    assert db.read_settings_version(sid) == version + 1
    assert db.get_process_status(sid)["status"] == "complete"


@pytest.mark.parametrize("which", ["a", "b"])
@pytest.mark.asyncio
async def test_everything_reads_the_settings_the_results_were_made_with(world, which) -> None:
    sid, client_ = world[which], world["client"]
    default_profile = client_.get(f"{API}/process/profiles/0", headers=_h(sid))
    assert default_profile.status_code == 200, default_profile.text
    await run_reconciliation(sid, RunReconciliationArgs(resolution=0.5))

    profile = client_.get(f"{API}/process/profiles/0", headers=_h(sid))
    assert profile.status_code == 200, profile.text
    # The profile is cut at the saved 0.5 m, not at 0.1 m: the pipeline's step.
    assert len(profile.json()["topo"]["distances"]) < len(default_profile.json()["topo"]["distances"]) / 3
    assert db.get_settings(sid)["process"]["resolution"] == 0.5
    body = profile.json()["benches_topo"]
    assert client_.put(f"{API}/process/results/0/reconciled", json=body, headers=_h(sid)).status_code == 200
    assert heatmap(world, which).status_code == 200


@pytest.mark.asyncio
async def test_no_overrides_saves_nothing(world) -> None:
    sid = world["a"]
    db.save_settings(sid, {"process": {"resolution": 0.2}})
    before = _snapshot(sid)
    result = await run_reconciliation(sid, RunReconciliationArgs())
    assert result["ok"] is True
    assert result["saved_settings"] == {}
    assert _snapshot(sid) == before


@pytest.mark.asyncio
async def test_an_explicit_default_value_is_saved_too(world) -> None:
    sid = world["a"]
    result = await run_reconciliation(sid, RunReconciliationArgs(resolution=0.1))
    assert result["saved_settings"] == {"resolution": 0.1}
    assert db.get_settings(sid)["process"] == {"resolution": 0.1}


@pytest.mark.asyncio
async def test_none_overrides_keep_the_saved_value(world) -> None:
    sid = world["a"]
    db.save_settings(sid, {"process": {"face_threshold": 35.0, "resolution": 0.2}})
    await run_reconciliation(sid, RunReconciliationArgs(berm_threshold=10.0))
    assert db.get_settings(sid)["process"] == {"face_threshold": 35.0, "resolution": 0.2, "berm_threshold": 10.0}


# ----------------------------------------------------------------------------- rejected runs


@pytest.mark.asyncio
async def test_rejected_while_running_saves_nothing(world) -> None:
    sid = world["a"]
    db.save_settings(sid, {"process": {"resolution": 0.2}})
    db.update_process_status(sid, "running", 0, len(SECTIONS))
    before = _snapshot(sid)
    result = await run_reconciliation(sid, RunReconciliationArgs(resolution=0.5, face_threshold=40))
    assert result["error"] == "process_running"
    assert "saved_settings" not in result
    assert _snapshot(sid) == before


@pytest.mark.asyncio
async def test_rejected_by_an_invalid_saved_setting_saves_nothing(world) -> None:
    sid = world["a"]
    db.save_settings(sid, {"process": {"max_berm_width": -3.0}})
    before = _snapshot(sid)
    result = await run_reconciliation(sid, RunReconciliationArgs(resolution=0.5))
    assert result["ok"] is False and "max_berm_width" in result["message"]
    assert "saved_settings" not in result
    assert _snapshot(sid) == before
    assert db.get_process_status(sid)["status"] == "idle"


@pytest.mark.asyncio
async def test_rejected_without_sections_saves_nothing(world) -> None:
    sid = world["a"]
    db.save_sections(sid, [])
    before = _snapshot(sid)
    result = await run_reconciliation(sid, RunReconciliationArgs(resolution=0.5))
    assert result["error"] == "no_sections"
    assert _snapshot(sid) == before
    assert db.get_process_status(sid)["status"] == "idle"


@pytest.mark.asyncio
async def test_rejected_without_meshes_saves_nothing(client, pit_mesh_design) -> None:
    sid = db.create_session()  # sections but neither design nor topography
    db.save_sections(sid, SECTIONS)
    before = _snapshot(sid)
    result = await run_reconciliation(sid, RunReconciliationArgs(resolution=0.5))
    assert result["ok"] is False
    assert _snapshot(sid) == before
    assert db.get_process_status(sid)["status"] == "idle"


@pytest.mark.asyncio
async def test_rejected_by_missing_local_profiles_saves_nothing(world) -> None:
    sid = world["b"]
    db.save_sections(sid, SECTIONS + [{**SECTIONS[0], "name": "S-9", "origin": [240.0, 250.0]}])
    before = _snapshot(sid)
    result = await run_reconciliation(sid, RunReconciliationArgs(resolution=0.5))
    assert result["error"] == "topo_profiles_missing"
    assert "saved_settings" not in result
    assert _snapshot(sid) == before
    assert db.get_process_status(sid)["status"] == "idle"


@pytest.mark.asyncio
async def test_an_override_replaces_an_invalid_saved_value_and_is_saved(world) -> None:
    """The merged settings are what is validated: a valid override of a broken key repairs it."""
    sid = world["a"]
    db.save_settings(sid, {"process": {"resolution": 0.01}})
    result = await run_reconciliation(sid, RunReconciliationArgs(resolution=0.5))
    assert result["ok"] is True and result["saved_settings"] == {"resolution": 0.5}
    assert db.get_settings(sid)["process"] == {"resolution": 0.5}


# ----------------------------------------------------------------------------- O12C-01: atomic with the results


def _during_run(monkeypatch, action) -> None:
    """Run ``action()`` once, from the pipeline's first cut (the run is then accepted and busy)."""
    import api.routers.process as process

    real, fired = process._cut_design, []

    def hooked(mesh, section, resolution):
        if not fired:
            fired.append(True)
            action()
        return real(mesh, section, resolution)

    monkeypatch.setattr(process, "_cut_design", hooked)


@pytest.mark.asyncio
async def test_overrides_are_not_saved_while_the_run_is_in_flight(world, monkeypatch) -> None:
    sid = world["a"]
    db.save_settings(sid, {"process": {"face_threshold": 30.0}})
    seen = []
    _during_run(monkeypatch, lambda: seen.append(_snapshot(sid)))
    before = _snapshot(sid)
    result = await run_reconciliation(sid, RunReconciliationArgs(resolution=0.5))
    assert result["ok"] is True and seen == [before]


@pytest.mark.asyncio
async def test_happy_path_saves_results_and_settings_together_with_one_version_bump(world) -> None:
    sid = world["a"]
    db.save_settings(sid, {"process": {"face_threshold": 30.0}})
    version = db.read_settings_version(sid)
    result = await run_reconciliation(sid, RunReconciliationArgs(resolution=0.5))
    assert result["ok"] is True and result["saved_settings"] == {"resolution": 0.5}
    assert db.get_settings(sid)["process"] == {"face_threshold": 30.0, "resolution": 0.5}
    assert db.read_settings_version(sid) == version + 1
    assert db.get_process_status(sid)["status"] == "complete"
    assert db.get_results(sid)


@pytest.mark.asyncio
async def test_a_late_superseded_run_leaves_the_settings_untouched(world, monkeypatch) -> None:
    sid = world["a"]
    db.save_settings(sid, {"process": {"face_threshold": 30.0}})
    _during_run(monkeypatch, lambda: db.update_process_status(sid, "idle", 0, 0, 0))  # lock released elsewhere
    before = _snapshot(sid)
    result = await run_reconciliation(sid, RunReconciliationArgs(resolution=0.5))
    assert result["ok"] is False and result["error"] == "process_superseded"
    assert "saved_settings" not in result
    assert _snapshot(sid) == before
    assert not db.get_results(sid)


@pytest.mark.asyncio
async def test_a_topo_change_during_the_run_leaves_the_settings_untouched(world, monkeypatch) -> None:
    import api.routers.process as process

    sid = world["a"]
    real = db.commit_pipeline_results
    monkeypatch.setattr(
        process.db, "commit_pipeline_results",
        lambda s, topo, *rest, **kw: real(s, {"local_sha256": "other", "mesh_id": None}, *rest, **kw),
    )
    before = _snapshot(sid)
    result = await run_reconciliation(sid, RunReconciliationArgs(resolution=0.5))
    assert result["error"] == "topo_changed_during_process"
    assert "saved_settings" not in result
    assert _snapshot(sid) == before


@pytest.mark.asyncio
async def test_an_in_flight_error_leaves_the_settings_untouched(world, monkeypatch) -> None:
    import api.routers.process as process

    sid = world["a"]

    def boom(*args, **kwargs):
        raise RuntimeError("disk full")

    monkeypatch.setattr(process.db, "commit_pipeline_results", boom)
    before = _snapshot(sid)
    with pytest.raises(RuntimeError):
        await run_reconciliation(sid, RunReconciliationArgs(resolution=0.5))
    assert _snapshot(sid) == before
    assert db.get_process_status(sid)["status"] == "idle"


@pytest.mark.parametrize("which", ["a", "b"])
@pytest.mark.parametrize("change", [{"resolution": 0.2}, {"face_threshold": 40.0}])
@pytest.mark.asyncio
async def test_a_process_settings_put_during_the_agent_run_supersedes_it(world, monkeypatch, which, change) -> None:
    """Even a PUT of the very key the agent overrides: the user changed the settings mid-run."""
    sid, client_ = world[which], world["client"]
    db.save_settings(sid, {"process": {"resolution": 0.1, "face_threshold": 30.0}})

    def put():
        body = {"resolution": 0.1, "face_threshold": 30.0, **change}  # the panel sends the whole block
        resp = client_.put(f"{API}/settings", json={"process": body}, headers=_h(sid))
        assert resp.status_code == 200, resp.text

    _during_run(monkeypatch, put)
    result = await run_reconciliation(sid, RunReconciliationArgs(resolution=0.5))
    assert result["ok"] is False and result["error"] == "process_superseded"
    assert "saved_settings" not in result
    stored = db.get_settings(sid)["process"]
    assert stored["resolution"] == change.get("resolution", 0.1) and stored["resolution"] != 0.5  # only the PUT's
    assert not db.get_results(sid)
    assert db.get_process_status(sid)["status"] == "idle"


@pytest.mark.asyncio
async def test_a_panel_put_that_resends_the_same_process_block_does_not_supersede_the_agent_run(
    world, monkeypatch
) -> None:
    """O12C-01 (2): tolerance edit from the side panel re-sends the old process block; the run wins."""
    sid, client_ = world["a"], world["client"]
    db.save_settings(sid, {"process": {"resolution": 0.1, "face_threshold": 30.0}})

    def put():
        resp = client_.put(
            f"{API}/settings",
            json={"process": {"resolution": 0.1, "face_threshold": 30.0}, "tolerances": {"bench_height": {"neg": 1.0, "pos": 1.0}}},
            headers=_h(sid),
        )
        assert resp.status_code == 200, resp.text

    _during_run(monkeypatch, put)
    result = await run_reconciliation(sid, RunReconciliationArgs(resolution=0.5))
    assert result["ok"] is True and result["saved_settings"] == {"resolution": 0.5}
    assert db.get_settings(sid)["process"]["resolution"] == 0.5  # results and settings agree
    assert db.get_results(sid)


@pytest.mark.asyncio
async def test_a_tolerances_only_put_during_the_agent_run_does_not_invalidate_it(world, monkeypatch) -> None:
    sid, client_ = world["a"], world["client"]

    def put():
        resp = client_.put(
            f"{API}/settings", json={"tolerances": {"bench_height": {"neg": 1.0, "pos": 1.0}}}, headers=_h(sid)
        )
        assert resp.status_code == 200, resp.text

    _during_run(monkeypatch, put)
    result = await run_reconciliation(sid, RunReconciliationArgs(resolution=0.5))
    assert result["ok"] is True and result["saved_settings"] == {"resolution": 0.5}
    stored = db.get_settings(sid)
    # (A PUT on a session without saved settings stores the defaults of every block, ``process`` too.)
    assert stored["process"]["resolution"] == 0.5 and stored["tolerances"]["bench_height"] == {"neg": 1.0, "pos": 1.0}
    assert db.get_results(sid)


@pytest.mark.parametrize("which", ["a", "b"])
def test_a_process_settings_put_during_post_process_supersedes_it(world, monkeypatch, which) -> None:
    sid, client_ = world[which], world["client"]

    def put():
        resp = client_.put(f"{API}/settings", json={"process": {"resolution": 0.2}}, headers=_h(sid))
        assert resp.status_code == 200, resp.text

    _during_run(monkeypatch, put)
    resp = client_.post(f"{API}/process", headers=_h(sid))
    assert resp.status_code == 409 and resp.json()["detail"]["code"] == "process_superseded", resp.text
    assert not db.get_results(sid)
    assert db.get_settings(sid)["process"]["resolution"] == 0.2


def test_a_blast_or_tolerance_put_during_post_process_does_not_supersede_it(world, monkeypatch) -> None:
    sid, client_ = world["a"], world["client"]

    def put():
        resp = client_.put(
            f"{API}/settings",
            json={"tolerances": {"bench_height": {"neg": 1.0, "pos": 1.0}}, "blast": {"rock_density_tm3": 2.9}},
            headers=_h(sid),
        )
        assert resp.status_code == 200, resp.text

    _during_run(monkeypatch, put)
    resp = client_.post(f"{API}/process", headers=_h(sid))
    assert resp.status_code == 200, resp.text
    assert db.get_results(sid)


def test_post_process_body_overrides_are_not_a_settings_change(world) -> None:
    """The web's per-run body overrides are never saved, so they must not look like a stale run."""
    sid, client_ = world["a"], world["client"]
    resp = client_.post(f"{API}/process", json={"resolution": 0.5}, headers=_h(sid))
    assert resp.status_code == 200, resp.text
    assert db.get_settings(sid) == {}


# ----------------------------------------------------------------------------- O12D-02: invalid saved block at the start


def _put_raw_settings(sid: str, raw: str) -> None:
    conn = db.get_connection()
    try:
        conn.execute(
            "UPDATE sessions SET settings = ?, settings_version = COALESCE(settings_version, 0) + 1 WHERE id = ?",
            (raw, sid),
        )
        conn.commit()
    finally:
        conn.close()
    db._drop_settings_cache_entry(sid)


@pytest.mark.parametrize("which", ["a", "b"])
@pytest.mark.parametrize("change", [{"resolution": 0.2}, {"resolution": 0.02}, {"face_threshold": 40.0}, {"note": "x"}])
@pytest.mark.asyncio
async def test_a_put_during_a_run_started_over_an_invalid_block_supersedes_it(world, monkeypatch, which, change) -> None:
    """The saved block was invalid but the agent's override made the merge valid: no baseline to compare."""
    sid, client_ = world[which], world["client"]
    db.save_settings(sid, {"process": {"resolution": 0.01, "face_threshold": 30.0}})  # 0.01 m: out of range

    def put():
        stored = dict(db.get_settings(sid)["process"])
        stored.update(change)
        db.save_settings(sid, {**db.get_settings(sid), "process": stored})  # any write of the process block

    _during_run(monkeypatch, put)
    result = await run_reconciliation(sid, RunReconciliationArgs(resolution=0.5))
    assert result["ok"] is False and result["error"] == "process_superseded"
    assert "saved_settings" not in result
    assert db.get_settings(sid)["process"]["resolution"] == change.get("resolution", 0.01)  # never the agent's 0.5
    assert not db.get_results(sid)
    assert db.get_process_status(sid)["status"] == "idle"


@pytest.mark.asyncio
async def test_a_put_through_the_api_during_a_run_over_an_invalid_block_supersedes_it(world, monkeypatch) -> None:
    sid, client_ = world["a"], world["client"]
    db.save_settings(sid, {"process": {"resolution": 0.01}})

    def put():
        resp = client_.put(f"{API}/settings", json={"process": {"face_threshold": 40.0}}, headers=_h(sid))
        assert resp.status_code == 200, resp.text

    _during_run(monkeypatch, put)
    result = await run_reconciliation(sid, RunReconciliationArgs(resolution=0.5))
    assert result["ok"] is False and result["error"] == "process_superseded"
    assert not db.get_results(sid)


@pytest.mark.asyncio
async def test_an_invalid_block_that_nobody_touches_still_commits_with_the_override(world, monkeypatch) -> None:
    sid = world["a"]
    db.save_settings(sid, {"process": {"resolution": 0.01, "face_threshold": 30.0}})
    seen = []
    _during_run(monkeypatch, lambda: seen.append(True))
    result = await run_reconciliation(sid, RunReconciliationArgs(resolution=0.5))
    assert result["ok"] is True and result["saved_settings"] == {"resolution": 0.5}
    assert db.get_settings(sid)["process"] == {"resolution": 0.5, "face_threshold": 30.0}


@pytest.mark.parametrize("which", ["a", "b"])
@pytest.mark.asyncio
async def test_reordering_keys_or_rewriting_numbers_is_not_a_change(world, monkeypatch, which) -> None:
    """Same block with other key order and ``0.10`` for ``0.1``: no false positive (valid and invalid baseline)."""
    sid = world[which]
    for start, resend in (
        ('{"process": {"resolution": 0.1, "face_threshold": 30.0}}', '{"process": {"face_threshold": 30.00, "resolution": 0.10}}'),
        ('{"process": {"resolution": 0.01, "face_threshold": 30}}', '{"process": {"face_threshold": 30.0, "resolution": 0.010}}'),
    ):
        _put_raw_settings(sid, start)
        with monkeypatch.context() as mp:
            _during_run(mp, lambda r=resend: _put_raw_settings(sid, r))
            result = await run_reconciliation(sid, RunReconciliationArgs(resolution=0.5))
        assert result["ok"] is True, (start, result)
        assert db.get_settings(sid)["process"]["resolution"] == 0.5


def test_process_snapshot_is_stable() -> None:
    snap = db.process_block_snapshot
    assert snap({"a": 1, "b": {"x": 0.1, "y": [1, 2.0]}}) == snap({"b": {"y": [1.0, 2], "x": 0.10}, "a": 1.0})
    assert snap({"a": 1}) != snap({"a": 2})
    assert snap(None) == snap({}) == snap(None)
    assert snap("abc") != snap({}) and snap([1]) != snap({})
    assert snap(True) != snap(1)
