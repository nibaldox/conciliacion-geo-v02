"""Public helpers of ``api.topo_local_service`` (S3c, findings W3-04 and W3-06).

The service is the single place that derives section keys, the expected plan
grid, the registered record, the section readiness and the current plan
surface of a local-topography session. ``database`` (invalidation), the
topo-local routers, ``session`` and ``export`` consume it instead of keeping
private copies.
"""
from __future__ import annotations

import ast
import asyncio
import json
import subprocess
import sys
from pathlib import Path
from typing import Any, Dict, List

import numpy as np
import pytest

import api.database as db
import api.topo_local_service as svc
from api.topo_local_contract import (
    CUTTER_VERSION,
    PlanGrid,
    TopoLocalError,
    TopoLocalRegister,
    TpfItem,
    plan_grid_key,
)
from core.report_surface import PlanSurface, plan_grid_spec, sections_bounds
from core.section_cutter import configured_section_lines, section_wire

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "tests" / "fixtures" / "topo_local"
SHA = "d" * 64


@pytest.fixture(autouse=True)
def isolated_db(tmp_path, monkeypatch):
    monkeypatch.setattr(db, "DB_PATH", tmp_path / "test.db")
    db.init_db()
    yield


@pytest.fixture(scope="module")
def sections() -> List[Dict[str, Any]]:
    return json.loads((FIXTURES / "sections_small.json").read_text())


def _register(sid: str, sha: str = SHA) -> Dict[str, Any]:
    db.register_topo_local(sid, TopoLocalRegister.model_validate({
        "sha256": sha, "filename": "t.stl", "size_bytes": 10, "n_vertices": 3, "n_faces": 1,
        "bounds": {"xmin": 0, "ymin": 0, "zmin": 0, "xmax": 1, "ymax": 1, "zmax": 1},
        "engine": {"kind": "wasm", "version": "0.1.0", "fp_mode": 26},
    }))
    return db.get_topo_local(sid)


def _grid(sections, sha: str = SHA, *, key: str | None = None) -> PlanGrid:
    spec = plan_grid_spec(sections_bounds(configured_section_lines(sections)))
    z = np.full((spec.ny, spec.nx), 3500.0, dtype=np.float32)
    return PlanGrid(
        sha, key or plan_grid_key(sha, spec.x0, spec.y0, spec.cell_m, spec.nx, spec.ny),
        spec.x0, spec.y0, spec.cell_m, spec.nx, spec.ny, z,
    )


# ------------------------------------------------------- configured_section_wires


def test_wires_keep_order_and_duplicates(sections):
    doubled = [sections[0], sections[1], sections[0]]
    wires = svc.configured_section_wires(doubled)

    assert [w["name"] for w in wires] == [sections[0]["name"], sections[1]["name"], sections[0]["name"]]
    assert wires[0]["section_key"] == wires[2]["section_key"] != wires[1]["section_key"]
    expected = [section_wire(line) for line in configured_section_lines(doubled)]
    assert wires == expected


def test_wires_skip_malformed_sections(sections):
    wires = svc.configured_section_wires([{"name": "broken"}, sections[0], None, 7])

    assert [w["name"] for w in wires] == [sections[0]["name"]]
    assert svc.configured_section_wires(None) == []
    assert svc.configured_section_wires([]) == []


# --------------------------------------------------------------- expected_plan_grid


def test_expected_plan_grid_matches_the_contract_key(sections):
    spec = plan_grid_spec(sections_bounds(configured_section_lines(sections)))

    expected = svc.expected_plan_grid(SHA, sections)

    assert expected["grid_key"] == plan_grid_key(SHA, spec.x0, spec.y0, spec.cell_m, spec.nx, spec.ny)
    assert (expected["x0"], expected["y0"], expected["cell_m"]) == (spec.x0, spec.y0, spec.cell_m)
    assert (expected["nx"], expected["ny"]) == (spec.nx, spec.ny)
    assert expected["bounds"] == list(spec.bounds) and expected["max_nodes"] == spec.max_nodes


