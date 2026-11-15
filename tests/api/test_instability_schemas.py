"""B3b: strict HTTP schemas for instability files, overlays, row bindings and storage states.

Real inputs come from the B3a codec, the real DXF importer and the core crossing contract.
No FastAPI server is started; these tests only validate the Pydantic contract.
"""
from __future__ import annotations

import copy
import dataclasses
import json
import uuid
from pathlib import Path

import numpy as np
import pytest
from pydantic import ValidationError

from api.instability_adapter import comparison_row_key
from api.instability_codec import build_file_overlay
from api.instability_schemas import (
    STORAGE_SCHEMA_VERSION,
    InstabilityBenchFlag,
    InstabilityCrossing,
    InstabilityErrorResponse,
    InstabilityFileSummary,
    InstabilityFilesResponse,
    InstabilityIssue,
    InstabilityManifest,
    InstabilityManifestEntry,
    InstabilityMesh,
    InstabilityOverlayResponse,
    InstabilityPlanPart,
    InstabilityPolygonOverlay,
    InstabilityPreviewFile,
    InstabilityPreviewResponse,
    InstabilityRowBinding,
    InstabilityRowIdentity,
    InstabilitySkipped,
    InstabilityStorageResponse,
    InstabilitySummary,
    InstabilityVersions,
    parse_manifest_entries,
)
from core import instability_crossing as crossing_core
from core.instability_crossing import CROSSING_VERSION
from core.instability_import import IMPORTER_VERSION, import_instability_dxf, plan_geometry
from core.profile_compliance import compare_design_vs_asbuilt
from core.profile_extract import BenchParams, ExtractionResult
from core.section_cutter import SectionLine

ROOT = Path(__file__).resolve().parents[2]
REAL_DXF = {
    "F12": ROOT / "data-input" / "INES_F12_B3095_M18_M19.dxf",
    "F9": ROOT / "data-input" / "INES_F9_B2930_M33.dxf",
}
FILE_ID = str(uuid.UUID("6f1c0d4e-2b7a-4c1e-9a55-3d2e8f0b7c11"))
HEX = "a" * 64
OTHER_HEX = "b" * 64
NON_FINITE = (float("nan"), float("inf"), float("-inf"))
TOL = {"bench_height": {"neg": 1.0, "pos": 1.0}, "face_angle": {"neg": 1.0, "pos": 1.0}, "berm_width": {"min": 7.0}}

SQUARE_RING = [[0.0, 0.0], [4.0, 0.0], [4.0, 4.0], [0.0, 4.0], [0.0, 0.0]]
SQUARE_VERTICES = [[0.0, 0.0, 3095.0], [4.0, 0.0, 3100.0], [4.0, 4.0, 3110.0], [0.0, 4.0, 3105.0]]


# ---------------------------------------------------------------------------
# Payload factories (valid baselines; tests mutate copies)
# ---------------------------------------------------------------------------


def _without(payload, key):
    out = copy.deepcopy(payload)
    del out[key]
    return out


def _with(payload, **changes):
    out = copy.deepcopy(payload)
    out.update(changes)
    return out


def versions_payload():
    return {"importer": IMPORTER_VERSION, "crossing": CROSSING_VERSION, "storage": STORAGE_SCHEMA_VERSION}


def manifest_entry(units=None, bench_level=None):
    return {"units": units, "bench_level": bench_level}


def skipped_payload():
    return {"entity_type": "LINE", "layer": "0", "reason": "UNSUPPORTED_ENTITY"}


def file_payload():
    return {
        "id": FILE_ID,
        "source_file": "SYN_F12_B3095_M18.dxf",
        "sha256": HEX,
        "size_bytes": 2048,
        "importer_version": IMPORTER_VERSION,
        "import_options": manifest_entry(),
        "phase": "F12",
        "pattern_ids": ["M18"],
        "declared_units": 6,
        "declared_bench_level": 3095.0,
        "bench_level_source": "filename",
        "n_polygons": 1,
        "plan_area_m2_total": 16.0,
        "warnings": [],
        "skipped": [],
        "uploaded_at": None,
    }


def files_payload():
    return {"revision": HEX, "files": [file_payload()]}


def plan_part_payload():
    return {"exterior": copy.deepcopy(SQUARE_RING), "holes": []}


def mesh_payload():
    return {"vertices": copy.deepcopy(SQUARE_VERTICES), "faces": [[0, 1, 2], [0, 2, 3]]}


def polygon_payload():
    return {
        "file_id": FILE_ID,
        "instability_id": "SYN_F12_B3095_M18#1",
        "source_file": "SYN_F12_B3095_M18.dxf",
        "layer": "INES",
        "index": 1,
        "phase": "F12",
        "pattern_ids": ["M18"],
        "declared_bench_level": 3095.0,
        "z_min": 3095.0,
        "z_max": 3110.0,
        "plan_area_m2": 16.0,
        "vertices": copy.deepcopy(SQUARE_VERTICES),
        "plan_parts": [plan_part_payload()],
        "mesh": mesh_payload(),
    }


def overlay_payload():
    return {"revision": HEX, "polygons": [polygon_payload()]}


def crossing_payload():
    return {
        "section": "S",
        "instability_id": "SYN_F12_B3095_M18#1",
        "d_start": -4.0,
        "d_end": 2.5,
        "length_m": 6.5,
        "z_min": 3095.0,
        "z_max": 3110.0,
    }


