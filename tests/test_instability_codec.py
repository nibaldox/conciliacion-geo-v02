"""B3a: codec JSON estricto y DTO de overlay para inestabilidades (puro, sin DB/web)."""
from __future__ import annotations

import ast
import copy
import dataclasses
import json
import math
import os
import uuid
from dataclasses import replace
from pathlib import Path

import ezdxf
import pytest
import shapely
from shapely.geometry import Polygon

import core.instability_import as importer
from api import instability_codec as codec
from api.instability_codec import (
    FILE_SCHEMA_VERSION,
    build_file_overlay,
    decode_instability_file,
    encode_instability_file,
)
from core.instability_crossing import build_instability_crossing
from core.instability_import import (
    IMPORTER_VERSION,
    InstabilityFile,
    InstabilityPolygon,
    import_instability_dxf,
    plan_geometry,
)
from tests.support import instability_dxf as synthetic
from ui.instability_traces import _mesh as ui_mesh  # oráculo de paridad; el codec no lo importa

SHA = "a" * 64
FILE_ID = str(uuid.UUID("6f1c0d4e-2b7a-4c1e-9a55-3d2e8f0b7c11"))
FILE_FIELDS = {field.name for field in dataclasses.fields(InstabilityFile)}
POLYGON_FIELDS = {field.name for field in dataclasses.fields(InstabilityPolygon)}
OVERLAY_POLYGON_FIELDS = {
    "file_id", "instability_id", "source_file", "layer", "index", "phase", "pattern_ids",
    "declared_bench_level", "z_min", "z_max", "plan_area_m2", "vertices", "plan_parts", "mesh",
}

SQUARE = ((0.0, 0.0, 3095.0), (4.0, 0.0, 3100.0), (4.0, 4.0, 3110.0), (0.0, 4.0, 3105.0))
CONCAVE = ((0, 0, 1), (4, 0, 2), (4, 1, 3), (1, 1, 4), (1, 4, 5), (0, 4, 6))  # L, área 7
BOWTIE = ((0, 0, 1), (4, 4, 2), (4, 0, 3), (0, 4, 4))  # autointersecta: dos triángulos, área 8
KEYHOLE = (  # anillo único con hendidura: planta de cuadrado 10x10 menos 6x6, área 64
    (0, 0, 1), (10, 0, 2), (10, 10, 3), (0, 10, 4), (0, 0, 5),
    (2, 2, 6), (2, 8, 7), (8, 8, 8), (8, 2, 9), (2, 2, 10),
)
COLLINEAR = ((0, 0, 1), (1, 1, 2), (2, 2, 3))  # área cero
OFFSET = (300123.456789, 6212345.678901)  # coordenadas UTM absolutas, sin recentrar


def make_file(rings, *, source="SYN_F12_B3095_M18.dxf", sha=SHA, units=6, phase="F12",
              level=3095.0, source_level="filename", patterns=("M18",), skipped=(), warnings=()):
    stem = os.path.splitext(source)[0]
    polygons = []
    for index, ring in enumerate(rings, start=1):
        vertices = tuple(tuple(v) for v in ring)
        zs = [v[2] for v in vertices]
        provisional = InstabilityPolygon(f"{stem}#{index}", source, "INES", index, vertices,
                                         min(zs), max(zs), 0.0, level)
        polygons.append(replace(provisional, plan_area_m2=float(plan_geometry(provisional).area)))
    return InstabilityFile(source, sha, units, phase, level, source_level, tuple(patterns),
                           tuple(polygons), tuple(skipped), tuple(warnings))


def wire(payload):
    """Serializa como lo haría el almacén (JSON estricto) y vuelve a leer."""
    return json.loads(json.dumps(payload, allow_nan=False))


def crossing_fingerprint(*files):
    return build_instability_crossing((), (), list(files)).fingerprint


def translate(ring, dx, dy):
    return tuple((x + dx, y + dy, z) for x, y, z in ring)


@pytest.fixture(scope="module", params=synthetic.SOURCES)
def source(request):
    return request.param


@pytest.fixture(scope="module")
def real_files(source):
    f12, f9 = synthetic.source_paths(source)
    return {"F12": import_instability_dxf(str(f12)), "F9": import_instability_dxf(str(f9))}


BASE_SKIPPED = ({"entity_type": "LINE", "layer": "0", "reason": "UNSUPPORTED_ENTITY"},)
BASE_PAYLOAD = encode_instability_file(
    make_file([SQUARE], skipped=BASE_SKIPPED, warnings=("UNSUPPORTED_ENTITY",))
)


