"""Router tests for the local topography registration and status (F3.3, C5/C6/C13)."""
from __future__ import annotations

import numpy as np
import pytest
from fastapi.testclient import TestClient

import api.database as db
from api.routers import process as process_router
from api.topo_local_contract import CUTTER_VERSION, TpfItem, plan_grid_key, section_key
from core.report_surface import plan_grid_spec, sections_bounds
from core.section_cutter import azimuth_to_direction, configured_section_lines, section_wire

SHA_A = "a" * 64
SHA_B = "b" * 64
SID = "topo-local-router"
BASE = "/api/v1/topo/local"


def _headers(sid: str = SID) -> dict:
    return {"X-Session-ID": sid}


def _body(sha: str = SHA_A, **over) -> dict:
    body = {
        "sha256": sha,
        "filename": "topo.stl",
        "size_bytes": 1234,
        "n_vertices": 100,
        "n_faces": 200,
        "bounds": {"xmin": 0, "xmax": 10, "ymin": 0, "ymax": 20, "zmin": 1, "zmax": 5},
        "engine": {"kind": "wasm", "version": "0.1.0", "fp_mode": 26},
    }
    body.update(over)
    return body


def _section(name: str, x: float, y: float, az: float = 90.0, length: float = 200.0, up=None, down=None) -> dict:
    return {
        "name": name,
        "origin": [x, y],
        "azimuth": az,
        "length": length,
        "length_up": up,
        "length_down": down,
        "sector": "S1",
    }


def _wire_key(sec: dict) -> str:
    return section_wire(process_router._section_from_dict(sec))["section_key"]


def _register(client: TestClient, sha: str = SHA_A, sid: str = SID, **params):
    resp = client.put(BASE, json=_body(sha), headers=_headers(sid), params=params)
    assert resp.status_code == 200, resp.text
    return resp.json()


def _store(sid: str, sha: str, keys, *, kind: str = "section", cutter_version: str = CUTTER_VERSION) -> None:
    items = [
        TpfItem(k, "ok", [], np.array([0.0, 1.0, 2.0]), np.array([5.0, 6.0, 5.5]))
        for k in keys
    ]
    db.save_topo_profiles(sid, sha, kind, items, cutter_version)


SECTIONS = [
    _section("S-1", 100.0, 200.0, 90.0, 200.0),
    _section("S-2", 150.0, 260.0, 45.0, 120.0, up=80.0, down=30.0),
    _section("S-3", 400.0, 500.0, 0.0, 100.0),
]


# ----------------------------------------------------------------- PUT / GET / DELETE


def test_register_new_session_creates_it(client: TestClient) -> None:
    assert not db.session_exists("brand-new-session")
    resp = client.put(BASE, json=_body(), headers=_headers("brand-new-session"))
    assert resp.status_code == 200, resp.text
    assert resp.json() == {"registered": True, "changed": True, "invalidated": True}
    assert db.session_exists("brand-new-session")
    assert db.get_topo_local("brand-new-session")["sha256"] == SHA_A


def test_register_same_fingerprint_is_noop(client: TestClient) -> None:
    _register(client)
    again = _register(client)
    assert again == {"registered": True, "changed": False, "invalidated": False}


def test_register_other_fingerprint_invalidates_results_and_profiles(client: TestClient) -> None:
    _register(client)
    db.save_results(SID, [{"section": "S-1", "data": 1}])
    db.save_sections(SID, SECTIONS)
    _store(SID, SHA_A, [_wire_key(SECTIONS[0])])
    assert db.get_results_count(SID) == 1

    out = _register(client, sha=SHA_B)
    assert out == {"registered": True, "changed": True, "invalidated": True}
    assert db.get_results_count(SID) == 0
    assert db.count_topo_profiles(SID, SHA_A) == 0
    assert db.get_topo_local(SID)["sha256"] == SHA_B