def test_expected_plan_grid_depends_on_the_fingerprint(sections):
    assert svc.expected_plan_grid("a" * 64, sections)["grid_key"] != svc.expected_plan_grid(
        "b" * 64, sections
    )["grid_key"]


def test_expected_plan_grid_is_none_without_usable_sections():
    assert svc.expected_plan_grid(SHA, []) is None
    assert svc.expected_plan_grid(SHA, [{"name": "broken"}]) is None


def test_expected_plan_grid_never_reads_the_blob(monkeypatch, sections):
    def boom(*args, **kwargs):
        raise AssertionError("expected_plan_grid must be pure")

    monkeypatch.setattr(db, "get_plan_grid", boom)
    monkeypatch.setattr(db, "get_connection", boom)

    assert svc.expected_plan_grid(SHA, sections)["grid_key"]


# ------------------------------------------------------------- require_topo_local


def test_require_topo_local_returns_the_record():
    sid = db.create_session()
    record = _register(sid)

    assert svc.require_topo_local(sid) == record


def test_require_topo_local_raises_the_contract_error():
    sid = db.create_session()

    with pytest.raises(TopoLocalError) as caught:
        svc.require_topo_local(sid)
    assert caught.value.code == "topo_local_not_registered"


# -------------------------------------------------------------- section_readiness


def _profile(sec: Dict[str, Any], status: str = "ok") -> TpfItem:
    key = section_wire(configured_section_lines([sec])[0])["section_key"]
    if status == "ok":
        return TpfItem(key, "ok", [], np.array([0.0, 1.0]), np.array([1.0, 2.0]))
    return TpfItem(key, "failed", ["no_intersection"])


def test_readiness_counts_configured_sections_with_duplicates(sections):
    sid = db.create_session()
    record = _register(sid)
    doubled = [sections[0], sections[1], sections[0], sections[2]]
    db.save_sections(sid, doubled)
    db.save_topo_profiles(sid, SHA, "section", [_profile(sections[0]), _profile(sections[1], "failed")], CUTTER_VERSION)

    ready = svc.section_readiness(sid, record, doubled)

    assert ready.sections_total == 4
    assert ready.sections_ready == 3  # duplicates count; a failed profile is still present
    assert ready.missing == [sections[2]["name"]]
    assert [w["name"] for w in ready.wires] == [s["name"] for s in doubled]
    assert ready.present == {w["section_key"] for w in ready.wires[:3]}


def test_readiness_ignores_profiles_of_another_cutter_or_fingerprint(sections):
    sid = db.create_session()
    record = _register(sid)
    db.save_sections(sid, sections[:2])
    db.save_topo_profiles(sid, SHA, "section", [_profile(sections[0])], "old-cutter-0")

    ready = svc.section_readiness(sid, record, sections[:2])

    assert ready.sections_ready == 0 and len(ready.missing) == 2


def test_readiness_without_sections_is_empty():
    sid = db.create_session()
    record = _register(sid)

    ready = svc.section_readiness(sid, record, [])

    assert (ready.sections_total, ready.sections_ready, ready.missing) == (0, 0, [])
    assert ready.present == set()


def test_readiness_does_not_read_the_plan_grid(monkeypatch, sections):
    sid = db.create_session()
    record = _register(sid)
    db.save_sections(sid, sections[:2])

    def boom(*args, **kwargs):
        raise AssertionError("readiness must not read the plan-grid blob")

    monkeypatch.setattr(db, "get_plan_grid", boom)

    assert svc.section_readiness(sid, record, sections[:2]).sections_total == 2


# ---------------------------------------------------- load_current_plan_surface


def test_current_surface_from_a_matching_grid(sections):
    sid = db.create_session()
    _register(sid)
    db.save_sections(sid, sections)
    grid = _grid(sections)
    db.save_plan_grid(sid, grid)

    surface = svc.load_current_plan_surface(sid, SHA, sections)

    assert isinstance(surface, PlanSurface)
    assert surface.z.shape == (grid.ny, grid.nx)
    np.testing.assert_allclose(surface.z, 3500.0)