# ---------- encode / decode: contrato y paridad con DXF reales ----------

def test_schema_version_is_frozen():
    assert FILE_SCHEMA_VERSION == "instability-file.v1"


@pytest.mark.parametrize("name", ["F12", "F9"])
def test_real_dxf_round_trip_is_identical_through_strict_json(real_files, name):
    file = real_files[name]
    text = json.dumps(encode_instability_file(file), allow_nan=False)
    decoded = decode_instability_file(json.loads(text))
    assert decoded == file
    assert type(decoded.pattern_ids) is tuple
    assert type(decoded.polygons) is tuple
    assert all(type(p.vertices) is tuple for p in decoded.polygons)
    assert type(decoded.skipped) is tuple and type(decoded.warnings) is tuple


@pytest.mark.parametrize("name", ["F12", "F9"])
def test_real_dxf_crossing_fingerprint_unchanged_by_round_trip(real_files, name):
    file = real_files[name]
    before = crossing_fingerprint(file)
    decoded = decode_instability_file(wire(encode_instability_file(file)))
    assert crossing_fingerprint(decoded) == before
    assert crossing_fingerprint(replace(file, declared_units=file.declared_units + 1)) != before


def test_encode_envelope_has_exact_keys_and_lists(real_files):
    payload = encode_instability_file(real_files["F9"])
    assert set(payload) == {"schema_version", "importer_version", "file"}
    assert payload["schema_version"] == "instability-file.v1"
    assert payload["importer_version"] == IMPORTER_VERSION
    assert set(payload["file"]) == FILE_FIELDS
    assert isinstance(payload["file"]["pattern_ids"], list)
    assert isinstance(payload["file"]["polygons"], list)
    assert isinstance(payload["file"]["polygons"][0]["vertices"], list)
    assert isinstance(payload["file"]["polygons"][0]["vertices"][0], list)
    assert set(payload["file"]["polygons"][0]) == POLYGON_FIELDS


def test_zero_units_and_null_levels_stay_literal():
    file = make_file([SQUARE], units=0, level=None, phase=None, source_level=None, patterns=())
    body = wire(encode_instability_file(file))["file"]
    assert body["declared_units"] == 0 and type(body["declared_units"]) is int
    assert body["declared_bench_level"] is None
    assert body["phase"] is None and body["bench_level_source"] is None
    assert body["pattern_ids"] == []
    decoded = decode_instability_file(wire(encode_instability_file(file)))
    assert decoded == file
    assert decoded.declared_units == 0 and decoded.declared_bench_level is None


def test_int_and_float_types_are_restored_without_casting():
    ring = ((0, 0, 3095), (4, 0, 3100), (4, 4, 3110), (0, 4, 3105))
    file = make_file([ring], level=3095)
    decoded = decode_instability_file(wire(encode_instability_file(file)))
    assert decoded == file
    assert type(decoded.declared_bench_level) is int
    assert type(decoded.polygons[0].vertices[0][2]) is int
    assert crossing_fingerprint(decoded) == crossing_fingerprint(file)


def test_skipped_and_warnings_round_trip_as_tuples_of_dicts_and_strings():
    file = make_file([SQUARE], skipped=BASE_SKIPPED, warnings=("UNSUPPORTED_ENTITY", "PLAN_POLYGON_REPAIRED"))
    body = wire(encode_instability_file(file))["file"]
    assert body["skipped"] == [{"entity_type": "LINE", "layer": "0", "reason": "UNSUPPORTED_ENTITY"}]
    assert body["warnings"] == ["UNSUPPORTED_ENTITY", "PLAN_POLYGON_REPAIRED"]
    decoded = decode_instability_file(wire(encode_instability_file(file)))
    assert decoded == file
    assert type(decoded.skipped) is tuple and type(decoded.skipped[0]) is dict
    assert type(decoded.warnings) is tuple and all(type(w) is str for w in decoded.warnings)


def test_flat_and_empty_files_are_accepted():
    flat = make_file([((0, 0, 3000.0), (4, 0, 3000.0), (4, 4, 3000.0), (0, 4, 3000.0))])
    assert decode_instability_file(wire(encode_instability_file(flat))) == flat
    empty = make_file([], warnings=("NO_POLYGONS",))
    assert decode_instability_file(wire(encode_instability_file(empty))) == empty


