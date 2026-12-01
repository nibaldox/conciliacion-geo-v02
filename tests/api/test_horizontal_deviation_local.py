"""F4.10b: heatmap of a session with local topography (contracts C9 and C13).

Session A (legacy): design and topo uploaded as meshes. Session B (local): the same design,
the topo only as a registered fingerprint plus the stage-A nodes stored in ``topo_profiles``
(sections AND heatmap stations, ``kind`` never filtered), as ``PUT /topo/local/profiles``
leaves them. The server computes the cells from those profiles and does not drape the patch:
``drape_source="client"``, ``vertices.z = 0`` and ``drape_lift_m``.
"""
from __future__ import annotations

import io
import json
from typing import Dict, List, Tuple

import numpy as np
import pytest
import trimesh
from fastapi.testclient import TestClient

import api.database as db
from api.routers import export as export_router
from api.routers import meshes
from api.topo_local_contract import CUTTER_VERSION, PlanGrid, TpfItem
from core import HorizontalFaceGeometry
from core.config import HORIZONTAL_DEVIATION
from core.section_cutter import cut_section_nodes, section_wire

SHA = "c" * 64
API = "/api/v1"
SECTOR = "Sector Test"
STEP = 2.0
VSTEP = 1.0
# Three E-W cuts of 60 m (pairs of 5 m and 7 m) over two tilted planes: the topo is the design
# displaced 1.5 m, so every cell of the bench face measures a clean horizontal deviation.
SECTIONS = [
    {"name": f"S-{i}", "origin": [0.0, y], "azimuth": 90.0, "length": 60.0, "sector": SECTOR}
    for i, y in enumerate((0.0, 5.0, 12.0), start=1)
]
FACE = HorizontalFaceGeometry(1, 0.0, 100.0, 10.0, 90.0, 10.0)


def _surface(height) -> trimesh.Trimesh:
    xs, ys = np.linspace(-30, 30, 61), np.linspace(-5, 45, 51)
    vertices = [(x, y, height(x, y)) for y in ys for x in xs]
    width = len(xs)
    faces = []
    for row in range(len(ys) - 1):
        for col in range(width - 1):
            a = row * width + col
            faces += [(a, a + 1, a + width + 1), (a, a + width + 1, a + width)]
    return trimesh.Trimesh(vertices=np.array(vertices, float), faces=np.array(faces), process=False)


@pytest.fixture(autouse=True)
def _clear_local_cache():
    meshes._build_horizontal_deviation_local.cache_clear()
    meshes._build_horizontal_deviation_cached.cache_clear()
    yield
    meshes._build_horizontal_deviation_local.cache_clear()
    meshes._build_horizontal_deviation_cached.cache_clear()


def _stl(mesh) -> bytes:
    buf = io.BytesIO()
    mesh.export(buf, file_type="stl")
    return buf.getvalue()


def _upload(client: TestClient, sid: str, mesh, kind: str) -> str:
    resp = client.post(
        f"{API}/meshes/upload",
        files={"file": (f"{kind}.stl", _stl(mesh), "application/octet-stream")},
        data={"type": kind},
        headers={"x-session-id": sid},
    )
    assert resp.status_code == 200, resp.text
    return resp.json()["mesh_id"]


def _register_local(sid: str) -> None:
    db.register_topo_local(
        sid,
        {
            "sha256": SHA,
            "filename": "topo.stl",
            "size_bytes": 1000,
            "n_vertices": 10,
            "n_faces": 10,
            "bounds": {"xmin": 0, "xmax": 500, "ymin": 0, "ymax": 500, "zmin": 3800, "zmax": 3900},
            "engine": {"kind": "wasm", "version": "0.1.0", "fp_mode": 26},
        },
    )


def _station_lines(sections: List[dict] = SECTIONS, step: float = STEP):
    for pair in meshes.iter_heatmap_stations(sections, SECTOR, step):
        for fraction in pair.fractions:
            yield pair.station_line(fraction)


def _oracle_items(topo_mesh, *, skip: Tuple[str, ...] = ()) -> Tuple[List[TpfItem], Dict[str, str]]:
    """Stage-A nodes of every heatmap station (sections included, they are fractions 0 and 1)."""
    items: Dict[str, TpfItem] = {}
    names: Dict[str, str] = {}
    for line in _station_lines():
        key = section_wire(line)["section_key"]
        if key in items or line.name in skip:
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


