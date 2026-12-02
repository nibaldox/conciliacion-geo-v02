"""F3.2: fuente de topografía del servidor (malla o perfiles guardados).

La paridad (C4) se prueba sin oráculos externos: los nodos salen de
``cut_section_nodes`` sobre las mallas sintéticas de ``conftest`` y se guardan con
las funciones de ``api.database`` en una BD temporal.
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor

import numpy as np
import pytest
from fastapi import HTTPException

import api.database as db
from api.topo_local_contract import CUTTER_VERSION, TpfItem
from core import SectionLine
from core.section_cutter import (
    ProfileCutDiagnostics,
    cut_both_surfaces,
    cut_mesh_with_section_diagnostics,
    cut_section_nodes,
    section_wire,
)

SHA = "a" * 64
SID = "s-topo-source"
TOL = 1e-9


def _sections() -> list[SectionLine]:
    """12 secciones: azimuts, orígenes y ventanas distintos (simétricas y up/down)."""
    out: list[SectionLine] = []
    for i in range(12):
        az = (i * 31.0) % 360.0
        origin = np.array([150.0 + 17.0 * i, 140.0 + 19.0 * i])
        if i % 3 == 0:
            out.append(SectionLine(f"S-{i:02d}", origin, az, 0.0, "Sector Test", length_up=120.0, length_down=80.0))
        else:
            out.append(SectionLine(f"S-{i:02d}", origin, az, 260.0, "Sector Test"))
    return out


@pytest.fixture()
def sections():
    return _sections()


@pytest.fixture()
def session(api_isolated_db):
    db.get_or_create_session(SID)
    db.register_topo_local(
        SID,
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
    return SID


def _store(sections, mesh, *, skip=(), cutter_version=CUTTER_VERSION, kind="section"):
    """Guarda en la BD los nodos de la etapa A de ``mesh`` para las secciones dadas."""
    items, names = [], {}
    for i, sec in enumerate(sections):
        if i in skip:
            continue
        key = section_wire(sec)["section_key"]
        names[key] = sec.name
        nodes = cut_section_nodes(mesh, sec)
        if nodes.warnings:
            items.append(TpfItem(section_key=key, status="failed", warnings=list(nodes.warnings)))
        else:
            items.append(
                TpfItem(section_key=key, status="ok", warnings=[], distances=nodes.distances, elevations=nodes.elevations)
            )
    db.save_topo_profiles(SID, SHA, kind, items, cutter_version, section_names=names)


def _assert_same(a, b):
    assert a.warnings == b.warnings
    if a.profile is None or b.profile is None:
        assert a.profile is None and b.profile is None
        return
    assert a.profile.distances.shape == b.profile.distances.shape
    assert np.max(np.abs(a.profile.distances - b.profile.distances)) <= TOL
    assert np.max(np.abs(a.profile.elevations - b.profile.elevations)) <= TOL


# ----------------------------------------------------------------- excepción


def test_missing_exception_is_http_409_with_names():
    from api.topo_source import TopoProfilesMissing

    exc = TopoProfilesMissing(["S-01", "S-02"])
    assert isinstance(exc, HTTPException)
    assert exc.status_code == 409
    assert exc.detail == {"code": "topo_profiles_missing", "missing": ["S-01", "S-02"]}


# --------------------------------------------------------------------- malla


def test_mesh_source_matches_legacy_cutter(pit_mesh_asbuilt, sections):
    from api.topo_source import MeshTopoSource

    src = MeshTopoSource(pit_mesh_asbuilt)
    src.require_sections(sections)  # no-op: la malla siempre puede cortar
    for sec in sections:
        _assert_same(src.cut(sec), cut_mesh_with_section_diagnostics(pit_mesh_asbuilt, sec))


def test_mesh_source_resolves_cutter_by_name_on_each_call(pit_mesh_asbuilt, sections, monkeypatch):
    import core.section_cutter as sc
    from api.topo_source import MeshTopoSource

    src = MeshTopoSource(pit_mesh_asbuilt)  # cortador por defecto: se resuelve en cada llamada
    calls = []

    def fake(mesh, sec):
        calls.append(sec.name)
        return sc.ProfileCutDiagnostics(None, ("no_section_intersection",))

    monkeypatch.setattr(sc, "cut_mesh_with_section_diagnostics", fake)
    out = src.cut(sections[0])
    assert calls == [sections[0].name]
    assert out.profile is None and out.warnings == ("no_section_intersection",)


def test_mesh_source_respects_router_style_monkeypatch(pit_mesh_asbuilt, sections, monkeypatch):
    """``cutter`` como ``"modulo:atributo"``: ``process.cut_mesh_with_section_diagnostics``."""
    import api.routers.process as process
    from api.topo_source import MeshTopoSource

    src = MeshTopoSource(pit_mesh_asbuilt, "api.routers.process:cut_mesh_with_section_diagnostics")
    sentinel = ProfileCutDiagnostics(None, ("section_cut_error",))
    monkeypatch.setattr(process, "cut_mesh_with_section_diagnostics", lambda m, s: sentinel)
    assert src.cut(sections[0]) is sentinel


def test_mesh_source_accepts_callable_cutter(pit_mesh_asbuilt, sections):
    from api.topo_source import MeshTopoSource
    import core.section_cutter as sc

    seen = []
    src = MeshTopoSource(
        pit_mesh_asbuilt,
        lambda m, s: (seen.append(s.name), sc.ProfileCutDiagnostics(None, ("section_cut_error",)))[1],
    )
    assert src.cut(sections[1]).warnings == ("section_cut_error",)
    assert seen == [sections[1].name]


# ----------------------------------------------------------------- guardados


def test_stored_source_parity_with_mesh_12_sections(session, pit_mesh_asbuilt, sections):
    from api.topo_source import MeshTopoSource, StoredTopoSource

    _store(sections, pit_mesh_asbuilt)
    stored = StoredTopoSource(session)
    stored.require_sections(sections)
    mesh = MeshTopoSource(pit_mesh_asbuilt)
    assert len(sections) == 12
    n_ok = 0
    for sec in sections:
        a, b = stored.cut(sec), mesh.cut(sec)
        _assert_same(a, b)
        n_ok += a.profile is not None
    assert n_ok == 12


def test_stored_source_parity_with_design_mesh(session, pit_mesh_design, sections):
    from api.topo_source import MeshTopoSource, StoredTopoSource

    _store(sections, pit_mesh_design)
    stored, mesh = StoredTopoSource(session), MeshTopoSource(pit_mesh_design)
    for sec in sections:
        _assert_same(stored.cut(sec), mesh.cut(sec))


def test_stored_source_replays_stage_a_failures(session, pit_mesh_asbuilt):
    from api.topo_source import StoredTopoSource

    far = SectionLine("FAR", np.array([5000.0, 5000.0]), 0.0, 100.0, "X")  # fuera de la malla
    _store([far], pit_mesh_asbuilt)
    out = StoredTopoSource(session).cut(far)
    assert out.profile is None
    assert out.warnings == cut_mesh_with_section_diagnostics(pit_mesh_asbuilt, far).warnings
    assert out.warnings == ("no_section_intersection",)


def test_missing_sections_raise_with_all_names(session, pit_mesh_asbuilt, sections):
    from api.topo_source import StoredTopoSource, TopoProfilesMissing

    _store(sections, pit_mesh_asbuilt, skip=(2, 7, 11))
    stored = StoredTopoSource(session)
    with pytest.raises(TopoProfilesMissing) as err:
        stored.require_sections(sections)
    assert err.value.status_code == 409
    assert err.value.detail["code"] == "topo_profiles_missing"
    assert err.value.detail["missing"] == ["S-02", "S-07", "S-11"]
    with pytest.raises(TopoProfilesMissing) as one:
        stored.cut(sections[7])
    assert one.value.detail["missing"] == ["S-07"]
    stored.cut(sections[0])  # las presentes siguen funcionando


def test_require_sections_validates_everything_before_any_work(session, pit_mesh_asbuilt, sections, monkeypatch):
    import api.topo_source as ts

    _store(sections, pit_mesh_asbuilt, skip=(11,))
    stored = ts.StoredTopoSource(session)
    called = []
    monkeypatch.setattr(ts, "finish_profile_from_nodes", lambda *a, **k: called.append(1))
    with pytest.raises(ts.TopoProfilesMissing):
        stored.require_sections(sections)
    assert called == []


def test_missing_names_are_deduplicated(session, pit_mesh_asbuilt, sections):
    from api.topo_source import StoredTopoSource, TopoProfilesMissing

    _store(sections, pit_mesh_asbuilt, skip=(4,))
    with pytest.raises(TopoProfilesMissing) as err:
        StoredTopoSource(session).require_sections([sections[4], sections[4], sections[5]])
    assert err.value.detail["missing"] == ["S-04"]


def test_other_cutter_version_counts_as_missing(session, pit_mesh_asbuilt, sections):
    from api.topo_source import StoredTopoSource, TopoProfilesMissing

    _store(sections, pit_mesh_asbuilt, cutter_version="section-nodes.v0/obsoleto")
    stored = StoredTopoSource(session)
    with pytest.raises(TopoProfilesMissing) as err:
        stored.require_sections(sections)
    assert err.value.detail["missing"] == [s.name for s in sections]


def test_other_fingerprint_counts_as_missing(session, pit_mesh_asbuilt, sections):
    from api.topo_source import StoredTopoSource, TopoProfilesMissing

    _store(sections, pit_mesh_asbuilt)
    db.register_topo_local(
        SID,
        {
            "sha256": "b" * 64,
            "filename": "otra.stl",
            "size_bytes": 1,
            "n_vertices": 1,
            "n_faces": 1,
            "bounds": {"xmin": 0, "xmax": 1, "ymin": 0, "ymax": 1, "zmin": 0, "zmax": 1},
            "engine": {"kind": "wasm", "version": "0.1.0", "fp_mode": 26},
        },
    )
    with pytest.raises(TopoProfilesMissing):
        StoredTopoSource(SID).require_sections(sections)


def test_station_rows_are_reused_whatever_their_kind(session, pit_mesh_asbuilt, sections):
    from api.topo_source import MeshTopoSource, StoredTopoSource

    _store(sections, pit_mesh_asbuilt, kind="station")
    stored, mesh = StoredTopoSource(session), MeshTopoSource(pit_mesh_asbuilt)
    for sec in sections:
        _assert_same(stored.cut(sec), mesh.cut(sec))


def test_session_without_local_record_is_rejected(api_isolated_db):
    from api.topo_source import StoredTopoSource

    db.get_or_create_session("sin-registro")
    with pytest.raises(HTTPException) as err:
        StoredTopoSource("sin-registro")
    assert err.value.status_code == 404
    assert err.value.detail["code"] == "topo_local_not_registered"


def test_preloads_once_and_does_not_touch_db_per_cut(session, pit_mesh_asbuilt, sections, monkeypatch):
    from api.topo_source import StoredTopoSource

    _store(sections, pit_mesh_asbuilt)
    stored = StoredTopoSource(session)

    def boom(*a, **k):
        raise AssertionError("cut() no debe consultar la BD")

    monkeypatch.setattr(db, "get_connection", boom)
    monkeypatch.setattr(db, "get_topo_profiles", boom)
    with ThreadPoolExecutor(max_workers=4) as pool:
        outs = list(pool.map(stored.cut, sections))
    assert all(o.profile is not None for o in outs)


def test_threads_share_one_source_safely(session, pit_mesh_asbuilt, sections):
    from api.topo_source import MeshTopoSource, StoredTopoSource

    _store(sections, pit_mesh_asbuilt)
    stored = StoredTopoSource(session)
    expected = [MeshTopoSource(pit_mesh_asbuilt).cut(s) for s in sections]
    with ThreadPoolExecutor(max_workers=6) as pool:
        got = list(pool.map(stored.cut, sections * 3))
    for i, out in enumerate(got):
        _assert_same(out, expected[i % 12])


def test_cut_does_not_mutate_preloaded_arrays(session, pit_mesh_asbuilt, sections):
    from api.topo_source import StoredTopoSource

    _store(sections, pit_mesh_asbuilt)
    stored = StoredTopoSource(session)
    first = stored.cut(sections[0])
    second = stored.cut(sections[0])
    assert first.profile.distances is not second.profile.distances
    assert np.array_equal(first.profile.distances, second.profile.distances)
    first.profile.distances[:] = -1.0  # el resultado es del llamador
    assert np.all(stored.cut(sections[0]).profile.distances != -1.0)


def test_stored_arrays_are_read_only_and_mapping_is_frozen(session, pit_mesh_asbuilt, sections):
    from api.topo_source import StoredTopoSource

    _store(sections, pit_mesh_asbuilt)
    stored = StoredTopoSource(session)
    key = section_wire(sections[0])["section_key"]
    assert key in stored.profiles
    with pytest.raises(TypeError):
        stored.profiles["x"] = {}  # type: ignore[index]
    assert not stored.profiles[key]["distances"].flags.writeable
    assert not stored.profiles[key]["elevations"].flags.writeable


# ---------------------------------------------------------------- cut_both


def test_cut_both_with_mesh_matches_cut_both_surfaces(pit_mesh_design, pit_mesh_asbuilt, sections):
    from api.topo_source import MeshTopoSource, cut_both

    src = MeshTopoSource(pit_mesh_asbuilt)
    for sec in sections:
        pd, pt = cut_both(pit_mesh_design, src, sec)
        ed, et = cut_both_surfaces(pit_mesh_design, pit_mesh_asbuilt, sec)
        for got, exp in ((pd, ed), (pt, et)):
            assert (got is None) == (exp is None)
            if exp is not None:
                assert np.max(np.abs(got.distances - exp.distances)) <= TOL
                assert np.max(np.abs(got.elevations - exp.elevations)) <= TOL


def test_cut_both_with_stored_matches_mesh(session, pit_mesh_design, pit_mesh_asbuilt, sections):
    from api.topo_source import StoredTopoSource, cut_both

    _store(sections, pit_mesh_asbuilt)
    stored = StoredTopoSource(session)
    for sec in sections:
        pd, pt = cut_both(pit_mesh_design, stored, sec)
        ed, et = cut_both_surfaces(pit_mesh_design, pit_mesh_asbuilt, sec)
        assert np.max(np.abs(pd.distances - ed.distances)) <= TOL
        assert pt.distances.shape == et.distances.shape
        assert np.max(np.abs(pt.distances - et.distances)) <= TOL
        assert np.max(np.abs(pt.elevations - et.elevations)) <= TOL


def test_cut_both_respects_core_monkeypatch(pit_mesh_design, pit_mesh_asbuilt, sections, monkeypatch):
    import core
    from api.topo_source import MeshTopoSource, cut_both

    monkeypatch.setattr(core, "cut_both_surfaces", lambda md, mt, sec: ("D", "T"))
    assert cut_both(pit_mesh_design, MeshTopoSource(pit_mesh_asbuilt), sections[0]) == ("D", "T")


def test_cut_both_stored_missing_raises(session, pit_mesh_design, pit_mesh_asbuilt, sections):
    from api.topo_source import StoredTopoSource, TopoProfilesMissing, cut_both

    _store(sections, pit_mesh_asbuilt, skip=(3,))
    with pytest.raises(TopoProfilesMissing) as err:
        cut_both(pit_mesh_design, StoredTopoSource(session), sections[3])
    assert err.value.detail["missing"] == ["S-03"]


# ------------------------------------------------------------- precedencia


def test_resolve_prefers_server_mesh_over_local_record(session, pit_mesh_asbuilt):
    from api.topo_source import MeshTopoSource, resolve_topo_source

    src = resolve_topo_source(session, lambda: pit_mesh_asbuilt)
    assert isinstance(src, MeshTopoSource)


def test_resolve_falls_back_to_stored_only_for_not_uploaded(session):
    from api.topo_source import StoredTopoSource, resolve_topo_source

    def not_uploaded():
        raise HTTPException(400, "topo mesh not uploaded")

    assert isinstance(resolve_topo_source(session, not_uploaded), StoredTopoSource)


def test_resolve_reraises_other_errors_and_missing_record(api_isolated_db, session):
    from api.topo_source import resolve_topo_source

    def broken():
        raise HTTPException(400, "Error loading topo mesh: boom")

    with pytest.raises(HTTPException) as err:
        resolve_topo_source(session, broken)
    assert err.value.detail == "Error loading topo mesh: boom"

    db.get_or_create_session("vacia")

    def not_uploaded():
        raise HTTPException(400, "topo mesh not uploaded")

    with pytest.raises(HTTPException) as err2:
        resolve_topo_source("vacia", not_uploaded)
    assert err2.value.status_code == 400 and err2.value.detail == "topo mesh not uploaded"


@pytest.mark.parametrize("dist", [[0.0, 1.0e9], [-1.0e308, 1.0e308]])
def test_stored_source_turns_absurd_spans_into_a_failed_cut(session, dist):
    from api.topo_source import StoredTopoSource

    sec = SectionLine("ABS", np.array([200.0, 200.0]), 0.0, 100.0, "X")
    key = section_wire(sec)["section_key"]
    db.save_topo_profiles(
        SID, SHA, "section",
        [TpfItem(section_key=key, status="ok", warnings=[], distances=np.array(dist), elevations=np.array([0.0, 1.0]))],
        CUTTER_VERSION, section_names={key: "ABS"},
    )
    out = StoredTopoSource(session).cut(sec)  # no lanza ni cuelga
    assert out.profile is None
    assert out.warnings == ("section_cut_error",)
