"""O12-03 / O12-05: a saved ``settings["process"]`` that is invalid is a typed 422, never a 500.

``settings["process"]`` is JSON written by ``PUT /settings`` (validated) or straight into the
database (not): it can be ``None`` (defaults), a non-mapping (string, number, list) or hold values
outside the bounds. Every route that reads it must answer 422 ``invalid_detection_setting: ...``
without touching results or the run status, and ``None`` must mean "defaults".
"""

from __future__ import annotations

import copy

import pytest
from fastapi import HTTPException

import api.database as db
import api.routers.process as process
from api.ai_agent_write_handlers import run_reconciliation
from api.detection_options import detection_options_from_settings
from core.ai_v2.agent.models import RunReconciliationArgs
from core.config import DETECTION

from .test_process_detection_params import (  # noqa: F401  (fixtures)
    API,
    _clear_heatmap_cache,
    client,
    heatmap,
    run_pipeline,
    world,
)
from .test_process_local_topo import _h

NON_MAPPINGS = ["abc", "", 5, 0, True, [1, 2], [], 1.5]


# ----------------------------------------------------------------------------- helper


@pytest.mark.parametrize("setting", ["face_threshold", "berm_threshold"])
@pytest.mark.parametrize("value", [90.01, 91.0, 180.0, 1000.0])
def test_helper_rejects_thresholds_above_90(setting, value) -> None:
    with pytest.raises(HTTPException) as info:
        detection_options_from_settings({setting: value})
    assert info.value.status_code == 422
    assert info.value.detail == f"invalid_detection_setting: {setting}"


@pytest.mark.parametrize("setting", ["face_threshold", "berm_threshold"])
@pytest.mark.parametrize("value", [0.01, 15.0, 90.0])
def test_helper_accepts_thresholds_up_to_90(setting, value) -> None:
    assert detection_options_from_settings({setting: value})[setting] == value


def test_helper_without_process_block_is_the_defaults() -> None:
    assert detection_options_from_settings(None) == vars(DETECTION)
    assert detection_options_from_settings({}) == vars(DETECTION)


@pytest.mark.parametrize("value", NON_MAPPINGS)
def test_helper_rejects_a_non_mapping_process_block(value) -> None:
    with pytest.raises(HTTPException) as info:
        detection_options_from_settings(value)
    assert info.value.status_code == 422
    assert info.value.detail == "invalid_detection_setting: process"


def test_merge_process_cfg_tolerates_a_null_process_block() -> None:
    assert process._merge_process_cfg({"process": None}, {"process": {"resolution": 0.5}}) == {"resolution": 0.5}
    assert process._merge_process_cfg({"process": None}, {"process": None}) == {}
    assert process._merge_process_cfg({}, {}) == {}
    assert process._merge_process_cfg({"process": {"a": 1}}, {"process": None}) == {"a": 1}


@pytest.mark.parametrize("value", NON_MAPPINGS)
def test_merge_process_cfg_rejects_a_non_mapping_block_with_422(value) -> None:
    for settings, overrides in (({"process": value}, {}), ({}, {"process": value})):
        with pytest.raises(HTTPException) as info:
            process._merge_process_cfg(settings, overrides)
        assert info.value.status_code == 422
        assert info.value.detail == "invalid_detection_setting: process"


def test_merge_process_cfg_does_not_mutate_its_arguments() -> None:
    settings, overrides = {"process": {"resolution": 0.2}}, {"process": {"face_threshold": 40.0}}
    before = copy.deepcopy((settings, overrides))
    merged = process._merge_process_cfg(settings, overrides)
    assert merged == {"resolution": 0.2, "face_threshold": 40.0}
    assert (settings, overrides) == before


# ----------------------------------------------------------------------------- routes

BAD_SAVED = [
    ({"face_threshold": 91.0}, "invalid_detection_setting: face_threshold"),
    ({"berm_threshold": 120.0}, "invalid_detection_setting: berm_threshold"),
    ({"resolution": 0.01}, "invalid_detection_setting: resolution"),
    ("abc", "invalid_detection_setting: process"),
    (5, "invalid_detection_setting: process"),
    ([1, 2], "invalid_detection_setting: process"),
]


def _save_process(sid: str, value) -> None:
    settings = db.get_settings(sid) or {}
    settings["process"] = value
    db.save_settings(sid, settings)


@pytest.mark.parametrize("which", ["a", "b"])
@pytest.mark.parametrize("bad, detail", BAD_SAVED)
def test_every_read_route_answers_422_for_an_invalid_saved_block(world, which, bad, detail) -> None:
    sid = world[which]
    run_pipeline(world, sid)  # valid results and extraction to protect
    snapshot = (copy.deepcopy(db.get_results(sid)), copy.deepcopy(db.get_extraction(sid, "S-1", "topo")))
    body = world["client"].get(f"{API}/process/profiles/0", headers=_h(sid)).json()["benches_topo"]
    _save_process(sid, bad)

    client_ = world["client"]
    responses = {
        "process": client_.post(f"{API}/process", headers=_h(sid)),
        "heatmap": heatmap(world, which),
        "profile": client_.get(f"{API}/process/profiles/0", headers=_h(sid)),
        "reconciled": client_.put(f"{API}/process/results/0/reconciled", json=body, headers=_h(sid)),
    }
    for name, resp in responses.items():
        assert resp.status_code == 422, (name, resp.status_code, resp.text)
        assert resp.json()["detail"] == detail, name
    # The rejected PUT wrote nothing, and the rejected run released its claim.
    assert (db.get_results(sid), db.get_extraction(sid, "S-1", "topo")) == snapshot
    assert db.get_process_status(sid)["status"] == "idle"


@pytest.mark.parametrize("which", ["a", "b"])
def test_a_null_process_block_means_defaults_in_every_route(world, which) -> None:
    sid = world[which]
    _save_process(sid, None)
    run_pipeline(world, sid)
    default_results = copy.deepcopy(db.get_results(sid))
    assert default_results
    resp = world["client"].get(f"{API}/process/profiles/0", headers=_h(sid))
    assert resp.status_code == 200, resp.text
    body = resp.json()["benches_topo"]
    assert world["client"].put(f"{API}/process/results/0/reconciled", json=body, headers=_h(sid)).status_code == 200
    assert heatmap(world, which).status_code == 200


@pytest.mark.parametrize("bad, detail", BAD_SAVED)
@pytest.mark.asyncio
async def test_the_agent_reports_an_invalid_saved_block_without_saving_anything(world, bad, detail) -> None:
    sid = world["a"]
    _save_process(sid, bad)
    version = db.read_settings_version(sid)
    # An override of the same key would replace the invalid saved value (the run is then valid).
    other = "berm_threshold" if isinstance(bad, dict) and "face_threshold" in bad else "face_threshold"
    result = await run_reconciliation(sid, RunReconciliationArgs(**{other: 40.0}))
    assert result["ok"] is False
    assert result["error"] == "pipeline_rejected"
    assert detail in result["message"]
    assert db.read_settings_version(sid) == version
    assert db.get_settings(sid)["process"] == bad
    assert db.get_process_status(sid)["status"] == "idle"


@pytest.mark.parametrize("value", [None, "abc", 5, [1, 2]])
@pytest.mark.asyncio
async def test_the_agent_get_settings_survives_any_saved_block(world, value) -> None:
    from api.ai_agent_handlers import get_settings
    from core.ai_v2.agent.models import NoArgs

    _save_process(world["a"], value)
    out = await get_settings(world["a"], NoArgs())
    assert out["ok"] is True
