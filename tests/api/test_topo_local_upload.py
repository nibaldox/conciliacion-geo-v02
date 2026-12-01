"""Upload tests for local profiles (TPF1) and the plan grid (TPG1) — F3.4, C3/C6/C8/C13."""
from __future__ import annotations

from types import SimpleNamespace
from typing import Iterator, List

import numpy as np
import pytest
from fastapi.testclient import TestClient

import api.database as db
import api.main as main_module
import api.routers.topo_local_upload as upload_router
from api.routers import process as process_router
from api.topo_local_contract import (
    CUTTER_VERSION,
    EngineInfo,
    PlanGrid,
    TpfBatch,
    TpfItem,
    encode_tpf1,
    encode_tpg1,
)
from core.section_cutter import section_wire

SHA_A = "a" * 64
SHA_B = "b" * 64
SID = "topo-local-upload"
BASE = "/api/v1/topo/local"
PROFILES = f"{BASE}/profiles"
PLAN_GRID = f"{BASE}/plan-grid"
ENGINE = EngineInfo(kind="wasm", version="0.1.0", fp_mode=26)


def _headers(sid: str = SID) -> dict:
    return {"X-Session-ID": sid}


def _section(name: str, x: float, y: float, az: float = 90.0, length: float = 200.0) -> dict:
    return {"name": name, "origin": [x, y], "azimuth": az, "length": length, "sector": "S1"}


SECTIONS = [
    _section("S-1", 100.0, 200.0, 90.0, 200.0),
    _section("S-2", 150.0, 260.0, 45.0, 120.0),
    _section("S-3", 400.0, 500.0, 0.0, 100.0),
]


def _key(sec: dict) -> str:
    return section_wire(process_router._section_from_dict(sec))["section_key"]


KEYS = [_key(s) for s in SECTIONS]


def _item(key: str, n: int = 4, status: str = "ok", warnings: List[str] | None = None) -> TpfItem:
    if status == "failed":
        return TpfItem(key, "failed", warnings or ["no_section_intersection"])
    d = np.linspace(0.0, 10.0, n)
    z = 100.0 + np.arange(n, dtype=float)
    return TpfItem(key, "ok", warnings or [], d, z)


def _tpf1(
    keys: List[str],
    *,
    sha: str = SHA_A,
    cutter: str = CUTTER_VERSION,
    kind: str = "section",
    n: int = 4,
    items: List[TpfItem] | None = None,
    sector: str = "S1",
) -> bytes:
    batch = TpfBatch(
        kind=kind,
        topo_sha256=sha,
        cutter_version=cutter,
        engine=ENGINE,
        items=items if items is not None else [_item(k, n) for k in keys],
        sector=sector if kind == "station" else None,
        longitudinal_step=2.0 if kind == "station" else None,
    )
    return encode_tpf1(batch)


def _station_sections(sector: str) -> List[dict]:
    """Tres secciones paralelas (5 y 7 m) de un sector: el mapa de calor las empareja."""
    return [
        {"name": f"S-{i}", "origin": [0.0, y], "azimuth": 90.0, "length": 60.0, "sector": sector}
        for i, y in enumerate((0.0, 5.0, 12.0), start=1)
    ]


def _station_keys(client: TestClient, sector: str) -> List[str]:
    """Claves de estación pendientes, tal como las pide el navegador (``GET /stations``)."""
    resp = client.get(f"{BASE}/stations", headers=_headers(), params={"sector": sector, "longitudinal_step": 2.0})
    assert resp.status_code == 200, resp.text
    return [s["section_key"] for s in resp.json()["sections"]]


def _register(client: TestClient, sid: str = SID, sha: str = SHA_A) -> None:
    body = {
        "sha256": sha,
        "filename": "topo.stl",
        "size_bytes": 1234,
        "n_vertices": 100,
        "n_faces": 200,
        "bounds": {"xmin": 0, "xmax": 10, "ymin": 0, "ymax": 20, "zmin": 1, "zmax": 5},
        "engine": {"kind": "wasm", "version": "0.1.0", "fp_mode": 26},
    }
    resp = client.put(BASE, json=body, headers=_headers(sid))
    assert resp.status_code == 200, resp.text