def test_current_surface_is_none_without_grid_or_when_stale(sections):
    sid = db.create_session()
    _register(sid)
    db.save_sections(sid, sections)
    assert svc.load_current_plan_surface(sid, SHA, sections) is None

    db.save_plan_grid(sid, _grid(sections, key="f" * 32))
    assert svc.load_current_plan_surface(sid, SHA, sections) is None


def test_current_surface_is_none_when_the_fingerprint_differs(sections):
    sid = db.create_session()
    _register(sid)
    db.save_sections(sid, sections)
    db.save_plan_grid(sid, _grid(sections))

    assert svc.load_current_plan_surface(sid, "e" * 64, sections) is None


def test_current_surface_is_none_without_sections(sections):
    sid = db.create_session()
    _register(sid)
    db.save_plan_grid(sid, _grid(sections))

    assert svc.load_current_plan_surface(sid, SHA, []) is None


def test_current_surface_survives_a_corrupt_grid(monkeypatch, sections):
    sid = db.create_session()
    _register(sid)
    db.save_sections(sid, sections)
    db.save_plan_grid(sid, _grid(sections))

    def corrupt(*args, **kwargs):
        raise ValueError("corrupt topo plan grid")

    monkeypatch.setattr(db, "get_plan_grid", corrupt)

    assert svc.load_current_plan_surface(sid, SHA, sections) is None


def test_current_surface_does_not_look_up_the_record_again(monkeypatch, sections):
    sid = db.create_session()
    _register(sid)
    db.save_sections(sid, sections)
    db.save_plan_grid(sid, _grid(sections))

    def boom(*args, **kwargs):
        raise AssertionError("the caller already holds the fingerprint")

    monkeypatch.setattr(db, "get_topo_local", boom)

    assert svc.load_current_plan_surface(sid, SHA, sections) is not None


# ----------------------------------------------------- consumers share the service


def _router_source(name: str) -> ast.Module:
    return ast.parse((ROOT / "api" / "routers" / f"{name}.py").read_text())


@pytest.mark.parametrize("name", ["topo_local", "topo_local_upload", "session", "export"])
def test_no_router_imports_the_topo_local_routers(name):
    """Routers share the service, never each other's private helpers.

    ``export`` still reuses the legacy helpers of ``process`` (outside S3c).
    """
    for node in ast.walk(_router_source(name)):
        if isinstance(node, ast.ImportFrom) and (node.module or "").startswith("api.routers.topo_local"):
            raise AssertionError(f"{name}.py imports from {node.module}")
        if isinstance(node, ast.ImportFrom) and name != "export":
            assert not (node.module or "").startswith("api.routers."), (name, node.module)


@pytest.mark.parametrize("name", ["topo_local_upload", "session"])
def test_upload_and_session_use_the_service(name):
    tree = _router_source(name)
    modules = {n.module for n in ast.walk(tree) if isinstance(n, ast.ImportFrom)}
    assert "api.topo_local_service" in modules


def test_export_has_no_private_plan_surface_copy():
    source = (ROOT / "api" / "routers" / "export.py").read_text()
    assert "def _local_plan_surface" not in source
    assert "load_current_plan_surface" in source


def test_the_grid_formula_lives_only_in_the_service():
    """``plan_grid_key`` is called from one place of the API (plus the contract itself)."""
    offenders = []
    for path in (ROOT / "api").rglob("*.py"):
        if path.name in {"topo_local_keys.py", "topo_local_contract.py"}:
            continue
        if "plan_grid_key(" in path.read_text() and path.name != "topo_local_upload.py":
            offenders.append(path.name)
    assert offenders == []


def _run_python(code: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        [sys.executable, "-c", code], cwd=ROOT, capture_output=True, text=True,
        env={"PYTHONPATH": str(ROOT), "PATH": "/usr/bin"}, timeout=120,
    )


