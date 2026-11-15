from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from api.instability_adapter import BenchGeometry, attach_bench_geometry, comparison_row_key
from api.routers.process import _extraction_to_dict
from core import instability_crossing as mod
from core.instability_import import InstabilityFile, InstabilityPolygon, import_instability_dxf, plan_geometry
from core.profile_compliance import compare_design_vs_asbuilt
from core.profile_extract import BenchParams, ExtractionResult
from core.section_cutter import SectionLine

TOL = {"bench_height": {"neg": 1.0, "pos": 1.0}, "face_angle": {"neg": 1.0, "pos": 1.0}, "berm_width": {"min": 7.0}}
DATA_INPUT = Path(__file__).resolve().parents[1] / "data-input"
F12_DXF = DATA_INPUT / "INES_F12_B3095_M18_M19.dxf"
F9_DXF = DATA_INPUT / "INES_F9_B2930_M33.dxf"
ABSENT = object()
MATCH_ROW = {"section": "S", "sector": "N", "type": "MATCH", "bench_num": 1, "bench_num_topo": 1, "level": "3095"}


def bench(toe: float = 3095, crest: float = 3110, a: float = 1, b: float = 3, number: int = 1,
          berm: float | None = 8) -> BenchParams:
    return BenchParams(number, crest, a, toe, b, crest - toe, 70, berm)


def geometry(params):
    return BenchGeometry(params.crest_distance, params.toe_distance, params.crest_elevation, params.toe_elevation)


def extraction(name, benches):
    return ExtractionResult(name, "N", list(benches))


def persisted(result):
    return json.loads(json.dumps(_extraction_to_dict(result)))


def persisted_rows(rows):
    return [{key: value for key, value in row.items() if key not in ("bench_design", "bench_real")} for row in rows]


def case(pairs):
    rows, design, topo = [], {}, {}
    for name, (design_benches, topo_benches) in pairs.items():
        d, t = extraction(name, design_benches), extraction(name, topo_benches)
        rows.extend(compare_design_vs_asbuilt(d, t, TOL))
        design[name], topo[name] = persisted(d), persisted(t)
    return rows, design, topo


def polygon(identifier="P", level=3095, x=0, z_min=3095, z_max=3110):
    return InstabilityPolygon(identifier, "f", "L", 1,
                              ((x, 0, z_min), (x + 10, 0, z_max), (x + 10, 10, z_max), (x, 10, z_min)),
                              z_min, z_max, 100, level)


def dxf_file(polygons, sha="a", level=3095):
    return InstabilityFile("f", sha, 6, None, level, None, (), tuple(polygons), (), ())


def section(name="S", azimuth=90):
    return SectionLine(name, np.array([5.0, 5.0]), azimuth, 100)


def expect_core_parity(sections, original_rows, adapted_rows, files):
    expected = mod.build_instability_crossing(sections, original_rows, files)
    actual = mod.build_instability_crossing(sections, adapted_rows, files)
    assert actual.fingerprint == expected.fingerprint
    assert actual == expected
    return actual


def test_comparison_row_key_matches_literal_vectors():
    cases = [
        ({"section": "S-01", "type": "MATCH", "bench_num": 1, "bench_num_topo": 2, "level": "85"},
         '["S-01","MATCH",1,2,"85"]'),
        ({"section": "S-01", "type": "MISSING", "bench_num": 3, "bench_num_topo": None, "level": "70"},
         '["S-01","MISSING",3,null,"70"]'),
        ({"section": "S-01", "type": "EXTRA", "bench_num": 999, "bench_num_topo": 4, "level": "103"},
         '["S-01","EXTRA",999,4,"103"]'),
        ({"section": "Sección Ñ", "type": "MATCH", "bench_num": 1, "bench_num_topo": 1, "level": "85"},
         '["Sección Ñ","MATCH",1,1,"85"]'),
        ({"section": "S", "type": "MATCH", "bench_num": 1, "bench_num_topo": 1, "level": 85},
         '["S","MATCH",1,1,85]'),
    ]
    for row, expected in cases:
        assert comparison_row_key(row) == expected