@pytest.fixture()
def ready(client: TestClient) -> TestClient:
    """Session with a registered local topography and three configured sections."""
    _register(client)
    db.save_sections(SID, SECTIONS)
    return client


def _put(client: TestClient, body: bytes, path: str = PROFILES, sid: str = SID):
    return client.put(
        path,
        content=body,
        headers={**_headers(sid), "Content-Type": "application/vnd.conciliacion.tpf1"},
    )


def _profile_count(sha: str = SHA_A) -> int:
    return db.count_topo_profiles(SID, sha)


# ------------------------------------------------------------------ PUT /profiles


def test_golden_batch_is_stored(ready: TestClient) -> None:
    resp = _put(ready, _tpf1(KEYS))
    assert resp.status_code == 200, resp.text
    assert resp.json() == {"stored": 3, "rejected": []}
    stored = db.get_topo_profiles(SID, SHA_A, KEYS, cutter_version=CUTTER_VERSION)
    assert set(stored) == set(KEYS)
    first = stored[KEYS[0]]
    assert first["kind"] == "section"
    assert first["section_name"] == "S-1"
    assert np.array_equal(first["distances"], np.linspace(0.0, 10.0, 4))
    assert np.array_equal(first["elevations"], 100.0 + np.arange(4.0))
    status = ready.get(f"{BASE}/status", headers=_headers()).json()
    assert status["sections_ready"] == 3 and status["missing"] == []


def test_failed_item_is_stored_with_its_warnings(ready: TestClient) -> None:
    body = _tpf1([], items=[_item(KEYS[0], status="failed", warnings=["ambiguous_profile_geometry"])])
    resp = _put(ready, body)
    assert resp.status_code == 200, resp.text
    assert resp.json() == {"stored": 1, "rejected": []}
    row = db.get_topo_profiles(SID, SHA_A, [KEYS[0]])[KEYS[0]]
    assert row["status"] == "failed"
    assert row["warnings"] == ["ambiguous_profile_geometry"]


def test_other_fingerprint_is_409_and_stores_nothing(ready: TestClient) -> None:
    resp = _put(ready, _tpf1(KEYS, sha=SHA_B))
    assert resp.status_code == 409
    assert resp.json()["detail"]["code"] == "topo_fingerprint_mismatch"
    assert _profile_count() == 0 and _profile_count(SHA_B) == 0


def test_foreign_cutter_version_is_409(ready: TestClient) -> None:
    resp = _put(ready, _tpf1(KEYS, cutter="section-nodes.v0/other"))
    assert resp.status_code == 409
    detail = resp.json()["detail"]
    assert detail["code"] == "cutter_version_mismatch"
    assert detail["expected"] == CUTTER_VERSION
    assert _profile_count() == 0


def test_unregistered_session_is_404(client: TestClient) -> None:
    db.save_sections(SID, SECTIONS)
    resp = _put(client, _tpf1(KEYS))
    assert resp.status_code == 404
    assert resp.json()["detail"]["code"] == "topo_local_not_registered"


def test_unknown_section_key_is_rejected_partially(ready: TestClient) -> None:
    alien = "f" * 32
    assert alien not in KEYS
    resp = _put(ready, _tpf1([KEYS[0], alien, KEYS[1]]))
    assert resp.status_code == 200, resp.text
    assert resp.json() == {
        "stored": 2,
        "rejected": [{"section_key": alien, "reason": "unknown_section_key"}],
    }
    assert set(db.get_topo_profiles(SID, SHA_A)) == {KEYS[0], KEYS[1]}


def test_all_unknown_keys_store_nothing(ready: TestClient) -> None:
    resp = _put(ready, _tpf1(["e" * 32, "f" * 32]))
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["stored"] == 0
    assert [r["reason"] for r in body["rejected"]] == ["unknown_section_key"] * 2
    assert _profile_count() == 0


