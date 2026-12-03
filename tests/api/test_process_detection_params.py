"""O2: the pipeline honours ``process.max_berm_width`` / ``max_single_bench_width``.

"Honours" means the saved values reach ``extract_parameters`` exactly as they do in the heatmap.
Observable effect today: ``max_berm_width`` sets ``BenchParams.group_break`` (a flag nothing in
the app reads or persists); ``max_single_bench_width`` is accepted by ``extract_parameters`` and
not used (``_detect_sub_benches`` is never called). So neither changes results, extraction cache,
Excel or DXF; these tests pin the plumbing, not a numeric change.

Session A (legacy): design and topo uploaded as meshes. Session B (local): the same design and a
topo that only exists as a registered fingerprint plus the stage-A nodes of every section and
heatmap station in ``topo_profiles``. The heatmap already passed both limits to
``extract_parameters``; the pipeline did not, so a session that saved a value of its own got
different benches in the two places. These tests pin that both read the same detection options.
"""

from __future__ import annotations

from typing import Dict, List, Tuple

import numpy as np

import pytest
from fastapi.testclient import TestClient

import api.database as db
import api.routers.meshes as meshes
import api.routers.process as process
from api.main import app
from api.topo_local_contract import CUTTER_VERSION, TpfItem
from core.section_cutter import cut_section_nodes, section_wire

from .test_process_local_topo import SHA, _assert_close, _h, _register_local, _stl_bytes

#: Real ``extract_parameters`` of each router, captured before any test patches it.
_REAL_EXTRACT = {process: process.extract_parameters, meshes: meshes.extract_parameters}

API = "/api/v1"
SECTOR = "Sector Test"
STEP = 10.0
VSTEP = 1.0
#: Three parallel N-S cuts 40 m apart: a chain of compatible pairs for the heatmap.
SECTIONS = [
    {"name": f"S-{i}", "origin": [x, 250.0], "azimuth": 0.0, "length": 400.0, "sector": SECTOR}
    for i, x in enumerate((120.0, 160.0, 200.0), start=1)
]


@pytest.fixture(autouse=True)
def _clear_heatmap_cache():
    meshes._build_horizontal_deviation_local.cache_clear()
    meshes._build_horizontal_deviation_cached.cache_clear()
    yield
    meshes._build_horizontal_deviation_local.cache_clear()
    meshes._build_horizontal_deviation_cached.cache_clear()


@pytest.fixture()
def client(api_isolated_db):
    with TestClient(app) as c:
        yield c


def _upload(client: TestClient, sid: str, mesh, kind: str) -> str:
    resp = client.post(
        f"{API}/meshes/upload",
        files={"file": (f"{kind}.stl", _stl_bytes(mesh), "application/octet-stream")},
        data={"type": kind},
        headers={"x-session-id": sid},
    )
    assert resp.status_code == 200, resp.text
    return resp.json()["mesh_id"]


def _station_items(topo_mesh) -> Tuple[List[TpfItem], Dict[str, str]]:
    """Stage-A nodes of every heatmap station (the sections are fractions 0 and 1)."""
    items: Dict[str, TpfItem] = {}
    names: Dict[str, str] = {}
    for pair in meshes.iter_heatmap_stations(SECTIONS, SECTOR, STEP):
        if pair.warning is not None:
            continue
        for fraction in pair.fractions:
            line = pair.station_line(fraction)
            key = section_wire(line)["section_key"]
            if key in items:
                continue
            nodes = cut_section_nodes(topo_mesh, line)
            names[key] = line.name
            if nodes.warnings:
                items[key] = TpfItem(section_key=key, status="failed", warnings=list(nodes.warnings))
            else:
                items[key] = TpfItem(
                    section_key=key, status="ok", warnings=[], distances=nodes.distances, elevations=nodes.elevations
                )
    return list(items.values()), names