def identity_payload(level="3095"):
    return {"section": "S", "type": "MATCH", "bench_num": 1, "bench_num_topo": 1, "level": level}


def binding_payload(identity=None):
    identity = identity_payload() if identity is None else identity
    return {"row_index": 0, "row_key": comparison_row_key(identity), "identity": identity,
            "evaluation_state": "EVALUATED"}


def flag_payload():
    return {
        "row_index": 0,
        "row_key": comparison_row_key(identity_payload()),
        "section": "S",
        "bench_num": 1,
        "row_type": "MATCH",
        "level": "3095",
        "affected": True,
        "instability_ids": ["SYN_F12_B3095_M18#1"],
        "overlap_m": 3.4,
        "declared_level_matches": True,
    }


def summary_payload():
    return {
        "status": "AVAILABLE",
        "n_files": 1,
        "n_instabilities": 1,
        "plan_area_m2_total": 16.0,
        "n_sections_crossed": 1,
        "n_benches_affected": 1,
        "n_benches_evaluated": 2,
        "n_unsampled": 0,
        "mean_bench_score_affected": 40.0,
        "mean_bench_score_unaffected": None,
    }


def not_available_summary():
    return {
        "status": "NOT_AVAILABLE",
        "n_files": None,
        "n_instabilities": None,
        "plan_area_m2_total": None,
        "n_sections_crossed": None,
        "n_benches_affected": None,
        "n_benches_evaluated": None,
        "n_unsampled": None,
        "mean_bench_score_affected": None,
        "mean_bench_score_unaffected": None,
    }


def current_payload():
    return {
        "storage_state": "CURRENT",
        "reasons": [],
        "files_revision": HEX,
        "analysis_revision": OTHER_HEX,
        "fingerprint": HEX,
        "summary": summary_payload(),
        "bench_flags": [flag_payload()],
        "crossings": [crossing_payload()],
        "row_bindings": [binding_payload()],
        "unsampled_instability_ids": [],
        "warnings": [],
        "versions": versions_payload(),
    }


def stale_payload():
    return {
        "storage_state": "STALE",
        "reasons": ["FILES_CHANGED"],
        "files_revision": HEX,
        "analysis_revision": OTHER_HEX,
        "fingerprint": None,
        "summary": None,
        "bench_flags": None,
        "crossings": None,
        "row_bindings": None,
        "unsampled_instability_ids": [],
        "warnings": ["MESHES_CHANGED"],
        "versions": versions_payload(),
    }


def not_available_payload():
    return {
        "storage_state": "NOT_AVAILABLE",
        "reasons": ["NO_SNAPSHOT"],
        "files_revision": HEX,
        "analysis_revision": None,
        "fingerprint": None,
        "summary": None,
        "bench_flags": None,
        "crossings": None,
        "row_bindings": None,
        "unsampled_instability_ids": [],
        "warnings": [],
        "versions": versions_payload(),
    }


def issue_payload():
    return {"index": 0, "source_file": "SYN_F12_B3095_M18.dxf", "code": "UNITS_UNKNOWN",
            "message": "Unidades desconocidas: confirme antes de aplicar"}


def preview_file_payload():
    return {"index": 0, "file": file_payload(), "overlay": [polygon_payload()], "issues": [], "can_apply": True}


def preview_response_payload():
    return {"files": [preview_file_payload()], "issues": [], "can_apply": True}


def error_payload():
    return {"code": "PAYLOAD_TOO_LARGE", "message": "Lote demasiado grande", "issues": []}


MODEL_CASES = [
    (InstabilityManifestEntry, manifest_entry),
    (InstabilityManifest, lambda: {"entries": [manifest_entry()]}),
    (InstabilityVersions, versions_payload),
    (InstabilitySkipped, skipped_payload),
    (InstabilityFileSummary, file_payload),
    (InstabilityFilesResponse, files_payload),
    (InstabilityPlanPart, plan_part_payload),
    (InstabilityMesh, mesh_payload),
    (InstabilityPolygonOverlay, polygon_payload),
    (InstabilityOverlayResponse, overlay_payload),
    (InstabilityCrossing, crossing_payload),
    (InstabilityBenchFlag, flag_payload),
    (InstabilityRowIdentity, identity_payload),
    (InstabilityRowBinding, binding_payload),
    (InstabilitySummary, summary_payload),
    (InstabilityStorageResponse, current_payload),
    (InstabilityIssue, issue_payload),
    (InstabilityPreviewFile, preview_file_payload),
    (InstabilityPreviewResponse, preview_response_payload),
    (InstabilityErrorResponse, error_payload),
]
MODEL_IDS = [cls.__name__ for cls, _ in MODEL_CASES]


def real_summary_payload(instance, raw: bytes):
    return {
        "id": FILE_ID,
        "source_file": instance.source_file,
        "sha256": instance.sha256,
        "size_bytes": len(raw),
        "importer_version": IMPORTER_VERSION,
        "import_options": manifest_entry(),
        "phase": instance.phase,
        "pattern_ids": list(instance.pattern_ids),
        "declared_units": instance.declared_units,
        "declared_bench_level": instance.declared_bench_level,
        "bench_level_source": instance.bench_level_source,
        "n_polygons": len(instance.polygons),
        "plan_area_m2_total": sum(p.plan_area_m2 for p in instance.polygons),
        "warnings": list(instance.warnings),
        "skipped": [dict(item) for item in instance.skipped],
        "uploaded_at": None,
    }


