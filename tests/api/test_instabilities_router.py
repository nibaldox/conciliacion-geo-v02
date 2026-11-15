"""HTTP boundary tests for the instability routes mounted at /api/v1/instabilities.

Requests go through the real ``api.main`` app and an isolated SQLite database.
Service entry points are replaced per test by recording doubles, so these tests
pin session rules, multipart limits, manifest parsing, typed error envelopes and
ownership of temporary upload files.
"""

from __future__ import annotations

import asyncio
import io
import json
import sqlite3
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest
from fastapi import UploadFile as FastAPIUploadFile
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
from starlette.datastructures import UploadFile

import api.database as db
import api.routers.instabilities as router_mod
from api.instability_db import InstabilityRevisionConflict
from api.instability_files import InstabilityFilesError
from api.instability_service import InstabilityServiceError
from api.instability_worker import InstabilityBusy, InstabilityTimeout, InstabilityWorkerError
import api.main as app_module
from api.main import app

BASE = "/api/v1/instabilities"
SESSION_ID = "0f8fad5b-d9cb-469f-a165-70867728950e"
OTHER_SESSION_ID = "6ba7b810-9dad-41d1-80b4-00c04fd430c8"
FILE_ID = "7d444840-9dc0-41d1-b245-5ffdce74fad2"
HEX_A = "a" * 64
HEX_B = "b" * 64
MIB = 1024 * 1024
BOUNDARY = "instability-test-boundary"
DXF_BYTES = b"0\nSECTION\n2\nEOF\n"
ENVELOPE_KEYS = {"code", "message", "issues"}
ISSUE_KEYS = {"index", "source_file", "code", "message"}
READ_PATHS = ("/files", "/overlay", "/crossing")
INVALID_SESSION_HEADERS = (
    None,
    "",
    "not-a-uuid",
    SESSION_ID.upper(),
    SESSION_ID.replace("-", ""),
    "{" + SESSION_ID + "}",
    f"urn:uuid:{SESSION_ID}",
)


def manifest_json(entries: int = 1, units: Any = 1, bench_level: Any = None) -> str:
    return json.dumps([{"units": units, "bench_level": bench_level}] * entries)


def upload_parts(*pairs: tuple[str, bytes]) -> list[tuple[str, tuple[str, bytes, str]]]:
    return [("files", (name, payload, "application/octet-stream")) for name, payload in pairs]


def session_headers(value: str | None) -> dict[str, str]:
    return {} if value is None else {"X-Session-ID": value}


def session_count() -> int:
    conn = db.get_connection()
    try:
        return conn.execute("SELECT COUNT(*) FROM sessions").fetchone()[0]
    finally:
        conn.close()


def assert_envelope(response, status: int, code: str) -> dict:
    assert response.status_code == status, response.text
    body = response.json()
    assert set(body) == ENVELOPE_KEYS, body
    assert body["code"] == code
    assert isinstance(body["message"], str) and body["message"]
    assert isinstance(body["issues"], list)
    return body


def empty_preview() -> dict:
    return {"files": [], "issues": [], "can_apply": False}


def empty_files() -> dict:
    return {"revision": HEX_A, "files": []}


def empty_overlay() -> dict:
    return {"revision": HEX_A, "polygons": []}


def unavailable_storage() -> dict:
    return {
        "storage_state": "NOT_AVAILABLE",
        "reasons": [],
        "files_revision": HEX_A,
        "analysis_revision": None,
        "fingerprint": None,
        "summary": None,
        "bench_flags": None,
        "crossings": None,
        "row_bindings": None,
        "unsampled_instability_ids": [],
        "warnings": [],
        "versions": {"importer": "1", "crossing": "1", "storage": "instability-storage.v1"},
    }


def current_storage() -> dict:
    payload = unavailable_storage()
    payload.update(
        storage_state="CURRENT",
        analysis_revision=HEX_B,
        fingerprint=HEX_A,
        summary={
            "status": "AVAILABLE",
            "n_files": 0,
            "n_instabilities": 0,
            "plan_area_m2_total": 0.0,
            "n_sections_crossed": 0,
            "n_benches_affected": 0,
            "n_benches_evaluated": 0,
            "n_unsampled": 0,
            "mean_bench_score_affected": None,
            "mean_bench_score_unaffected": None,
        },
        bench_flags=[],
        crossings=[],
        row_bindings=[],
    )
    return payload


def file_summary(file_id: str = FILE_ID, source: str = "Banco 1.dxf") -> dict:
    return {
        "id": file_id,
        "source_file": source,
        "sha256": HEX_B,
        "size_bytes": len(DXF_BYTES),
        "importer_version": "1",
        "import_options": {"units": 1, "bench_level": None},
        "phase": None,
        "pattern_ids": [],
        "declared_units": 1,
        "declared_bench_level": None,
        "bench_level_source": None,
        "n_polygons": 0,
        "plan_area_m2_total": 0.0,
        "warnings": [],
        "skipped": [],
        "uploaded_at": None,
    }


