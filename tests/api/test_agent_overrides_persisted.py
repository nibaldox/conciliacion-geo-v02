"""O12-02: the overrides of ``run_reconciliation`` are saved when (and only when) the run is accepted.

A run launched by the agent with ``resolution`` / ``face_threshold`` / ``berm_threshold`` used those
values without saving them, so profiles, heatmap, exports and ``PUT .../reconciled`` read other
settings than the results. Now the EXPLICIT (non-``None``) overrides go to ``settings.process``
through ``db.save_settings`` (one ``settings_version`` bump) once the run is accepted: claim won,
sections present, the merged settings valid and the topography available. A run rejected before it
starts (``process_running``, invalid setting, no sections, missing meshes or local profiles)
changes nothing. The tool result lists what was saved under ``saved_settings``.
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