def _store(sid: str, items: List[TpfItem], names: Dict[str, str], kind: str = "station", cutter: str = CUTTER_VERSION) -> None:
    db.save_topo_profiles(sid, SHA, kind, items, cutter, section_names=names)


def _url(topo_id: str) -> str:
    return f"{API}/meshes/{topo_id}/horizontal-deviation"


def _params(design_id: str) -> dict:
    return {"design_mesh_id": design_id, "sector": SECTOR, "longitudinal_step": STEP, "vertical_step": VSTEP}


@pytest.fixture()
def world(client, monkeypatch: pytest.MonkeyPatch):
    """Legacy session ``a`` and local session ``b`` with the same design and sections."""
    monkeypatch.setattr(meshes, "_extract_faces", lambda profile, section, options: {1: FACE})
    design = _surface(lambda x, y: 100 - x + 0.05 * y)
    topo = _surface(lambda x, y: 100 - (x - 1.5) + 0.08 * y)
    sid_a, sid_b = db.create_session(), db.create_session()
    design_a = _upload(client, sid_a, design, "design")
    topo_a = _upload(client, sid_a, topo, "topo")
    design_b = _upload(client, sid_b, design, "design")
    db.save_sections(sid_a, SECTIONS)
    db.save_sections(sid_b, SECTIONS)
    _register_local(sid_b)
    items, names = _oracle_items(db.get_trimesh_by_id(topo_a))  # the mesh the legacy path cuts
    return {
        "client": client, "a": sid_a, "b": sid_b, "topo_a": topo_a, "design_a": design_a,
        "design_b": design_b, "topo_b": f"local:{SHA}", "items": items, "names": names,
    }


def _get_b(world, **override):
    params = {**_params(world["design_b"]), **override}
    return world["client"].get(_url(world["topo_b"]), params=params, headers={"x-session-id": world["b"]})


# --------------------------------------------------------------------------- (1) cells == legacy


def test_local_cells_match_the_legacy_payload(world) -> None:
    _store(world["b"], world["items"], world["names"])
    legacy = world["client"].get(
        _url(world["topo_a"]), params=_params(world["design_a"]), headers={"x-session-id": world["a"]}
    )
    local = _get_b(world)
    assert legacy.status_code == 200, legacy.text
    assert local.status_code == 200, local.text
    a, b = legacy.json(), local.json()

    assert len(a["cells"]) > 10 and len(a["cells"]) == len(b["cells"])
    assert sum(cell["deviation_m"] is not None for cell in a["cells"]) > 10
    for left, right in zip(a["cells"], b["cells"]):
        assert left["status"] == right["status"]
        assert left["category"] == right["category"] and left["bench_num"] == right["bench_num"]
        for field in ("deviation_m", "station_m", "elevation_m", "design_distance_m", "topo_distance_m"):
            if left[field] is None:
                assert right[field] is None
            else:
                assert right[field] == pytest.approx(left[field], abs=1e-6)
        assert left["warnings"] == right["warnings"] and left["source"] == right["source"]
    assert a["summary"]["measured"] == b["summary"]["measured"] and a["summary"]["total"] == b["summary"]["total"]
    assert a["resolution"] == b["resolution"] and a["effective_resolution"] == b["effective_resolution"]
    assert a["thresholds"] == b["thresholds"] and a["sector"] == b["sector"]
    # the patch topology is the same; only the legacy z comes from the server drape
    assert a["faces"] == b["faces"] and a["cell_index_by_face"] == b["cell_index_by_face"]
    assert a["vertices"]["x"] == pytest.approx(b["vertices"]["x"], abs=1e-6)
    assert a["vertices"]["y"] == pytest.approx(b["vertices"]["y"], abs=1e-6)
    assert [w for w in a["warnings"] if not w.startswith("drape_")] == b["warnings"]


# --------------------------------------------------------------------------- (2) 409 topo_profiles_missing