DEFAULT_REPLIES = {
    "preview_files": empty_preview(),
    "apply_files": empty_files(),
    "get_files": empty_files(),
    "get_overlay": empty_overlay(),
    "remove_file": empty_files(),
    "remove_all_files": empty_files(),
    "recompute_crossing": unavailable_storage(),
    "get_crossing_state": unavailable_storage(),
}


@dataclass
class Call:
    name: str
    args: tuple
    kwargs: dict


class ServiceDouble:
    """Replaces the router's service names; a reply may be a payload, an exception or a callable."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.calls: list[Call] = []
        self.replies: dict[str, Any] = dict(DEFAULT_REPLIES)
        for name in DEFAULT_REPLIES:
            monkeypatch.setattr(router_mod, name, self._make(name))

    def _make(self, name: str):
        async def double(*args, **kwargs):
            self.calls.append(Call(name, args, kwargs))
            reply = self.replies[name]
            if isinstance(reply, BaseException):
                raise reply
            if callable(reply):
                return reply(*args, **kwargs)
            return reply

        double.__name__ = name
        return double

    def calls_to(self, name: str) -> list[Call]:
        return [call for call in self.calls if call.name == name]


@pytest.fixture()
def services(monkeypatch: pytest.MonkeyPatch) -> ServiceDouble:
    return ServiceDouble(monkeypatch)


@pytest.fixture()
def temp_root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "tmp"
    root.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(root))
    return root


def preview(client: TestClient, files, manifest: str, headers: dict | None = None):
    return client.post(
        f"{BASE}/preview",
        files=files,
        data={"manifest": manifest},
        headers={"X-Session-ID": SESSION_ID} if headers is None else headers,
    )


def write_request(client: TestClient, method: str, path: str, headers: dict | None = None):
    kwargs: dict[str, Any] = {"headers": headers or {}}
    if method == "PUT":
        kwargs["files"] = upload_parts(("Banco 1.dxf", DXF_BYTES))
        kwargs["data"] = {"manifest": manifest_json()}
    return client.request(method, f"{BASE}{path}", **kwargs)


def test_instability_routes_are_mounted_under_api_v1_with_one_tag():
    routes = {
        (method, route.path): tuple(route.tags)
        for route in app.routes
        if isinstance(route, APIRoute) and route.path.startswith(BASE)
        for method in route.methods
    }
    assert set(routes) == {
        ("POST", f"{BASE}/preview"),
        ("PUT", f"{BASE}/files"),
        ("GET", f"{BASE}/files"),
        ("DELETE", f"{BASE}/files"),
        ("DELETE", f"{BASE}/files/{{file_id}}"),
        ("GET", f"{BASE}/overlay"),
        ("POST", f"{BASE}/recompute"),
        ("GET", f"{BASE}/crossing"),
    }
    assert set(routes.values()) == {("instabilities",)}


@pytest.mark.parametrize("path", READ_PATHS)
@pytest.mark.parametrize("session", INVALID_SESSION_HEADERS, ids=repr)
def test_reads_reject_missing_or_non_canonical_session_without_service_or_session_row(
    client, services, path, session
):
    before = session_count()
    response = client.get(f"{BASE}{path}", headers=session_headers(session))
    assert_envelope(response, 400, "INSTABILITY_SESSION_INVALID")
    assert services.calls == []
    assert session_count() == before


@pytest.mark.parametrize("method,path", [("PUT", "/files"), ("DELETE", "/files"),
                                         ("DELETE", f"/files/{FILE_ID}"), ("POST", "/recompute")])
@pytest.mark.parametrize("session", INVALID_SESSION_HEADERS, ids=repr)
def test_writes_reject_missing_or_non_canonical_session_without_creating_one(
    client, services, method, path, session
):
    before = session_count()
    response = write_request(client, method, path, session_headers(session))
    assert_envelope(response, 400, "INSTABILITY_SESSION_INVALID")
    assert services.calls == []
    assert session_count() == before


@pytest.mark.parametrize("path", READ_PATHS)
def test_reads_use_exact_header_session_and_never_create_it(client, services, path):
    before = session_count()
    response = client.get(f"{BASE}{path}", headers={"X-Session-ID": SESSION_ID})
    assert response.status_code == 200, response.text
    assert services.calls[0].args == (SESSION_ID,)
    assert session_count() == before
    assert not db.session_exists(SESSION_ID)


def test_each_read_forwards_the_session_of_its_own_request(client, services):
    client.get(f"{BASE}/files", headers={"X-Session-ID": SESSION_ID})
    client.get(f"{BASE}/files", headers={"X-Session-ID": OTHER_SESSION_ID})
    assert [call.args for call in services.calls_to("get_files")] == [(SESSION_ID,), (OTHER_SESSION_ID,)]


WRITE_CASES = [
    pytest.param("PUT", "/files", "apply_files", id="replace"),
    pytest.param("DELETE", "/files", "remove_all_files", id="clear"),
    pytest.param("DELETE", f"/files/{FILE_ID}", "remove_file", id="remove-one"),
    pytest.param("POST", "/recompute", "recompute_crossing", id="recompute"),
]


@pytest.mark.parametrize("method,path,service", WRITE_CASES)
def test_writes_create_the_exact_header_session_before_the_service_runs(
    client, services, method, path, service
):
    observed: dict[str, Any] = {}

    def record(*args, **kwargs):
        observed["exists"] = db.session_exists(SESSION_ID)
        observed["sid"] = args[0]
        return DEFAULT_REPLIES[service]

    services.replies[service] = record
    response = write_request(client, method, path, {"X-Session-ID": SESSION_ID})
    assert response.status_code == 200, response.text
    assert observed == {"exists": True, "sid": SESSION_ID}
    assert db.session_exists(SESSION_ID)


INVALID_PREVIEW_SESSIONS = INVALID_SESSION_HEADERS


@pytest.mark.parametrize("session", INVALID_PREVIEW_SESSIONS, ids=repr)
def test_preview_requires_a_canonical_session_header_without_creating_one(client, services, session):
    before = session_count()
    headers = session_headers(session)
    response = preview(client, upload_parts(("Banco 1.dxf", DXF_BYTES)), manifest_json(), headers)
    assert_envelope(response, 400, "INSTABILITY_SESSION_INVALID")
    assert services.calls == []
    assert session_count() == before


def test_preview_with_a_canonical_header_never_writes_sessions(client, services, temp_root):
    before = session_count()
    response = preview(client, upload_parts(("Banco 1.dxf", DXF_BYTES)), manifest_json(),
                       {"X-Session-ID": SESSION_ID})
    assert response.status_code == 200, response.text
    assert services.calls_to("preview_files")[0].args[0][0].source_name == "Banco 1.dxf"
    assert session_count() == before
    assert not db.session_exists(SESSION_ID)


REJECTED_MANIFESTS = [
    pytest.param('[{"units": 1, "bench_level": NaN}]', "INSTABILITY_MANIFEST_INVALID", id="nan"),
    pytest.param('[{"units": Infinity, "bench_level": null}]', "INSTABILITY_MANIFEST_INVALID", id="infinity"),
    pytest.param('[{"units": 1, "bench_level": -Infinity}]', "INSTABILITY_MANIFEST_INVALID", id="negative-infinity"),
    pytest.param('[{"units": 1, "bench_level": null}', "INSTABILITY_MANIFEST_INVALID", id="truncated-json"),
    pytest.param('{"units": 1, "bench_level": null}', "INSTABILITY_VALIDATION_ERROR", id="object-not-array"),
    pytest.param("[]", "INSTABILITY_VALIDATION_ERROR", id="empty-array"),
    pytest.param('[{"units": true, "bench_level": null}]', "INSTABILITY_VALIDATION_ERROR", id="boolean-units"),
    pytest.param('[{"units": 1.0, "bench_level": null}]', "INSTABILITY_VALIDATION_ERROR", id="float-units"),
    pytest.param('[{"units": 0, "bench_level": null}]', "INSTABILITY_VALIDATION_ERROR", id="units-below-range"),
    pytest.param('[{"units": 25, "bench_level": null}]', "INSTABILITY_VALIDATION_ERROR", id="units-above-range"),
    pytest.param('[{"units": 1, "bench_level": true}]', "INSTABILITY_VALIDATION_ERROR", id="boolean-bench-level"),
    pytest.param('[{"units": 1}]', "INSTABILITY_VALIDATION_ERROR", id="missing-bench-level"),
    pytest.param('[{"units": 1, "bench_level": null, "id": "x"}]', "INSTABILITY_VALIDATION_ERROR", id="extra-key"),
]


@pytest.mark.parametrize("raw,code", REJECTED_MANIFESTS)
def test_preview_rejects_malformed_manifests_before_handling_uploads(client, services, temp_root, raw, code):
    response = preview(client, upload_parts(("Banco 1.dxf", DXF_BYTES)), raw)
    assert_envelope(response, 422, code)
    assert services.calls == []
    assert list(temp_root.iterdir()) == []


def test_validation_issues_are_sanitized_and_never_echo_submitted_values(client, services):
    raw = '[{"units": 1, "bench_level": null, "source_name": "LEAK-MARKER"}]'
    response = preview(client, upload_parts(("Banco 1.dxf", DXF_BYTES)), raw)
    body = assert_envelope(response, 422, "INSTABILITY_VALIDATION_ERROR")
    assert "LEAK-MARKER" not in response.text
    assert body["issues"]
    assert all(set(issue) == ISSUE_KEYS for issue in body["issues"])


def test_manifest_is_required(client, services):
    response = client.post(f"{BASE}/preview", files=upload_parts(("Banco 1.dxf", DXF_BYTES)),
                           headers={"X-Session-ID": SESSION_ID})
    assert_envelope(response, 422, "INSTABILITY_VALIDATION_ERROR")
    assert services.calls == []


def test_files_are_required(client, services):
    response = client.post(f"{BASE}/preview", data={"manifest": manifest_json()},
                           headers={"X-Session-ID": SESSION_ID})
    assert_envelope(response, 422, "INSTABILITY_VALIDATION_ERROR")
    assert services.calls == []


def test_manifest_must_have_one_entry_per_uploaded_file(client, services):
    response = preview(client, upload_parts(("A.dxf", DXF_BYTES), ("B.dxf", DXF_BYTES)), manifest_json(entries=1))
    assert_envelope(response, 422, "INSTABILITY_VALIDATION_ERROR")
    assert services.calls == []


def test_more_than_sixteen_files_are_rejected(client, services):
    files = upload_parts(*[(f"Banco {i}.dxf", DXF_BYTES) for i in range(17)])
    response = preview(client, files, manifest_json(entries=17))
    assert_envelope(response, 422, "INSTABILITY_VALIDATION_ERROR")
    assert services.calls == []


def test_sixteen_files_with_matching_manifest_are_forwarded(client, services, temp_root):
    files = upload_parts(*[(f"Banco {i}.dxf", DXF_BYTES) for i in range(16)])
    response = preview(client, files, manifest_json(entries=16))
    assert response.status_code == 200, response.text
    assert len(services.calls_to("preview_files")[0].args[0]) == 16


def test_units_boundaries_of_the_manifest_are_accepted(client, services, temp_root):
    response = preview(client, upload_parts(("Banco 1.dxf", DXF_BYTES)), manifest_json(units=24, bench_level=0.5))
    assert response.status_code == 200, response.text
    entries = services.calls_to("preview_files")[0].args[1]
    assert [(entry.units, entry.bench_level) for entry in entries] == [(24, 0.5)]


def test_preview_hands_the_service_spooled_bytes_and_basename_only(client, services, temp_root):
    seen: list[tuple] = []

    def capture(items, manifest):
        seen.append((
            [(item.source_name, Path(item.path).read_bytes()) for item in items],
            [item.path for item in items],
        ))
        return empty_preview()

    services.replies["preview_files"] = capture
    response = preview(
        client,
        upload_parts(("..\\..\\evil/Banco 1.dxf", b"ALPHA"), ("Banco 2.dxf", b"BETA")),
        manifest_json(entries=2),
    )
    assert response.status_code == 200, response.text
    contents, paths = seen[0]
    assert contents == [("Banco 1.dxf", b"ALPHA"), ("Banco 2.dxf", b"BETA")]
    assert all(Path(path).is_relative_to(temp_root) for path in paths)
    assert not any(Path(path).exists() for path in paths)
    assert list(temp_root.iterdir()) == []


def test_client_supplied_identity_fields_never_reach_the_service(client, services, temp_root):
    response = client.post(
        f"{BASE}/preview",
        files=upload_parts(("Banco 1.dxf", DXF_BYTES)),
        data={
            "manifest": manifest_json(),
            "id": FILE_ID,
            "sha256": HEX_A,
            "source_name": "evil.dxf",
            "size_bytes": "1",
            "file_id": FILE_ID,
        },
        headers={"X-Session-ID": SESSION_ID},
    )
    assert response.status_code == 200, response.text
    items = services.calls_to("preview_files")[0].args[0]
    assert [item.source_name for item in items] == ["Banco 1.dxf"]
    assert FILE_ID not in response.text and HEX_A not in response.text


def test_preview_response_carries_no_temp_path(client, services, temp_root):
    services.replies["preview_files"] = {
        "files": [{"index": 0, "file": file_summary(), "overlay": None, "issues": [], "can_apply": False}],
        "issues": [],
        "can_apply": False,
    }
    response = preview(client, upload_parts(("Banco 1.dxf", DXF_BYTES)), manifest_json())
    assert response.status_code == 200, response.text
    assert str(temp_root) not in response.text
    assert "instability-upload" not in response.text
    assert response.json()["files"][0]["file"]["source_file"] == "Banco 1.dxf"


def test_file_at_per_file_limit_is_accepted_and_one_byte_over_is_rejected(client, services, temp_root, monkeypatch):
    monkeypatch.setattr(router_mod, "FILE_LIMIT_BYTES", 1024)
    accepted = preview(client, upload_parts(("Banco.dxf", b"x" * 1024)), manifest_json())
    assert accepted.status_code == 200, accepted.text
    rejected = preview(client, upload_parts(("Banco.dxf", b"x" * 1025)), manifest_json())
    assert_envelope(rejected, 413, "INSTABILITY_FILE_TOO_LARGE")
    assert len(services.calls_to("preview_files")) == 1
    assert list(temp_root.iterdir()) == []


def test_batch_over_total_limit_returns_structured_413_and_cleans_temp(client, services, temp_root, monkeypatch):
    monkeypatch.setattr(router_mod, "BATCH_LIMIT_BYTES", 3000)
    response = preview(client, upload_parts(("A.dxf", b"a" * 2000), ("B.dxf", b"b" * 2000)), manifest_json(entries=2))
    assert_envelope(response, 413, "INSTABILITY_BATCH_TOO_LARGE")
    assert services.calls == []
    assert list(temp_root.iterdir()) == []


def test_chunked_body_without_content_length_is_rejected_with_the_envelope(client, services, temp_root, monkeypatch):
    monkeypatch.setattr(router_mod, "BATCH_LIMIT_BYTES", MIB)

    def body():
        yield (
            f"--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"manifest\"\r\n\r\n"
            f"{manifest_json()}\r\n"
            f"--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"files\"; filename=\"big.dxf\"\r\n"
            "Content-Type: application/octet-stream\r\n\r\n"
        ).encode()
        for _ in range(8):
            yield b"x" * MIB
        yield f"\r\n--{BOUNDARY}--\r\n".encode()

    response = client.post(
        f"{BASE}/preview",
        content=body(),
        headers={"Content-Type": f"multipart/form-data; boundary={BOUNDARY}",
                 "X-Session-ID": SESSION_ID},
    )
    assert_envelope(response, 413, "INSTABILITY_BATCH_TOO_LARGE")
    assert services.calls == []
    assert list(temp_root.iterdir()) == []


def test_bounded_receive_stops_pulling_the_body_once_the_budget_is_spent():
    pulled: list[int] = []

    async def source() -> dict:
        pulled.append(1)
        return {"type": "http.request", "body": b"x" * MIB, "more_body": True}

    bounded = router_mod._BoundedReceive(source, 2 * MIB)

    async def drain() -> None:
        for _ in range(100):
            await bounded()

    with pytest.raises(router_mod._BodyLimitExceeded):
        asyncio.run(drain())
    assert bounded.exceeded
    assert len(pulled) == 3


def test_uploads_are_read_in_one_mebibyte_chunks(client, services, temp_root, monkeypatch):
    sizes: list[int] = []
    original_read = UploadFile.read

    async def spy(self, size=-1):
        sizes.append(size)
        return await original_read(self, size)

    monkeypatch.setattr(UploadFile, "read", spy)
    response = preview(client, upload_parts(("Banco.dxf", b"z" * (MIB * 5 // 2))), manifest_json())
    assert response.status_code == 200, response.text
    assert sizes and set(sizes) == {MIB}


def test_unexpected_service_failure_propagates_and_removes_temp_files(client, services, temp_root):
    services.replies["preview_files"] = RuntimeError("disk gone")
    with pytest.raises(RuntimeError, match="disk gone"):
        preview(client, upload_parts(("Banco 1.dxf", DXF_BYTES)), manifest_json())
    assert list(temp_root.iterdir()) == []


def test_cancelling_the_consumer_removes_the_spooled_directory(temp_root):
    upload = FastAPIUploadFile(file=io.BytesIO(b"abc"), filename="Banco 1.dxf")

    async def consume(entered: asyncio.Event) -> None:
        async with router_mod._spooled_items([upload]) as items:
            assert Path(items[0].path).exists()
            entered.set()
            await asyncio.Event().wait()

    async def scenario() -> None:
        entered = asyncio.Event()
        task = asyncio.create_task(consume(entered))
        await entered.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(scenario())
    assert list(temp_root.iterdir()) == []


def test_unmapped_value_errors_are_not_converted_into_envelopes(client, services):
    services.replies["get_files"] = ValueError("unexpected")
    with pytest.raises(ValueError, match="unexpected"):
        client.get(f"{BASE}/files", headers={"X-Session-ID": SESSION_ID})


def test_database_errors_do_not_leak_paths_to_clients(client, services):
    services.replies["get_files"] = sqlite3.OperationalError("disk I/O error at /var/secret/conciliacion.db")
    plain = TestClient(app, raise_server_exceptions=False)
    response = plain.get(f"{BASE}/files", headers={"X-Session-ID": SESSION_ID})
    assert response.status_code == 500
    assert "/var/secret" not in response.text


def test_files_error_keeps_service_code_status_message_and_issues(client, services):
    issue = {"index": 0, "source_file": "Banco 1.dxf", "code": "UNITS_UNKNOWN", "message": "unidades desconocidas"}
    services.replies["apply_files"] = InstabilityFilesError(
        "INSTABILITY_UNITS_REQUIRED", 422, "Unidades requeridas", [issue]
    )
    response = write_request(client, "PUT", "/files", {"X-Session-ID": SESSION_ID})
    assert response.status_code == 422, response.text
    assert response.json() == {"code": "INSTABILITY_UNITS_REQUIRED", "message": "Unidades requeridas", "issues": [issue]}


@pytest.mark.parametrize(
    "error,status,code,retry_after",
    [
        pytest.param(InstabilityRevisionConflict("expected r1, found r2"), 409, "INPUTS_CHANGED", None,
                     id="revision-conflict"),
        pytest.param(InstabilityServiceError("PROCESS_BUSY", 409, "análisis en curso"), 409, "PROCESS_BUSY", None,
                     id="process-busy"),
        pytest.param(InstabilityBusy(), 503, "INSTABILITY_BUSY", "5", id="busy"),
        pytest.param(InstabilityTimeout(), 408, "INSTABILITY_TIMEOUT", None, id="timeout"),
        pytest.param(InstabilityWorkerError("INSTABILITY_WORKER_REJECTED", "/tmp/private/job.json"), 500,
                     "INSTABILITY_WORKER_REJECTED", None, id="unexpected-worker-error"),
    ],
)
def test_typed_worker_and_revision_errors_map_to_their_statuses(client, services, error, status, code, retry_after):
    services.replies["recompute_crossing"] = error
    response = write_request(client, "POST", "/recompute", {"X-Session-ID": SESSION_ID})
    assert_envelope(response, status, code)
    assert response.headers.get("Retry-After") == retry_after
    assert "/tmp/private" not in response.text


@pytest.mark.parametrize(
    "method,path,service",
    [
        pytest.param("POST", "/preview", "preview_files", id="preview"),
        pytest.param("PUT", "/files", "apply_files", id="replace"),
        pytest.param("POST", "/recompute", "recompute_crossing", id="recompute"),
    ],
)
def test_worker_budget_busy_is_503_with_retry_after_on_every_endpoint(
    client, services, temp_root, method, path, service
):
    services.replies[service] = InstabilityBusy()
    if method == "PUT":
        response = write_request(client, method, path, {"X-Session-ID": SESSION_ID})
    elif method == "POST" and path == "/preview":
        response = preview(client, upload_parts(("Banco 1.dxf", DXF_BYTES)), manifest_json())
    else:
        response = client.post(f"{BASE}{path}", headers={"X-Session-ID": SESSION_ID})
    assert_envelope(response, 503, "INSTABILITY_BUSY")
    assert response.headers.get("Retry-After") == "5"


def test_service_busy_envelope_also_carries_retry_after(client, services):
    services.replies["recompute_crossing"] = InstabilityServiceError(
        "INSTABILITY_BUSY", 503, "el cálculo está ocupado"
    )
    response = client.post(f"{BASE}/recompute", headers={"X-Session-ID": SESSION_ID})
    assert_envelope(response, 503, "INSTABILITY_BUSY")
    assert response.headers.get("Retry-After") == "5"


def test_service_error_on_crossing_read_is_rendered_as_envelope(client, services):
    services.replies["get_crossing_state"] = InstabilityServiceError(
        "INSTABILITY_SNAPSHOT_INVALID", 422, "snapshot inválido"
    )
    response = client.get(f"{BASE}/crossing", headers={"X-Session-ID": SESSION_ID})
    assert response.json() == {"code": "INSTABILITY_SNAPSHOT_INVALID", "message": "snapshot inválido", "issues": []}
    assert response.status_code == 422


@pytest.mark.parametrize("value", ["A" * 64, "a" * 63, "g" * 64, "a" * 65, " " + HEX_A])
def test_put_expected_revision_must_be_lowercase_hex64_when_present(client, services, temp_root, value):
    response = client.put(
        f"{BASE}/files",
        files=upload_parts(("Banco 1.dxf", DXF_BYTES)),
        data={"manifest": manifest_json(), "expected_revision": value},
        headers={"X-Session-ID": SESSION_ID},
    )
    assert_envelope(response, 422, "INSTABILITY_VALIDATION_ERROR")
    assert services.calls == []


def test_put_empty_expected_revision_form_field_is_treated_as_absent(client, services, temp_root):
    response = client.put(
        f"{BASE}/files",
        files=upload_parts(("Banco 1.dxf", DXF_BYTES)),
        data={"manifest": manifest_json(), "expected_revision": ""},
        headers={"X-Session-ID": SESSION_ID},
    )
    assert response.status_code == 200, response.text
    assert services.calls_to("apply_files")[0].kwargs == {"expected_revision": None}


def test_put_forwards_expected_revision_exactly_and_defaults_to_none(client, services, temp_root):
    client.put(
        f"{BASE}/files",
        files=upload_parts(("Banco 1.dxf", DXF_BYTES)),
        data={"manifest": manifest_json(), "expected_revision": HEX_A},
        headers={"X-Session-ID": SESSION_ID},
    )
    client.put(
        f"{BASE}/files",
        files=upload_parts(("Banco 1.dxf", DXF_BYTES)),
        data={"manifest": manifest_json()},
        headers={"X-Session-ID": SESSION_ID},
    )
    first, second = services.calls_to("apply_files")
    assert first.args[0] == SESSION_ID and first.kwargs == {"expected_revision": HEX_A}
    assert second.kwargs == {"expected_revision": None}
    assert [(entry.units, entry.bench_level) for entry in first.args[2]] == [(1, None)]
    assert first.args[1][0].source_name == "Banco 1.dxf"


def test_put_does_not_accept_if_match_as_revision_source(client, services, temp_root):
    client.put(
        f"{BASE}/files",
        files=upload_parts(("Banco 1.dxf", DXF_BYTES)),
        data={"manifest": manifest_json()},
        headers={"X-Session-ID": SESSION_ID, "If-Match": HEX_A},
    )
    assert services.calls_to("apply_files")[0].kwargs == {"expected_revision": None}


@pytest.mark.parametrize("value", ["A" * 64, "a" * 63, "g" * 64, ""])
def test_delete_if_match_must_be_lowercase_hex64_when_present(client, services, value):
    response = client.delete(f"{BASE}/files", headers={"X-Session-ID": SESSION_ID, "If-Match": value})
    assert_envelope(response, 422, "INSTABILITY_VALIDATION_ERROR")
    assert services.calls == []


def test_delete_all_forwards_if_match_as_expected_revision(client, services):
    response = client.delete(f"{BASE}/files", headers={"X-Session-ID": SESSION_ID, "If-Match": HEX_A})
    assert response.status_code == 200, response.text
    call = services.calls_to("remove_all_files")[0]
    assert call.args == (SESSION_ID,) and call.kwargs == {"expected_revision": HEX_A}


def test_delete_one_forwards_session_id_file_and_if_match(client, services):
    response = client.delete(f"{BASE}/files/{FILE_ID}", headers={"X-Session-ID": SESSION_ID, "If-Match": HEX_A})
    assert response.status_code == 200, response.text
    call = services.calls_to("remove_file")[0]
    assert call.args == (SESSION_ID, FILE_ID) and call.kwargs == {"expected_revision": HEX_A}


@pytest.mark.parametrize(
    "file_id",
    ["not-a-uuid", FILE_ID.upper(), FILE_ID.replace("-", ""), FILE_ID + "0"],
)
def test_non_canonical_file_path_is_404_without_service_or_session_row(client, services, file_id):
    before = session_count()
    response = client.delete(f"{BASE}/files/{file_id}", headers={"X-Session-ID": SESSION_ID})
    assert_envelope(response, 404, "INSTABILITY_FILE_NOT_FOUND")
    assert services.calls == []
    assert session_count() == before


def test_foreign_or_unknown_canonical_file_gets_the_same_404_shape_as_invalid_path(client, services):
    services.replies["remove_file"] = InstabilityFilesError("INSTABILITY_FILE_NOT_FOUND", 404, "no encontrado", [])
    unknown = client.delete(f"{BASE}/files/{FILE_ID}", headers={"X-Session-ID": SESSION_ID})
    invalid = client.delete(f"{BASE}/files/not-a-uuid", headers={"X-Session-ID": SESSION_ID})
    assert_envelope(unknown, 404, "INSTABILITY_FILE_NOT_FOUND")
    assert set(unknown.json()) == set(invalid.json()) == ENVELOPE_KEYS
    assert unknown.json()["code"] == invalid.json()["code"]


def test_overlay_returns_the_strict_overlay_payload(client, services):
    response = client.get(f"{BASE}/overlay", headers={"X-Session-ID": SESSION_ID})
    assert response.status_code == 200, response.text
    assert response.json() == empty_overlay()


def test_crossing_and_recompute_return_the_storage_schema(client, services):
    services.replies["recompute_crossing"] = current_storage()
    recomputed = write_request(client, "POST", "/recompute", {"X-Session-ID": SESSION_ID})
    assert recomputed.status_code == 200, recomputed.text
    assert recomputed.json()["storage_state"] == "CURRENT"
    crossing = client.get(f"{BASE}/crossing", headers={"X-Session-ID": SESSION_ID})
    assert crossing.status_code == 200, crossing.text
    assert crossing.json() == unavailable_storage()


def test_stale_storage_with_flags_never_reaches_the_client(services, client, monkeypatch):
    stale = unavailable_storage()
    stale.update(storage_state="STALE", fingerprint=HEX_A, bench_flags=[])
    services.replies["get_crossing_state"] = stale
    plain = TestClient(app, raise_server_exceptions=False)
    response = plain.get(f"{BASE}/crossing", headers={"X-Session-ID": SESSION_ID})
    assert response.status_code == 500
    assert "bench_flags" not in response.text
    assert HEX_A not in response.text


WORKER_SIZE_CODES = ("INSTABILITY_PAYLOAD_TOO_LARGE", "INSTABILITY_RESULT_TOO_LARGE")
SQLITE_BUSY_LOCKED_CODES = (5, 6, 261, 262, 517)  # SQLITE_BUSY / SQLITE_LOCKED and their extended codes
SQLITE_OTHER_CODES = (None, 1, 10, 266)  # SQLITE_ERROR, SQLITE_IOERR and extended IOERR_READ


def sqlite_error(code: int | None, message: str = "database is locked") -> sqlite3.OperationalError:
    exc = sqlite3.OperationalError(message)
    if code is not None:
        exc.sqlite_errorcode = code
    return exc


def allowed_origin() -> str:
    return app_module._allow_origins[0]


def header_tokens(value: str | None) -> set[str]:
    return {token.strip().lower() for token in (value or "").split(",") if token.strip()}


@pytest.mark.parametrize("code", WORKER_SIZE_CODES)
def test_preview_worker_size_error_is_413_envelope_with_generic_message(client, services, temp_root, code):
    services.replies["preview_files"] = InstabilityWorkerError(code, "/tmp/private/job.json")
    response = preview(client, upload_parts(("Banco 1.dxf", DXF_BYTES)), manifest_json())
    body = assert_envelope(response, 413, code)
    assert body["message"] == router_mod.MESSAGE_WORKER_SIZE
    assert "/tmp/private" not in response.text
    assert list(temp_root.iterdir()) == []


@pytest.mark.parametrize("code", WORKER_SIZE_CODES)
def test_replace_worker_size_error_is_413_envelope_and_returns_no_stored_state(client, services, temp_root, code):
    services.replies["apply_files"] = InstabilityWorkerError(code, "/tmp/private/job.json")
    response = write_request(client, "PUT", "/files", {"X-Session-ID": SESSION_ID})
    body = assert_envelope(response, 413, code)
    assert body["message"] == router_mod.MESSAGE_WORKER_SIZE
    assert set(response.json()) == ENVELOPE_KEYS
    assert "/tmp/private" not in response.text
    assert list(temp_root.iterdir()) == []


@pytest.mark.parametrize("code", SQLITE_BUSY_LOCKED_CODES)
def test_sqlite_busy_or_locked_during_session_setup_is_503_busy_before_any_service(
    client, services, temp_root, monkeypatch, code
):
    def busy(session_id):
        raise sqlite_error(code, "database is locked: /var/secret/conciliacion.db")

    monkeypatch.setattr(db, "get_or_create_session", busy)
    response = write_request(client, "PUT", "/files", {"X-Session-ID": SESSION_ID})
    assert_envelope(response, 503, "INSTABILITY_BUSY")
    assert response.headers.get("Retry-After") == "5"
    assert "/var/secret" not in response.text
    assert services.calls == []
    assert list(temp_root.iterdir()) == []


def test_sqlite_busy_from_a_read_service_is_503_busy_with_safe_envelope(client, services):
    services.replies["get_files"] = sqlite_error(5, "database is locked: /var/secret/conciliacion.db")
    response = client.get(f"{BASE}/files", headers={"X-Session-ID": SESSION_ID})
    assert_envelope(response, 503, "INSTABILITY_BUSY")
    assert response.headers.get("Retry-After") == "5"
    assert "/var/secret" not in response.text


@pytest.mark.parametrize("code", SQLITE_OTHER_CODES, ids=repr)
def test_other_sqlite_operational_errors_are_not_masked_as_busy(client, services, code):
    services.replies["get_files"] = sqlite_error(code, "disk I/O error at /var/secret/conciliacion.db")
    plain = TestClient(app, raise_server_exceptions=False)
    response = plain.get(f"{BASE}/files", headers={"X-Session-ID": SESSION_ID})
    assert response.status_code == 500
    assert response.headers.get("Retry-After") is None
    assert "/var/secret" not in response.text


def test_preflight_allows_if_match_and_session_header_for_listed_origin(client):
    origin = allowed_origin()
    response = client.options(
        f"{BASE}/files",
        headers={
            "Origin": origin,
            "Access-Control-Request-Method": "PUT",
            "Access-Control-Request-Headers": "if-match,x-session-id",
        },
    )
    assert response.status_code == 200, response.text
    assert {"if-match", "x-session-id"} <= header_tokens(response.headers.get("access-control-allow-headers"))
    assert response.headers.get("access-control-allow-origin") == origin
    assert response.headers.get("access-control-allow-credentials") == "true"


def test_preflight_from_unlisted_origin_gets_no_allow_origin(client):
    response = client.options(
        f"{BASE}/files",
        headers={
            "Origin": "https://evil.example",
            "Access-Control-Request-Method": "PUT",
            "Access-Control-Request-Headers": "if-match",
        },
    )
    assert "access-control-allow-origin" not in response.headers


def test_sqlite_busy_503_exposes_retry_after_to_listed_origin(client, services):
    services.replies["get_files"] = sqlite_error(5, "database is locked")
    origin = allowed_origin()
    response = client.get(f"{BASE}/files", headers={"X-Session-ID": SESSION_ID, "Origin": origin})
    assert_envelope(response, 503, "INSTABILITY_BUSY")
    assert response.headers.get("access-control-allow-origin") == origin
    assert "retry-after" in header_tokens(response.headers.get("access-control-expose-headers"))
    assert response.headers.get("Retry-After") == "5"