# ---------------------------------------------------------------------------
# Real data fixtures
# ---------------------------------------------------------------------------


@pytest.fixture(scope="module")
def real_files():
    missing = [str(path) for path in REAL_DXF.values() if not path.exists()]
    if missing:
        pytest.skip(f"real DXF file not present: {missing}")
    return {name: import_instability_dxf(str(path)) for name, path in REAL_DXF.items()}


def _bench(toe=3095, crest=3110, a: float = 1, b: float = 3, number=1):
    return BenchParams(number, crest, a, toe, b, crest - toe, 70, 8)


def _rows(design, real, name="S"):
    return compare_design_vs_asbuilt(ExtractionResult(name, "N", design), ExtractionResult(name, "N", real), TOL)


@pytest.fixture(scope="module")
def real_crossing(real_files):
    """Real F12 polygon crossed by a real section, evaluated by the core contract."""
    instability = real_files["F12"]
    polygon = instability.polygons[2]
    point = plan_geometry(polygon).representative_point()
    section = SectionLine("S", np.array([point.x, point.y]), 30, 400)
    hit = next(c for c in crossing_core.cross_sections_with_instabilities([section], [polygon])
               if c.d_start < 0 < c.d_end)
    a, b = hit.d_start / 2, hit.d_end / 2
    rows = _rows([_bench(a=a, b=b), _bench(3110, 3125, a, b, 2)], [_bench(a=a, b=b), _bench(3110, 3125, a, b, 2)])
    result = crossing_core.build_instability_crossing([section], rows, [instability])
    return result, rows, [instability]


def _core_storage_payload(result, rows, files):
    flags = []
    for flag in result.bench_flags:
        item = dataclasses.asdict(flag)
        item["instability_ids"] = list(flag.instability_ids)
        item["row_key"] = comparison_row_key(rows[flag.row_index])
        flags.append(item)
    bindings = []
    for index, row in enumerate(rows):
        identity = {name: row.get(name) for name in ("section", "type", "bench_num", "bench_num_topo", "level")}
        bindings.append({"row_index": index, "row_key": comparison_row_key(row), "identity": identity,
                         "evaluation_state": "EVALUATED"})
    return {
        "storage_state": "CURRENT",
        "reasons": [],
        "files_revision": HEX,
        "analysis_revision": OTHER_HEX,
        "fingerprint": result.fingerprint,
        "summary": crossing_core.summarize_instability_crossing(result, rows, files),
        "bench_flags": flags,
        "crossings": [dataclasses.asdict(c) for c in result.crossings],
        "row_bindings": bindings,
        "unsampled_instability_ids": list(result.unsampled_instability_ids),
        "warnings": list(result.warnings),
        "versions": versions_payload(),
    }


# ---------------------------------------------------------------------------
# Constants and base payloads
# ---------------------------------------------------------------------------


def test_storage_schema_version_is_frozen():
    assert STORAGE_SCHEMA_VERSION == "instability-storage.v1"


@pytest.mark.parametrize(("cls", "factory"), MODEL_CASES, ids=MODEL_IDS)
def test_base_payload_is_valid(cls, factory):
    cls.model_validate(factory())


@pytest.mark.parametrize(("cls", "factory"), MODEL_CASES, ids=MODEL_IDS)
def test_unknown_key_is_rejected_at_every_level(cls, factory):
    with pytest.raises(ValidationError):
        cls.model_validate(_with(factory(), unexpected=1))


@pytest.mark.parametrize(("cls", "factory"), MODEL_CASES, ids=MODEL_IDS)
def test_every_field_is_required_without_fabricated_defaults(cls, factory):
    payload = factory()
    for key in payload:
        with pytest.raises(ValidationError):
            cls.model_validate(_without(payload, key))


def test_nested_plan_part_and_mesh_reject_unknown_keys():
    with pytest.raises(ValidationError):
        InstabilityPlanPart.model_validate(_with(plan_part_payload(), extra=[]))
    with pytest.raises(ValidationError):
        InstabilityMesh.model_validate(_with(mesh_payload(), normals=[]))


# ---------------------------------------------------------------------------
# Real codec output through the schemas
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("name", ["F12", "F9"])
def test_real_codec_overlay_validates_and_round_trips_exactly(real_files, name):
    overlay = build_file_overlay(real_files[name], FILE_ID)
    model = InstabilityOverlayResponse.model_validate({"revision": HEX, "polygons": overlay["polygons"]})
    dumped = model.model_dump(mode="json")
    assert json.loads(json.dumps(dumped, allow_nan=False)) == dumped
    assert dumped["polygons"] == overlay["polygons"]
    assert InstabilityOverlayResponse.model_validate(dumped) == model


def test_real_overlays_pass_all_nine_meshes(real_files):
    polygons = []
    for instability in real_files.values():
        polygons += build_file_overlay(instability, FILE_ID)["polygons"]
    model = InstabilityOverlayResponse(revision=HEX, polygons=polygons)
    assert len(model.polygons) == 9
    assert sum(polygon.mesh is not None for polygon in model.polygons) == 9


@pytest.mark.parametrize("name", ["F12", "F9"])
def test_real_file_summary_validates_from_importer_output(real_files, name):
    raw = REAL_DXF[name].read_bytes()
    summary = InstabilityFileSummary.model_validate(real_summary_payload(real_files[name], raw))
    assert summary.size_bytes == len(raw)
    assert summary.n_polygons == len(real_files[name].polygons)


