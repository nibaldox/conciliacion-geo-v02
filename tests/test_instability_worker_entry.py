"""B4b: entry_api freeze_support ordering, checked with runpy and stubbed api/uvicorn modules."""

from __future__ import annotations

import logging
import multiprocessing
import runpy
import sys
import types
from pathlib import Path

import pytest

ENTRY = Path(__file__).resolve().parents[1] / "entry_api.py"


@pytest.fixture()
def entry_events(monkeypatch, tmp_path):
    events: list = []
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "xdg"))
    monkeypatch.setenv("CONCILIACION_DATA_DIR", str(tmp_path / "unused"))
    monkeypatch.setenv("DATABASE_URL", "sqlite:///unused")
    monkeypatch.setattr(multiprocessing, "freeze_support", lambda: events.append("freeze_support"))
    monkeypatch.setattr(logging, "basicConfig", lambda *args, **kwargs: events.append("logging"))
    uvicorn = types.ModuleType("uvicorn")
    setattr(uvicorn, "run", lambda app, **kwargs: events.append(("uvicorn.run", kwargs["port"])))
    api = types.ModuleType("api")
    api.__path__ = []
    api_main = types.ModuleType("api.main")
    setattr(api_main, "app", object())
    monkeypatch.setitem(sys.modules, "uvicorn", uvicorn)
    monkeypatch.setitem(sys.modules, "api", api)
    monkeypatch.setitem(sys.modules, "api.main", api_main)
    return events


def _run_entry(monkeypatch, argv: list[str], run_name: str = "__main__") -> None:
    monkeypatch.setattr(sys, "argv", ["entry_api.py", *argv])
    runpy.run_path(str(ENTRY), run_name=run_name)


def test_freeze_support_runs_before_argument_parsing_and_uvicorn(monkeypatch, entry_events):
    _run_entry(monkeypatch, ["--port", "57901"])
    assert entry_events == ["freeze_support", "logging", ("uvicorn.run", 57901)]


def test_freeze_support_runs_before_port_validation_errors(monkeypatch, entry_events):
    with pytest.raises(SystemExit) as info:
        _run_entry(monkeypatch, ["--port", "0"])
    assert info.value.code == 2
    assert entry_events == ["freeze_support"]


def test_importing_entry_without_main_block_has_no_side_effects(monkeypatch, entry_events):
    _run_entry(monkeypatch, [], run_name="entry_api_probe")
    assert entry_events == []