@pytest.fixture()
def world(client, pit_mesh_design, pit_mesh_asbuilt):
    """Legacy session ``a`` and local session ``b`` with the same design, topo surface and sections."""
    sid_a, sid_b = db.create_session(), db.create_session()
    design_a = _upload(client, sid_a, pit_mesh_design, "design")
    topo_a = _upload(client, sid_a, pit_mesh_asbuilt, "topo")
    design_b = _upload(client, sid_b, pit_mesh_design, "design")
    db.save_sections(sid_a, SECTIONS)
    db.save_sections(sid_b, SECTIONS)
    _register_local(sid_b)
    items, names = _station_items(db.get_trimesh_by_id(topo_a))  # the mesh the legacy path cuts
    # ``kind`` is never filtered by the server: the stations include the three sections.
    db.save_topo_profiles(sid_b, SHA, "station", items, CUTTER_VERSION, section_names=names)
    return {
        "client": client, "a": sid_a, "b": sid_b,
        "design_a": design_a, "topo_a": topo_a, "design_b": design_b, "topo_b": f"local:{SHA}",
    }


def set_process(sid: str, **process_settings: float) -> None:
    """Save per-session ``process`` settings straight in the database (the API only exposes three)."""
    db.save_settings(sid, {"process": dict(process_settings)})


def run_pipeline(world, sid: str):
    resp = world["client"].post(f"{API}/process", headers=_h(sid))
    assert resp.status_code == 200, resp.text
    return resp


def bench_counts(sid: str, kind: str) -> Dict[str, int]:
    counts: Dict[str, int] = {}
    for section in SECTIONS:
        extraction = db.get_extraction(sid, section["name"], kind)
        counts[section["name"]] = len(extraction["benches"]) if extraction else -1
    return counts


def heatmap(world, which: str, **override):
    sid, topo, design = (
        (world["a"], world["topo_a"], world["design_a"])
        if which == "a"
        else (world["b"], world["topo_b"], world["design_b"])
    )
    params = {"design_mesh_id": design, "sector": SECTOR, "longitudinal_step": STEP, "vertical_step": VSTEP, **override}
    return world["client"].get(f"{API}/meshes/{topo}/horizontal-deviation", params=params, headers=_h(sid))


class Spy:
    """Records every ``extract_parameters`` call of a router module and forwards it."""

    def __init__(self, monkeypatch, module) -> None:
        self.calls: List[dict] = []
        real = _REAL_EXTRACT[module]

        def spy(distances, elevations, section_name, sector, *args, **kwargs):
            result = real(distances, elevations, section_name, sector, *args, **kwargs)
            self.calls.append({
                "name": section_name, "points": len(distances), "args": args, "kwargs": dict(kwargs),
                "n_benches": len(result.benches),
                "group_breaks": sum(bool(b.group_break) for b in result.benches),
                "fingerprint": (len(distances), round(float(np.sum(elevations)), 6)),
            })
            return result

        monkeypatch.setattr(module, "extract_parameters", spy)


# ----------------------------------------------------------------------------- pipeline


def test_max_berm_width_reaches_the_extraction_of_the_pipeline(world, monkeypatch) -> None:
    """The pit has 9 m berms: with a 5 m limit the extractor flags more of them (``group_break``)."""
    spy = Spy(monkeypatch, process)
    run_pipeline(world, world["a"])
    default_breaks = sum(c["group_breaks"] for c in spy.calls)
    set_process(world["a"], max_berm_width=5.0)
    spy = Spy(monkeypatch, process)
    run_pipeline(world, world["a"])
    assert sum(c["group_breaks"] for c in spy.calls) > default_breaks