@pytest.mark.parametrize("field, value", [
    ("z_min", float("nan")), ("z_max", float("inf")), ("plan_area_m2", float("-inf")),
])
def test_encode_rejects_non_finite_numbers(field, value):
    file = make_file([SQUARE])
    bad = replace(file, polygons=(replace(file.polygons[0], **{field: value}),))
    with pytest.raises(ValueError, match="INSTABILITY_FILE_INVALID"):
        encode_instability_file(bad)


def test_encode_rejects_non_finite_vertex():
    file = make_file([SQUARE])
    vertices = ((0.0, float("nan"), 1.0),) + file.polygons[0].vertices[1:]
    bad = replace(file, polygons=(replace(file.polygons[0], vertices=vertices),))
    with pytest.raises(ValueError, match="INSTABILITY_FILE_INVALID"):
        encode_instability_file(bad)


def _set(path, value):
    def mutate(payload):
        node = payload
        for key in path[:-1]:
            node = node[key]
        node[path[-1]] = value
    return mutate


def _drop(path):
    def mutate(payload):
        node = payload
        for key in path[:-1]:
            node = node[key]
        del node[path[-1]]
    return mutate


def _poly(payload):
    return payload["file"]["polygons"][0]


MUTATIONS = {
    "top_level_extra_key": _set(["extra"], 1),
    "top_level_missing_file": _drop(["file"]),
    "schema_unknown": _set(["schema_version"], "instability-file.v0"),
    "schema_missing": _drop(["schema_version"]),
    "importer_legacy_version": _set(["importer_version"], "instability-dxf.v1"),
    "importer_missing": _drop(["importer_version"]),
    "file_extra_alias_key": _set(["file", "sha"], SHA),
    "file_missing_sha256_without_default": _drop(["file", "sha256"]),
    "file_missing_polygons": _drop(["file", "polygons"]),
    "sha256_short": _set(["file", "sha256"], "abc"),
    "sha256_not_hex": _set(["file", "sha256"], "z" * 64),
    "sha256_uppercase": _set(["file", "sha256"], "A" * 64),
    "source_file_empty": _set(["file", "source_file"], ""),
    "source_file_with_directory": _set(["file", "source_file"], "dir/SYN_F12_B3095_M18.dxf"),
    "declared_units_bool": _set(["file", "declared_units"], True),
    "declared_units_float": _set(["file", "declared_units"], 6.0),
    "declared_units_string": _set(["file", "declared_units"], "6"),
    "declared_units_null": _set(["file", "declared_units"], None),
    "file_bench_level_string": _set(["file", "declared_bench_level"], "3095"),
    "file_bench_level_bool": _set(["file", "declared_bench_level"], True),
    "phase_not_string": _set(["file", "phase"], 12),
    "bench_level_source_not_string": _set(["file", "bench_level_source"], 5),
    "pattern_ids_is_string": _set(["file", "pattern_ids"], "M18"),
    "pattern_ids_item_not_string": _set(["file", "pattern_ids"], [18]),
    "warnings_is_string": _set(["file", "warnings"], "NO_POLYGONS"),
    "warnings_item_not_string": _set(["file", "warnings"], [5]),
    "skipped_extra_key": _set(["file", "skipped", 0, "extra"], 1),
    "skipped_missing_reason": _drop(["file", "skipped", 0, "reason"]),
    "skipped_item_not_mapping": _set(["file", "skipped", 0], "UNSUPPORTED_ENTITY"),
    "polygons_is_mapping": _set(["file", "polygons"], {}),
    "polygon_missing_plan_area": _drop(["file", "polygons", 0, "plan_area_m2"]),
    "polygon_extra_alias_key": _set(["file", "polygons", 0, "area"], 1.0),
    "polygon_index_zero": _set(["file", "polygons", 0, "index"], 0),
    "polygon_index_not_sequential": _set(["file", "polygons", 0, "index"], 2),
    "polygon_index_bool": _set(["file", "polygons", 0, "index"], True),
    "polygon_id_not_from_stem": _set(["file", "polygons", 0, "instability_id"], "other#1"),
    "polygon_source_differs_from_file": _set(["file", "polygons", 0, "source_file"], "OTHER.dxf"),
    "polygon_layer_not_string": _set(["file", "polygons", 0, "layer"], 7),
    "polygon_bench_level_string": _set(["file", "polygons", 0, "declared_bench_level"], "3095"),
    "vertices_pair_instead_of_triplet": _set(["file", "polygons", 0, "vertices"], [[0, 0], [4, 0], [4, 4]]),
    "vertices_fewer_than_three": _set(["file", "polygons", 0, "vertices"], [[0, 0, 1], [4, 0, 2]]),
    "vertex_coordinate_bool": _set(["file", "polygons", 0, "vertices", 0, 0], True),
    "vertex_coordinate_nan": _set(["file", "polygons", 0, "vertices", 0, 1], float("nan")),
    "vertex_cota_inf": _set(["file", "polygons", 0, "vertices", 1, 2], float("inf")),
    "z_min_nan": _set(["file", "polygons", 0, "z_min"], float("nan")),
    "z_max_bool": _set(["file", "polygons", 0, "z_max"], True),
    "z_min_above_z_max": _set(["file", "polygons", 0, "z_min"], 3200.0),
    "plan_area_negative": _set(["file", "polygons", 0, "plan_area_m2"], -1.0),
    "plan_area_nan": _set(["file", "polygons", 0, "plan_area_m2"], float("nan")),
}