def test_register_validates_body(client: TestClient) -> None:
    for bad in (_body(sha="XYZ"), _body(n_faces=0), _body(engine={"kind": "native", "version": "1"})):
        resp = client.put(BASE, json=bad, headers=_headers())
        assert resp.status_code == 422, resp.text
    assert db.get_topo_local(SID) is None


def test_register_with_server_mesh_conflicts(client: TestClient, stl_bytes: bytes) -> None:
    up = client.post(
        "/api/v1/meshes/upload",
        files={"file": ("topo.stl", stl_bytes, "application/octet-stream")},
        data={"type": "topo"},
        headers=_headers(),
    )
    assert up.status_code == 200, up.text
    mesh_id = up.json()["mesh_id"]

    resp = client.put(BASE, json=_body(), headers=_headers())
    assert resp.status_code == 409
    assert resp.json()["detail"]["code"] == "topo_server_mesh_exists"
    assert db.get_mesh_by_id(mesh_id) is not None
    assert db.get_topo_local(SID) is None


def test_register_replace_deletes_server_mesh(client: TestClient, stl_bytes: bytes) -> None:
    client.post(
        "/api/v1/meshes/upload",
        files={"file": ("design.stl", stl_bytes, "application/octet-stream")},
        data={"type": "design"},
        headers=_headers(),
    )
    up = client.post(
        "/api/v1/meshes/upload",
        files={"file": ("topo.stl", stl_bytes, "application/octet-stream")},
        data={"type": "topo"},
        headers=_headers(),
    )
    mesh_id = up.json()["mesh_id"]
    db.save_results(SID, [{"section": "S-1", "data": 1}])

    resp = client.put(BASE, json=_body(), headers=_headers(), params={"replace": "true"})
    assert resp.status_code == 200, resp.text
    assert db.get_mesh_by_id(mesh_id) is None
    assert db.get_mesh(SID, "topo") is None
    assert db.get_mesh(SID, "design") is not None  # only the topo mesh goes
    assert db.get_results_count(SID) == 0  # B3: replacing the topo invalidates the analysis
    assert db.get_topo_local(SID)["sha256"] == SHA_A


def _server_topo_mesh(client: TestClient, stl_bytes: bytes) -> str:
    up = client.post(
        "/api/v1/meshes/upload",
        files={"file": ("topo.stl", stl_bytes, "application/octet-stream")},
        data={"type": "topo"},
        headers=_headers(),
    )
    assert up.status_code == 200, up.text
    return up.json()["mesh_id"]


def test_register_replace_is_atomic_when_the_transaction_fails(
    client: TestClient, stl_bytes: bytes, monkeypatch
) -> None:
    mesh_id = _server_topo_mesh(client, stl_bytes)
    db.save_results(SID, [{"section": "S-1", "data": 1}])

    def boom(*_a, **_k):
        raise RuntimeError("boom")

    monkeypatch.setattr(db, "_clear_topo_derived_in", boom)
    with pytest.raises(RuntimeError):
        client.put(BASE, json=_body(), headers=_headers(), params={"replace": "true"})
    assert db.get_mesh_by_id(mesh_id) is not None  # the mesh is NOT deleted on its own
    assert db.get_topo_local(SID) is None
    assert db.get_results_count(SID) == 1


def test_register_replace_uses_a_single_db_call(client: TestClient, stl_bytes: bytes, monkeypatch) -> None:
    mesh_id = _server_topo_mesh(client, stl_bytes)

    def forbidden(*_a, **_k):
        raise AssertionError("the router must not delete the mesh outside the registration transaction")

    monkeypatch.setattr(db, "delete_mesh", forbidden)
    monkeypatch.setattr(db, "invalidate_analysis", forbidden)
    resp = client.put(BASE, json=_body(), headers=_headers(), params={"replace": "true"})
    assert resp.status_code == 200, resp.text
    assert resp.json() == {"registered": True, "changed": True, "invalidated": True}
    assert db.get_mesh_by_id(mesh_id) is None


