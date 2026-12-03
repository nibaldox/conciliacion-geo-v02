"""End-to-end HTTP contract for the instability API.

Real ``api.main`` ASGI app served by ``TestClient`` (no uvicorn), one real SQLite
database per test, real multipart uploads and the real spawn worker. The only
worker replacement in this module is the explicit "reads never run the worker"
guard; every other job runs through ``instability_worker_child``.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

import api.database as db
from api import instability_db as idb
from api import instability_files as files_service
from api.instability_adapter import comparison_row_key
from api.main import app
from api.routers.process import _extraction_to_dict
from core.instability_crossing import cross_sections_with_instabilities
from core.instability_import import import_instability_dxf, plan_geometry
from core.profile_compliance import compare_design_vs_asbuilt
from core.profile_extract import BenchParams, ExtractionResult
from core.section_cutter import SectionLine
from tests.support import instability_dxf as synthetic

ROOT = Path(__file__).resolve().parents[2]
F12_PATH = synthetic.synthetic_f12_path()
F9_PATH = synthetic.synthetic_f9_path()
BASE = "/api/v1/instabilities"
SESSION_ID = "0f8fad5b-d9cb-469f-a165-70867728950e"
OTHER_SESSION_ID = "6ba7b810-9dad-41d1-80b4-00c04fd430c8"
EMPTY_REVISION = hashlib.sha256(b"[]").hexdigest()
TOL = {"bench_height": {"neg": 1.0, "pos": 1.0}, "face_angle": {"neg": 1.0, "pos": 1.0},
       "berm_width": {"min": 7.0}}
WRITE_SQL = re.compile(r"\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP)\b", re.IGNORECASE)
ENVELOPE_KEYS = {"code", "message", "issues"}


# ---------------------------------------------------------------------------
# Real app / isolated DB / real worker
# ---------------------------------------------------------------------------


@pytest.fixture()
def client(api_isolated_db, tmp_path, monkeypatch):
    """ASGI TestClient over the real app, with its upload spool under tmp_path."""
    spool = tmp_path / "spool"
    spool.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(spool))
    with TestClient(app) as test_client:
        yield test_client


def _headers(session: str = SESSION_ID) -> dict[str, str]:
    return {"X-Session-ID": session}


def _pair() -> list[tuple[str, tuple[str, bytes, str]]]:
    return [
        ("files", (F12_PATH.name, F12_PATH.read_bytes(), "application/dxf")),
        ("files", (F9_PATH.name, F9_PATH.read_bytes(), "application/dxf")),
    ]


def _manifest(*units: int | None) -> str:
    return json.dumps([{"units": unit, "bench_level": None} for unit in units])


def _preview(client: TestClient, uploads=None, manifest: str | None = None, headers: dict | None = None):
    return client.post(
        f"{BASE}/preview",
        files=_pair() if uploads is None else uploads,
        data={"manifest": _manifest(6, 6) if manifest is None else manifest},
        headers=_headers() if headers is None else headers,
    )


def _put(client: TestClient, uploads=None, manifest: str | None = None, headers: dict | None = None,
         revision: str | None = None):
    data = {"manifest": _manifest(6, 6) if manifest is None else manifest}
    if revision is not None:
        data["expected_revision"] = revision
    return client.put(
        f"{BASE}/files",
        files=_pair() if uploads is None else uploads,
        data=data,
        headers=_headers() if headers is None else headers,
    )


def _envelope(response, status: int, code: str) -> dict:
    assert response.status_code == status, response.text
    body = response.json()
    assert set(body) == ENVELOPE_KEYS, body
    assert body["code"] == code
    assert isinstance(body["message"], str) and body["message"]
    assert isinstance(body["issues"], list)
    return body


def _conn() -> sqlite3.Connection:
    conn = sqlite3.connect(str(db.DB_PATH))
    conn.row_factory = sqlite3.Row
    return conn


def _count(sql: str, params: tuple = ()) -> int:
    conn = _conn()
    try:
        return conn.execute(sql, params).fetchone()[0]
    finally:
        conn.close()


def _rows(sql: str, params: tuple = ()) -> list[tuple]:
    conn = _conn()
    try:
        return [tuple(row) for row in conn.execute(sql, params).fetchall()]
    finally:
        conn.close()


def _raw_files(session: str = SESSION_ID) -> dict[str, dict]:
    conn = _conn()
    try:
        rows = conn.execute(
            "SELECT id, source_file, sha256, raw_data FROM instability_files "
            "WHERE session_id = ? ORDER BY stem_key, id",
            (session,),
        ).fetchall()
        return {
            row["source_file"]: {
                "id": row["id"],
                "sha256": row["sha256"],
                "raw_data": bytes(row["raw_data"]),
            }
            for row in rows
        }
    finally:
        conn.close()


def _faces_by_file(overlay: dict) -> dict[str, int]:
    faces: dict[str, int] = {}
    for polygon in overlay["polygons"]:
        assert polygon["mesh"] is not None
        faces[polygon["file_id"]] = faces.get(polygon["file_id"], 0) + len(polygon["mesh"]["faces"])
    return faces


def _bench(number: int, crest: float, toe: float, a: float, b: float) -> BenchParams:
    return BenchParams(number, crest, a, toe, b, crest - toe, 70, 8)


def _extraction(name: str, benches: list[BenchParams]) -> dict:
    return json.loads(json.dumps(_extraction_to_dict(ExtractionResult(name, "N", list(benches)))))


def _persisted(rows: list) -> list:
    return [
        json.loads(json.dumps({key: value for key, value in row.items()
                               if key not in ("bench_design", "bench_real")}))
        for row in rows
    ]


def _real_section_and_benches() -> tuple[dict, list[BenchParams]]:
    """A real section through the third F12 polygon, with benches around its face."""
    f12 = import_instability_dxf(str(F12_PATH), source_name=F12_PATH.name)
    polygon = f12.polygons[2]
    point = plan_geometry(polygon).representative_point()
    line = SectionLine("S1", np.array([point.x, point.y]), 30, 400)
    hit = next(
        crossing
        for crossing in cross_sections_with_instabilities([line], [polygon])
        if crossing.d_start < 0 < crossing.d_end
    )
    a, b = hit.d_start / 2, hit.d_end / 2
    section = {
        "name": "S1", "origin": [float(point.x), float(point.y)], "azimuth": 30.0,
        "length": 400.0, "length_up": None, "length_down": None, "sector": "N",
    }
    return section, [_bench(1, 3110, 3095, a, b), _bench(2, 3125, 3110, a, b)]


# ---------------------------------------------------------------------------
# Preview
# ---------------------------------------------------------------------------


def test_public_app_is_asgi_only_and_preview_requires_canonical_session(client):
    health = client.get("/api/v1/health")
    assert health.status_code == 200 and health.json()["status"] == "ok"

    before = _count("SELECT COUNT(*) FROM sessions")
    for headers in ({}, {"X-Session-ID": "not-a-uuid"}, {"X-Session-ID": SESSION_ID.upper()}):
        response = _preview(client, headers=headers)
        _envelope(response, 400, "INSTABILITY_SESSION_INVALID")
    assert _count("SELECT COUNT(*) FROM sessions") == before == 0

    response = _preview(client)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["can_apply"] is True
    assert body["issues"] == []
    assert [part["file"]["source_file"] for part in body["files"]] == [F12_PATH.name, F9_PATH.name]
    assert [part["file"]["n_polygons"] for part in body["files"]] == [4, 5]
    assert sum(len(part["overlay"]) for part in body["files"]) == 9
    assert _count("SELECT COUNT(*) FROM sessions") == 0
    assert _count("SELECT COUNT(*) FROM instability_files") == 0
    assert db.session_exists(SESSION_ID) is False


def test_preview_accepts_the_real_dxf_files(client):
    f12, f9 = synthetic.source_paths("real")
    uploads = [("files", (path.name, path.read_bytes(), "application/dxf")) for path in (f12, f9)]
    response = _preview(client, uploads=uploads)
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["can_apply"] is True and body["issues"] == []
    assert [part["file"]["n_polygons"] for part in body["files"]] == [4, 5]
    assert sum(len(part["overlay"]) for part in body["files"]) == 9
    stored = _put(client, uploads=uploads)
    assert stored.status_code == 200, stored.text
    overlay = client.get(f"{BASE}/overlay", headers=_headers())
    assert overlay.status_code == 200, overlay.text
    listed = client.get(f"{BASE}/files", headers=_headers())
    by_id = {item["id"]: item["source_file"] for item in listed.json()["files"]}
    faces = _faces_by_file(overlay.json())
    assert [faces[file_id] for file_id in sorted(faces, key=lambda value: by_id[value])] == [36, 79]


def test_main_import_does_not_need_uvicorn_for_asgi_testclient():
    code = "import sys, api.main; print('uvicorn' in sys.modules)"
    result = subprocess.run(
        [sys.executable, "-c", code], cwd=ROOT, capture_output=True, text=True, timeout=60,
        env={**os.environ, "PYTHONPATH": str(ROOT)},
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip().splitlines()[-1] == "False"


# ---------------------------------------------------------------------------
# PUT / files / overlay
# ---------------------------------------------------------------------------


def test_put_persists_exact_raw_bytes_and_files_overlay_readback_the_same_revision(client):
    response = _put(client)
    assert response.status_code == 200, response.text
    uploaded = response.json()
    revision = uploaded["revision"]
    assert re.fullmatch(r"[0-9a-f]{64}", revision)
    assert [item["source_file"] for item in uploaded["files"]] == [F12_PATH.name, F9_PATH.name]

    stored = _raw_files()
    assert set(stored) == {F12_PATH.name, F9_PATH.name}
    assert stored[F12_PATH.name]["raw_data"] == F12_PATH.read_bytes()
    assert stored[F9_PATH.name]["raw_data"] == F9_PATH.read_bytes()
    assert stored[F12_PATH.name]["sha256"] == hashlib.sha256(F12_PATH.read_bytes()).hexdigest()
    assert stored[F9_PATH.name]["sha256"] == hashlib.sha256(F9_PATH.read_bytes()).hexdigest()
    assert {item["id"] for item in uploaded["files"]} == {item["id"] for item in stored.values()}

    listed = client.get(f"{BASE}/files", headers=_headers())
    assert listed.status_code == 200, listed.text
    overlay = client.get(f"{BASE}/overlay", headers=_headers())
    assert overlay.status_code == 200, overlay.text
    assert listed.json()["revision"] == overlay.json()["revision"] == revision
    assert idb.files_revision(SESSION_ID) == revision

    assert [item["n_polygons"] for item in listed.json()["files"]] == [4, 5]
    polygons = overlay.json()["polygons"]
    assert len(polygons) == 9
    faces = _faces_by_file(overlay.json())
    by_id = {item["id"]: item["source_file"] for item in listed.json()["files"]}
    assert [faces[file_id] for file_id in sorted(faces, key=lambda value: by_id[value])] == [13, 14]
    assert all(polygon["file_id"] in by_id for polygon in polygons)

    spool = Path(tempfile.gettempdir())
    assert list(spool.iterdir()) == []

    with TestClient(app) as restarted:
        listed_again = restarted.get(f"{BASE}/files", headers=_headers())
        overlay_again = restarted.get(f"{BASE}/overlay", headers=_headers())
    assert listed_again.status_code == overlay_again.status_code == 200
    assert listed_again.json()["revision"] == overlay_again.json()["revision"] == revision
    assert [item["id"] for item in listed_again.json()["files"]] == [item["id"] for item in uploaded["files"]]
    assert len(overlay_again.json()["polygons"]) == 9


def test_foreign_session_delete_is_404_and_owner_keeps_the_file(client):
    uploaded = _put(client).json()
    file_id = uploaded["files"][0]["id"]
    before = _raw_files()

    response = client.delete(f"{BASE}/files/{file_id}", headers=_headers(OTHER_SESSION_ID))
    _envelope(response, 404, "INSTABILITY_FILE_NOT_FOUND")
    assert _raw_files() == before
    assert idb.files_revision(SESSION_ID) == uploaded["revision"]
    owned = client.get(f"{BASE}/files", headers=_headers())
    assert [item["id"] for item in owned.json()["files"]] == [item["id"] for item in uploaded["files"]]


def test_failed_second_apply_preserves_revision_raw_ids_and_bytes(client):
    first = _put(client)
    assert first.status_code == 200, first.text
    revision = first.json()["revision"]
    before = _raw_files()
    listed_before = client.get(f"{BASE}/files", headers=_headers()).json()

    broken = ("files", ("roto.dxf", b"esto no es un DXF\n", "application/dxf"))
    second = _put(client, uploads=[("files", (F12_PATH.name, F12_PATH.read_bytes(), "application/dxf")), broken])
    body = _envelope(second, 422, "DXF_INVALID")
    assert all(issue["code"] != "Traceback" for issue in body["issues"])
    assert "Traceback" not in second.text and str(ROOT) not in second.text
    assert _raw_files() == before
    assert idb.files_revision(SESSION_ID) == revision
    assert client.get(f"{BASE}/files", headers=_headers()).json() == listed_before


def test_units_null_blocks_preview_and_apply_without_persisting(client):
    before_sessions = _count("SELECT COUNT(*) FROM sessions")
    preview = _preview(client, manifest=_manifest(None, 6))
    assert preview.status_code == 200, preview.text
    preview_body = preview.json()
    assert preview_body["can_apply"] is False
    assert preview_body["files"][0]["can_apply"] is False
    assert preview_body["files"][0]["overlay"] is None
    assert "INSTABILITY_UNITS_REQUIRED" in [issue["code"] for issue in preview_body["files"][0]["issues"]]
    assert _count("SELECT COUNT(*) FROM sessions") == before_sessions

    applied = _put(client, manifest=_manifest(None, 6))
    _envelope(applied, 422, "INSTABILITY_UNITS_REQUIRED")
    assert _count("SELECT COUNT(*) FROM instability_files") == 0
    assert idb.files_revision(SESSION_ID) == EMPTY_REVISION


# ---------------------------------------------------------------------------
# Real worker recompute / crossing readback
# ---------------------------------------------------------------------------


def test_crossing_without_results_then_real_worker_recompute_current_and_stale(client):
    uploaded = _put(client)
    assert uploaded.status_code == 200, uploaded.text

    cold = client.get(f"{BASE}/crossing", headers=_headers())
    assert cold.status_code == 200, cold.text
    cold_body = cold.json()
    assert cold_body["storage_state"] == "NOT_AVAILABLE"
    assert cold_body["reasons"] == ["NO_RESULTS"]
    assert cold_body["summary"] is None and cold_body["bench_flags"] is None
    assert cold_body["crossings"] is None and cold_body["fingerprint"] is None
    assert cold_body["unsampled_instability_ids"] == [] and cold_body["warnings"] == []
    assert cold_body["files_revision"] == uploaded.json()["revision"]

    section, benches = _real_section_and_benches()
    rows = compare_design_vs_asbuilt(
        ExtractionResult("S1", "N", benches), ExtractionResult("S1", "N", benches), TOL
    )
    persisted = _persisted(rows)
    db.save_sections(SESSION_ID, [section])
    db.save_results(SESSION_ID, persisted)
    db.save_extraction(SESSION_ID, "S1", "design", _extraction("S1", benches))
    db.save_extraction(SESSION_ID, "S1", "topo", _extraction("S1", benches))
    db.update_process_status(SESSION_ID, "complete", 1, 1, 1)

    results_before = _rows("SELECT id, data FROM results WHERE session_id = ? ORDER BY id", (SESSION_ID,))
    sections_before = _rows("SELECT sections, settings_version FROM sessions WHERE id = ?", (SESSION_ID,))

    recomputed = client.post(f"{BASE}/recompute", headers=_headers())
    assert recomputed.status_code == 200, recomputed.text
    current = recomputed.json()
    assert current["storage_state"] == "CURRENT"
    assert current["reasons"] == []
    assert current["files_revision"] == uploaded.json()["revision"]
    assert re.fullmatch(r"[0-9a-f]{64}", current["analysis_revision"])
    assert re.fullmatch(r"[0-9a-f]{64}", current["fingerprint"])
    assert current["summary"]["status"] == "AVAILABLE"
    assert current["summary"]["n_files"] == 2
    assert len(current["crossings"]) >= 1
    assert any(flag["affected"] for flag in current["bench_flags"])
    assert len(current["row_bindings"]) == len(persisted)
    for binding in current["row_bindings"]:
        assert binding["row_key"] == comparison_row_key(binding["identity"])
    assert current["unsampled_instability_ids"]

    snapshot = idb.load_snapshot(SESSION_ID)
    assert snapshot is not None
    assert snapshot["crossing_fingerprint"] == current["fingerprint"]
    assert snapshot["guard_fingerprint"] == current["analysis_revision"]

    readback = client.get(f"{BASE}/crossing", headers=_headers())
    assert readback.status_code == 200, readback.text
    assert readback.json() == current

    assert _rows("SELECT id, data FROM results WHERE session_id = ? ORDER BY id", (SESSION_ID,)) == results_before
    assert _rows("SELECT sections, settings_version FROM sessions WHERE id = ?", (SESSION_ID,)) == sections_before

    db.save_settings(SESSION_ID, {"process": {"step": 2}})
    stale = client.get(f"{BASE}/crossing", headers=_headers())
    assert stale.status_code == 200, stale.text
    stale_body = stale.json()
    assert stale_body["storage_state"] == "STALE"
    assert stale_body["reasons"] == ["INPUTS_CHANGED"]
    assert stale_body["summary"] is None and stale_body["bench_flags"] is None
    assert stale_body["crossings"] is None and stale_body["fingerprint"] is None
    assert stale_body["unsampled_instability_ids"] == [] and stale_body["warnings"] == []
    assert idb.load_snapshot(SESSION_ID) == snapshot
    assert _rows("SELECT id, data FROM results WHERE session_id = ? ORDER BY id", (SESSION_ID,)) == results_before


# ---------------------------------------------------------------------------
# Reads: no raw BLOB, no worker
# ---------------------------------------------------------------------------


def test_get_files_and_overlay_never_select_raw_blob_or_run_the_worker(client, monkeypatch):
    assert _put(client).status_code == 200

    statements: list[str] = []
    original = db.get_connection

    def traced():
        conn = original()
        conn.set_trace_callback(statements.append)
        return conn

    monkeypatch.setattr(db, "get_connection", traced)

    async def forbidden(*_args, **_kwargs):
        raise AssertionError("GET reads must never run an instability worker")

    monkeypatch.setattr(files_service, "run_instability_job", forbidden)

    listed = client.get(f"{BASE}/files", headers=_headers())
    overlay = client.get(f"{BASE}/overlay", headers=_headers())
    assert listed.status_code == overlay.status_code == 200

    selects = [text for text in statements if text.lstrip().upper().startswith("SELECT")]
    assert selects
    assert not any("RAW_DATA" in text.upper() for text in selects)
    assert not any(WRITE_SQL.match(text.lstrip()) for text in statements)
