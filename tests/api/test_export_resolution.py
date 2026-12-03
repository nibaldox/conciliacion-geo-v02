"""O1: the exports (section charts and DXF) cut at the session's ``process.resolution``.

Before, ``_build_section_geometry`` and the DXF builder cut every profile at the cutter default
(0.1 m) whatever the session saved, so the exported charts and DXF had other profiles than the
pipeline that produced the comparison. With the default resolution nothing changes: the cutters
are called exactly as before (no ``resolution`` argument).
"""
from __future__ import annotations

import numpy as np
import pytest

import api.database as db
import api.routers.export as export_router
from core import load_mesh
from core.section_cutter import cut_mesh_with_section

from .test_export_local_topo import (  # noqa: F401  (fixtures)
    _capture_report,
    _dxf_entities,
    _get,
    _section_from_dict,
    client,
    isolated_db,
    make_legacy_session,
    make_local_session,
    sections,
    stl_files,
)


def _set_resolution(sid: str, value: float) -> None:
    settings = db.get_settings(sid) or {}
    settings["process"] = {"resolution": value}
    db.save_settings(sid, settings)


def _geometry(client, monkeypatch, sid: str):
    captured = _capture_report(monkeypatch)
    assert _get(client, "word", sid).status_code == 200
    return {g["section_name"]: g for g in captured["data"].section_geometry}


def _pipeline_profile(path, sec_dict, resolution):
    """What the pipeline cuts for this section at ``resolution`` (design surface = topo + 8 m)."""
    mesh = load_mesh(str(path))
    return cut_mesh_with_section(mesh, _section_from_dict(sec_dict), resolution=resolution)


@pytest.mark.parametrize("make", [make_legacy_session, make_local_session])
def test_report_geometry_has_the_pipeline_profile_points_at_the_session_resolution(
    client, monkeypatch, sections, stl_files, make
):
    base = _geometry(client, monkeypatch, make(sections, stl_files))
    sid = make(sections, stl_files)
    _set_resolution(sid, 0.5)
    coarse = _geometry(client, monkeypatch, sid)
    _, topo = stl_files
    checked = 0
    for raw in sections:
        name = raw["name"]
        want = _pipeline_profile(topo, raw, 0.5)
        if want is None:
            continue
        got = coarse[name]["profile_t"]
        assert len(got[0]) == len(want.distances) > 0
        assert len(got[0]) < len(base[name]["profile_t"][0]) / 3
        np.testing.assert_allclose(np.asarray(got[0]), np.asarray(want.distances), rtol=0, atol=1e-9)
        # The design surface is the topo shifted 8 m up: same cut, same point count.
        assert len(coarse[name]["profile_d"][0]) == len(want.distances)
        checked += 1
    assert checked > 0


def test_dxf_uses_the_session_resolution(client, sections, stl_files):
    fine = _dxf_entities(_get(client, "dxf", make_legacy_session(sections, stl_files)))
    sid = make_legacy_session(sections, stl_files)
    _set_resolution(sid, 0.5)
    coarse = _dxf_entities(_get(client, "dxf", sid))
    fine_pts = sum(len(e[1]) for e in fine if isinstance(e[1], np.ndarray))
    coarse_pts = sum(len(e[1]) for e in coarse if isinstance(e[1], np.ndarray))
    assert 0 < coarse_pts < fine_pts / 3, (coarse_pts, fine_pts)


def test_local_dxf_equals_server_dxf_at_the_same_resolution(client, sections, stl_files):
    legacy, local = make_legacy_session(sections, stl_files), make_local_session(sections, stl_files)
    _set_resolution(legacy, 0.5)
    _set_resolution(local, 0.5)
    want, got = _dxf_entities(_get(client, "dxf", legacy)), _dxf_entities(_get(client, "dxf", local))
    assert len(got) == len(want) > 0
    for a, b in zip(want, got):
        if isinstance(a[1], np.ndarray):
            assert a[1].shape == b[1].shape
            np.testing.assert_allclose(b[1], a[1], rtol=0, atol=1e-9)


def test_default_resolution_calls_the_cutters_without_the_argument(client, monkeypatch, sections, stl_files):
    calls = []
    import core

    real_cut = core.cut_both_surfaces

    def spy(design, topo, section, *args, **kwargs):
        calls.append((args, kwargs))
        return real_cut(design, topo, section, *args, **kwargs)

    monkeypatch.setattr(core, "cut_both_surfaces", spy)
    sid = make_legacy_session(sections, stl_files)
    assert _get(client, "dxf", sid).status_code == 200
    _geometry(client, monkeypatch, sid)
    assert calls and all(a == () and k == {} for a, k in calls)


def test_invalid_saved_resolution_is_a_422_in_the_exports(client, sections, stl_files):
    sid = make_legacy_session(sections, stl_files)
    db.save_settings(sid, {"tolerances": db.get_settings(sid)["tolerances"], "process": {"resolution": 0.01}})
    for route in ("dxf", "word"):
        resp = _get(client, route, sid)
        assert resp.status_code == 422, (route, resp.text)
        assert resp.json()["detail"] == "invalid_detection_setting: resolution"


@pytest.mark.parametrize("route", ["pdf", "excel", "images"])
@pytest.mark.parametrize(
    "bad, detail",
    [
        ({"face_threshold": 91.0}, "invalid_detection_setting: face_threshold"),
        ({"berm_threshold": 200.0}, "invalid_detection_setting: berm_threshold"),
        ({"resolution": 0.01}, "invalid_detection_setting: resolution"),
        ("abc", "invalid_detection_setting: process"),
        ([1, 2], "invalid_detection_setting: process"),
    ],
)
def test_invalid_saved_process_block_is_a_422_in_pdf_excel_and_images(client, sections, stl_files, route, bad, detail):
    sid = make_local_session(sections, stl_files)
    db.save_settings(sid, {"tolerances": db.get_settings(sid)["tolerances"], "process": bad})
    resp = _get(client, route, sid)
    assert resp.status_code == 422, (route, resp.status_code, resp.text)
    assert resp.json()["detail"] == detail


@pytest.mark.parametrize("route", ["pdf", "excel", "images"])
def test_null_saved_process_block_exports_with_the_defaults(client, sections, stl_files, route):
    sid = make_legacy_session(sections, stl_files)
    db.save_settings(sid, {"tolerances": db.get_settings(sid)["tolerances"], "process": None})
    resp = _get(client, route, sid)
    assert resp.status_code == 200, (route, resp.status_code, resp.text[:200])