def test_get_returns_record_or_404(client: TestClient) -> None:
    missing = client.get(BASE, headers=_headers())
    assert missing.status_code == 404
    assert missing.json()["detail"]["code"] == "topo_local_not_registered"

    _register(client)
    resp = client.get(BASE, headers=_headers())
    assert resp.status_code == 200
    data = resp.json()
    assert data["sha256"] == SHA_A and data["filename"] == "topo.stl"
    assert data["n_vertices"] == 100 and data["n_faces"] == 200 and data["size_bytes"] == 1234
    assert data["bounds"]["zmax"] == 5 and data["engine"]["kind"] == "wasm"


def test_delete_clears_registration_and_derived(client: TestClient) -> None:
    _register(client)
    db.save_sections(SID, SECTIONS)
    _store(SID, SHA_A, [_wire_key(SECTIONS[0])])
    db.save_results(SID, [{"section": "S-1", "data": 1}])

    resp = client.delete(BASE, headers=_headers())
    assert resp.status_code == 200 and resp.json() == {"deleted": True}
    assert db.get_topo_local(SID) is None
    assert db.count_topo_profiles(SID, SHA_A) == 0
    assert db.get_results_count(SID) == 0
    assert db.get_sections(SID) == SECTIONS  # the sections are not part of the topo

    again = client.delete(BASE, headers=_headers())
    assert again.status_code == 200 and again.json() == {"deleted": False}
    assert client.get(BASE, headers=_headers()).status_code == 404


def test_registration_is_per_session(client: TestClient) -> None:
    _register(client, sid="session-one")
    assert client.get(BASE, headers=_headers("session-two")).status_code == 404
    assert client.get(f"{BASE}/status", headers=_headers("session-two")).status_code == 404
    assert client.get(f"{BASE}/pending", headers=_headers("session-two")).status_code == 404


# --------------------------------------------------------------------------- status


def test_status_not_registered_is_404(client: TestClient) -> None:
    resp = client.get(f"{BASE}/status", headers=_headers())
    assert resp.status_code == 404
    assert resp.json()["detail"]["code"] == "topo_local_not_registered"


def test_status_without_sections_has_null_spec(client: TestClient) -> None:
    _register(client)
    resp = client.get(f"{BASE}/status", headers=_headers())
    assert resp.status_code == 200
    assert resp.json() == {
        "sha256": SHA_A,
        "filename": "topo.stl",
        "sections_total": 0,
        "sections_ready": 0,
        "missing": [],
        "cutter_version": CUTTER_VERSION,
        "plan_grid": {"ready": False, "spec": None},
    }


def test_status_counts_ready_and_lists_missing(client: TestClient) -> None:
    _register(client)
    db.save_sections(SID, SECTIONS)
    keys = [_wire_key(s) for s in SECTIONS]
    _store(SID, SHA_A, keys[:2])

    data = client.get(f"{BASE}/status", headers=_headers()).json()
    assert data["sections_total"] == 3
    assert data["sections_ready"] == 2
    assert data["missing"] == ["S-3"]


def test_status_duplicate_sections_count_by_configured_key(client: TestClient) -> None:
    dup = [SECTIONS[0], dict(SECTIONS[0], name="S-1-copia"), SECTIONS[2]]
    _register(client)
    db.save_sections(SID, dup)
    key0, key2 = _wire_key(dup[0]), _wire_key(dup[2])
    assert key0 == _wire_key(dup[1])

    _store(SID, SHA_A, [key0])
    data = client.get(f"{BASE}/status", headers=_headers()).json()
    # one stored profile satisfies both configured duplicates
    assert (data["sections_total"], data["sections_ready"]) == (3, 2)
    assert data["missing"] == ["S-3"]

    _store(SID, SHA_A, [key2])
    data = client.get(f"{BASE}/status", headers=_headers()).json()
    assert (data["sections_total"], data["sections_ready"]) == (3, 3)
    assert data["missing"] == []