def test_missing_stations_is_409_with_kind_station(world) -> None:
    section_keys = {section_wire(line)["section_key"] for line in map(meshes._section_from_payload, SECTIONS)}
    sections_only = [item for item in world["items"] if item.section_key in section_keys]
    assert 0 < len(sections_only) < len(world["items"])
    _store(world["b"], sections_only, world["names"], kind="section")

    resp = _get_b(world)

    assert resp.status_code == 409, resp.text
    detail = resp.json()["detail"]
    assert detail["code"] == "topo_profiles_missing" and detail["kind"] == "station"
    assert len(detail["missing"]) == len(world["items"]) - len(sections_only)
    assert set(detail["missing"]) == {name for key, name in world["names"].items() if key not in section_keys}


def test_one_missing_station_is_named_and_a_retry_succeeds(world) -> None:
    last = sorted(world["names"].values())[-1]
    partial = [i for i in world["items"] if world["names"][i.section_key] != last]
    _store(world["b"], partial, world["names"])

    resp = _get_b(world)
    assert resp.status_code == 409
    assert resp.json()["detail"]["missing"] == [last]

    _store(world["b"], [i for i in world["items"] if world["names"][i.section_key] == last], world["names"])
    assert _get_b(world).status_code == 200  # the failure was not cached


def test_profiles_of_another_cutter_version_count_as_missing(world) -> None:
    _store(world["b"], world["items"], world["names"], cutter="other-cutter")
    resp = _get_b(world)
    assert resp.status_code == 409
    assert resp.json()["detail"]["code"] == "topo_profiles_missing"


def test_station_profiles_are_read_without_filtering_by_kind(world) -> None:
    _store(world["b"], world["items"], world["names"], kind="section")  # all stored as sections
    assert _get_b(world).status_code == 200


# --------------------------------------------------------------------------- (3) persisted key + export


def test_cache_key_of_a_local_session_is_the_persisted_key_and_export_reads_it(world) -> None:
    _store(world["b"], world["items"], world["names"])
    assert _get_b(world).status_code == 200

    key = meshes.horizontal_deviation_cache_key(world["b"], SECTOR, None, STEP, VSTEP)

    assert isinstance(key, str) and len(key) == 64
    stored = db.get_horizontal_deviation_by_key(world["b"], SECTOR, key)
    assert stored is not None and stored["payload"]["drape_source"] == "client"
    assert stored["params"]["topo_id"] == f"local:{SHA}"
    entry, note = export_router._current_sector_heatmap(world["b"], SECTOR)
    assert note is None and entry is not None and entry["cache_key"] == key
    assert len(entry["payload"]["cells"]) == len(stored["payload"]["cells"])


def test_cache_key_is_none_without_local_registration_or_with_one_section(client, pit_mesh_design) -> None:
    sid = db.create_session()
    _upload(client, sid, pit_mesh_design, "design")
    db.save_sections(sid, SECTIONS)
    assert meshes.horizontal_deviation_cache_key(sid, SECTOR, None, STEP, VSTEP) is None  # no topo at all
    _register_local(sid)
    assert meshes.horizontal_deviation_cache_key(sid, SECTOR, None, STEP, VSTEP) is not None
    db.save_sections(sid, SECTIONS[:1])
    assert meshes.horizontal_deviation_cache_key(sid, SECTOR, None, STEP, VSTEP) is None


# --------------------------------------------------------------------------- (4) 404 on the server mesh routes


@pytest.mark.parametrize("suffix", ["/info", "/vertices", "/contours"])
def test_server_mesh_routes_still_404_for_local_ids(world, suffix: str) -> None:
    resp = world["client"].get(f"{API}/meshes/local:{SHA}{suffix}", headers={"x-session-id": world["b"]})
    assert resp.status_code == 404, resp.text


def test_delete_of_a_local_id_is_404(world) -> None:
    resp = world["client"].delete(f"{API}/meshes/local:{SHA}", headers={"x-session-id": world["b"]})
    assert resp.status_code == 404


def test_unknown_local_id_or_foreign_session_is_404(world) -> None:
    _store(world["b"], world["items"], world["names"])
    other = world["client"].get(
        _url("local:" + "d" * 64), params=_params(world["design_b"]), headers={"x-session-id": world["b"]}
    )
    assert other.status_code == 404
    foreign = world["client"].get(
        _url(world["topo_b"]), params=_params(world["design_a"]), headers={"x-session-id": world["a"]}
    )
    assert foreign.status_code == 404  # session a has a server topo: its synthetic local row does not exist