def test_comparison_row_key_keeps_source_strings_and_sentinels():
    spaced = dict(MATCH_ROW, section=" S ")
    assert comparison_row_key(spaced) == '[" S ","MATCH",1,1,"3095"]'
    assert comparison_row_key(spaced) != comparison_row_key(MATCH_ROW)
    extra = {"section": "S", "type": "EXTRA", "bench_num": 999, "bench_num_topo": 4, "level": "103"}
    assert comparison_row_key(extra) == '["S","EXTRA",999,4,"103"]'


def test_comparison_row_key_does_not_collide_on_pipe_characters():
    left = {"section": "A|B", "type": "C", "bench_num": 1, "bench_num_topo": 1, "level": "1"}
    right = {"section": "A", "type": "B|C", "bench_num": 1, "bench_num_topo": 1, "level": "1"}
    assert comparison_row_key(left) == '["A|B","C",1,1,"1"]'
    assert comparison_row_key(right) == '["A","B|C",1,1,"1"]'
    assert comparison_row_key(left) != comparison_row_key(right)


@pytest.mark.parametrize(("field", "value"), [
    ("bench_num", True), ("bench_num_topo", False), ("bench_num", 1.0), ("bench_num", float("nan")),
    ("bench_num_topo", float("inf")), ("bench_num_topo", "1"), ("section", ["S"]), ("type", {"x": 1}),
    ("level", True), ("level", float("nan")),
])
def test_comparison_row_key_rejects_non_identity_values(field, value):
    with pytest.raises(ValueError):
        comparison_row_key(dict(MATCH_ROW, **{field: value}))


def test_comparison_row_key_rejects_non_mapping_rows():
    row: Any = None
    with pytest.raises(TypeError):
        comparison_row_key(row)


def test_persisted_rows_reconstruct_core_flags_with_original_objects():
    design = [bench(3095, 3110, 1, 3, 1), bench(3110, 3125, 2, 2, 2), bench(3125, 3140, 6, 9, 3)]
    topo = [bench(3095, 3110, 1, 3, 1), bench(3150, 3165, 1, 3, 4)]
    rows, design_map, topo_map = case({"S": (design, topo)})
    assert {row["type"] for row in rows} == {"MATCH", "MISSING", "EXTRA"}
    adapted = attach_bench_geometry(persisted_rows(rows), design_map, topo_map)
    result = expect_core_parity([section()], rows, adapted, [dxf_file([polygon()])])
    assert any(flag.affected for flag in result.bench_flags)


def test_multi_section_parity_keeps_order_with_accented_and_pipe_names():
    first, second = "Sección Ñ|A", "B"
    rows, design_map, topo_map = case({
        first: ([bench(3095, 3110, 1, 3, 1)], [bench(3095, 3110, 1, 3, 1)]),
        second: ([bench(3095, 3110, 1, 3, 1)], [bench(3095, 3110, 1, 3, 1, berm=None), bench(3150, 3165, 1, 3, 4)]),
    })
    adapted = attach_bench_geometry(persisted_rows(rows), design_map, topo_map)
    assert [row["section"] for row in adapted] == [row["section"] for row in rows]
    result = expect_core_parity([section(first), section(second)], rows, adapted, [dxf_file([polygon()])])
    assert {flag.section for flag in result.bench_flags} == {first, second}


def test_attach_copies_rows_in_order_without_mutating_inputs():
    rows, design_map, topo_map = case({
        "S": ([bench(3095, 3110, 1, 3, 1), bench(3125, 3140, 6, 9, 3)], [bench(3095, 3110, 1, 3, 1)]),
    })
    stripped = persisted_rows(rows)
    before = copy.deepcopy((stripped, design_map, topo_map))
    adapted = attach_bench_geometry(stripped, design_map, topo_map)
    assert (stripped, design_map, topo_map) == before
    assert len(adapted) == len(stripped)
    for out, source in zip(adapted, stripped):
        assert out is not source
        assert set(out) - set(source) == {"bench_design", "bench_real"}
        assert {key: out[key] for key in source} == source


def test_none_inputs_yield_empty_output_or_unresolved_rows():
    assert attach_bench_geometry(None, None, None) == []
    assert attach_bench_geometry([], {}, {}) == []
    row = {"section": "S", "sector": "N", "type": "MISSING", "bench_num": 1, "bench_num_topo": None, "level": "3095"}
    assert attach_bench_geometry([row], None, None) == [dict(row, bench_design=None, bench_real=None)]