def test_retry_is_idempotent_and_never_unknown(ready: TestClient) -> None:
    body = _tpf1(KEYS)
    first = _put(ready, body)
    again = _put(ready, body)
    assert first.json() == again.json() == {"stored": 3, "rejected": []}
    assert _profile_count() == 3
    # Pending is now empty, yet the same keys are still authorised (not "pending only").
    assert ready.get(f"{BASE}/pending", headers=_headers()).json()["sections"] == []
    again2 = _put(ready, _tpf1([KEYS[2]], n=6))
    assert again2.json() == {"stored": 1, "rejected": []}
    assert _profile_count() == 3
    assert db.get_topo_profiles(SID, SHA_A, [KEYS[2]])[KEYS[2]]["n_nodes"] == 6


def test_duplicate_configured_sections_share_one_key(client: TestClient) -> None:
    _register(client)
    db.save_sections(SID, [SECTIONS[0], {**SECTIONS[0], "name": "S-1-bis"}])
    resp = _put(client, _tpf1([KEYS[0]]))
    assert resp.json() == {"stored": 1, "rejected": []}
    assert db.get_topo_profiles(SID, SHA_A, [KEYS[0]])[KEYS[0]]["section_name"] == "S-1"


def test_session_without_sections_rejects_every_key(client: TestClient) -> None:
    _register(client)
    resp = _put(client, _tpf1(KEYS))
    assert resp.status_code == 200
    assert resp.json()["stored"] == 0
    assert len(resp.json()["rejected"]) == 3


def test_station_batch_of_the_session_is_stored(client: TestClient) -> None:
    _register(client)
    db.save_sections(SID, _station_sections("S1"))
    keys = _station_keys(client, "S1")
    assert len(keys) == 15
    resp = _put(client, _tpf1(keys, kind="station"))
    assert resp.status_code == 200, resp.text
    assert resp.json() == {"stored": 15, "rejected": []}
    rows = db.get_topo_profiles(SID, SHA_A, keys, cutter_version=CUTTER_VERSION)
    assert set(rows) == set(keys) and {r["kind"] for r in rows.values()} == {"station"}


def test_station_batch_with_empty_sector_reaches_the_server_and_is_stored(client: TestClient) -> None:
    _register(client)
    db.save_sections(SID, _station_sections(""))
    keys = _station_keys(client, "")
    assert len(keys) == 15
    resp = _put(client, _tpf1(keys, kind="station", sector=""))
    assert resp.status_code == 200, resp.text
    assert resp.json() == {"stored": 15, "rejected": []}
    rows = db.get_topo_profiles(SID, SHA_A, keys, cutter_version=CUTTER_VERSION)
    assert set(rows) == set(keys) and {r["kind"] for r in rows.values()} == {"station"}


def test_empty_sector_is_not_a_wildcard_for_station_keys(client: TestClient) -> None:
    """Sin secciones de sector "" el lote se rechaza, aunque sus claves sean de otro sector."""
    _register(client)
    db.save_sections(SID, _station_sections("S1"))
    keys = _station_keys(client, "S1")
    resp = _put(client, _tpf1(keys, kind="station", sector=""))
    assert resp.status_code == 422
    assert resp.json()["detail"]["code"] == "profile_batch_invalid"
    assert _profile_count() == 0


def test_offset_outside_block_is_422(ready: TestClient) -> None:
    body = bytearray(_tpf1(KEYS[:1]))
    cut = bytes(body[:-16])  # drop the last two f64: offset + 2n now exceeds the block
    resp = _put(ready, cut)
    assert resp.status_code == 422
    assert resp.json()["detail"]["code"] == "profile_batch_invalid"
    assert _profile_count() == 0


@pytest.mark.parametrize("body", [b"", b"TPF1", b"XXXX" + b"\x08\x00\x00\x00" + b"{}      ", b"\x00" * 64])
def test_garbage_is_422(ready: TestClient, body: bytes) -> None:
    resp = _put(ready, body)
    assert resp.status_code == 422, resp.text
    assert resp.json()["detail"]["code"] == "profile_batch_invalid"


def test_nan_node_is_422_and_nothing_is_stored(ready: TestClient) -> None:
    # encode_tpf1 validates: encode a good batch and patch one f64 of the block.
    raw = bytearray(_tpf1(KEYS[:2]))
    nan = np.float64("nan").tobytes()
    second_z = len(raw) - 8 * 3  # elevations of the second item: its 2nd value
    raw[second_z : second_z + 8] = nan
    resp = _put(ready, bytes(raw))
    assert resp.status_code == 422
    assert _profile_count() == 0


