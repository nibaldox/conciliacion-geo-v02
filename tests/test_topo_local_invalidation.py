"""F3.1b: ``invalidate_analysis`` poda perfiles y grilla locales al cambiar secciones (C5)."""

from __future__ import annotations

import copy

import numpy as np
import pytest

import api.database as db
from api.topo_local_contract import CUTTER_VERSION, PlanGrid, TpfItem, plan_grid_key
from core.report_surface import plan_grid_spec, sections_bounds
from core.section_cutter import SectionLine, configured_section_lines, section_wire

SHA = "a" * 64
SID = "s1"


@pytest.fixture()
def conn(api_isolated_db):
    c = db.get_connection()
    yield c
    c.close()


def _sections(n: int = 5) -> list[dict]:
    return [
        {
            "name": f"S-{i:02d}",
            "origin": [1000.0 + 25.0 * i, 2000.0 + 10.0 * i],
            "azimuth": 10.0 + 7.0 * i,
            "length": 120.0,
            "length_up": 70.0,
            "length_down": 50.0,
            "sector": "A",
        }
        for i in range(n)
    ]


def _key(sec: dict) -> str:
    line = SectionLine(
        name=sec["name"], origin=np.array(sec["origin"]), azimuth=float(sec["azimuth"]),
        length=float(sec.get("length", 200)), sector=sec.get("sector", ""),
        length_up=sec.get("length_up"), length_down=sec.get("length_down"),
    )
    return section_wire(line)["section_key"]


def _spec(sections: list[dict]):
    spec = plan_grid_spec(sections_bounds(configured_section_lines(sections)))
    assert spec is not None
    return spec


def _expected_grid_key(sections: list[dict]) -> str:
    # Bounds over the SectionLines the pipeline builds (length = up + down), as export.py does.
    spec = plan_grid_spec(sections_bounds(configured_section_lines(sections)))
    assert spec is not None
    return plan_grid_key(SHA, spec.x0, spec.y0, spec.cell_m, spec.nx, spec.ny)


def _item(key: str) -> TpfItem:
    d = np.arange(3, dtype=np.float64)
    return TpfItem(section_key=key, status="ok", warnings=[], distances=d, elevations=d * 2.0 + 100.0)


def _local() -> dict:
    return {
        "sha256": SHA, "filename": "topo.stl", "size_bytes": 10, "n_vertices": 3, "n_faces": 1,
        "bounds": {"xmin": 0, "xmax": 1, "ymin": 0, "ymax": 1, "zmin": 0, "zmax": 1},
        "engine": {"kind": "wasm", "version": "0.1.0", "fp_mode": 26},
    }


def _setup(sections: list[dict], *, local: bool = True, grid: bool = True) -> None:
    db.get_or_create_session(SID)
    if local:
        db.register_topo_local(SID, _local())
    db.save_sections(SID, sections)
    db.save_results(SID, [{"section": "S-00", "x": 1}])
    db.save_extraction(SID, "S-00", "topo", {"a": 1})
    db.save_horizontal_deviation(SID, "sector", "k1", {"p": 1}, {"payload": 1})
    db.update_process_status(SID, "completed", 1, 1, 1)
    if grid:
        key = _expected_grid_key(sections)
        spec = _spec(sections)
        db.save_plan_grid(
            SID,
            PlanGrid(SHA, key, spec.x0, spec.y0, spec.cell_m, spec.nx, spec.ny,
                     np.zeros((spec.ny, spec.nx), dtype=np.float32)),
        )


def _count(conn, table: str) -> int:
    return conn.execute(f"SELECT count(*) FROM {table} WHERE session_id = ?", (SID,)).fetchone()[0]


def _profiles(conn) -> dict[str, str]:
    return {r["section_key"]: r["kind"] for r in conn.execute(
        "SELECT section_key, kind FROM topo_profiles WHERE session_id = ?", (SID,))}


def _store(sections: list[dict], kind: str = "section") -> list[str]:
    keys = [_key(s) for s in sections]
    db.save_topo_profiles(SID, SHA, kind, [_item(k) for k in keys], CUTTER_VERSION)
    return keys


# ---------------------------------------------------------------- cambios de largo


def test_changing_one_length_prunes_only_that_profile(conn):
    secs = _sections(92)
    _setup(secs)
    keys = _store(secs)
    assert len(set(keys)) == 92
    assert len(_profiles(conn)) == 92

    changed = copy.deepcopy(secs)
    changed[7]["length_up"] = 90.0
    changed[7]["length"] = 140.0
    db.save_sections(SID, changed)
    db.invalidate_analysis(SID)

    left = _profiles(conn)
    assert set(left) == set(keys) - {keys[7]}
    assert len(left) == 91
    assert set(left.values()) == {"section"}
    # lo existente de invalidate_analysis sigue ocurriendo
    assert _count(conn, "results") == 0 and _count(conn, "extraction_cache") == 0
    assert db.get_process_status(SID)["status"] == "idle"
    # el mapa de calor y el registro local se conservan
    assert _count(conn, "horizontal_deviation_results") == 1
    assert _count(conn, "topo_local") == 1


