"""O12-04 / O12-05: resolution ≠ 0.1 on reconciled edits, profiles, ``cut_both`` and the CLI bounds.

* ``PUT /process/results/{id}/reconciled`` and ``GET /process/profiles/{id}`` read the session's
  ``process.resolution`` (legacy and local topography alike).
* Server ≡ ``StoredTopoSource`` with a topo profile that steps back ~0.07 m: the stage-B repair
  uses ``min(resolution, max_profile_reversal_repair)``, so at 0.05 the profile is ambiguous
  (no profile) and at 0.25 it is repaired (the limit is 0.1), and both paths must agree.
* ``cut_both`` honours ``topo_source.resolution`` for the design cut as well.
* ``cli.py`` bounds ``--face-threshold`` / ``--berm-threshold`` to (0, 90].
"""

from __future__ import annotations

import copy

import numpy as np
import pytest
import trimesh

import api.database as db
import api.routers.process as process
import api.topo_source as topo_source_module
import core
from api.topo_source import MeshTopoSource, StoredTopoSource, cut_both
from core.section_cutter import SectionLine, cut_mesh_with_section, section_line_from_dict

from .test_process_detection_params import (  # noqa: F401  (fixtures)
    API,
    SECTIONS,
    _clear_heatmap_cache,
    client,
    run_pipeline,
    set_process,
    world,
)
from .test_process_local_topo import _assert_close, _h, _register_local, _store_profiles, _upload

# ----------------------------------------------------------------------------- reconciled / profile


def _spy_cut_resolutions(monkeypatch) -> list:
    """Step handed to every topography cut (server mesh, and local stage B) and design cut."""
    seen: list = []
    import core.section_cutter as section_cutter

    real_diag = section_cutter.cut_mesh_with_section_diagnostics
    real_finish = topo_source_module.finish_profile_from_nodes

    def diag(mesh, section, resolution=None):
        seen.append(("mesh", resolution))
        return real_diag(mesh, section, resolution)

    def finish(distances, elevations, *, resolution=None, **kwargs):
        seen.append(("nodes", resolution))
        return real_finish(distances, elevations, resolution=resolution, **kwargs)

    monkeypatch.setattr(section_cutter, "cut_mesh_with_section_diagnostics", diag)
    monkeypatch.setattr(process, "cut_mesh_with_section_diagnostics", diag)
    monkeypatch.setattr(topo_source_module, "finish_profile_from_nodes", finish)
    return seen


@pytest.mark.parametrize("resolution", [0.05, 0.25, 2.0])
def test_profile_and_reconciled_use_the_saved_resolution_and_local_equals_legacy(world, monkeypatch, resolution) -> None:
    for sid in (world["a"], world["b"]):
        set_process(sid, resolution=resolution)
        run_pipeline(world, sid)
    seen = _spy_cut_resolutions(monkeypatch)
    client_ = world["client"]

    profiles = {}
    for key in ("a", "b"):
        resp = client_.get(f"{API}/process/profiles/0", headers=_h(world[key]))
        assert resp.status_code == 200, resp.text
        profiles[key] = resp.json()
    _assert_close(profiles["a"], profiles["b"])
    assert {r for _, r in seen} == {resolution}, seen
    assert {k for k, _ in seen} == {"mesh", "nodes"}

    del seen[:]
    body = copy.deepcopy(profiles["a"]["benches_topo"])
    body[0]["crest_distance"] += 0.5
    out = {}
    for key in ("a", "b"):
        resp = client_.put(f"{API}/process/results/0/reconciled", json=body, headers=_h(world[key]))
        assert resp.status_code == 200, resp.text
        out[key] = resp.json()
    _assert_close(out["a"], out["b"])
    _assert_close(db.get_results(world["a"]), db.get_results(world["b"]))
    # The as-built profile of the re-comparison is the pipeline's, at the session's step.
    assert seen and {r for _, r in seen} == {resolution}, seen