# --------------------------------------------------------------- body size limits


def _limit(monkeypatch: pytest.MonkeyPatch, mb: float) -> None:
    monkeypatch.setattr(upload_router, "DEFAULTS", SimpleNamespace(max_profile_body_mb=mb))


def test_body_over_profile_limit_is_413_and_leaves_no_rows(
    ready: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    body = _tpf1(KEYS, n=2000)
    _limit(monkeypatch, 0.01)  # ≈ 10 KB
    assert len(body) > 0.01 * 1024 * 1024
    resp = _put(ready, body)
    assert resp.status_code == 413
    assert resp.json()["detail"]["code"] == "profile_body_too_large"
    assert _profile_count() == 0


def test_chunked_body_over_limit_is_413(ready: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    body = _tpf1(KEYS, n=2000)
    _limit(monkeypatch, 0.01)

    def chunks() -> Iterator[bytes]:
        for i in range(0, len(body), 4096):
            yield body[i : i + 4096]

    resp = ready.put(PROFILES, content=chunks(), headers=_headers())  # no Content-Length
    assert resp.status_code == 413
    assert resp.json()["detail"]["code"] == "profile_body_too_large"
    assert _profile_count() == 0


def test_body_is_never_accumulated_past_the_limit(ready: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    seen: List[int] = []
    real = upload_router.parse_tpf1

    def spy(body, **kw):
        seen.append(len(body))
        return real(body, **kw)

    monkeypatch.setattr(upload_router, "parse_tpf1", spy)
    _limit(monkeypatch, 0.01)
    resp = _put(ready, b"\x00" * 200_000)
    assert resp.status_code == 413
    assert seen == []  # rejected while reading, the parser never saw the body


def test_body_over_global_upload_limit_but_under_profile_limit_is_accepted(
    ready: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    body = _tpf1(KEYS, n=500)
    monkeypatch.setattr(main_module, "_MAX_UPLOAD_BYTES", 1000)  # what max_upload_mb would be
    assert len(body) > 1000
    resp = _put(ready, body)
    assert resp.status_code == 200, resp.text
    assert resp.json()["stored"] == 3


def test_rest_of_the_api_keeps_the_global_limit(ready: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(main_module, "_MAX_UPLOAD_BYTES", 1000)
    resp = ready.post(
        "/api/v1/sections/manual",
        content=b"x" * 5000,
        headers={**_headers(), "Content-Type": "application/octet-stream"},
    )
    assert resp.status_code == 413
    assert isinstance(resp.json()["detail"], str)
    # and the register route (same prefix, no trailing slash) is not exempt either
    resp = ready.put(BASE, content=b"x" * 5000, headers={**_headers(), "Content-Type": "application/json"})
    assert resp.status_code == 413


# ------------------------------------------------------------------ PUT /plan-grid


def _spec(client: TestClient) -> dict:
    status = client.get(f"{BASE}/status", headers=_headers()).json()
    spec = status["plan_grid"]["spec"]
    assert spec is not None
    return spec


def _grid(spec: dict, *, sha: str = SHA_A, key: str | None = None, fill: float = 3100.0) -> PlanGrid:
    z = np.full((spec["ny"], spec["nx"]), fill, dtype=np.float32)
    z[0, 0] = np.nan  # a node without coverage is legal
    return PlanGrid(sha, key or spec["grid_key"], spec["x0"], spec["y0"], spec["cell_m"], spec["nx"], spec["ny"], z)


def _put_grid(client: TestClient, grid: PlanGrid, sid: str = SID):
    return client.put(
        PLAN_GRID,
        content=encode_tpg1(grid),
        headers={**_headers(sid), "Content-Type": "application/vnd.conciliacion.tpg1"},
    )


def test_plan_grid_with_server_key_is_stored(ready: TestClient) -> None:
    spec = _spec(ready)
    assert ready.get(f"{BASE}/status", headers=_headers()).json()["plan_grid"]["ready"] is False
    resp = _put_grid(ready, _grid(spec))
    assert resp.status_code == 200, resp.text
    assert resp.json() == {"stored": True}
    saved = db.get_plan_grid(SID, SHA_A)
    assert saved is not None and saved.grid_key == spec["grid_key"]
    assert saved.z.shape == (spec["ny"], spec["nx"])
    assert np.isnan(saved.z[0, 0]) and saved.z[1, 1] == np.float32(3100.0)
    assert ready.get(f"{BASE}/status", headers=_headers()).json()["plan_grid"]["ready"] is True


def test_plan_grid_is_idempotent(ready: TestClient) -> None:
    spec = _spec(ready)
    assert _put_grid(ready, _grid(spec)).status_code == 200
    assert _put_grid(ready, _grid(spec, fill=3200.0)).json() == {"stored": True}
    saved = db.get_plan_grid(SID, SHA_A)
    assert saved is not None and saved.z[1, 1] == np.float32(3200.0)


def test_plan_grid_with_foreign_key_is_409(ready: TestClient) -> None:
    spec = _spec(ready)
    resp = _put_grid(ready, _grid(spec, key="0" * 32))
    assert resp.status_code == 409
    assert resp.json()["detail"]["code"] == "plan_grid_spec_mismatch"
    assert db.get_plan_grid(SID) is None


def test_plan_grid_key_is_409_after_sections_change(ready: TestClient) -> None:
    stale = _spec(ready)
    db.save_sections(SID, SECTIONS + [_section("S-far", 5000.0, 5000.0, 10.0, 300.0)])
    resp = _put_grid(ready, _grid(stale))
    assert resp.status_code == 409
    assert resp.json()["detail"]["code"] == "plan_grid_spec_mismatch"
    assert db.get_plan_grid(SID) is None


def test_plan_grid_with_geometry_inconsistent_with_its_key_is_409(ready: TestClient) -> None:
    spec = _spec(ready)
    grid = _grid(spec)
    grid.x0 = spec["x0"] + 50.0  # right key, header geometry that does not produce it
    resp = _put_grid(ready, grid)
    assert resp.status_code == 409
    assert resp.json()["detail"]["code"] == "plan_grid_spec_mismatch"


def test_plan_grid_without_sections_is_409(client: TestClient) -> None:
    _register(client)
    grid = PlanGrid(SHA_A, "1" * 32, 0.0, 0.0, 1.0, 2, 2, np.zeros((2, 2), dtype=np.float32))
    resp = _put_grid(client, grid)
    assert resp.status_code == 409
    assert resp.json()["detail"]["code"] == "plan_grid_spec_mismatch"


def test_plan_grid_other_fingerprint_is_409(ready: TestClient) -> None:
    spec = _spec(ready)
    resp = _put_grid(ready, _grid(spec, sha=SHA_B))
    assert resp.status_code == 409
    assert resp.json()["detail"]["code"] == "topo_fingerprint_mismatch"
    assert db.get_plan_grid(SID) is None


def test_plan_grid_unregistered_is_404(client: TestClient) -> None:
    grid = PlanGrid(SHA_A, "1" * 32, 0.0, 0.0, 1.0, 2, 2, np.zeros((2, 2), dtype=np.float32))
    resp = _put_grid(client, grid)
    assert resp.status_code == 404
    assert resp.json()["detail"]["code"] == "topo_local_not_registered"


def test_plan_grid_with_inf_is_422(ready: TestClient) -> None:
    spec = _spec(ready)
    grid = _grid(spec)
    grid.z[1, 1] = np.inf
    resp = _put_grid(ready, grid)
    assert resp.status_code == 422
    assert resp.json()["detail"]["code"] == "profile_batch_invalid"


def test_plan_grid_garbage_is_422(ready: TestClient) -> None:
    resp = _put(ready, b"TPG1garbage-not-a-grid", path=PLAN_GRID)
    assert resp.status_code == 422


def test_plan_grid_over_limit_is_413(ready: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    spec = _spec(ready)
    _limit(monkeypatch, 0.001)
    resp = _put_grid(ready, _grid(spec))
    assert resp.status_code == 413
    assert resp.json()["detail"]["code"] == "profile_body_too_large"
    assert db.get_plan_grid(SID) is None