def test_design_must_be_a_design_of_the_session(world) -> None:
    _store(world["b"], world["items"], world["names"])
    assert _get_b(world, design_mesh_id="nope").status_code == 404


# --------------------------------------------------------------------------- (5) key identity


def _args(world):
    return meshes._horizontal_deviation_cached_args(
        world["b"], world["topo_b"], world["design_b"], SECTOR, None, STEP, VSTEP
    )


def test_cutter_version_changes_the_key(world, monkeypatch: pytest.MonkeyPatch) -> None:
    before = meshes._horizontal_deviation_key_from_args(_args(world))
    monkeypatch.setattr(meshes, "CUTTER_VERSION", CUTTER_VERSION + "-next")
    after = meshes._horizontal_deviation_key_from_args(_args(world))
    assert before != after


def test_key_depends_on_the_fingerprint_and_the_inputs_but_not_on_the_plan_grid(world) -> None:
    args = _args(world)
    key = meshes._horizontal_deviation_key_from_args(args)
    assert args[1] == SHA and args[2] == CUTTER_VERSION and args[3] == world["design_b"]
    assert "grid_key" not in json.dumps(list(args))

    import numpy as np

    db.save_plan_grid(
        world["b"], PlanGrid(SHA, "grid-key-1", 0.0, 0.0, 1.0, 3, 3, np.zeros((3, 3), dtype=np.float32))
    )
    assert meshes._horizontal_deviation_key_from_args(_args(world)) == key
    db.save_plan_grid(
        world["b"], PlanGrid(SHA, "grid-key-2", 10.0, 0.0, 2.0, 4, 4, np.zeros((4, 4), dtype=np.float32))
    )
    assert meshes._horizontal_deviation_key_from_args(_args(world)) == key

    db.save_sections(world["b"], SECTIONS[:2])
    assert meshes._horizontal_deviation_key_from_args(_args(world)) != key


def test_key_does_not_collide_with_the_legacy_argument_shape(world) -> None:
    assert len(_args(world)) == 10  # (session, sha, cutter, design, sections, sector, bench, lstep, vstep, config)


# --------------------------------------------------------------------------- (6) client drape


def test_payload_is_marked_for_the_client_drape(world) -> None:
    _store(world["b"], world["items"], world["names"])
    resp = _get_b(world)
    assert resp.status_code == 200, resp.text
    payload = resp.json()

    assert payload["drape_source"] == "client"
    assert payload["drape_lift_m"] == HORIZONTAL_DEVIATION.drape_lift_m == 0.05
    vertices = payload["vertices"]
    assert len(vertices["x"]) == len(vertices["y"]) == len(vertices["z"]) > 0
    assert set(vertices["z"]) == {0.0}
    assert len(payload["faces"]) == len(payload["cell_index_by_face"]) > 0
    assert max(max(face) for face in payload["faces"]) < len(vertices["x"])
    assert max(payload["cell_index_by_face"]) < len(payload["cells"])
    assert not any(w.startswith("drape_outside_topo_count") for w in payload["warnings"])


def test_legacy_payload_has_no_drape_fields(world) -> None:
    legacy = world["client"].get(
        _url(world["topo_a"]), params=_params(world["design_a"]), headers={"x-session-id": world["a"]}
    ).json()
    assert "drape_source" not in legacy and "drape_lift_m" not in legacy
    assert set(legacy["vertices"]["z"]) != {0.0}


def test_local_path_does_not_decimate_nor_load_the_topo_mesh(world, monkeypatch: pytest.MonkeyPatch) -> None:
    _store(world["b"], world["items"], world["names"])
    loaded: List[str] = []
    original = db.get_trimesh_by_id

    def spy(mesh_id: str):
        loaded.append(mesh_id)
        return original(mesh_id)

    spy.cache_clear = original.cache_clear  # type: ignore[attr-defined]
    monkeypatch.setattr(db, "get_trimesh_by_id", spy)
    original_decimated = meshes._get_decimated_vertices_cached

    def no_decimation(*args, **kwargs):
        pytest.fail("the topo must not be decimated")

    no_decimation.cache_clear = original_decimated.cache_clear  # type: ignore[attr-defined]
    monkeypatch.setattr(meshes, "_get_decimated_vertices_cached", no_decimation)
    assert _get_b(world).status_code == 200
    assert loaded == [world["design_b"]]