def test_the_profile_density_follows_the_resolution_in_both_topographies(world) -> None:
    sizes = {}
    for resolution in (0.1, 0.5):
        for key in ("a", "b"):
            set_process(world[key], resolution=resolution)
            resp = world["client"].get(f"{API}/process/profiles/1", headers=_h(world[key]))
            sizes[resolution, key] = len(resp.json()["topo"]["distances"])
    for key in ("a", "b"):
        assert sizes[0.5, key] < sizes[0.1, key] / 3
    assert sizes[0.5, "a"] == sizes[0.5, "b"] and sizes[0.1, "a"] == sizes[0.1, "b"]


# ----------------------------------------------------------------------------- reversal ~0.07 m

#: Topography profile (distance along the section, elevation) with a lip that steps back 0.07 m.
_REVERSAL_PROFILE = [(0, 100), (10, 100), (10.5, 95), (10.43, 94.5), (11, 90), (20, 90)]
_FLAT_PROFILE = [(0, 100), (10, 100), (11, 90), (20, 90)]
_SECTION = {"name": "S-R", "origin": [0.0, 0.0], "azimuth": 90.0, "length": 40.0, "sector": "Sector R"}


def _ribbon(profile) -> trimesh.Trimesh:
    """Surface extruded along Y whose cut by an east-pointing section is ``profile``."""
    vertices, faces = [], []
    for d, z in profile:
        vertices += [[d, -50.0, z], [d, 50.0, z]]
    for i in range(len(profile) - 1):
        a, b, c, d = 2 * i, 2 * i + 1, 2 * i + 2, 2 * i + 3
        faces += [[a, b, c], [b, d, c]]
    return trimesh.Trimesh(np.array(vertices, float), np.array(faces), process=False)


@pytest.fixture()
def reversal_world(client):
    sid_a, sid_b = db.create_session(), db.create_session()
    design, topo = _ribbon(_FLAT_PROFILE), _ribbon(_REVERSAL_PROFILE)
    _upload(client, sid_a, design, "design")
    topo_a = _upload(client, sid_a, topo, "topo")
    _upload(client, sid_b, design, "design")
    for sid in (sid_a, sid_b):
        db.save_sections(sid, [_SECTION])
    _register_local(sid_b)
    _store_profiles(sid_b, db.get_trimesh_by_id(topo_a), [_SECTION])
    return {"client": client, "a": sid_a, "b": sid_b, "topo_mesh": db.get_trimesh_by_id(topo_a)}


@pytest.mark.parametrize("resolution, repaired", [(0.05, False), (0.1, True), (0.25, True)])
def test_stored_topo_source_equals_the_mesh_with_a_profile_reversal(reversal_world, resolution, repaired) -> None:
    section = section_line_from_dict(_SECTION)
    server = MeshTopoSource(reversal_world["topo_mesh"], resolution=resolution).cut(section)
    local = StoredTopoSource(reversal_world["b"], resolution=resolution).cut(section)
    assert server.warnings == local.warnings
    assert (server.profile is not None) is repaired
    if repaired:
        assert "minor_profile_reversal_normalized" in local.warnings
        np.testing.assert_allclose(local.profile.distances, server.profile.distances, rtol=0, atol=1e-9)
        np.testing.assert_allclose(local.profile.elevations, server.profile.elevations, rtol=0, atol=1e-9)
        assert np.all(np.diff(local.profile.distances) >= 0)
    else:
        assert local.warnings == ("ambiguous_profile_geometry",)


@pytest.mark.parametrize("resolution", [0.05, 0.25])
def test_server_and_local_endpoints_agree_with_a_profile_reversal(reversal_world, resolution) -> None:
    out = {}
    for key in ("a", "b"):
        sid = reversal_world[key]
        set_process(sid, resolution=resolution)
        resp = reversal_world["client"].get(f"{API}/process/profiles/0", headers=_h(sid))
        assert resp.status_code == 200, resp.text
        out[key] = resp.json()
    _assert_close(out["a"], out["b"])
    if resolution == 0.05:
        assert "topo" not in out["b"] and out["b"]["profile_warnings"]["topo"] == ["ambiguous_profile_geometry"]
    else:
        assert out["b"]["profile_warnings"]["topo"] == ["minor_profile_reversal_normalized"]
        assert len(out["b"]["topo"]["distances"]) > 0


# ----------------------------------------------------------------------------- cut_both