def test_missing_row_uses_design_geometry_only():
    design = [bench(3095, 3110, 1, 3, 1), bench(3125, 3140, 6, 9, 3)]
    rows, design_map, topo_map = case({"S": (design, [bench(3095, 3110, 1, 3, 1)])})
    adapted = attach_bench_geometry(persisted_rows(rows), design_map, topo_map)
    missing = [row for row in adapted if row["type"] == "MISSING"]
    assert missing
    for row in missing:
        source = next(b for b in design if b.bench_number == row["bench_num"])
        assert row["bench_design"] == geometry(source)
        assert row["bench_real"] is None


def test_extra_rows_resolve_topo_by_bench_num_topo_not_sentinel():
    topo = [bench(3095, 3110, 1, 3, 1), bench(3150, 3165, 2, 4, 4), bench(3170, 3185, 5, 7, 5)]
    rows, design_map, topo_map = case({"S": ([bench(3095, 3110, 1, 3, 1)], topo)})
    adapted = attach_bench_geometry(persisted_rows(rows), design_map, topo_map)
    extras = [row for row in adapted if row["type"] == "EXTRA"]
    assert {row["bench_num_topo"] for row in extras} == {4, 5}
    assert all(row["bench_num"] == 999 for row in extras)
    for row in extras:
        source = next(b for b in topo if b.bench_number == row["bench_num_topo"])
        assert row["bench_real"] == geometry(source)
        assert row["bench_design"] is None


@pytest.mark.parametrize("side", ["design", "topo"])
def test_match_with_missing_counterpart_clears_both_sides(side):
    rows, design_map, topo_map = case({"S": ([bench(3095, 3110, 1, 3, 1)], [bench(3095, 3110, 1, 3, 1)])})
    empty = persisted(extraction("S", []))
    if side == "design":
        design_map = {"S": empty}
    else:
        topo_map = {"S": empty}
    adapted = attach_bench_geometry(persisted_rows(rows), design_map, topo_map)
    assert [row["type"] for row in adapted] == ["MATCH"]
    assert adapted[0]["bench_design"] is None and adapted[0]["bench_real"] is None
    result = mod.build_instability_crossing([section()], adapted, [dxf_file([polygon()])])
    assert result.bench_flags == ()
    assert "ROW_WITHOUT_BENCH_GEOMETRY" in result.warnings


def test_duplicate_bench_number_in_serialized_payload_is_never_flagged():
    rows, design_map, topo_map = case({
        "S": ([bench(3095, 3110, 1, 3, 1)], [bench(3095, 3110, 1, 3, 1), bench(3095, 3110, 1, 3, 1)]),
    })
    original = mod.build_instability_crossing([section()], rows, [dxf_file([polygon()])])
    adapted = attach_bench_geometry(persisted_rows(rows), design_map, topo_map)
    assert {row["type"] for row in rows} == {"MATCH", "EXTRA"}
    assert original.bench_flags
    assert all(row["bench_design"] is None and row["bench_real"] is None for row in adapted)
    assert mod.build_instability_crossing([section()], adapted, [dxf_file([polygon()])]).bench_flags == ()


@pytest.mark.parametrize("side", ["design", "topo"])
def test_duplicate_payload_number_rejects_only_that_lookup(side):
    dup = [bench(3095, 3110, 1, 3, 1), bench(3110, 3125, 2, 4, 2), bench(3125, 3140, 6, 9, 2)]
    clean = [bench(3095, 3110, 1, 3, 1), bench(3110, 3125, 2, 4, 2)]
    design_map = {"S": persisted(extraction("S", dup if side == "design" else clean))}
    topo_map = {"S": persisted(extraction("S", dup if side == "topo" else clean))}
    rows = [
        dict(MATCH_ROW, bench_num=1, bench_num_topo=1),
        dict(MATCH_ROW, bench_num=2, bench_num_topo=2, level="3110"),
    ]
    adapted = attach_bench_geometry(rows, design_map, topo_map)
    assert adapted[0]["bench_design"] == geometry(clean[0]) and adapted[0]["bench_real"] == geometry(clean[0])
    assert adapted[1]["bench_design"] is None and adapted[1]["bench_real"] is None