def test_pipeline_passes_every_detection_option_to_extract_parameters(world, monkeypatch) -> None:
    spy = Spy(monkeypatch, process)
    set_process(world["a"], max_berm_width=12.5, max_single_bench_width=7.5, face_threshold=35.0, berm_threshold=12.0)
    run_pipeline(world, world["a"])
    assert len(spy.calls) == 2 * len(SECTIONS)  # design + topo per section
    for call in spy.calls:
        assert call["kwargs"]["max_berm_width"] == 12.5
        assert call["kwargs"]["max_single_bench_width"] == 7.5
        assert call["kwargs"]["face_threshold"] == 35.0
        assert call["kwargs"]["berm_threshold"] == 12.0
        assert call["kwargs"]["resolution"] == 0.1


def test_pipeline_defaults_are_the_core_defaults(world, monkeypatch) -> None:
    spy = Spy(monkeypatch, process)
    run_pipeline(world, world["a"])
    for call in spy.calls:
        assert call["kwargs"]["max_berm_width"] == 50.0
        assert call["kwargs"]["max_single_bench_width"] == 25.0


@pytest.mark.parametrize("setting, value", [("max_berm_width", 5.0), ("max_single_bench_width", 3.0)])
def test_local_pipeline_matches_server_pipeline_with_the_limits(world, setting, value) -> None:
    for sid in (world["a"], world["b"]):
        set_process(sid, **{setting: value})
        run_pipeline(world, sid)
    _assert_close(db.get_results(world["a"]), db.get_results(world["b"]))
    for kind in ("design", "topo"):
        assert bench_counts(world["a"], kind) == bench_counts(world["b"], kind)


# ----------------------------------------------------------------------------- pipeline vs heatmap


@pytest.mark.parametrize("setting, value", [("max_berm_width", 5.0), ("max_single_bench_width", 3.0)])
def test_heatmap_and_pipeline_agree_on_the_bench_count_per_section(world, monkeypatch, setting, value) -> None:
    sid = world["a"]
    set_process(sid, **{setting: value})
    process_spy = Spy(monkeypatch, process)
    run_pipeline(world, sid)
    pipeline_counts = bench_counts(sid, "design")

    heat_spy = Spy(monkeypatch, meshes)
    resp = heatmap(world, "a")
    assert resp.status_code == 200, resp.text
    # The first station of every pair (fraction 0) is the left section itself: same cut, so the
    # heatmap extraction of the design profile must equal the pipeline's of that section.
    pipeline = {(c["name"], c["fingerprint"]): c for c in process_spy.calls}
    seen = set()
    for call in heat_spy.calls:
        left = call["name"].split(":")[0]
        match = pipeline.get((left, call["fingerprint"]))
        if match is None or left in seen:
            continue
        seen.add(left)
        assert call["n_benches"] == match["n_benches"], left
        assert call["group_breaks"] == match["group_breaks"], left
        assert call["n_benches"] == pipeline_counts[left], left
    assert seen >= {"S-1", "S-2"}, (seen, [c["name"] for c in heat_spy.calls][:4])
    # And the options are exactly the same kwargs the pipeline sent.
    assert all(c["kwargs"][setting] == value for c in heat_spy.calls)
    assert all(c["kwargs"][setting] == value for c in process_spy.calls)


def test_the_pipeline_and_the_heatmap_share_the_detection_options_helper() -> None:
    from api.detection_options import detection_options_from_settings

    assert meshes.detection_options_from_settings is detection_options_from_settings
    assert process.detection_options_from_settings is detection_options_from_settings


def test_local_heatmap_matches_the_server_heatmap_with_the_limits(world) -> None:
    for sid in (world["a"], world["b"]):
        set_process(sid, max_berm_width=5.0, max_single_bench_width=15.0)
    a, b = heatmap(world, "a"), heatmap(world, "b")
    assert a.status_code == 200, a.text
    assert b.status_code == 200, b.text
    cells_a, cells_b = a.json()["cells"], b.json()["cells"]
    assert len(cells_a) == len(cells_b) > 0
    assert [c["bench_num"] for c in cells_a] == [c["bench_num"] for c in cells_b]
    assert [c["status"] for c in cells_a] == [c["status"] for c in cells_b]
