"""O1: ``process.resolution`` reaches every cut (design, server topo, local topo), with bounds.

Before, ``resolution`` was read and handed to ``extract_parameters``, which ignores it; the cutter
always densified at ``DETECTION.profile_resolution`` (0.1 m). Now the session's resolution is the
step of the densification of the design cut, of the server topo cut and of the local topo
(``StoredTopoSource``: the browser sends nodes, the server densifies), in the pipeline and in the
heatmap.
"""

from __future__ import annotations

import math

import numpy as np
import pytest

import api.database as db
import api.routers.meshes as meshes
import api.routers.process as process
from api.detection_options import (
    MAX_PROFILE_RESOLUTION_M,
    MIN_PROFILE_RESOLUTION_M,
    detection_options_from_settings,
)
from api.schemas import ProcessSettings, SettingsUpdate
from api.topo_source import StoredTopoSource
from core.section_cutter import MAX_DENSE_POINTS, section_line_from_dict

from .test_process_detection_params import (  # noqa: F401  (fixtures)
    API,
    SECTIONS,
    Spy,
    _clear_heatmap_cache,
    bench_counts,
    client,
    heatmap,
    run_pipeline,
    set_process,
    world,
)
from .test_process_local_topo import _assert_close, _h


def _points(spy: Spy, name: str = "S-1") -> list[int]:
    return [c["points"] for c in spy.calls if c["name"] == name]


# ----------------------------------------------------------------------------- pipeline


def test_resolution_changes_the_number_of_profile_points_in_the_pipeline(world, monkeypatch) -> None:
    fine = Spy(monkeypatch, process)
    run_pipeline(world, world["a"])
    set_process(world["a"], resolution=0.5)
    coarse = Spy(monkeypatch, process)
    run_pipeline(world, world["a"])
    for before, after in zip(sorted(_points(fine)), sorted(_points(coarse))):
        assert after < before / 3, (before, after)
    assert all(c["kwargs"]["resolution"] == 0.5 for c in coarse.calls)


def test_local_topo_pipeline_equals_server_topo_with_the_same_resolution(world, monkeypatch) -> None:
    spies = {}
    for key in ("a", "b"):
        set_process(world[key], resolution=0.5)
        spies[key] = Spy(monkeypatch, process)
        run_pipeline(world, world[key])
    _assert_close(db.get_results(world["a"]), db.get_results(world["b"]))
    for kind in ("design", "topo"):
        assert bench_counts(world["a"], kind) == bench_counts(world["b"], kind)
    # StoredTopoSource densified at 0.5 too: same number of points as the server cut.
    assert sorted(_points(spies["a"])) == sorted(_points(spies["b"]))


def test_stored_topo_source_densifies_with_the_requested_resolution(world) -> None:
    section = section_line_from_dict(SECTIONS[0])
    default = StoredTopoSource(world["b"]).cut(section).profile
    coarse = StoredTopoSource(world["b"], resolution=0.5).cut(section).profile
    assert default is not None and coarse is not None
    assert len(coarse.distances) < len(default.distances) / 3
    assert coarse.distances[0] == default.distances[0] and coarse.distances[-1] == default.distances[-1]
    assert np.all(np.diff(coarse.distances) <= 0.5 + 1e-9)


def test_profile_endpoint_uses_the_session_resolution(world) -> None:
    fine = world["client"].get(f"{API}/process/profiles/0", headers=_h(world["a"])).json()
    set_process(world["a"], resolution=0.5)
    coarse = world["client"].get(f"{API}/process/profiles/0", headers=_h(world["a"])).json()
    for kind in ("design", "topo"):
        assert len(coarse[kind]["distances"]) < len(fine[kind]["distances"]) / 3


# ----------------------------------------------------------------------------- heatmap


def test_resolution_changes_the_number_of_profile_points_in_the_heatmap(world, monkeypatch) -> None:
    fine = Spy(monkeypatch, meshes)
    assert heatmap(world, "a").status_code == 200
    set_process(world["a"], resolution=0.5)
    coarse = Spy(monkeypatch, meshes)
    assert heatmap(world, "a").status_code == 200
    assert fine.calls and len(fine.calls) == len(coarse.calls)
    for before, after in zip(fine.calls, coarse.calls):
        assert after["points"] < before["points"] / 3, (before["points"], after["points"])
        assert after["kwargs"]["resolution"] == 0.5