def test_status_ignores_other_fingerprint_and_cutter_version(client: TestClient) -> None:
    _register(client)
    db.save_sections(SID, SECTIONS)
    keys = [_wire_key(s) for s in SECTIONS]
    _store(SID, SHA_B, keys)  # other topography
    _store(SID, SHA_A, keys[:1], cutter_version="other-cutter")  # other cutter version

    data = client.get(f"{BASE}/status", headers=_headers()).json()
    assert data["sections_ready"] == 0
    assert data["missing"] == ["S-1", "S-2", "S-3"]


def test_status_station_profile_counts_as_present(client: TestClient) -> None:
    _register(client)
    db.save_sections(SID, SECTIONS)
    _store(SID, SHA_A, [_wire_key(SECTIONS[0])], kind="station")
    data = client.get(f"{BASE}/status", headers=_headers()).json()
    assert data["sections_ready"] == 1


def test_status_plan_grid_spec_and_server_grid_key(client: TestClient) -> None:
    _register(client)
    db.save_sections(SID, SECTIONS)
    spec = plan_grid_spec(sections_bounds(configured_section_lines(SECTIONS)))
    assert spec is not None

    plan_grid = client.get(f"{BASE}/status", headers=_headers()).json()["plan_grid"]
    assert plan_grid["ready"] is False
    wire = plan_grid["spec"]
    assert set(wire) == {"x0", "y0", "cell_m", "nx", "ny", "bounds", "max_nodes", "grid_key"}
    assert (wire["x0"], wire["y0"], wire["cell_m"], wire["nx"], wire["ny"]) == (
        spec.x0, spec.y0, spec.cell_m, spec.nx, spec.ny,
    )
    assert wire["bounds"] == list(spec.bounds)
    assert wire["max_nodes"] == spec.max_nodes
    assert wire["grid_key"] == plan_grid_key(SHA_A, spec.x0, spec.y0, spec.cell_m, spec.nx, spec.ny)


def test_status_plan_grid_ready_only_with_matching_key(client: TestClient) -> None:
    from api.topo_local_contract import PlanGrid

    _register(client)
    db.save_sections(SID, SECTIONS)
    spec = client.get(f"{BASE}/status", headers=_headers()).json()["plan_grid"]["spec"]

    def grid(key: str) -> PlanGrid:
        z = np.full((spec["ny"], spec["nx"]), np.nan, dtype=np.float32)
        return PlanGrid(SHA_A, key, spec["x0"], spec["y0"], spec["cell_m"], spec["nx"], spec["ny"], z)

    db.save_plan_grid(SID, grid("0" * 32))
    assert client.get(f"{BASE}/status", headers=_headers()).json()["plan_grid"]["ready"] is False

    db.save_plan_grid(SID, grid(spec["grid_key"]))
    plan_grid = client.get(f"{BASE}/status", headers=_headers()).json()["plan_grid"]
    assert plan_grid["ready"] is True and plan_grid["spec"] == spec


def test_status_grid_key_uses_section_lines_when_length_differs_from_up_plus_down(client: TestClient) -> None:
    # W2-01: S-3 stores length=600 but up + down = 60; the pipeline cuts 60 and
    # that section drives the plan bounds, so both computations differ.
    mismatched = [dict(s) for s in SECTIONS]
    mismatched[2] = _section("S-3", 400.0, 500.0, 0.0, 600.0, up=30.0, down=30.0)
    _register(client)
    db.save_sections(SID, mismatched)
    raw = plan_grid_spec(sections_bounds(mismatched))
    line = plan_grid_spec(sections_bounds(configured_section_lines(mismatched)))
    assert raw is not None and line is not None
    raw_key = plan_grid_key(SHA_A, raw.x0, raw.y0, raw.cell_m, raw.nx, raw.ny)
    line_key = plan_grid_key(SHA_A, line.x0, line.y0, line.cell_m, line.nx, line.ny)
    assert raw_key != line_key

    wire = client.get(f"{BASE}/status", headers=_headers()).json()["plan_grid"]["spec"]
    assert wire["grid_key"] == line_key
    assert wire["bounds"] == list(line.bounds)