def test_real_f9_warning_and_zero_declared_units_survive(real_files):
    raw = REAL_DXF["F9"].read_bytes()
    payload = real_summary_payload(real_files["F9"], raw)
    assert "PLAN_POLYGON_REPAIRED" in payload["warnings"]
    dumped = InstabilityFileSummary.model_validate(_with(payload, declared_units=0)).model_dump(mode="json")
    assert dumped["declared_units"] == 0 and type(dumped["declared_units"]) is int


# ---------------------------------------------------------------------------
# Numbers: bool, NaN/Inf and numeric strings are never coerced
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("value", [True, False, "3095.0", "3095", None, *NON_FINITE])
@pytest.mark.parametrize("field", ["z_min", "z_max", "plan_area_m2"])
def test_polygon_numbers_reject_bool_strings_and_non_finite(field, value):
    with pytest.raises(ValidationError):
        InstabilityPolygonOverlay.model_validate(_with(polygon_payload(), **{field: value}))


@pytest.mark.parametrize("value", [True, *NON_FINITE])
def test_declared_bench_level_rejects_bool_and_non_finite(value):
    with pytest.raises(ValidationError):
        InstabilityPolygonOverlay.model_validate(_with(polygon_payload(), declared_bench_level=value))


def test_integer_geometry_is_accepted_and_keeps_its_type():
    payload = polygon_payload()
    payload.update(
        vertices=[[0, 0, 3095], [4, 0, 3100], [4, 4, 3110]],
        z_min=3095,
        z_max=3110,
        plan_area_m2=8,
        plan_parts=[{"exterior": [[0, 0], [4, 0], [4, 4], [0, 0]], "holes": []}],
        mesh={"vertices": [[0, 0, 3095], [4, 0, 3100], [4, 4, 3110]], "faces": [[0, 1, 2]]},
    )
    dumped = InstabilityPolygonOverlay.model_validate(payload).model_dump(mode="json")
    assert dumped["vertices"][0] == [0, 0, 3095]
    assert type(dumped["vertices"][0][2]) is int
    assert type(dumped["z_min"]) is int


def test_float_geometry_keeps_float_type():
    dumped = InstabilityPolygonOverlay.model_validate(polygon_payload()).model_dump(mode="json")
    assert type(dumped["z_min"]) is float and dumped["z_min"] == 3095.0


# ---------------------------------------------------------------------------
# File identity and manifest
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("bad_id", [
    FILE_ID.upper(), "{" + FILE_ID + "}", FILE_ID.replace("-", ""), "urn:uuid:" + FILE_ID,
    "not-a-uuid", 123, None,
])
@pytest.mark.parametrize("cls, factory", [
    (InstabilityPolygonOverlay, polygon_payload),
    (InstabilityFileSummary, file_payload),
])
def test_file_id_must_be_canonical_uuid(cls, factory, bad_id):
    with pytest.raises(ValidationError):
        cls.model_validate(_with(factory(), file_id=bad_id) if cls is InstabilityPolygonOverlay
                           else _with(factory(), id=bad_id))


@pytest.mark.parametrize("bad_sha", ["A" * 64, "a" * 63, "a" * 65, "g" * 64, HEX + "\n"])
def test_sha256_must_be_lowercase_hex_64(bad_sha):
    with pytest.raises(ValidationError):
        InstabilityFileSummary.model_validate(_with(file_payload(), sha256=bad_sha))


@pytest.mark.parametrize("bad_revision", ["A" * 64, "a" * 63, None])
def test_revision_must_be_lowercase_hex_64(bad_revision):
    with pytest.raises(ValidationError):
        InstabilityFilesResponse.model_validate(_with(files_payload(), revision=bad_revision))


@pytest.mark.parametrize("bad_size", [-1, True, 1.0, "10"])
def test_size_bytes_is_non_negative_strict_int(bad_size):
    with pytest.raises(ValidationError):
        InstabilityFileSummary.model_validate(_with(file_payload(), size_bytes=bad_size))


@pytest.mark.parametrize("source", [None, "user", "filename"])
def test_bench_level_source_accepts_only_literals_or_null(source):
    model = InstabilityFileSummary.model_validate(_with(file_payload(), bench_level_source=source))
    assert model.bench_level_source == source


@pytest.mark.parametrize("source", ["auto", "FILENAME", ""])
def test_bench_level_source_rejects_other_values(source):
    with pytest.raises(ValidationError):
        InstabilityFileSummary.model_validate(_with(file_payload(), bench_level_source=source))


@pytest.mark.parametrize("units", [None, 1, 24])
def test_manifest_units_accept_null_or_1_to_24(units):
    assert InstabilityManifestEntry.model_validate(manifest_entry(units=units)).units == units


@pytest.mark.parametrize("units", [0, 25, -1, True, False, "3", 3.0])
def test_manifest_units_reject_out_of_range_bool_and_non_int(units):
    with pytest.raises(ValidationError):
        InstabilityManifestEntry.model_validate(manifest_entry(units=units))


@pytest.mark.parametrize("bench_level", [True, False, "3095", *NON_FINITE])
def test_manifest_bench_level_rejects_bool_string_and_non_finite(bench_level):
    with pytest.raises(ValidationError):
        InstabilityManifestEntry.model_validate(manifest_entry(bench_level=bench_level))


def test_manifest_accepts_unknown_units_as_null_and_sixteen_entries():
    entries = [manifest_entry() for _ in range(16)]
    assert len(parse_manifest_entries(entries)) == 16
    assert InstabilityManifest.model_validate({"entries": entries}).entries[0].units is None