def test_local_heatmap_equals_server_heatmap_with_the_same_resolution(world, monkeypatch) -> None:
    spies = {}
    payloads = {}
    for key in ("a", "b"):
        set_process(world[key], resolution=0.5)
        spies[key] = Spy(monkeypatch, meshes)
        resp = heatmap(world, key)
        assert resp.status_code == 200, resp.text
        payloads[key] = resp.json()
    # same densified topo => same profiles reach the extractor in both paths
    assert [c["points"] for c in spies["a"].calls] == [c["points"] for c in spies["b"].calls]
    cells_a, cells_b = payloads["a"]["cells"], payloads["b"]["cells"]
    assert len(cells_a) == len(cells_b) > 0
    for left, right in zip(cells_a, cells_b):
        for field in ("deviation_m", "station_m", "elevation_m", "design_distance_m", "topo_distance_m"):
            if left[field] is None:
                assert right[field] is None
            else:
                assert right[field] == pytest.approx(left[field], abs=1e-6)
    assert payloads["a"]["thresholds"] == payloads["b"]["thresholds"]


def test_heatmap_cache_key_changes_with_the_resolution(world) -> None:
    """The in-memory cache key carries the detection options (``config_payload``), resolution included."""
    first = meshes._horizontal_deviation_cached_args(
        world["a"], world["topo_a"], world["design_a"], SECTIONS[0]["sector"], None, 10.0, 1.0
    )
    set_process(world["a"], resolution=0.5)
    second = meshes._horizontal_deviation_cached_args(
        world["a"], world["topo_a"], world["design_a"], SECTIONS[0]["sector"], None, 10.0, 1.0
    )
    assert first != second


# ----------------------------------------------------------------------------- bounds


def test_bounds_are_justified_by_the_densification_limit() -> None:
    assert MIN_PROFILE_RESOLUTION_M == 0.05 and MAX_PROFILE_RESOLUTION_M == 10.0
    # Worst case of the contract: a 2 x 10 000 m window and 200 000 nodes (C3).
    worst = math.ceil(2 * 10_000 / MIN_PROFILE_RESOLUTION_M) + 200_000 + 1
    assert worst <= MAX_DENSE_POINTS
    # One more halving would already break the limit.
    assert math.ceil(2 * 10_000 / (MIN_PROFILE_RESOLUTION_M / 2)) + 200_000 + 1 > MAX_DENSE_POINTS


@pytest.mark.parametrize("value", [0.0, 0.01, 0.0499, -1.0, 10.01, 1000.0])
def test_process_settings_schema_rejects_out_of_range_resolution(value) -> None:
    with pytest.raises(ValueError):
        ProcessSettings(resolution=value)
    with pytest.raises(ValueError):
        SettingsUpdate.model_validate({"process": {"resolution": value}})


@pytest.mark.parametrize("value", [0.05, 0.1, 0.25, 10.0])
def test_process_settings_schema_accepts_in_range_resolution(value) -> None:
    assert ProcessSettings(resolution=value).resolution == value


@pytest.mark.parametrize("value", [0.01, 20.0, 0.0, -0.1])
def test_put_settings_rejects_out_of_range_resolution_with_422(client, value) -> None:
    resp = client.put(f"{API}/settings", json={"process": {"resolution": value}})
    assert resp.status_code == 422, resp.text


@pytest.mark.parametrize("value", [0.01, 0.0499, 10.5, 0, -1, "abc", None, float("nan"), float("inf"), True])
def test_stored_out_of_range_resolution_is_a_typed_422_in_the_pipeline(world, value) -> None:
    set_process(world["a"], resolution=value)
    resp = world["client"].post(f"{API}/process", headers=_h(world["a"]))
    assert resp.status_code == 422, resp.text
    assert resp.json()["detail"] == "invalid_detection_setting: resolution"
    # The run claim was released: the session is idle and can be run again.
    assert db.get_process_status(world["a"])["status"] == "idle"
    set_process(world["a"], resolution=0.25)
    assert world["client"].post(f"{API}/process", headers=_h(world["a"])).status_code == 200


@pytest.mark.parametrize("value", [0.01, 10.5, 0, "abc"])
def test_stored_out_of_range_resolution_is_a_typed_422_in_the_heatmap(world, value) -> None:
    set_process(world["a"], resolution=value)
    resp = heatmap(world, "a")
    assert resp.status_code == 422, resp.text
    assert resp.json()["detail"] == "invalid_detection_setting: resolution"


@pytest.mark.parametrize("setting", ["max_berm_width", "max_single_bench_width", "face_threshold", "berm_threshold"])
def test_stored_non_positive_detection_values_are_422_everywhere(world, setting) -> None:
    set_process(world["a"], **{setting: -1.0})
    for resp in (world["client"].post(f"{API}/process", headers=_h(world["a"])), heatmap(world, "a")):
        assert resp.status_code == 422, resp.text
        assert resp.json()["detail"] == f"invalid_detection_setting: {setting}"


def test_helper_returns_the_core_defaults_without_settings() -> None:
    from core.config import DETECTION

    assert detection_options_from_settings(None) == vars(DETECTION)
    assert detection_options_from_settings({}) == vars(DETECTION)