# -------------------------------------------------------------------------- pending


def test_pending_not_registered_is_404(client: TestClient) -> None:
    resp = client.get(f"{BASE}/pending", headers=_headers())
    assert resp.status_code == 404
    assert resp.json()["detail"]["code"] == "topo_local_not_registered"


def test_pending_returns_only_missing_with_server_computed_wire(client: TestClient) -> None:
    _register(client)
    db.save_sections(SID, SECTIONS)
    keys = [_wire_key(s) for s in SECTIONS]
    _store(SID, SHA_A, keys[:1])

    resp = client.get(f"{BASE}/pending", headers=_headers(), params={"kind": "section"})
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["topo_sha256"] == SHA_A
    assert data["cutter_version"] == CUTTER_VERSION
    assert [s["name"] for s in data["sections"]] == ["S-2", "S-3"]

    s2, s3 = data["sections"]
    d = azimuth_to_direction(45.0)
    assert (s2["dx"], s2["dy"]) == (float(d[0]), float(d[1]))  # bit-exact, no client sin/cos
    assert (s2["lower"], s2["upper"]) == (-30.0, 80.0)  # -length_down..length_up
    assert s2["origin"] == [150.0, 260.0]
    assert s2["section_key"] == section_key([150.0, 260.0], s2["dx"], s2["dy"], -30.0, 80.0) == keys[1]
    assert (s3["lower"], s3["upper"]) == (-50.0, 50.0)  # ±length/2
    d0 = azimuth_to_direction(0.0)
    assert (s3["dx"], s3["dy"]) == (float(d0[0]), float(d0[1]))


def test_pending_defaults_to_section_kind(client: TestClient) -> None:
    _register(client)
    db.save_sections(SID, SECTIONS[:1])
    data = client.get(f"{BASE}/pending", headers=_headers()).json()
    assert [s["name"] for s in data["sections"]] == ["S-1"]


def test_pending_dedupes_by_section_key(client: TestClient) -> None:
    dup = [SECTIONS[0], dict(SECTIONS[0], name="S-1-copia"), SECTIONS[2]]
    _register(client)
    db.save_sections(SID, dup)
    data = client.get(f"{BASE}/pending", headers=_headers()).json()
    assert [s["name"] for s in data["sections"]] == ["S-1", "S-3"]  # first name wins
    assert len({s["section_key"] for s in data["sections"]}) == len(data["sections"])


def test_pending_skips_present_station_and_ignores_other_cutter(client: TestClient) -> None:
    _register(client)
    db.save_sections(SID, SECTIONS)
    keys = [_wire_key(s) for s in SECTIONS]
    _store(SID, SHA_A, keys[:1], kind="station")  # any kind counts as present
    _store(SID, SHA_A, keys[1:2], cutter_version="other-cutter")  # stale version is absent

    data = client.get(f"{BASE}/pending", headers=_headers()).json()
    assert [s["name"] for s in data["sections"]] == ["S-2", "S-3"]


def test_pending_empty_when_everything_is_ready(client: TestClient) -> None:
    _register(client)
    db.save_sections(SID, SECTIONS)
    _store(SID, SHA_A, [_wire_key(s) for s in SECTIONS])
    assert client.get(f"{BASE}/pending", headers=_headers()).json()["sections"] == []


def test_pending_rejects_other_kinds(client: TestClient) -> None:
    _register(client)
    resp = client.get(f"{BASE}/pending", headers=_headers(), params={"kind": "station"})
    assert resp.status_code == 422


def test_pending_wire_matches_pipeline_cutter_input(client: TestClient) -> None:
    """The wire mirrors the SectionLine the pipeline builds (azimuth is not normalized)."""
    odd = _section("S-odd", 10.0, -5.0, az=370.0, length=80.0)
    _register(client)
    db.save_sections(SID, [odd])
    wire = client.get(f"{BASE}/pending", headers=_headers()).json()["sections"][0]
    assert wire == section_wire(process_router._section_from_dict(odd))