def test_identical_row_identities_are_all_unresolved_not_first_joined():
    benches = [bench(3095, 3110, 1, 3, 1), bench(3110, 3125, 2, 4, 2)]
    rows, design_map, topo_map = case({"S": (benches, list(benches))})
    stripped = persisted_rows(rows)
    stripped.append(dict(next(row for row in stripped if row["bench_num"] == 1)))
    adapted = attach_bench_geometry(stripped, design_map, topo_map)
    duplicated = [row for row in adapted if row["bench_num"] == 1]
    assert len(duplicated) == 2
    assert all(row["bench_design"] is None and row["bench_real"] is None for row in duplicated)
    other = next(row for row in adapted if row["bench_num"] == 2)
    assert other["bench_design"] == geometry(benches[1]) and other["bench_real"] == geometry(benches[1])


@pytest.mark.parametrize("value", [ABSENT, None, True, 1.5, "1", float("nan")])
def test_invalid_bench_identity_invalidates_its_section_only(value):
    benches = [bench(3095, 3110, 1, 3, 1)]
    rows, design_map, topo_map = case({"S": (benches, benches), "T": (benches, benches)})
    corrupt = design_map["S"]["benches"][0]
    if value is ABSENT:
        del corrupt["bench_number"]
    else:
        corrupt["bench_number"] = value
    adapted = attach_bench_geometry(persisted_rows(rows), design_map, topo_map)
    by_section = {row["section"]: row for row in adapted}
    assert by_section["S"]["bench_design"] is None and by_section["S"]["bench_real"] is None
    assert by_section["T"]["bench_design"] == geometry(benches[0])
    assert by_section["T"]["bench_real"] == geometry(benches[0])


@pytest.mark.parametrize("value", [ABSENT, None, True, 1.5, "1", float("nan")])
def test_invalid_bench_identity_is_never_defaulted_to_zero(value):
    rows, design_map, topo_map = case({"S": ([bench(3095, 3110, 1, 3, 0)], [bench(3095, 3110, 1, 3, 0)])})
    assert [row["type"] for row in rows] == ["MATCH"]
    corrupt = design_map["S"]["benches"][0]
    if value is ABSENT:
        del corrupt["bench_number"]
    else:
        corrupt["bench_number"] = value
    adapted = attach_bench_geometry(persisted_rows(rows), design_map, topo_map)
    assert adapted[0]["bench_design"] is None and adapted[0]["bench_real"] is None


@pytest.mark.parametrize("name", ["Other", None, " S"])
def test_payload_section_name_contradiction_invalidates_section(name):
    benches = [bench(3095, 3110, 1, 3, 1)]
    rows, design_map, topo_map = case({"S": (benches, benches)})
    design_map["S"]["section_name"] = name
    adapted = attach_bench_geometry(persisted_rows(rows), design_map, topo_map)
    assert adapted[0]["bench_design"] is None and adapted[0]["bench_real"] is None


@pytest.mark.parametrize("field", ["crest_distance", "toe_distance", "crest_elevation", "toe_elevation"])
@pytest.mark.parametrize("value", [ABSENT, None, "1.0", True, float("nan"), float("inf")])
def test_invalid_geometry_is_unresolved_and_never_zero_filled(field, value):
    benches = [bench(3095, 3110, 1, 3, 1)]
    rows, design_map, topo_map = case({"S": (benches, benches)})
    payload_bench = topo_map["S"]["benches"][0]
    if value is ABSENT:
        del payload_bench[field]
    else:
        payload_bench[field] = value
    adapted = attach_bench_geometry(persisted_rows(rows), design_map, topo_map)
    assert adapted[0]["bench_design"] is None and adapted[0]["bench_real"] is None