@pytest.mark.parametrize("mutate", list(MUTATIONS.values()), ids=list(MUTATIONS))
def test_decode_rejects_malformed_or_unknown_payload(mutate):
    payload = copy.deepcopy(BASE_PAYLOAD)
    mutate(payload)
    with pytest.raises(ValueError, match="INSTABILITY_FILE_INVALID"):
        decode_instability_file(payload)


def test_json_nan_literal_is_rejected_on_decode():
    text = json.dumps(BASE_PAYLOAD).replace("3095.0", "NaN", 1)
    with pytest.raises(ValueError, match="INSTABILITY_FILE_INVALID"):
        decode_instability_file(json.loads(text))


@pytest.mark.parametrize("bad", [None, [], "text", 42])
def test_decode_rejects_non_mapping_payload(bad):
    with pytest.raises(ValueError, match="INSTABILITY_FILE_INVALID"):
        decode_instability_file(bad)


def test_decode_never_runs_dxf_import_or_geometry(monkeypatch):
    def forbidden(*args, **kwargs):
        raise AssertionError("decode must not run importer or shapely geometry")

    monkeypatch.setattr(importer, "_plan_geometry", forbidden)
    monkeypatch.setattr(ezdxf, "readfile", forbidden)
    monkeypatch.setattr(shapely, "make_valid", forbidden)
    monkeypatch.setattr(shapely, "constrained_delaunay_triangles", forbidden)
    decoded = decode_instability_file(copy.deepcopy(BASE_PAYLOAD))
    assert decoded.polygons[0].instability_id == "SYN_F12_B3095_M18#1"


def test_encode_and_decode_do_not_mutate_inputs(real_files):
    file = real_files["F9"]
    snapshot = copy.deepcopy(file)
    payload = encode_instability_file(file)
    decode_instability_file(copy.deepcopy(payload))
    assert file == snapshot
    assert type(file.polygons) is tuple and type(file.polygons[0].vertices) is tuple


def test_codec_module_imports_no_ui_db_or_web_layers():
    tree = ast.parse(Path(codec.__file__).read_text(encoding="utf-8"))
    imported = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
            imported.add(node.module)
            imported.update(f"{node.module}.{alias.name}" for alias in node.names)
    forbidden = ("ui", "streamlit", "fastapi", "starlette", "pydantic", "sqlite3",
                 "api.database", "api.instability_db", "api.routers", "api.main")
    hits = sorted(m for m in imported if any(m == f or m.startswith(f + ".") for f in forbidden))
    assert hits == []


# ---------- overlay DTO ----------

OVERLAY_TOP_FIELDS = {"file_id", "polygons"}


def test_overlay_envelope_and_exact_polygon_fields(real_files):
    overlay = build_file_overlay(real_files["F12"], FILE_ID)
    assert set(overlay) == OVERLAY_TOP_FIELDS
    assert overlay["file_id"] == FILE_ID
    assert len(overlay["polygons"]) == 4
    for dto in overlay["polygons"]:
        assert set(dto) == OVERLAY_POLYGON_FIELDS
        assert dto["file_id"] == FILE_ID


