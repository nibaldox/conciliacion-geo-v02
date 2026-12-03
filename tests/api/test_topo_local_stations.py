"""Heatmap stations of the local topography (F4.10a, contracts C3, C5 and C9).

* ``iter_heatmap_stations`` is extracted from ``_build_horizontal_deviation_payload``
  and the legacy payload must not change (snapshot hash taken BEFORE the extraction).
* ``GET /topo/local/stations``: ``SectionWire`` of the stations the browser still has
  to cut, deduplicated by ``section_key`` and without keys already stored.
* ``PUT /topo/local/profiles`` accepts ``kind='station'`` batches whose keys are
  rebuilt by the same function (no extra state on the server).
"""
from __future__ import annotations

import dataclasses
import hashlib
import json
import os
from pathlib import Path
from typing import Dict, List

import numpy as np
import pytest
import trimesh
from fastapi.testclient import TestClient

import api.database as db
from api import topo_local_service
from api.routers import meshes
from api.topo_local_contract import CUTTER_VERSION, EngineInfo, TpfBatch, TpfItem, encode_tpf1
from core import HorizontalFaceGeometry
from core.config import HORIZONTAL_DEVIATION
from core.section_cutter import section_wire
from api.routers import process as process_router

SHA_A = "a" * 64
SID = "topo-local-stations"
BASE = "/api/v1/topo/local"
STATIONS = f"{BASE}/stations"
PROFILES = f"{BASE}/profiles"
ENGINE = EngineInfo(kind="wasm", version="0.1.0", fp_mode=26)


def _headers(sid: str = SID) -> dict:
    return {"X-Session-ID": sid}


def _section(name: str, y: float, az: float = 90.0, sector: str = "A", x: float = 0.0, length: float = 60.0) -> dict:
    return {"name": name, "origin": [x, y], "azimuth": az, "length": length, "sector": sector}


# --------------------------------------------------------------------------- legacy payload
# Characterisation of ``_build_horizontal_deviation_payload``: the hash was taken on
# the code BEFORE ``iter_heatmap_stations`` was extracted. It covers every pair
# outcome (cut, zero spacing, gap too large, azimuth change) and a foreign sector.

LEGACY_SECTIONS = [
    _section("A-1", 0.0),
    _section("B-1", 3.0, sector="B"),
    _section("A-2", 4.5),
    _section("A-3", 4.5),  # zero spacing
    _section("A-4", 9.0),
    _section("A-5", 20.0),  # gap 11 m > 8 m
    _section("A-6", 23.0),
    _section("A-7", 26.0, az=180.0),  # azimuth change 90 deg
    _section("A-8", 29.0, az=180.0),
]
LEGACY_PAYLOAD_SHA256 = "fb0eb665d426fa799d7e97a7c7cfbe4127472de70fb77ab7f1100df2d44e3eb9"


def _limit(monkeypatch: pytest.MonkeyPatch, **changes) -> None:
    """``HORIZONTAL_DEVIATION`` is frozen: swap the module-level instance used by ``meshes``."""
    monkeypatch.setattr(meshes, "HORIZONTAL_DEVIATION", dataclasses.replace(HORIZONTAL_DEVIATION, **changes))


def _surface(height, xs, ys) -> trimesh.Trimesh:
    vertices = [(x, y, height(x, y)) for y in ys for x in xs]
    width = len(xs)
    faces = []
    for row in range(len(ys) - 1):
        for col in range(width - 1):
            a = row * width + col
            faces += [(a, a + 1, a + width + 1), (a, a + width + 1, a + width)]
    return trimesh.Trimesh(vertices=np.array(vertices, float), faces=np.array(faces), process=False)


def test_legacy_payload_is_unchanged_by_the_extraction(monkeypatch: pytest.MonkeyPatch) -> None:
    xs, ys = np.linspace(-30, 30, 61), np.linspace(-5, 45, 51)
    design = _surface(lambda x, y: 100 - x + 0.05 * y, xs, ys)
    topo = _surface(lambda x, y: 100 - (x - 1.5) + 0.08 * y, xs, ys)
    def by_id(mesh_id: str) -> trimesh.Trimesh:
        return {"topo": topo, "design": design}[mesh_id]

    by_id.cache_clear = lambda: None  # type: ignore[attr-defined]  # tests/api/conftest.py clears it
    monkeypatch.setattr(db, "get_trimesh_by_id", by_id)
    face = HorizontalFaceGeometry(1, 0.0, 100.0, 10.0, 90.0, 10.0)
    monkeypatch.setattr(meshes, "_extract_faces", lambda profile, section, options: {1: face})
    _limit(monkeypatch, heatmap_max_section_gap_m=8.0)

    payload = meshes._build_horizontal_deviation_payload("topo", "design", LEGACY_SECTIONS, "A", None, 2.0, 4.0, {})

    assert payload["warnings"] == [
        "section_pair_zero_spacing",
        "section_pair_gap_too_large",
        "section_pair_azimuth_change_too_large",
    ]
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"))
    assert hashlib.sha256(canonical.encode()).hexdigest() == LEGACY_PAYLOAD_SHA256