@pytest.mark.parametrize("value", [float("nan"), float("inf")])
def test_real_nonfinite_geometry_from_extraction_is_unresolved(value):
    rows, design_map, topo_map = case({"S": ([], [bench(3095, 3110, 1, 3, 1), bench(3150, 3165, value, 3, 4)])})
    assert [row["type"] for row in rows] == ["EXTRA", "EXTRA"]
    adapted = attach_bench_geometry(persisted_rows(rows), design_map, topo_map)
    by_topo = {row["bench_num_topo"]: row for row in adapted}
    assert by_topo[4]["bench_real"] is None and by_topo[4]["bench_design"] is None
    assert by_topo[1]["bench_real"] == BenchGeometry(1, 3, 3110, 3095)


def test_zero_and_negative_elevations_are_valid_geometry():
    cold = bench(toe=-5, crest=0, a=0, b=-2, number=1)
    rows, design_map, topo_map = case({"S": ([cold], [cold])})
    adapted = attach_bench_geometry(persisted_rows(rows), design_map, topo_map)
    assert adapted[0]["bench_real"] == BenchGeometry(0, -2, 0, -5)
    assert adapted[0]["bench_design"] == BenchGeometry(0, -2, 0, -5)
    result = expect_core_parity([section()], rows, adapted, [dxf_file([polygon(level=-5, z_min=-5, z_max=0)])])
    assert result.bench_flags[0].affected


def test_berm_width_none_is_not_read_as_geometry():
    cold = bench(3095, 3110, 1, 3, 1, berm=None)
    rows, design_map, topo_map = case({"S": ([cold], [cold])})
    adapted = attach_bench_geometry(persisted_rows(rows), design_map, topo_map)
    assert adapted[0]["bench_design"] == geometry(cold) and adapted[0]["bench_real"] == geometry(cold)
    result = expect_core_parity([section()], rows, adapted, [dxf_file([polygon()])])
    assert result.bench_flags[0].affected


@pytest.mark.parametrize("changes", [
    {"bench_num": True}, {"bench_num_topo": False}, {"bench_num_topo": "1"}, {"bench_num": 1.0},
    {"bench_num": float("nan")}, {"bench_num_topo": None}, {"type": "UNKNOWN"}, {"type": None},
    {"section": None}, {"section": 7}, {"level": True}, {"level": float("nan")},
    {"type": "MISSING", "bench_num_topo": 1}, {"type": "EXTRA", "bench_num_topo": True},
])
def test_malformed_row_metadata_is_unresolved_without_inventing_geometry(changes):
    design_map = {"S": persisted(extraction("S", [bench(3095, 3110, 1, 3, 1)]))}
    topo_map = {"S": persisted(extraction("S", [bench(3095, 3110, 1, 3, 1)]))}
    row = dict(MATCH_ROW, **changes)
    adapted = attach_bench_geometry([row], design_map, topo_map)
    out = adapted[0]
    assert out["bench_design"] is None and out["bench_real"] is None
    assert set(out) == set(row) | {"bench_design", "bench_real"}
    assert all(out[key] is value for key, value in row.items())


@pytest.mark.parametrize("value", [None, "S", ["S"]])
def test_non_mapping_rows_are_rejected(value):
    with pytest.raises(TypeError):
        attach_bench_geometry([value], {}, {})


@pytest.mark.parametrize(("path", "expected_polygons"), [(F12_DXF, 4), (F9_DXF, 5)])
def test_real_dxf_polygons_keep_core_parity_without_skips(path, expected_polygons):
    assert path.exists()
    dxf = import_instability_dxf(str(path))
    assert len(dxf.polygons) == expected_polygons
    sections, pairs = [], {}
    for index, instability in enumerate(dxf.polygons):
        point = plan_geometry(instability).representative_point()
        name = f"P{index}"
        line = SectionLine(name, np.array([point.x, point.y]), 30, 400)
        crossing = next(c for c in mod.cross_sections_with_instabilities([line], [instability])
                        if c.d_start < 0 < c.d_end)
        real = bench(toe=instability.z_min, crest=instability.z_max, a=crossing.d_start, b=crossing.d_end, number=1)
        sections.append(line)
        pairs[name] = ([real], [real])
    rows, design_map, topo_map = case(pairs)
    adapted = attach_bench_geometry(persisted_rows(rows), design_map, topo_map)
    result = expect_core_parity(sections, rows, adapted, [dxf])
    assert len(result.bench_flags) == expected_polygons
    assert any(flag.affected for flag in result.bench_flags)