def test_local_limits_map_to_413_and_422(world, monkeypatch: pytest.MonkeyPatch) -> None:
    _store(world["b"], world["items"], world["names"])
    import dataclasses

    monkeypatch.setattr(meshes, "HORIZONTAL_DEVIATION", dataclasses.replace(HORIZONTAL_DEVIATION, heatmap_max_cuts=5))
    assert _get_b(world).status_code == 413
    monkeypatch.setattr(meshes, "HORIZONTAL_DEVIATION", HORIZONTAL_DEVIATION)
    db.save_sections(world["b"], SECTIONS[:1])
    assert _get_b(world).status_code == 422


# --------------------------------------------------------------------------- (7) W5-01: stale in-memory cache


def _delete_local(world) -> None:
    resp = world["client"].delete(f"{API}/topo/local", headers={"x-session-id": world["b"]})
    assert resp.status_code == 200, resp.text


def test_delete_and_reregister_same_fingerprint_without_profiles_is_409(world) -> None:
    _store(world["b"], world["items"], world["names"])
    assert _get_b(world).status_code == 200  # the result is now in the memory cache

    _delete_local(world)
    _register_local(world["b"])  # same fingerprint, no profiles
    resp = _get_b(world)

    assert resp.status_code == 409, resp.text
    assert resp.json()["detail"]["code"] == "topo_profiles_missing"
    assert resp.json()["detail"]["kind"] == "station"
    # nothing was persisted again by the stale answer
    key = meshes.horizontal_deviation_cache_key(world["b"], SECTOR, None, STEP, VSTEP)
    assert db.get_horizontal_deviation_by_key(world["b"], SECTOR, key) is None


def test_pruned_stations_are_409_even_if_the_result_is_cached(world) -> None:
    _store(world["b"], world["items"], world["names"])
    assert _get_b(world).status_code == 200
    db.prune_topo_profiles(world["b"], [])  # what a section edit does to the stations
    assert _get_b(world).status_code == 409


def test_resubmitting_a_corrected_station_profile_changes_the_result(world) -> None:
    _store(world["b"], world["items"], world["names"])
    before = _get_b(world)
    assert before.status_code == 200

    # a mid-pair station: the ones at the cell centres are the ones that feed the cells
    first = next(i for i in world["items"] if world["names"][i.section_key] == "S-1:S-2:1.000")
    corrected = TpfItem(
        section_key=first.section_key,
        status="ok",
        warnings=[],
        distances=[d + 1.0 for d in first.distances],
        elevations=list(first.elevations),
    )
    _store(world["b"], [corrected], world["names"])
    after = _get_b(world)

    assert after.status_code == 200, after.text
    assert after.json()["cells"] != before.json()["cells"]
    # the persisted result is the new one, under the same persisted key
    key = meshes.horizontal_deviation_cache_key(world["b"], SECTOR, None, STEP, VSTEP)
    assert db.get_horizontal_deviation_by_key(world["b"], SECTOR, key)["payload"]["cells"] == after.json()["cells"]


def test_two_gets_without_changes_hit_the_memory_cache(world) -> None:
    _store(world["b"], world["items"], world["names"])
    cache = meshes._build_horizontal_deviation_local
    first = _get_b(world)
    info = cache.cache_info()
    second = _get_b(world)
    after = cache.cache_info()

    assert first.status_code == second.status_code == 200
    assert second.json() == first.json()
    assert after.hits == info.hits + 1 and after.misses == info.misses


def test_resaving_identical_profiles_keeps_the_cache_hit(world) -> None:
    _store(world["b"], world["items"], world["names"])
    assert _get_b(world).status_code == 200
    info = meshes._build_horizontal_deviation_local.cache_info()
    _store(world["b"], world["items"], world["names"], kind="section")  # same nodes, other kind
    assert _get_b(world).status_code == 200
    after = meshes._build_horizontal_deviation_local.cache_info()
    assert after.hits == info.hits + 1 and after.misses == info.misses