# --------------------------------------------------------------------------- iter_heatmap_stations


def test_iter_heatmap_stations_describes_every_pair(monkeypatch: pytest.MonkeyPatch) -> None:
    _limit(monkeypatch, heatmap_max_section_gap_m=8.0)
    pairs = list(meshes.iter_heatmap_stations(LEGACY_SECTIONS, "A", 2.0))

    assert [(p.left.name, p.right.name, p.status) for p in pairs] == [
        ("A-1", "A-2", "ok"),
        ("A-2", "A-3", "zero_spacing"),
        ("A-3", "A-4", "ok"),
        ("A-4", "A-5", "gap_too_large"),
        ("A-5", "A-6", "ok"),
        ("A-6", "A-7", "azimuth_change_too_large"),
        ("A-7", "A-8", "ok"),
    ]
    first = pairs[0]
    assert first.gap == pytest.approx(4.5)
    assert first.offset_m == 0.0
    # edges 0, 2, 4, 4.5 + midpoints 1, 3, 4.25 -> 7 fractions of 4.5 m
    assert len(first.fractions) == 7 and first.fractions[0] == 0.0 and first.fractions[-1] == 1.0
    assert list(first.fractions) == sorted(set(first.fractions))
    # the offset keeps adding the gaps of skipped pairs (but not of zero spacing)
    assert pairs[2].offset_m == pytest.approx(4.5)
    assert pairs[4].offset_m == pytest.approx(4.5 + 4.5 + 11.0)
    assert pairs[1].fractions == () and pairs[3].fractions == ()


def test_iter_heatmap_stations_needs_two_sections_of_the_sector() -> None:
    with pytest.raises(ValueError, match="insufficient_sections"):
        list(meshes.iter_heatmap_stations(LEGACY_SECTIONS, "Z", 2.0))


def test_iter_heatmap_stations_stops_over_the_cut_limit() -> None:
    sections = [_section("A-1", 0.0), _section("A-2", 100.0)]
    assert sum(len(p.fractions) for p in meshes.iter_heatmap_stations(sections, "A", 2.0)) > 20
    with pytest.raises(OverflowError):
        list(meshes.iter_heatmap_stations(sections, "A", 2.0, max_cuts=20))


# --------------------------------------------------------------------------- shared fixtures


SECTIONS = [_section("S-1", 0.0), _section("S-2", 5.0), _section("S-3", 12.0)]
# Pair 1 (5 m): edges 0, 2, 4, 5 + midpoints 1, 3, 4.5 -> 7 cuts; pair 2 (7 m): edges
# 0, 2, 4, 6, 7 + midpoints 1, 3, 5, 6.5 -> 9 cuts; 16 cuts, 15 unique keys (the
# fraction 1 of pair 1 IS the fraction 0 of pair 2); the 3 sections collide: 12 missing.
EXPECTED_CUTS, EXPECTED_UNIQUE, EXPECTED_MISSING = 16, 15, 12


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


def _nodes(key: str, n: int = 4) -> TpfItem:
    return TpfItem(key, "ok", [], np.linspace(0.0, 10.0, n), 100.0 + np.arange(n, dtype=float))


def _store(keys: List[str], kind: str = "section", sha: str = SHA_A, cutter: str = CUTTER_VERSION) -> None:
    db.save_topo_profiles(SID, sha, kind, [_nodes(k) for k in keys], cutter)


def _section_keys(sections: List[dict]) -> List[str]:
    return [section_wire(process_router._section_from_dict(s))["section_key"] for s in sections]


