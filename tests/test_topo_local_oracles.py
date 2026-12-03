"""F1.2: oráculos deterministas de la topografía local (contrato de paridad de los motores Rust).

El generador (``scripts/gen_topo_local_oracles.py``) reconstruye una malla sintética de
~8 000 caras y escribe, con el código heredado del servidor, los resultados que los
motores de las olas 3-5 deben reproducir. Estas pruebas verifican:

* que regenerar produce los archivos versionados (determinismo): la estructura, los
  enteros, las cadenas y los ``None`` son exactos; los arreglos flotantes, dentro de
  ``ATOL_M`` (el FMA de OpenBLAS cambia 1 ULP según la CPU; W2-03). El STL y
  ``sections_small.json`` son bit a bit; dos corridas locales también;
* que el conjunto cubre los casos pedidos (sin intersección, bifurcación, retroceso
  menor, borde de malla/recorte, plano sobre vértices y los demás avisos de la etapa A/B);
* que el oráculo real escribe ``wire`` por sección (W2-02);
* la coherencia interna de cada oráculo y un tope de tamaño del conjunto.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import math
import struct
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "tests" / "fixtures" / "topo_local"
JSON_FILES = (
    "sections_small.json",
    "oracle_small.json",
    "oracle_grid_small.json",
    "oracle_contours_small.json",
)
ALL_FILES = ("pit_small.stlbin",) + JSON_FILES
MAX_TOTAL_BYTES = 2 * 1024 * 1024
# Contrato de los arreglos flotantes frente a disco y frente al cortador vivo (metros).
ATOL_M = 1e-9


def _load_generator():
    spec = importlib.util.spec_from_file_location(
        "gen_topo_local_oracles", ROOT / "scripts" / "gen_topo_local_oracles.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture(scope="module")
def gen():
    return _load_generator()


@pytest.fixture(scope="module")
def built(gen):
    """Salida del generador en memoria: ``{nombre: bytes}``."""
    return gen.build_small_files()


def _json(name: str):
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


def assert_floats_close(actual, expected, label: str) -> None:
    """Arreglos flotantes con la forma exacta y ``|Δ| ≤ ATOL_M`` (metros)."""
    actual = np.asarray(actual, dtype=float)
    expected = np.asarray(expected, dtype=float)
    assert actual.shape == expected.shape, label
    np.testing.assert_allclose(actual, expected, rtol=0.0, atol=ATOL_M, err_msg=label)


# ------------------------------------------------------------ determinismo


def test_fixture_files_exist():
    for name in ALL_FILES:
        assert (FIXTURES / name).is_file(), name


def test_regeneration_matches_versioned_files(gen, built):
    assert set(built) == set(ALL_FILES)
    for name in ALL_FILES:
        on_disk = (FIXTURES / name).read_bytes()
        assert gen.fixture_differences(name, on_disk, built[name]) == [], name
    # el STL y las secciones son bit a bit idénticos (no dependen de librerías)
    assert built["pit_small.stlbin"] == (FIXTURES / "pit_small.stlbin").read_bytes()
    assert built["sections_small.json"] == (FIXTURES / "sections_small.json").read_bytes()


def test_fixture_comparison_tolerates_only_float_noise(gen):
    """W2-03: el comparador acepta ruido de 1 ULP y rechaza cualquier cambio estructural."""

    def doc(values=None, env="a", extra=None):
        data = {
            "meta": {"schema": "s", "env": {"numpy": env}},
            "values": [1.0, 2, None, "w"] if values is None else values,
            "x": 93400.0,
        }
        data.update(extra or {})
        return json.dumps(data).encode()

    name = "oracle_small.json"
    base = doc()
    assert gen.fixture_differences(name, base, base) == []
    # ruido de FMA (3,6e-12 m, medido con OPENBLAS_CORETYPE=PRESCOTT): aceptado
    assert gen.fixture_differences(name, base, doc(values=[1.0 + 3.6e-12, 2, None, "w"])) == []
    # meta.env (versiones de librerías) no cuenta
    assert gen.fixture_differences(name, base, doc(env="b")) == []
    # un flotante fuera de la tolerancia: rechazado
    assert gen.fixture_differences(name, base, doc(values=[1.0 + 1e-6, 2, None, "w"]))
    # estructura exacta: None/flotante, entero/flotante, cadena, longitud y claves
    for changed in (
        [1.0, 2, 0.0, "w"],        # None frente a flotante (cobertura de la grilla)
        [1.0, 2.0, None, "w"],     # entero frente a flotante
        [1.0, 2, None, "v"],       # cadena
        [1.0, 2, None],            # longitud
    ):
        assert gen.fixture_differences(name, base, doc(values=changed)), changed
    assert gen.fixture_differences(name, base, doc(extra={"y": 1})) != []
    assert gen.fixture_differences("pit_small.stlbin", b"abc", b"abd") != []
    assert gen.fixture_differences("pit_small.stlbin", b"abc", b"abc") == []


def test_two_runs_are_byte_identical(gen, built):
    again = gen.build_small_files()
    for name in ALL_FILES:
        assert again[name] == built[name], name


def test_check_mode_reports_clean(gen):
    assert gen.main(["--check"]) == 0


def test_total_size_budget():
    total = sum((FIXTURES / name).stat().st_size for name in ALL_FILES)
    assert total < MAX_TOTAL_BYTES, f"{total} bytes"


def test_json_has_no_nan_tokens():
    for name in JSON_FILES:
        text = (FIXTURES / name).read_text(encoding="utf-8")
        for token in ("NaN", "Infinity"):
            assert token not in text, (name, token)


# --------------------------------------------------------------- la malla


def test_stl_is_binary_with_about_8000_faces():
    blob = (FIXTURES / "pit_small.stlbin").read_bytes()
    assert not blob[:5].lower() == b"solid"
    (n_tri,) = struct.unpack_from("<I", blob, 80)
    assert 7500 <= n_tri <= 8500
    assert len(blob) == 84 + 50 * n_tri
    assert hashlib.sha256(blob).hexdigest() == _json("oracle_small.json")["meta"]["stl_sha256"]


def test_mesh_block_matches_load_mesh(gen):
    oracle = _json("oracle_small.json")
    mesh = gen.load_fixture_mesh(FIXTURES / "pit_small.stlbin")
    block = oracle["mesh"]
    assert block["n_vertices"] == len(mesh.vertices) == len(block["vertices"])
    assert block["n_faces"] == len(mesh.faces) == len(block["faces"])
    assert 7500 <= block["n_faces"] <= 8500
    assert_floats_close(block["vertices"], mesh.vertices, "mesh.vertices")
    assert np.array_equal(np.asarray(block["faces"], dtype=np.int64), np.asarray(mesh.faces))


# ------------------------------------------------------------ las secciones


def _by_case(oracle):
    cases: dict[str, list[dict]] = {}
    for item in oracle["sections"]:
        cases.setdefault(item["case"], []).append(item)
    return cases


def test_sections_file_matches_oracle_inputs():
    sections = _json("sections_small.json")
    oracle = _json("oracle_small.json")
    assert [s["name"] for s in sections] == [s["name"] for s in oracle["sections"]]
    assert len({s["name"] for s in sections}) == len(sections)
    for section, item in zip(sections, oracle["sections"]):
        assert section["case"] == item["case"]
        assert item["input"] == {k: v for k, v in section.items() if k != "case"}


def test_required_cases_are_present():
    cases = _by_case(_json("oracle_small.json"))
    for required in (
        "regular", "no_intersection_plane", "no_intersection_window", "bifurcation",
        "minor_reversal", "major_reversal", "mesh_edge", "window_clip", "disconnected",
        "on_vertices",
    ):
        assert cases.get(required), required


def test_no_intersection_cases():
    cases = _by_case(_json("oracle_small.json"))
    plane = cases["no_intersection_plane"][0]
    assert plane["raw"] == []
    assert plane["nodes"]["warnings"] == ["no_section_intersection"]
    assert plane["profile"] is None
    window = cases["no_intersection_window"][0]
    assert len(window["raw"]) > 0  # el plano corta la malla, la ventana no
    assert window["nodes"]["warnings"] == ["no_section_intersection"]
    assert window["profile"] is None


def test_bifurcation_is_stage_a_ambiguous():
    item = _by_case(_json("oracle_small.json"))["bifurcation"][0]
    assert item["nodes"]["warnings"] == ["ambiguous_profile_geometry"]
    assert item["nodes"]["distances"] == []
    assert item["profile"] is None


def test_minor_reversal_is_repaired_with_warning():
    for item in _by_case(_json("oracle_small.json"))["minor_reversal"]:
        assert item["nodes"]["warnings"] == []
        distances = np.asarray(item["nodes"]["distances"])
        assert (np.diff(distances) < -1e-3).any()  # retroceso real en las etapas A
        profile = item["profile"]
        assert profile["warnings"] == ["minor_profile_reversal_normalized"]
        assert (np.diff(np.asarray(profile["distances"])) >= 0).all()
        excursion = -np.diff(distances).min()
        assert 1e-3 < excursion <= 0.101


def test_major_reversal_fails_in_stage_b_only():
    item = _by_case(_json("oracle_small.json"))["major_reversal"][0]
    assert item["nodes"]["warnings"] == []
    assert len(item["nodes"]["distances"]) >= 2
    assert -np.diff(np.asarray(item["nodes"]["distances"])).min() > 0.101
    assert item["profile"]["distances"] is None
    assert item["profile"]["warnings"] == ["ambiguous_profile_geometry"]


def test_disconnected_case():
    item = _by_case(_json("oracle_small.json"))["disconnected"][0]
    assert item["nodes"]["warnings"] == ["disconnected_profile_components"]


def test_on_vertices_plane_touches_mesh_vertices(gen):
    """W2-07: el plano de V-01 pasa por vértices de la malla y sus segmentos crudos terminan en ellos."""
    from core.section_cutter import azimuth_to_direction

    item = _by_case(_json("oracle_small.json"))["on_vertices"][0]
    section = next(s for s in gen.section_lines(_json("sections_small.json")) if s.name == item["name"])
    mesh = gen.load_fixture_mesh(FIXTURES / "pit_small.stlbin")
    direction = azimuth_to_direction(section.azimuth)
    normal = np.array([direction[1], -direction[0], 0.0])
    origin = np.array([section.origin[0], section.origin[1], 0.0])
    vertices = np.asarray(mesh.vertices, dtype=float)
    on_plane = vertices[np.abs((vertices - origin) @ normal) <= ATOL_M]
    assert len(on_plane) >= 2, "el plano no toca vértices de la malla"
    raw = np.asarray(item["raw"], dtype=float).reshape(-1, 6)
    assert len(raw) > 0
    endpoints = np.vstack([raw[:, :3], raw[:, 3:]])
    gap = np.abs(endpoints[:, None, :] - on_plane[None, :, :]).max(axis=2).min(axis=1)
    assert (gap <= ATOL_M).all(), "algún extremo crudo no es un vértice del plano"


def test_mesh_edge_ends_at_border_and_window_clip_ends_at_window():
    cases = _by_case(_json("oracle_small.json"))
    for item in cases["mesh_edge"]:
        assert item["nodes"]["warnings"] == []
        distances = item["nodes"]["distances"]
        lower, upper = item["wire"]["lower"], item["wire"]["upper"]
        # la ventana sobrepasa la malla por al menos un extremo: el perfil termina antes
        assert distances[0] > lower + 1e-3 or distances[-1] < upper - 1e-3
    for item in cases["window_clip"]:
        assert item["nodes"]["warnings"] == []
        distances = item["nodes"]["distances"]
        lower, upper = item["wire"]["lower"], item["wire"]["upper"]
        assert distances[0] == pytest.approx(lower, abs=1e-3)
        assert distances[-1] == pytest.approx(upper, abs=1e-3)
        # hubo segmentos crudos fuera de la ventana que el recorte descartó o acortó
        raw = np.asarray(item["raw"], dtype=float)
        assert raw.shape[1] == 6 and len(raw) > 0


def test_regular_sections_are_ok_and_dense():
    for item in _by_case(_json("oracle_small.json"))["regular"]:
        assert item["nodes"]["warnings"] == []
        assert item["profile"]["warnings"] == []
        nodes = np.asarray(item["nodes"]["distances"])
        dense = np.asarray(item["profile"]["distances"])
        assert len(dense) >= len(nodes) >= 2
        assert (np.diff(dense) >= 0).all()
        assert len(item["nodes"]["elevations"]) == len(nodes)
        assert len(item["profile"]["elevations"]) == len(dense)


def test_every_section_has_wire_and_raw_shape():
    oracle = _json("oracle_small.json")
    for item in oracle["sections"]:
        wire = item["wire"]
        assert set(wire) == {"section_key", "name", "origin", "dx", "dy", "lower", "upper"}
        assert math.isclose(wire["dx"] ** 2 + wire["dy"] ** 2, 1.0, rel_tol=1e-12)
        for row in item["raw"]:
            assert len(row) == 6


def test_oracle_matches_live_cutter(gen):
    """Cada sección guardada coincide con lo que calcula hoy el código heredado."""
    from core.section_cutter import cut_section_nodes

    oracle = _json("oracle_small.json")
    mesh = gen.load_fixture_mesh(FIXTURES / "pit_small.stlbin")
    for item, section in zip(oracle["sections"], gen.section_lines(_json("sections_small.json"))):
        nodes = cut_section_nodes(mesh, section)
        assert list(nodes.warnings) == item["nodes"]["warnings"], item["name"]
        assert_floats_close(nodes.distances, item["nodes"]["distances"], item["name"] + " distances")
        assert_floats_close(nodes.elevations, item["nodes"]["elevations"], item["name"] + " elevations")


# ------------------------------------------------------------ grilla y curvas


def test_grid_oracle_is_consistent():
    grids = {g["name"]: g for g in _json("oracle_grid_small.json")["grids"]}
    assert set(grids) == {"sections_bounds", "mesh_bounds", "no_coverage", "no_sections"}
    # sin secciones no hay especificación; fuera de la malla hay spec pero no superficie
    assert grids["no_sections"]["spec"] is None and grids["no_sections"]["z"] is None
    assert grids["no_coverage"]["spec"] is not None and grids["no_coverage"]["z"] is None
    for name in ("sections_bounds", "mesh_bounds"):
        grid = grids[name]
        spec = grid["spec"]
        assert len(grid["z"]) == spec["nx"] * spec["ny"]
        nulls = sum(1 for value in grid["z"] if value is None)
        assert 0 < nulls < len(grid["z"]), name  # hay nodos sin cobertura (hueco/borde)
        assert grid["n_nan"] == nulls
        assert spec["nx"] * spec["ny"] <= spec["max_nodes"]


def test_contours_oracle_covers_both_intervals():
    contours = _json("oracle_contours_small.json")
    by_interval = {entry["interval"]: entry for entry in contours["results"]}
    assert set(by_interval) == {15.0, 2.0}
    for entry in by_interval.values():
        result = entry["result"]
        assert result["lines"], entry["interval"]
        assert set(result) == {"bounds", "elevation_min", "elevation_max", "interval", "lines"}
        for line in result["lines"]:
            assert line["segments"] and all(len(poly) >= 2 for poly in line["segments"])
    assert len(by_interval[2.0]["result"]["lines"]) > len(by_interval[15.0]["result"]["lines"])


# ------------------------------------------------------------ oráculo real


def _real_inputs(root: Path) -> Path:
    """``TOPO_REAL_DIR`` sintético: la malla y las secciones del fixture pequeño."""
    real = root / "real"
    real.mkdir()
    (real / "topo.stl").write_bytes((FIXTURES / "pit_small.stlbin").read_bytes())
    (real / "sections.json").write_bytes((FIXTURES / "sections_small.json").read_bytes())
    return real


def _by_name(oracle):
    return {item["name"]: item for item in oracle["sections"]}


def test_real_oracle_carries_wire_per_section(gen, tmp_path):
    """W2-02: el oráculo real trae ``wire`` por sección, igual que ``section_wire`` en vivo."""
    from core.section_cutter import section_wire

    specs = _json("sections_small.json")
    small = _by_name(_json("oracle_small.json"))
    gen.write_real_oracle(_real_inputs(tmp_path), tmp_path / "out")
    index = json.loads((tmp_path / "out" / "oracle_real.json").read_text(encoding="utf-8"))
    assert [item["name"] for item in index["sections"]] == [spec["name"] for spec in specs]
    for item, section, spec in zip(index["sections"], gen.section_lines(specs), specs):
        wire = item["wire"]
        expected = section_wire(section)
        assert set(wire) == set(expected) == {"section_key", "name", "origin", "dx", "dy", "lower", "upper"}
        assert wire["section_key"] == expected["section_key"] == small[spec["name"]]["wire"]["section_key"]
        assert wire["name"] == expected["name"] == spec["name"]
        assert_floats_close(wire["origin"], expected["origin"], spec["name"] + " origin")
        for key in ("dx", "dy", "lower", "upper"):
            assert abs(wire[key] - expected[key]) <= ATOL_M, (spec["name"], key)


def test_real_oracle_two_runs_are_byte_identical(gen, tmp_path):
    real = _real_inputs(tmp_path)
    gen.write_real_oracle(real, tmp_path / "run1")
    gen.write_real_oracle(real, tmp_path / "run2")
    for name in ("oracle_real.json", "oracle_real.bin"):
        assert (tmp_path / "run1" / name).read_bytes() == (tmp_path / "run2" / name).read_bytes(), name