def test_helper_maps_the_five_process_settings() -> None:
    options = detection_options_from_settings({
        "resolution": 0.25, "face_threshold": 35, "berm_threshold": 12,
        "max_berm_width": 20, "max_single_bench_width": 15, "ignored": "x",
    })
    assert options["profile_resolution"] == 0.25
    assert (options["face_threshold"], options["berm_threshold"]) == (35.0, 12.0)
    assert (options["max_berm_width"], options["max_single_bench_width"]) == (20.0, 15.0)


# ----------------------------------------------------------------------------- agent


def test_agent_model_uses_the_same_resolution_bounds() -> None:
    from pydantic import ValidationError

    from core.ai_v2.agent.models import RunReconciliationArgs

    assert RunReconciliationArgs(resolution=MIN_PROFILE_RESOLUTION_M).resolution == MIN_PROFILE_RESOLUTION_M
    assert RunReconciliationArgs(resolution=MAX_PROFILE_RESOLUTION_M).resolution == MAX_PROFILE_RESOLUTION_M
    for value in (0.0, 0.01, 0.0499, 10.01):
        with pytest.raises(ValidationError):
            RunReconciliationArgs(resolution=value)


# ----------------------------------------------------------------------------- cli.py


def test_cli_resolution_argument_has_the_same_bounds() -> None:
    import argparse

    import cli

    assert cli._resolution("0.05") == 0.05 and cli._resolution("10") == 10.0
    for bad in ("0.01", "0", "-1", "11", "abc", "nan"):
        with pytest.raises(argparse.ArgumentTypeError):
            cli._resolution(bad)


def test_cli_passes_the_resolution_to_the_cutter(tmp_path, monkeypatch, pit_mesh_design, pit_mesh_asbuilt) -> None:
    import json
    import sys

    import cli

    design, topo = tmp_path / "design.stl", tmp_path / "topo.stl"
    pit_mesh_design.export(design)
    pit_mesh_asbuilt.export(topo)
    config = tmp_path / "sections.json"
    config.write_text(json.dumps({"sections": [SECTIONS[0]]}))
    seen = []
    real_cut = cli.cut_mesh_with_section

    def spy(mesh, section, resolution=None):
        profile = real_cut(mesh, section, resolution)
        seen.append((resolution, len(profile.distances)))
        return profile

    monkeypatch.setattr(cli, "cut_mesh_with_section", spy)
    for resolution in ("0.1", "0.5"):
        monkeypatch.setattr(sys, "argv", [
            "cli.py", "--design", str(design), "--topo", str(topo), "--config", str(config),
            "--resolution", resolution, "--output", str(tmp_path / "out.xlsx"),
        ])
        cli.main()
    assert [r for r, _ in seen] == [0.1, 0.1, 0.5, 0.5]  # design + topo per run
    assert seen[2][1] < seen[0][1] / 3 and seen[3][1] < seen[1][1] / 3


# ----------------------------------------------------------------------------- thresholds at save time


@pytest.mark.parametrize("field", ["face_threshold", "berm_threshold"])
@pytest.mark.parametrize("value", [0.0, -1.0, 90.01, 1000.0, float("nan"), float("inf")])
def test_process_settings_schema_rejects_invalid_thresholds(field, value) -> None:
    with pytest.raises(ValueError):
        ProcessSettings(**{field: value})
    with pytest.raises(ValueError):
        SettingsUpdate.model_validate({"process": {field: value}})


@pytest.mark.parametrize("field", ["face_threshold", "berm_threshold"])
@pytest.mark.parametrize("value", [0.01, 15.0, 90.0])
def test_process_settings_schema_accepts_valid_thresholds(field, value) -> None:
    assert getattr(ProcessSettings(**{field: value}), field) == value


@pytest.mark.parametrize("field", ["face_threshold", "berm_threshold"])
@pytest.mark.parametrize("value", [0, 0.0, -5.0, 91.0])
def test_put_settings_rejects_invalid_thresholds_with_422(client, field, value) -> None:
    resp = client.put(f"{API}/settings", json={"process": {field: value}})
    assert resp.status_code == 422, resp.text


@pytest.mark.parametrize("field", ["face_threshold", "berm_threshold"])
def test_agent_model_thresholds_are_exclusive_of_zero(field) -> None:
    from core.ai_v2.agent.models import RunReconciliationArgs

    assert getattr(RunReconciliationArgs(**{field: 0.01}), field) == 0.01
    assert getattr(RunReconciliationArgs(**{field: 90.0}), field) == 90.0
    for value in (0.0, -1.0, 90.5, float("nan"), float("inf")):
        with pytest.raises(ValueError):
            RunReconciliationArgs(**{field: value})