def _station_batch(
    keys: List[str],
    *,
    sector: str | None = "A",
    step: float = 2.0,
    sha: str = SHA_A,
    items: List[TpfItem] | None = None,
) -> bytes:
    return encode_tpf1(
        TpfBatch(
            kind="station",
            topo_sha256=sha,
            cutter_version=CUTTER_VERSION,
            engine=ENGINE,
            items=items if items is not None else [_nodes(k) for k in keys],
            sector=sector,
            longitudinal_step=step,
        )
    )


def _put(client: TestClient, body: bytes):
    return client.put(
        PROFILES,
        content=body,
        headers={**_headers(), "Content-Type": "application/vnd.conciliacion.tpf1"},
    )


def _get(client: TestClient, **params):
    return client.get(STATIONS, headers=_headers(), params=params)


@pytest.fixture()
def ready(client: TestClient) -> TestClient:
    _register(client)
    db.save_sections(SID, SECTIONS)
    return client


# --------------------------------------------------------------------------- GET /stations


def test_stations_are_deduplicated_and_skip_stored_section_keys(ready: TestClient) -> None:
    cuts = sum(len(p.fractions) for p in meshes.iter_heatmap_stations(SECTIONS, "A", 2.0))
    assert cuts == EXPECTED_CUTS
    _store(_section_keys(SECTIONS))  # the 3 configured sections already have a profile

    resp = _get(ready, sector="A", longitudinal_step=2.0)

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["topo_sha256"] == SHA_A and body["cutter_version"] == CUTTER_VERSION
    assert body["kind"] == "station" and body["sector"] == "A" and body["longitudinal_step"] == 2.0
    keys = [s["section_key"] for s in body["sections"]]
    assert len(keys) == len(set(keys)) == EXPECTED_MISSING
    assert not set(keys) & set(_section_keys(SECTIONS))
    assert {"section_key", "name", "origin", "dx", "dy", "lower", "upper"} <= set(body["sections"][0])
    assert body["sections"][0]["name"].startswith("S-1:S-2:")


def test_stations_without_stored_profiles_include_the_section_keys(ready: TestClient) -> None:
    body = _get(ready, sector="A").json()  # default step 2.0
    assert body["longitudinal_step"] == 2.0
    assert len(body["sections"]) == EXPECTED_UNIQUE
    assert set(_section_keys(SECTIONS)) <= {s["section_key"] for s in body["sections"]}


def test_stations_skip_keys_stored_with_any_kind_and_ignore_other_cutter(ready: TestClient) -> None:
    keys = [s["section_key"] for s in _get(ready, sector="A").json()["sections"]]
    _store(keys[:2], kind="station")
    after = [s["section_key"] for s in _get(ready, sector="A").json()["sections"]]
    assert after == keys[2:]
    _store(keys[2:4], kind="station", cutter="other-cutter")
    assert [s["section_key"] for s in _get(ready, sector="A").json()["sections"]] == keys[2:]


def test_stations_sector_is_optional_with_a_single_sector(ready: TestClient) -> None:
    assert len(_get(ready).json()["sections"]) == EXPECTED_UNIQUE


def test_stations_sector_required_with_several_sectors(ready: TestClient) -> None:
    db.save_sections(SID, SECTIONS + [_section("B-1", 0.0, sector="B", x=500.0), _section("B-2", 5.0, sector="B", x=500.0)])
    resp = _get(ready)
    assert resp.status_code == 422
    assert str(resp.json()["detail"]).startswith("sector_required")
    assert _get(ready, sector="B").status_code == 200


@pytest.mark.parametrize("sector", ["Z", "B"])
def test_stations_insufficient_sections(ready: TestClient, sector: str) -> None:
    db.save_sections(SID, SECTIONS + [_section("B-1", 0.0, sector="B", x=500.0)])
    resp = _get(ready, sector=sector)
    assert resp.status_code == 422
    assert str(resp.json()["detail"]).startswith("insufficient_sections")


def test_stations_without_sections_is_insufficient(client: TestClient) -> None:
    _register(client)
    resp = _get(client)
    assert resp.status_code == 422
    assert str(resp.json()["detail"]).startswith("insufficient_sections")


def test_stations_without_compatible_pairs_is_422(ready: TestClient) -> None:
    db.save_sections(SID, [_section("S-1", 0.0), _section("S-2", 0.0)])  # zero spacing only
    resp = _get(ready, sector="A")
    assert resp.status_code == 422
    assert str(resp.json()["detail"]).startswith("no_compatible_section_pairs")