@pytest.mark.parametrize("count", [0, 17])
def test_manifest_list_is_bounded_to_one_to_sixteen_entries(count):
    entries = [manifest_entry() for _ in range(count)]
    with pytest.raises(ValidationError):
        parse_manifest_entries(entries)
    with pytest.raises(ValidationError):
        InstabilityManifest.model_validate({"entries": entries})


def test_manifest_entry_requires_both_keys_without_defaults():
    with pytest.raises(ValidationError):
        InstabilityManifestEntry.model_validate({"units": None})
    with pytest.raises(ValidationError):
        InstabilityManifestEntry.model_validate({"bench_level": None})


# ---------------------------------------------------------------------------
# Overlay polygon and mesh geometry
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("index", [0, -1, True, 1.0])
def test_polygon_index_is_strict_positive_int(index):
    with pytest.raises(ValidationError):
        InstabilityPolygonOverlay.model_validate(_with(polygon_payload(), index=index))


def test_polygon_z_order_and_area_bounds():
    with pytest.raises(ValidationError):
        InstabilityPolygonOverlay.model_validate(_with(polygon_payload(), z_min=3110.0, z_max=3095.0))
    with pytest.raises(ValidationError):
        InstabilityPolygonOverlay.model_validate(_with(polygon_payload(), plan_area_m2=-0.1))
    InstabilityPolygonOverlay.model_validate(_with(polygon_payload(), z_min=3100.0, z_max=3100.0))
    InstabilityPolygonOverlay.model_validate(_with(polygon_payload(), plan_area_m2=0.0))


@pytest.mark.parametrize("vertices", [
    [[0.0, 0.0, 1.0], [1.0, 0.0, 1.0]],
    [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0]],
    [[0.0, 0.0, 1.0, 2.0], [1.0, 0.0, 1.0], [1.0, 1.0, 1.0]],
])
def test_polygon_vertices_need_at_least_three_xyz_triples(vertices):
    with pytest.raises(ValidationError):
        InstabilityPolygonOverlay.model_validate(_with(polygon_payload(), vertices=vertices))


def test_polygon_allows_null_mesh_and_empty_plan_parts():
    payload = _with(polygon_payload(), mesh=None, plan_parts=[])
    model = InstabilityPolygonOverlay.model_validate(payload)
    assert model.mesh is None and model.plan_parts == []


@pytest.mark.parametrize("ring", [
    [[0.0, 0.0], [4.0, 0.0], [4.0, 4.0], [0.0, 4.0]],
    [[0.0, 0.0], [4.0, 0.0], [0.0, 0.0]],
    [[0.0, 0.0], [4.0, 0.0], [4.0, 4.0], [0.0, 4.0], [1.0, 0.0]],
])
def test_plan_ring_must_be_closed_with_at_least_four_coordinates(ring):
    with pytest.raises(ValidationError):
        InstabilityPlanPart.model_validate({"exterior": ring, "holes": []})


def test_plan_hole_must_also_be_closed_and_may_be_empty():
    with pytest.raises(ValidationError):
        InstabilityPlanPart.model_validate({"exterior": SQUARE_RING, "holes": [[[1.0, 1.0], [2.0, 1.0], [2.0, 2.0]]]})
    InstabilityPlanPart.model_validate({"exterior": SQUARE_RING, "holes": []})


MESH_BAD_FACES = [
    ("out_of_range", [[0, 1, 4]]),
    ("negative", [[0, 1, -1]]),
    ("repeated_in_face", [[0, 0, 1]]),
    ("bool_index", [[True, 1, 2]]),
    ("float_index", [[0.0, 1.0, 2.0]]),
    ("two_indices", [[0, 1]]),
    ("no_faces", []),
]


@pytest.mark.parametrize(("label", "faces"), MESH_BAD_FACES, ids=[label for label, _ in MESH_BAD_FACES])
def test_mesh_faces_must_be_distinct_in_range_strict_ints(label, faces):
    with pytest.raises(ValidationError):
        InstabilityMesh.model_validate({"vertices": copy.deepcopy(SQUARE_VERTICES), "faces": faces})


@pytest.mark.parametrize("bad_vertex", [[*NON_FINITE[:1], 0.0, 0.0], [0.0, NON_FINITE[1], 0.0],
                                        [0.0, 0.0, NON_FINITE[2]], [True, 0.0, 0.0], [0.0, 0.0],
                                        [0.0, 0.0, 0.0, 0.0]])
def test_mesh_vertices_must_be_finite_numeric_xyz(bad_vertex):
    vertices = copy.deepcopy(SQUARE_VERTICES)
    vertices[0] = bad_vertex
    with pytest.raises(ValidationError):
        InstabilityMesh.model_validate({"vertices": vertices, "faces": [[0, 1, 2]]})


def test_mesh_needs_at_least_three_vertices():
    with pytest.raises(ValidationError):
        InstabilityMesh.model_validate({"vertices": SQUARE_VERTICES[:2], "faces": [[0, 1, 1]]})


def test_mesh_with_valid_triangles_is_accepted():
    model = InstabilityMesh.model_validate(mesh_payload())
    assert [list(face) for face in model.faces] == [[0, 1, 2], [0, 2, 3]]