def test_overlay_counts_and_f9_area_are_correct(real_files, source):
    f12 = build_file_overlay(real_files["F12"], FILE_ID)["polygons"]
    f9 = build_file_overlay(real_files["F9"], FILE_ID)["polygons"]
    assert len(f12) == 4
    assert len(f9) == 5
    assert all(dto["mesh"] is not None for dto in f9)
    polygon_four = next(dto for dto in f9 if dto["instability_id"] == "INES_F9_B2930_M33#4")
    if source == "real":
        assert polygon_four["plan_area_m2"] == pytest.approx(218.45, abs=0.01)
    else:
        expected = synthetic.shoelace_area(synthetic.F9_RINGS[synthetic.F9_CONCAVE_INDEX])
        assert expected == 720.0
        assert polygon_four["plan_area_m2"] == pytest.approx(expected, abs=1e-6)
        bowtie = next(dto for dto in f9 if dto["instability_id"] == "INES_F9_B2930_M33#2")
        assert bowtie["plan_area_m2"] == pytest.approx(2 * (16 * 16 / 4), abs=1e-6)


@pytest.mark.parametrize("name", ["F12", "F9"])
def test_overlay_is_plain_strict_json(real_files, name):
    overlay = build_file_overlay(real_files[name], FILE_ID)
    assert wire(overlay) == overlay
    json.dumps(overlay, allow_nan=False)


@pytest.mark.parametrize("name", ["F12", "F9"])
def test_overlay_vertices_are_original_xyz_exactly(real_files, name):
    overlay = build_file_overlay(real_files[name], FILE_ID)["polygons"]
    for dto, polygon in zip(overlay, real_files[name].polygons):
        assert dto["vertices"] == [list(v) for v in polygon.vertices]
        assert dto["z_min"] == polygon.z_min and dto["z_max"] == polygon.z_max
        assert dto["plan_area_m2"] == polygon.plan_area_m2
        assert dto["pattern_ids"] == list(real_files[name].pattern_ids)
        assert dto["phase"] == real_files[name].phase


@pytest.mark.parametrize("name", ["F12", "F9"])
def test_overlay_plan_parts_are_closed_rings_of_plan_geometry(real_files, name):
    overlay = build_file_overlay(real_files[name], FILE_ID)["polygons"]
    for dto, polygon in zip(overlay, real_files[name].polygons):
        geometry = plan_geometry(polygon)
        parts = list(geometry.geoms) if hasattr(geometry, "geoms") else [geometry]
        assert len(dto["plan_parts"]) == len(parts)
        for part_dto, part in zip(dto["plan_parts"], parts):
            exterior = [[x, y] for x, y in part.exterior.coords]
            assert part_dto["exterior"] == exterior
            assert part_dto["exterior"][0] == part_dto["exterior"][-1]
            assert part_dto["holes"] == [[[x, y] for x, y in ring.coords] for ring in part.interiors]


def _parts(dto):
    return [Polygon(part["exterior"], part["holes"]) for part in dto["plan_parts"]]


def assert_mesh_is_faithful(dto):
    """Triángulos cubren cada parte sin salir de ella; índices válidos y finitos; área total fiel."""
    parts = _parts(dto)
    mesh = dto["mesh"]
    assert mesh is not None
    count = len(mesh["vertices"])
    for vertex in mesh["vertices"]:
        assert len(vertex) == 3 and all(type(c) is float and math.isfinite(c) for c in vertex)
    per_part = [0.0] * len(parts)
    total = 0.0
    for face in mesh["faces"]:
        assert len(face) == 3 and len(set(face)) == 3
        assert all(type(i) is int and 0 <= i < count for i in face)
        triangle = Polygon([mesh["vertices"][i][:2] for i in face])
        assert triangle.area > 0
        owners = [k for k, part in enumerate(parts) if part.covers(triangle.representative_point())]
        assert len(owners) == 1, "cada triángulo debe pertenecer a una única parte"
        per_part[owners[0]] += triangle.area
        total += triangle.area
    for part, area in zip(parts, per_part):
        assert area == pytest.approx(part.area, abs=1e-3)
    assert total == pytest.approx(dto["plan_area_m2"], abs=1e-3)


@pytest.mark.parametrize("name", ["F12", "F9"])
def test_overlay_real_meshes_are_faithful_to_plan_parts(real_files, name):
    for dto in build_file_overlay(real_files[name], FILE_ID)["polygons"]:
        assert_mesh_is_faithful(dto)


def _oracle_z(vertices, x, y):
    best_distance, best_z = None, None
    for vx, vy, vz in vertices:
        distance = (vx - x) * (vx - x) + (vy - y) * (vy - y)
        if best_distance is None or distance < best_distance:
            best_distance, best_z = distance, vz
    return best_z


@pytest.mark.parametrize("name", ["F12", "F9"])
def test_mesh_z_is_nearest_original_xy_by_independent_oracle(real_files, name):
    for dto, polygon in zip(build_file_overlay(real_files[name], FILE_ID)["polygons"], real_files[name].polygons):
        for x, y, z in dto["mesh"]["vertices"]:
            assert z == _oracle_z(polygon.vertices, x, y)