@pytest.mark.parametrize("step", ["0.4", "20.1", "0", "-2", "abc", "nan"])
def test_stations_step_out_of_range_is_422(ready: TestClient, step: str) -> None:
    resp = ready.get(STATIONS, headers=_headers(), params={"sector": "A", "longitudinal_step": step})
    assert resp.status_code == 422


@pytest.mark.parametrize("step", [0.5, 20.0])
def test_stations_step_limits_are_inclusive(ready: TestClient, step: float) -> None:
    assert _get(ready, sector="A", longitudinal_step=step).status_code == 200


def test_stations_over_the_cut_limit_is_413(ready: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    _limit(monkeypatch, heatmap_max_cuts=EXPECTED_CUTS - 1)
    assert _get(ready, sector="A").status_code == 413
    _limit(monkeypatch, heatmap_max_cuts=EXPECTED_CUTS)
    assert _get(ready, sector="A").status_code == 200


def test_stations_need_a_registered_topography(client: TestClient) -> None:
    db.save_sections(SID, SECTIONS)
    resp = _get(client, sector="A")
    assert resp.status_code == 404
    assert resp.json()["detail"]["code"] == "topo_local_not_registered"


# --------------------------------------------------------------------------- PUT /profiles (station)


def _pending_keys(client: TestClient, **params) -> List[str]:
    return [s["section_key"] for s in _get(client, **{"sector": "A", **params}).json()["sections"]]


def test_station_batch_is_stored_with_kind_station(ready: TestClient) -> None:
    keys = _pending_keys(ready)
    resp = _put(ready, _station_batch(keys))
    assert resp.status_code == 200, resp.text
    assert resp.json() == {"stored": EXPECTED_UNIQUE, "rejected": []}
    rows = db.get_topo_profiles(SID, SHA_A, keys, cutter_version=CUTTER_VERSION)
    assert set(rows) == set(keys)
    by_key = {k: rows[k] for k in keys}
    section_keys = set(_section_keys(SECTIONS))
    assert {k for k, r in by_key.items() if r["kind"] == "station"} == set(keys)  # no section was stored yet
    assert all(by_key[k]["section_name"] for k in keys)
    assert _pending_keys(ready) == []
    assert section_keys <= set(rows)


def test_station_batch_with_a_foreign_key_is_partially_rejected_and_retry_is_idempotent(ready: TestClient) -> None:
    keys = _pending_keys(ready)
    foreign = "f" * 32
    resp = _put(ready, _station_batch([], items=[_nodes(foreign)] + [_nodes(k) for k in keys[:3]]))
    assert resp.status_code == 200, resp.text
    assert resp.json() == {"stored": 3, "rejected": [{"section_key": foreign, "reason": "unknown_section_key"}]}
    assert foreign not in db.get_topo_profiles(SID, SHA_A, [foreign], cutter_version=CUTTER_VERSION)
    # Retry of already stored keys is not rejected (validation is not against the pending set).
    retry = _put(ready, _station_batch(keys[:3]))
    assert retry.status_code == 200 and retry.json() == {"stored": 3, "rejected": []}


def test_section_key_is_not_a_station_key_of_another_step(ready: TestClient) -> None:
    """A station key of step 0.5 is unknown for a batch that declares step 2.0."""
    fine = set(_pending_keys(ready, longitudinal_step=0.5))
    coarse = set(_pending_keys(ready, longitudinal_step=2.0))
    only_fine = sorted(fine - coarse)
    assert only_fine
    resp = _put(ready, _station_batch(only_fine[:2], step=2.0))
    assert resp.json()["rejected"] == [{"section_key": k, "reason": "unknown_section_key"} for k in only_fine[:2]]
    assert resp.json()["stored"] == 0
    assert _put(ready, _station_batch(only_fine[:2], step=0.5)).json() == {"stored": 2, "rejected": []}


def test_uploading_stations_never_changes_a_section_profile_to_station(ready: TestClient) -> None:
    section_keys = _section_keys(SECTIONS)
    _store(section_keys, kind="section")
    resp = _put(ready, _station_batch(section_keys))  # the section keys ARE station keys (fractions 0/1)
    assert resp.status_code == 200 and resp.json() == {"stored": 3, "rejected": []}
    rows = db.get_topo_profiles(SID, SHA_A, section_keys, cutter_version=CUTTER_VERSION)
    assert {rows[k]["kind"] for k in section_keys} == {"section"}


def test_station_batch_only_accepts_the_keys_of_its_own_sector(ready: TestClient) -> None:
    """A configured section of another sector is NOT a station of this batch."""
    other = [_section("B-1", 0.0, sector="B", x=500.0), _section("B-2", 5.0, sector="B", x=500.0)]
    db.save_sections(SID, SECTIONS + other)
    foreign = _section_keys(other)
    resp = _put(ready, _station_batch([], items=[_nodes(foreign[0])] + [_nodes(_pending_keys(ready)[0])]))
    assert resp.json()["stored"] == 1
    assert resp.json()["rejected"] == [{"section_key": foreign[0], "reason": "unknown_section_key"}]


def test_station_batch_identity_is_still_checked(ready: TestClient) -> None:
    resp = _put(ready, _station_batch(_pending_keys(ready), sha="b" * 64))
    assert resp.status_code == 409
    assert resp.json()["detail"]["code"] == "topo_fingerprint_mismatch"


@pytest.mark.parametrize("step", [0.4, 20.5])
def test_station_batch_step_out_of_range_is_422(ready: TestClient, step: float) -> None:
    resp = _put(ready, _station_batch([_pending_keys(ready)[0]], step=step))
    assert resp.status_code == 422
    assert resp.json()["detail"]["code"] == "profile_batch_invalid"
    assert db.count_topo_profiles(SID, SHA_A) == 0


@pytest.mark.parametrize("sector", ["Z", "B"])
def test_station_batch_with_a_sector_without_pairs_is_422(ready: TestClient, sector: str) -> None:
    db.save_sections(SID, SECTIONS + [_section("B-1", 0.0, sector="B", x=500.0)])
    resp = _put(ready, _station_batch([_pending_keys(ready)[0]], sector=sector))
    assert resp.status_code == 422
    assert resp.json()["detail"]["code"] == "profile_batch_invalid"


def test_station_batch_over_the_cut_limit_is_422(ready: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    keys = _pending_keys(ready)
    _limit(monkeypatch, heatmap_max_cuts=EXPECTED_CUTS - 1)
    resp = _put(ready, _station_batch(keys[:1]))
    assert resp.status_code == 422
    assert resp.json()["detail"]["code"] == "profile_batch_invalid"
    assert db.count_topo_profiles(SID, SHA_A) == 0


def test_section_batches_are_unaffected(ready: TestClient) -> None:
    keys = _section_keys(SECTIONS)
    body = encode_tpf1(
        TpfBatch(kind="section", topo_sha256=SHA_A, cutter_version=CUTTER_VERSION, engine=ENGINE, items=[_nodes(k) for k in keys])
    )
    assert _put(ready, body).json() == {"stored": 3, "rejected": []}


# --------------------------------------------------------------------------- real data (459)

_REAL = os.environ.get("TOPO_REAL_DIR")


@pytest.fixture()
def real_sections() -> List[dict]:
    if not _REAL:
        pytest.skip("TOPO_REAL_DIR no definido")
    path = Path(_REAL) / "sections.json"
    if not path.is_file():
        pytest.skip("falta sections.json en TOPO_REAL_DIR")
    return json.loads(path.read_text())


def test_real_session_stations_are_459(client: TestClient, real_sections: List[dict]) -> None:
    _register(client)
    db.save_sections(SID, real_sections)
    wires_per_pair = [len(p.fractions) for p in meshes.iter_heatmap_stations(real_sections, "", 2.0)]
    assert sum(wires_per_pair) == 637

    # Before the 92 section profiles exist: 551 unique keys.
    assert len(_get(client).json()["sections"]) == 551
    # After storing them (the browser cuts them first): only the 459 missing remain.
    _store(_section_keys(real_sections))
    body = _get(client).json()
    keys = [s["section_key"] for s in body["sections"]]
    assert len(real_sections) == 92
    assert len(keys) == len(set(keys)) == 459
    assert not set(keys) & set(_section_keys(real_sections))
    assert all(set(s) == {"section_key", "name", "origin", "dx", "dy", "lower", "upper"} for s in body["sections"])
    # Stations reuse the section profiles: the 92 sections coincide with fractions 0/1.
    all_keys = {w["section_key"] for w in topo_local_service.heatmap_station_wires(real_sections, "", 2.0)}
    assert set(_section_keys(real_sections)) <= all_keys and len(all_keys) == 551