def _section() -> SectionLine:
    return section_line_from_dict(_SECTION)


def test_cut_both_cuts_the_design_with_the_source_resolution(monkeypatch) -> None:
    design, topo = _ribbon(_FLAT_PROFILE), _ribbon(_FLAT_PROFILE)
    seen = []

    def topo_cutter(mesh, section, resolution=None):
        seen.append(("topo", resolution))
        return core.section_cutter.cut_mesh_with_section_diagnostics(mesh, section, resolution)

    design_calls = []
    real = core.cut_mesh_with_section

    def design_cut(mesh, section, *args, **kwargs):
        design_calls.append((args, kwargs))
        return real(mesh, section, *args, **kwargs)

    monkeypatch.setattr(core, "cut_mesh_with_section", design_cut)
    source = MeshTopoSource(topo, topo_cutter, resolution=0.5)
    pd, pt = cut_both(design, source, _section())
    assert design_calls == [((), {"resolution": 0.5})]
    assert seen == [("topo", 0.5)]
    reference = cut_mesh_with_section(design, _section(), resolution=0.5)
    np.testing.assert_array_equal(pd.distances, reference.distances)
    assert len(pd.distances) == len(pt.distances) < len(cut_mesh_with_section(design, _section()).distances) / 3


def test_cut_both_stored_source_cuts_the_design_with_the_source_resolution(reversal_world) -> None:
    design = _ribbon(_FLAT_PROFILE)
    pd, pt = cut_both(design, StoredTopoSource(reversal_world["b"], resolution=0.25), _section())
    reference = cut_mesh_with_section(design, _section(), resolution=0.25)
    np.testing.assert_array_equal(pd.distances, reference.distances)
    assert np.max(np.diff(pd.distances)) <= 0.25 + 1e-9


def test_cut_both_without_resolution_is_exactly_what_it_was(monkeypatch, reversal_world) -> None:
    design = _ribbon(_FLAT_PROFILE)
    calls = []
    real = core.cut_mesh_with_section

    def design_cut(mesh, section, *args, **kwargs):
        calls.append((args, kwargs))
        return real(mesh, section, *args, **kwargs)

    monkeypatch.setattr(core, "cut_mesh_with_section", design_cut)
    cut_both(design, StoredTopoSource(reversal_world["b"]), _section())  # resolution=None
    assert calls == [((), {})]  # two positional arguments: the cutter's own default step

    both_calls = []
    real_both = core.cut_both_surfaces
    monkeypatch.setattr(core, "cut_both_surfaces", lambda *a, **k: both_calls.append((a, k)) or real_both(*a, **k))
    cut_both(design, MeshTopoSource(reversal_world["topo_mesh"]), _section())  # default cutter, None
    assert len(both_calls) == 1 and both_calls[0][1] == {}


# ----------------------------------------------------------------------------- cli


def _parse(monkeypatch, *extra):
    import sys

    import cli

    monkeypatch.setattr(sys, "argv", ["cli.py", "--design", "d.stl", "--topo", "t.stl", *extra])
    return cli.parse_args()


@pytest.mark.parametrize("flag", ["--face-threshold", "--berm-threshold"])
@pytest.mark.parametrize("value", ["0.01", "15", "90"])
def test_cli_accepts_thresholds_in_range(monkeypatch, flag, value) -> None:
    args = _parse(monkeypatch, flag, value)
    assert getattr(args, flag[2:].replace("-", "_")) == float(value)


@pytest.mark.parametrize("flag", ["--face-threshold", "--berm-threshold"])
@pytest.mark.parametrize("value", ["0", "-1", "90.01", "180", "nan", "inf", "abc"])
def test_cli_rejects_thresholds_out_of_range(monkeypatch, capsys, flag, value) -> None:
    with pytest.raises(SystemExit) as info:
        _parse(monkeypatch, flag, value)
    assert info.value.code == 2
    assert flag in capsys.readouterr().err


def test_cli_threshold_defaults_are_the_core_defaults(monkeypatch) -> None:
    from core.config import DETECTION

    args = _parse(monkeypatch)
    assert (args.face_threshold, args.berm_threshold) == (DETECTION.face_threshold, DETECTION.berm_threshold)