@pytest.mark.parametrize("name", ["F12", "F9"])
def test_mesh_matches_presentation_trace_triangulation_exactly(real_files, name):
    for dto, polygon in zip(build_file_overlay(real_files[name], FILE_ID)["polygons"], real_files[name].polygons):
        trace = ui_mesh(polygon, 0.0)
        assert trace is not None
        assert dto["mesh"]["vertices"] == [[float(x), float(y), float(z)] for x, y, z in zip(trace.x, trace.y, trace.z)]
        assert dto["mesh"]["faces"] == [[int(i), int(j), int(k)] for i, j, k in zip(trace.i, trace.j, trace.k)]


def test_concave_polygon_mesh_covers_exactly_its_area():
    file = make_file([CONCAVE])
    dto = build_file_overlay(file, FILE_ID)["polygons"][0]
    assert dto["plan_area_m2"] == pytest.approx(7.0)
    assert_mesh_is_faithful(dto)


def test_keyhole_ring_keeps_hole_outside_mesh():
    file = make_file([KEYHOLE])
    dto = build_file_overlay(file, FILE_ID)["polygons"][0]
    assert len(dto["plan_parts"]) == 1
    assert len(dto["plan_parts"][0]["holes"]) == 1
    assert dto["plan_area_m2"] == pytest.approx(64.0)
    assert_mesh_is_faithful(dto)


def test_repaired_bowtie_becomes_two_parts_with_matching_areas():
    file = make_file([BOWTIE])
    dto = build_file_overlay(file, FILE_ID)["polygons"][0]
    assert len(dto["plan_parts"]) == 2
    assert sorted(part.area for part in _parts(dto)) == pytest.approx([4.0, 4.0])
    assert_mesh_is_faithful(dto)


def test_zero_area_polygon_has_explicit_null_mesh_and_no_parts():
    file = make_file([COLLINEAR])
    dto = build_file_overlay(file, FILE_ID)["polygons"][0]
    assert dto["mesh"] is None
    assert dto["plan_parts"] == []
    assert dto["plan_area_m2"] == 0.0
    assert "mesh" in dto


def test_empty_file_gives_empty_polygon_list():
    assert build_file_overlay(make_file([], warnings=("NO_POLYGONS",)), FILE_ID) == {
        "file_id": FILE_ID, "polygons": [],
    }


def test_large_absolute_coordinates_are_preserved_without_recentering():
    ring = translate(SQUARE, *OFFSET)
    file = make_file([ring])
    dto = build_file_overlay(file, FILE_ID)["polygons"][0]
    assert dto["vertices"] == [list(v) for v in ring]
    xs = {x for x, _, _ in dto["mesh"]["vertices"]}
    ys = {y for _, y, _ in dto["mesh"]["vertices"]}
    assert xs <= {v[0] for v in ring} and ys <= {v[1] for v in ring}
    assert min(xs) > 300000.0 and min(ys) > 6212000.0
    assert_mesh_is_faithful(dto)


def test_overlay_calls_plan_geometry_once_per_polygon(monkeypatch, real_files):
    calls = []
    original = importer._plan_geometry

    def counting(vertices):
        calls.append(len(vertices))
        return original(vertices)

    monkeypatch.setattr(importer, "_plan_geometry", counting)
    build_file_overlay(real_files["F9"], FILE_ID)
    assert len(calls) == len(real_files["F9"].polygons)


def test_overlay_does_not_mutate_inputs(real_files):
    file = real_files["F9"]
    snapshot = copy.deepcopy(file)
    build_file_overlay(file, FILE_ID)
    assert file == snapshot


@pytest.mark.parametrize("bad_id", [
    "", "not-a-uuid", FILE_ID.upper(), FILE_ID.replace("-", ""), "{" + FILE_ID + "}",
])
def test_overlay_requires_canonical_uuid_file_id(real_files, bad_id):
    with pytest.raises(ValueError, match="INSTABILITY_FILE_INVALID"):
        build_file_overlay(real_files["F12"], bad_id)


def test_overlay_rejects_non_finite_input():
    file = make_file([SQUARE])
    bad = replace(file, polygons=(replace(file.polygons[0], z_max=float("inf")),))
    with pytest.raises(ValueError, match="INSTABILITY_FILE_INVALID"):
        build_file_overlay(bad, FILE_ID)
