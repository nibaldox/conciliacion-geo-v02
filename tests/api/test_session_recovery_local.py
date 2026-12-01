"""Session recovery with a local topography (F3.5, contract C6 ``GET /session/recovery``).

A session whose topography lives in the browser answers ``topo_mesh_id =
"local:<sha256>"`` and a ``topo_local`` block; legacy sessions answer
``topo_local: null``. Readiness must match ``GET /topo/local/status``.
"""

from __future__ import annotations

import numpy as np
from fastapi.testclient import TestClient

import api.database as db
from api.topo_local_contract import CUTTER_VERSION, TpfItem
from core.section_cutter import configured_section_lines, section_wire

SHA = "c" * 64
RECOVERY = "/api/v1/session/recovery"
STATUS = "/api/v1/topo/local/status"
BOUNDS = {"xmin": 0.0, "xmax": 10.0, "ymin": 0.0, "ymax": 20.0, "zmin": 1.0, "zmax": 5.0}


def _section(name: str, x: float, y: float, az: float = 90.0, length: float = 200.0) -> dict:
    return {
        "name": name,
        "origin": [x, y],
        "azimuth": az,
        "length": length,
        "length_up": None,
        "length_down": None,
        "sector": "S1",
    }


SECTIONS = [
    _section("S-1", 100.0, 200.0, 90.0, 200.0),
    _section("S-2", 150.0, 260.0, 45.0, 120.0),
    _section("S-3", 400.0, 500.0, 0.0, 100.0),
]


def _record(sha: str = SHA) -> dict:
    return {
        "sha256": sha,
        "filename": "topo.stl",
        "size_bytes": 1234,
        "n_vertices": 100,
        "n_faces": 200,
        "bounds": BOUNDS,
        "engine": {"kind": "wasm", "version": "0.1.0", "fp_mode": 26},
    }


def _keys(sections: list[dict]) -> list[str]:
    return [section_wire(line)["section_key"] for line in configured_section_lines(sections)]


def _store(sid: str, keys: list[str], sha: str = SHA) -> None:
    items = [
        TpfItem(k, "ok", [], np.array([0.0, 1.0, 2.0]), np.array([5.0, 6.0, 5.5]))
        for k in keys
    ]
    db.save_topo_profiles(sid, sha, "section", items, CUTTER_VERSION)


def _local_session(sections: list[dict] | None = None) -> str:
    sid = db.create_session()
    db.register_topo_local(sid, _record())
    if sections is not None:
        db.save_sections(sid, sections)
    return sid


def _save_server_mesh(sid: str, mesh_type: str) -> str:
    return db.save_mesh(
        session_id=sid,
        mesh_type=mesh_type,
        filename=f"{mesh_type}.stl",
        data=b"mesh-data",
        n_vertices=3,
        n_faces=1,
        bounds=BOUNDS,
    )


def _recover(client: TestClient, sid: str):
    return client.get(RECOVERY, headers={"x-session-id": sid})


def test_recovery_local_topo_returns_local_id_and_block(client: TestClient) -> None:
    sid = _local_session(SECTIONS)
    _store(sid, _keys(SECTIONS)[:1])

    resp = _recover(client, sid)

    assert resp.status_code == 200, resp.text
    assert resp.json() == {
        "session_id": sid,
        "design_mesh_id": None,
        "topo_mesh_id": f"local:{SHA}",
        "topo_local": {
            "sha256": SHA,
            "filename": "topo.stl",
            "n_vertices": 100,
            "n_faces": 200,
            "size_bytes": 1234,
            "bounds": BOUNDS,
            "sections_ready": 1,
            "sections_total": 3,
        },
    }


def test_recovery_local_topo_keeps_server_design_mesh(client: TestClient) -> None:
    sid = _local_session(SECTIONS)
    design_id = _save_server_mesh(sid, "design")

    body = _recover(client, sid).json()

    assert body["design_mesh_id"] == design_id
    assert body["topo_mesh_id"] == f"local:{SHA}"
    assert body["topo_local"]["sections_total"] == 3
    assert body["topo_local"]["sections_ready"] == 0


def test_recovery_local_topo_without_sections_reports_zero(client: TestClient) -> None:
    sid = _local_session()

    resp = _recover(client, sid)

    assert resp.status_code == 200, resp.text
    block = resp.json()["topo_local"]
    assert block["sections_total"] == 0
    assert block["sections_ready"] == 0
    assert block["sha256"] == SHA


def test_recovery_local_readiness_matches_status_with_duplicates(client: TestClient) -> None:
    # Duplicate sections are allowed: one stored profile satisfies both copies.
    dup = [SECTIONS[0], dict(SECTIONS[0], name="S-1-copia"), SECTIONS[2]]
    sid = _local_session(dup)
    _store(sid, [_keys(dup)[0]])

    block = _recover(client, sid).json()["topo_local"]
    status = client.get(STATUS, headers={"x-session-id": sid}).json()

    assert (block["sections_ready"], block["sections_total"]) == (2, 3)
    assert (block["sections_ready"], block["sections_total"]) == (
        status["sections_ready"],
        status["sections_total"],
    )


def test_recovery_legacy_session_has_null_topo_local(client: TestClient) -> None:
    sid = db.create_session()
    topo_id = _save_server_mesh(sid, "topo")

    resp = _recover(client, sid)

    assert resp.status_code == 200, resp.text
    assert resp.json() == {
        "session_id": sid,
        "design_mesh_id": None,
        "topo_mesh_id": topo_id,
        "topo_local": None,
    }


def test_recovery_local_registration_does_not_leak_to_other_session(client: TestClient) -> None:
    _local_session(SECTIONS)
    other = db.create_session()

    resp = _recover(client, other)

    assert resp.status_code == 200, resp.text
    assert resp.json()["topo_mesh_id"] is None
    assert resp.json()["topo_local"] is None