def test_database_does_not_import_routers_or_break_the_import_cycle():
    """``api.database`` loads the pure keys module at import time, never the service or a router.

    The dependency runs one way (service -> database, keys -> nothing), so the
    cycle cannot form in either import order.
    """
    first = _run_python(
        "import sys, api.database; "
        "assert not [m for m in sys.modules if m.startswith('api.routers')], 'routers loaded'; "
        "assert 'api.topo_local_keys' in sys.modules, 'database does not load the keys module'; "
        "assert 'api.topo_local_service' not in sys.modules, 'database loads the service'; "
        "import api.topo_local_service"
    )
    assert first.returncode == 0, first.stderr
    second = _run_python("import api.topo_local_service, api.database")
    assert second.returncode == 0, second.stderr


def test_keys_module_depends_on_neither_database_nor_routers():
    leaked = _run_python(
        "import sys, api.topo_local_keys; "
        "bad = [m for m in sys.modules if m in ('api.database', 'api.topo_local_service') "
        "or m.startswith('api.routers')]; "
        "assert not bad, bad"
    )
    assert leaked.returncode == 0, leaked.stderr


def test_pure_keys_are_shared_by_database_and_service():
    import api.topo_local_keys as keys

    assert svc.configured_section_wires is keys.configured_section_wires
    assert svc.expected_plan_grid is keys.expected_plan_grid
    assert db.configured_section_wires is keys.configured_section_wires
    assert db.expected_plan_grid is keys.expected_plan_grid


def test_invalidation_uses_the_shared_keys(monkeypatch, sections):
    """Section edits prune with the shared derivation (single formula, bound in database)."""
    sid = db.create_session()
    _register(sid)
    db.save_sections(sid, sections)
    db.save_plan_grid(sid, _grid(sections))
    seen: List[Any] = []
    original = db.expected_plan_grid
    monkeypatch.setattr(db, "expected_plan_grid", lambda sha, raw: (seen.append(sha), original(sha, raw))[1])

    db.save_sections(sid, sections[:5])  # new bounds: the stored grid becomes stale
    db.invalidate_analysis(sid)

    assert seen == [SHA]
    assert svc.load_current_plan_surface(sid, SHA, sections[:5]) is None
    assert db.get_plan_grid(sid, SHA) is None


# -------------------------------------------------------------- _read_body (W3-06)


class _FakeRequest:
    def __init__(self, chunks: List[bytes], headers: Dict[str, str] | None = None):
        self._chunks = chunks
        self.headers = headers or {}

    async def stream(self):
        for chunk in self._chunks:
            yield chunk


def _spy_buffer(monkeypatch):
    import api.routers.topo_local_upload as upload

    peak = {"size": 0}

    class Spy(bytearray):
        def __iadd__(self, other):
            result = super().__iadd__(other)
            peak["size"] = max(peak["size"], len(self))
            return result

    monkeypatch.setattr(upload, "bytearray", Spy, raising=False)
    return upload, peak


def test_read_body_rejects_before_accumulating_the_oversized_chunk(monkeypatch):
    upload, peak = _spy_buffer(monkeypatch)
    request = _FakeRequest([b"a" * 10, b"b" * 100])

    with pytest.raises(TopoLocalError) as caught:
        asyncio.run(upload._read_body(request, 50))

    assert caught.value.code == "profile_body_too_large"
    assert peak["size"] <= 50


def test_read_body_accepts_exactly_the_limit(monkeypatch):
    upload, peak = _spy_buffer(monkeypatch)
    request = _FakeRequest([b"a" * 20, b"b" * 30])

    assert asyncio.run(upload._read_body(request, 50)) == b"a" * 20 + b"b" * 30
    assert peak["size"] == 50


def test_read_body_rejects_by_content_length_without_reading(monkeypatch):
    upload, _ = _spy_buffer(monkeypatch)
    request = _FakeRequest([b"a"], {"content-length": "999"})

    with pytest.raises(TopoLocalError):
        asyncio.run(upload._read_body(request, 50))