@pytest.mark.parametrize("bad_layer", [None, 3])
def test_overlay_text_fields_stay_strings(bad_layer):
    with pytest.raises(ValidationError):
        InstabilityPolygonOverlay.model_validate(_with(polygon_payload(), layer=bad_layer))


def test_overlay_response_requires_revision_and_polygons_list():
    with pytest.raises(ValidationError):
        InstabilityOverlayResponse.model_validate({"revision": HEX, "polygons": {}})


# ---------------------------------------------------------------------------
# Crossings
# ---------------------------------------------------------------------------


def test_crossing_accepts_zero_length_and_equal_bounds():
    InstabilityCrossing.model_validate(_with(crossing_payload(), d_start=1.0, d_end=1.0, length_m=0.0))


@pytest.mark.parametrize("payload_changes", [
    {"d_start": 3.0, "d_end": 2.0},
    {"length_m": -0.5},
    {"z_min": 3111.0, "z_max": 3110.0},
    {"d_start": True},
    {"length_m": False},
    {"z_max": float("nan")},
    {"d_end": float("inf")},
])
def test_crossing_rejects_inverted_ranges_negative_length_and_non_finite(payload_changes):
    with pytest.raises(ValidationError):
        InstabilityCrossing.model_validate(_with(crossing_payload(), **payload_changes))


# ---------------------------------------------------------------------------
# Bench flags and row bindings
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("affected", [None, 1, 0, "true"])
def test_bench_flag_affected_is_strict_bool_never_null(affected):
    with pytest.raises(ValidationError):
        InstabilityBenchFlag.model_validate(_with(flag_payload(), affected=affected))


def test_bench_flag_false_and_null_optional_values_are_preserved():
    payload = _with(flag_payload(), affected=False, instability_ids=[], overlap_m=None,
                    declared_level_matches=False)
    dumped = InstabilityBenchFlag.model_validate(payload).model_dump(mode="json")
    assert dumped["affected"] is False
    assert dumped["overlap_m"] is None
    assert dumped["declared_level_matches"] is False


@pytest.mark.parametrize("changes", [
    {"affected": False, "instability_ids": ["P#1"], "overlap_m": None},
    {"affected": False, "instability_ids": [], "overlap_m": 1.0},
    {"affected": True, "instability_ids": [], "overlap_m": 1.0},
    {"affected": True, "instability_ids": ["P#1"], "overlap_m": None},
])
def test_bench_flag_hit_fields_must_agree_with_affected(changes):
    with pytest.raises(ValidationError):
        InstabilityBenchFlag.model_validate(_with(flag_payload(), **changes))


@pytest.mark.parametrize("overlap", [-0.1, *NON_FINITE[:2], True])
def test_bench_flag_overlap_must_be_non_negative_finite_number(overlap):
    with pytest.raises(ValidationError):
        InstabilityBenchFlag.model_validate(_with(flag_payload(), overlap_m=overlap))


@pytest.mark.parametrize("changes", [{"row_index": -1}, {"row_index": True}, {"bench_num": "1"},
                                     {"bench_num": True}, {"row_key": None}])
def test_bench_flag_identity_fields_are_strict(changes):
    with pytest.raises(ValidationError):
        InstabilityBenchFlag.model_validate(_with(flag_payload(), **changes))


@pytest.mark.parametrize("level", ["3095", 3095, 3095.0, None])
def test_row_identity_level_keeps_its_original_type(level):
    dumped = InstabilityRowIdentity.model_validate(identity_payload(level=level)).model_dump(mode="json")
    assert dumped["level"] == level
    assert type(dumped["level"]) is type(level)


@pytest.mark.parametrize("level", [True, *NON_FINITE])
def test_row_identity_level_rejects_bool_and_non_finite(level):
    with pytest.raises(ValidationError):
        InstabilityRowIdentity.model_validate(identity_payload(level=level))


@pytest.mark.parametrize("changes", [{"bench_num": "1"}, {"bench_num_topo": True}, {"type": 3}])
def test_row_identity_never_coerces_strings_or_bools(changes):
    payload = _with(identity_payload(), **changes)
    with pytest.raises(ValidationError):
        InstabilityRowIdentity.model_validate(payload)


def test_row_binding_flat_null_identity_is_valid_and_preserved():
    identity = {"section": None, "type": None, "bench_num": None, "bench_num_topo": None, "level": None}
    binding = InstabilityRowBinding.model_validate(binding_payload(identity))
    dumped = binding.model_dump(mode="json")
    assert dumped["row_key"] == "[null,null,null,null,null]"
    assert dumped["identity"] == identity


def test_row_binding_keeps_unicode_section_names_and_matching_key():
    identity = identity_payload()
    identity["section"] = "SECCIÓN Ñ-1"
    dumped = InstabilityRowBinding.model_validate(binding_payload(identity)).model_dump(mode="json")
    assert dumped["identity"]["section"] == "SECCIÓN Ñ-1"
    assert "SECCIÓN Ñ-1" in dumped["row_key"]
    assert dumped["row_key"] == comparison_row_key(identity)


@pytest.mark.parametrize("row_key", [
    '["X","MATCH",1,1,"3095"]',
    '["S", "MATCH", 1, 1, "3095"]',
    '["S","MATCH",1.0,1,"3095"]',
    "S|MATCH|1|1|3095",
])
def test_row_binding_key_must_be_the_canonical_compact_identity(row_key):
    payload = binding_payload()
    payload["row_key"] = row_key
    with pytest.raises(ValidationError):
        InstabilityRowBinding.model_validate(payload)