def test_rename_keeps_every_profile(conn):
    secs = _sections(5)
    _setup(secs, grid=False)
    keys = _store(secs)
    renamed = copy.deepcopy(secs)
    renamed[2]["name"] = "Otro nombre"
    renamed[2]["sector"] = "B"
    db.save_sections(SID, renamed)
    db.invalidate_analysis(SID)
    assert set(_profiles(conn)) == set(keys)
    row = conn.execute(
        "SELECT section_name FROM topo_profiles WHERE session_id = ? AND section_key = ?", (SID, keys[2])
    ).fetchone()
    assert row["section_name"] == "Otro nombre"


def test_removing_all_sections_clears_profiles_and_grid(conn):
    secs = _sections(4)
    _setup(secs)
    _store(secs)
    assert _count(conn, "topo_plan_grid") == 1
    db.save_sections(SID, [])
    db.invalidate_analysis(SID)
    assert _count(conn, "topo_profiles") == 0
    assert _count(conn, "topo_plan_grid") == 0
    assert _count(conn, "topo_local") == 1


# ---------------------------------------------------------------- kind: promoción y poda por clave


def test_station_with_configured_key_is_promoted_and_rest_pruned(conn):
    secs = _sections(3)
    _setup(secs, grid=False)
    keys = [_key(s) for s in secs]
    stray = ["f" * 32, "e" * 32]
    # las tres claves llegan como estación (colisión fracción 0/1), más dos estaciones sueltas
    db.save_topo_profiles(SID, SHA, "station", [_item(k) for k in keys + stray], CUTTER_VERSION)
    assert set(_profiles(conn).values()) == {"station"}

    db.invalidate_analysis(SID)

    left = _profiles(conn)
    assert left == {k: "section" for k in keys}


def test_removed_section_saved_as_station_is_pruned_by_key_not_kind(conn):
    secs = _sections(3)
    _setup(secs, grid=False)
    keys = _store(secs)  # section
    # la sección 1 se vuelve a guardar como estación: el kind no se degrada
    db.save_topo_profiles(SID, SHA, "station", [_item(keys[1])], CUTTER_VERSION)
    assert _profiles(conn)[keys[1]] == "section"
    db.save_sections(SID, [secs[0], secs[2]])
    db.invalidate_analysis(SID)
    assert set(_profiles(conn)) == {keys[0], keys[2]}


def test_duplicate_configured_sections_are_fine(conn):
    secs = _sections(2)
    secs.append(copy.deepcopy(secs[0]))
    secs[2]["name"] = "dup"
    _setup(secs, grid=False)
    keys = _store(secs)
    assert keys[0] == keys[2]
    db.invalidate_analysis(SID)
    assert set(_profiles(conn)) == {keys[0], keys[1]}


def test_prune_handles_more_keys_than_one_sql_chunk(conn):
    db.get_or_create_session(SID)
    n = 1200
    keys = [f"{i:032x}" for i in range(n)]
    db.save_topo_profiles(SID, SHA, "station", [_item(k) for k in keys], CUTTER_VERSION)
    keep = keys[::2]
    db.prune_topo_profiles(SID, keep)
    left = _profiles(conn)
    assert set(left) == set(keep)
    assert set(left.values()) == {"section"}
    db.prune_topo_profiles(SID, [])
    assert _count(conn, "topo_profiles") == 0


# ---------------------------------------------------------------- grilla


def test_grid_is_kept_when_expected_grid_key_matches(conn):
    secs = _sections(4)
    _setup(secs)
    db.invalidate_analysis(SID)
    grid = db.get_plan_grid(SID)
    assert grid is not None and grid.grid_key == _expected_grid_key(secs)


def test_grid_is_deleted_when_sections_move_the_bounds(conn):
    secs = _sections(4)
    _setup(secs)
    moved = copy.deepcopy(secs)
    moved[3]["origin"] = [5000.0, 6000.0]
    db.save_sections(SID, moved)
    db.invalidate_analysis(SID)
    assert _count(conn, "topo_plan_grid") == 0