@pytest.mark.parametrize("state", ["evaluated", "NO", "NOT_EVALUATED", None])
def test_row_binding_evaluation_state_is_closed(state):
    with pytest.raises(ValidationError):
        InstabilityRowBinding.model_validate(_with(binding_payload(), evaluation_state=state))


@pytest.mark.parametrize("state", ["EVALUATED", "UNEVALUABLE", "AMBIGUOUS"])
def test_row_binding_accepts_each_closed_state(state):
    InstabilityRowBinding.model_validate(_with(binding_payload(), evaluation_state=state))


def test_row_binding_index_is_non_negative_strict_int():
    with pytest.raises(ValidationError):
        InstabilityRowBinding.model_validate(_with(binding_payload(), row_index=-1))


# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------


def test_summary_not_available_from_core_is_all_null():
    core_summary = crossing_core.summarize_instability_crossing(None, None, None)
    model = InstabilitySummary.model_validate(core_summary)
    assert model.status == "NOT_AVAILABLE"


def test_summary_not_available_rejects_any_metric():
    with pytest.raises(ValidationError):
        InstabilitySummary.model_validate(_with(not_available_summary(), n_files=1))


def test_summary_available_allows_null_means_and_counts():
    InstabilitySummary.model_validate(_with(summary_payload(), n_unsampled=None, mean_bench_score_affected=None))


@pytest.mark.parametrize("changes", [
    {"status": "available"},
    {"n_files": -1},
    {"n_files": True},
    {"plan_area_m2_total": -1.0},
    {"mean_bench_score_affected": float("nan")},
    {"mean_bench_score_unaffected": float("inf")},
])
def test_summary_rejects_invalid_status_counts_and_means(changes):
    with pytest.raises(ValidationError):
        InstabilitySummary.model_validate(_with(summary_payload(), **changes))


# ---------------------------------------------------------------------------
# Storage states
# ---------------------------------------------------------------------------


def test_current_storage_accepts_contract_payload():
    model = InstabilityStorageResponse.model_validate(current_payload())
    assert model.storage_state == "CURRENT"


@pytest.mark.parametrize("field", ["analysis_revision", "fingerprint", "summary", "bench_flags",
                                   "crossings", "row_bindings"])
def test_current_requires_every_snapshot_field_non_null(field):
    with pytest.raises(ValidationError):
        InstabilityStorageResponse.model_validate(_with(current_payload(), **{field: None}))


def test_current_requires_available_summary():
    with pytest.raises(ValidationError):
        InstabilityStorageResponse.model_validate(_with(current_payload(), summary=not_available_summary()))


@pytest.mark.parametrize("field, value", [
    ("fingerprint", HEX), ("summary", summary_payload()), ("bench_flags", []),
    ("crossings", []), ("row_bindings", []),
])
@pytest.mark.parametrize("state_payload", [stale_payload, not_available_payload], ids=["STALE", "NOT_AVAILABLE"])
def test_stale_or_unavailable_never_publishes_snapshot_fields(state_payload, field, value):
    with pytest.raises(ValidationError):
        InstabilityStorageResponse.model_validate(_with(state_payload(), **{field: value}))


@pytest.mark.parametrize("state_payload", [stale_payload, not_available_payload], ids=["STALE", "NOT_AVAILABLE"])
def test_stale_or_unavailable_must_have_empty_unsampled_list(state_payload):
    with pytest.raises(ValidationError):
        InstabilityStorageResponse.model_validate(_with(state_payload(), unsampled_instability_ids=["P#1"]))


def test_stale_keeps_reasons_warnings_and_analysis_revision_without_flags():
    model = InstabilityStorageResponse.model_validate(stale_payload())
    assert model.reasons == ["FILES_CHANGED"] and model.warnings == ["MESHES_CHANGED"]
    assert model.analysis_revision == OTHER_HEX
    assert model.bench_flags is None


def test_not_available_accepts_null_analysis_revision_and_reasons():
    model = InstabilityStorageResponse.model_validate(not_available_payload())
    assert model.storage_state == "NOT_AVAILABLE" and model.analysis_revision is None


@pytest.mark.parametrize("state", ["current", "Stale", "UNKNOWN", None])
def test_storage_state_is_closed_literal(state):
    with pytest.raises(ValidationError):
        InstabilityStorageResponse.model_validate(_with(current_payload(), storage_state=state))


@pytest.mark.parametrize("changes", [{"files_revision": "A" * 64}, {"files_revision": None},
                                     {"fingerprint": "f" * 63}])
def test_storage_revisions_are_hex64(changes):
    with pytest.raises(ValidationError):
        InstabilityStorageResponse.model_validate(_with(current_payload(), **changes))


def test_storage_versions_require_all_three_keys():
    versions = versions_payload()
    del versions["storage"]
    with pytest.raises(ValidationError):
        InstabilityStorageResponse.model_validate(_with(current_payload(), versions=versions))


def test_storage_unsampled_and_warnings_must_be_lists_of_text():
    with pytest.raises(ValidationError):
        InstabilityStorageResponse.model_validate(_with(current_payload(), warnings=None))
    with pytest.raises(ValidationError):
        InstabilityStorageResponse.model_validate(_with(current_payload(), unsampled_instability_ids=[1]))