def test_grid_is_kept_when_change_does_not_alter_bounds(conn):
    secs = _sections(4)
    _setup(secs)
    renamed = copy.deepcopy(secs)
    renamed[0]["name"] = "X"
    db.save_sections(SID, renamed)
    db.invalidate_analysis(SID)
    assert _count(conn, "topo_plan_grid") == 1


def test_grid_of_another_topography_is_deleted(conn):
    secs = _sections(4)
    _setup(secs, grid=False)
    spec = _spec(secs)
    other = "b" * 64
    key = plan_grid_key(other, spec.x0, spec.y0, spec.cell_m, spec.nx, spec.ny)
    db.save_plan_grid(
        SID,
        PlanGrid(other, key, spec.x0, spec.y0, spec.cell_m, spec.nx, spec.ny,
                 np.zeros((spec.ny, spec.nx), dtype=np.float32)),
    )
    db.invalidate_analysis(SID)
    assert _count(conn, "topo_plan_grid") == 0


# ---------------------------------------------------------------- sesiones sin topo local / atomicidad


def test_session_without_topo_local_behaves_as_before(conn):
    secs = _sections(3)
    _setup(secs, local=False, grid=False)
    # filas huérfanas que la poda NO debe tocar sin registro local
    keys = _store(secs)
    db.save_sections(SID, [])
    db.invalidate_analysis(SID)
    assert _count(conn, "results") == 0 and _count(conn, "extraction_cache") == 0
    assert db.get_process_status(SID)["status"] == "idle"
    assert set(_profiles(conn)) == set(keys)
    assert _count(conn, "horizontal_deviation_results") == 1


def test_unknown_session_does_not_fail(api_isolated_db):
    db.invalidate_analysis("no-existe")


def test_malformed_section_does_not_break_invalidation(conn):
    secs = _sections(3)
    _setup(secs, grid=False)
    keys = _store(secs)
    db.save_sections(SID, [secs[0], {"name": "roto"}, secs[2]])
    db.invalidate_analysis(SID)
    assert set(_profiles(conn)) == {keys[0], keys[2]}


def test_prune_failure_rolls_back_the_whole_invalidation(conn, monkeypatch):
    secs = _sections(3)
    _setup(secs)
    _store(secs)

    def boom(*_a, **_k):
        raise RuntimeError("boom")

    monkeypatch.setattr(db, "_prune_topo_in", boom)
    with pytest.raises(RuntimeError):
        db.invalidate_analysis(SID)
    assert _count(conn, "results") == 1
    assert _count(conn, "extraction_cache") == 1
    assert _count(conn, "topo_profiles") == 3
    assert db.get_process_status(SID)["status"] == "completed"


def test_register_other_sha_still_clears_everything(conn):
    secs = _sections(3)
    _setup(secs)
    _store(secs)
    other = _local()
    other["sha256"] = "c" * 64
    out = db.register_topo_local(SID, other)
    assert out["invalidated"] is True
    assert _count(conn, "topo_profiles") == 0
    assert _count(conn, "topo_plan_grid") == 0
    assert _count(conn, "horizontal_deviation_results") == 0


# ------------------------------------------------- W2-01: length != up + down


def _mismatched_sections() -> list[dict]:
    secs = _sections(3)
    for sec in secs:
        sec["length"] = 300.0  # stored length ignored by SectionLine: up + down = 120
    return secs


def _raw_dict_grid_key(sections: list[dict]) -> str:
    spec = plan_grid_spec(sections_bounds(sections))
    assert spec is not None
    return plan_grid_key(SHA, spec.x0, spec.y0, spec.cell_m, spec.nx, spec.ny)


def _save_grid(key: str, sections: list[dict]) -> None:
    spec = _spec(sections)
    db.save_plan_grid(
        SID,
        PlanGrid(SHA, key, spec.x0, spec.y0, spec.cell_m, spec.nx, spec.ny,
                 np.zeros((spec.ny, spec.nx), dtype=np.float32)),
    )


def test_mismatched_length_makes_the_two_grid_keys_differ():
    secs = _mismatched_sections()
    assert _raw_dict_grid_key(secs) != _expected_grid_key(secs)


def test_grid_with_section_line_key_survives_when_length_differs_from_up_plus_down(conn):
    secs = _mismatched_sections()
    _setup(secs, grid=False)
    _save_grid(_expected_grid_key(secs), secs)
    db.invalidate_analysis(SID)
    assert _count(conn, "topo_plan_grid") == 1


def test_grid_with_raw_dict_key_is_dropped_when_length_differs_from_up_plus_down(conn):
    secs = _mismatched_sections()
    _setup(secs, grid=False)
    _save_grid(_raw_dict_grid_key(secs), secs)
    db.invalidate_analysis(SID)
    assert _count(conn, "topo_plan_grid") == 0