def test_real_core_crossing_validates_as_current_storage(real_crossing):
    result, rows, files = real_crossing
    assert result.status == "AVAILABLE" and result.bench_flags and result.crossings
    model = InstabilityStorageResponse.model_validate(_core_storage_payload(result, rows, files))
    assert model.fingerprint == result.fingerprint
    assert model.summary.status == "AVAILABLE"
    assert [flag.affected for flag in model.bench_flags] == [flag.affected for flag in result.bench_flags]
    assert all(isinstance(flag.level, str) for flag in model.bench_flags)


def test_real_core_storage_serializes_to_strict_json(real_crossing):
    result, rows, files = real_crossing
    dumped = InstabilityStorageResponse.model_validate(
        _core_storage_payload(result, rows, files)).model_dump(mode="json")
    text = json.dumps(dumped, allow_nan=False)
    assert json.loads(text) == dumped
    assert len(dumped["row_bindings"]) == len(rows)


def test_real_core_flags_and_crossings_validate_one_by_one(real_crossing):
    result, rows, files = real_crossing
    flags = _core_storage_payload(result, rows, files)["bench_flags"]
    assert len(flags) == len(result.bench_flags) > 0
    for flag_dict in flags:
        InstabilityBenchFlag.model_validate(flag_dict)
    for crossing in result.crossings:
        InstabilityCrossing.model_validate(dataclasses.asdict(crossing))


def test_core_summary_available_validates_with_real_numbers(real_crossing):
    result, rows, files = real_crossing
    summary = crossing_core.summarize_instability_crossing(result, rows, files)
    model = InstabilitySummary.model_validate(summary)
    assert model.n_instabilities == summary["n_instabilities"]


# ---------------------------------------------------------------------------
# Preview and error models
# ---------------------------------------------------------------------------


def test_issue_index_and_text_fields_are_strict():
    with pytest.raises(ValidationError):
        InstabilityIssue.model_validate(_with(issue_payload(), index=-1))
    with pytest.raises(ValidationError):
        InstabilityIssue.model_validate(_with(issue_payload(), message=None))


def test_preview_file_applies_only_with_file_and_polygons():
    preview = InstabilityPreviewFile.model_validate(preview_file_payload())
    assert preview.can_apply is True and len(preview.overlay) == 1


@pytest.mark.parametrize("changes", [
    {"file": None},
    {"overlay": None},
    {"overlay": []},
])
def test_preview_file_cannot_apply_without_file_or_polygons(changes):
    with pytest.raises(ValidationError):
        InstabilityPreviewFile.model_validate(_with(preview_file_payload(), **changes))


def test_preview_file_may_block_with_unknown_units_or_unsafe_geometry():
    blocked = _with(preview_file_payload(), file=None, overlay=None, can_apply=False)
    assert InstabilityPreviewFile.model_validate(blocked).can_apply is False
    unknown = _with(preview_file_payload(), overlay=None, can_apply=False)
    assert InstabilityPreviewFile.model_validate(unknown).overlay is None


@pytest.mark.parametrize("changes", [
    {"overlay": [_with(polygon_payload(), file_id=str(uuid.UUID(int=1)))]},
    {"overlay": [polygon_payload(), polygon_payload()]},
])
def test_preview_overlay_must_match_file_id_and_polygon_count(changes):
    with pytest.raises(ValidationError):
        InstabilityPreviewFile.model_validate(_with(preview_file_payload(), **changes))


def test_preview_can_apply_is_strict_bool():
    with pytest.raises(ValidationError):
        InstabilityPreviewFile.model_validate(_with(preview_file_payload(), can_apply=1))
    with pytest.raises(ValidationError):
        InstabilityPreviewResponse.model_validate(_with(preview_response_payload(), can_apply="true"))


def test_preview_response_applies_only_when_every_file_applies():
    with pytest.raises(ValidationError):
        InstabilityPreviewResponse.model_validate(_with(preview_response_payload(), files=[]))
    blocked_file = _with(preview_file_payload(), file=None, overlay=None, can_apply=False)
    with pytest.raises(ValidationError):
        InstabilityPreviewResponse.model_validate(_with(preview_response_payload(), files=[blocked_file]))
    response = InstabilityPreviewResponse.model_validate(
        _with(preview_response_payload(), files=[blocked_file], can_apply=False))
    assert response.can_apply is False


def test_preview_with_real_f9_overlay_validates(real_files):
    raw = REAL_DXF["F9"].read_bytes()
    overlay = build_file_overlay(real_files["F9"], FILE_ID)
    payload = {
        "files": [{"index": 0, "file": real_summary_payload(real_files["F9"], raw),
                   "overlay": overlay["polygons"], "issues": [], "can_apply": True}],
        "issues": [],
        "can_apply": True,
    }
    model = InstabilityPreviewResponse.model_validate(payload)
    assert len(model.files[0].overlay) == 5


def test_error_response_requires_code_message_and_issue_list():
    model = InstabilityErrorResponse.model_validate(error_payload())
    assert model.code == "PAYLOAD_TOO_LARGE"
    with pytest.raises(ValidationError):
        InstabilityErrorResponse.model_validate(_without(error_payload(), "issues"))
    with pytest.raises(ValidationError):
        InstabilityErrorResponse.model_validate(_with(error_payload(), code=413))


def test_skipped_entries_require_exact_text_fields():
    with pytest.raises(ValidationError):
        InstabilitySkipped.model_validate({"entity_type": "LINE", "layer": None, "reason": "X"})


def test_versions_are_plain_text_and_strict():
    with pytest.raises(ValidationError):
        InstabilityVersions.model_validate(_with(versions_payload(), storage=1))
