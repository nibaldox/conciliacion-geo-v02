"""Bench-level instability crossing contracts."""
from __future__ import annotations

from dataclasses import FrozenInstanceError, replace
from pathlib import Path

import numpy as np
import pytest
from shapely.geometry import LineString
from shapely.ops import unary_union

from core import instability_crossing as mod
from core.config import INSTABILITY
from core.instability_import import InstabilityFile, InstabilityPolygon, import_instability_dxf, plan_geometry
from core.profile_compliance import compare_design_vs_asbuilt
from core.profile_extract import BenchParams, ExtractionResult
from core.section_cutter import SectionLine, azimuth_to_direction

TOL = {"bench_height": {"neg": 1.0, "pos": 1.0}, "face_angle": {"neg": 1.0, "pos": 1.0}, "berm_width": {"min": 7.0}}


def bench(toe=3095, crest=3110, a=1, b=3, number=1):
    return BenchParams(number, crest, a, toe, b, crest-toe, 70, 8)


def rows(design, real, name="S"):
    return compare_design_vs_asbuilt(ExtractionResult(name, "N", design), ExtractionResult(name, "N", real), TOL)


def polygon(identifier="P", level=3095, x=0):
    return InstabilityPolygon(identifier, "f", "L", 1, ((x, 0, 3095), (x+10, 0, 3110), (x+10, 10, 3110), (x, 10, 3095)), 3095, 3110, 100, level)


def file(polys, sha="a", level=3095):
    return InstabilityFile("f", sha, 6, None, level, None, (), tuple(polys), (), ())


def section(azimuth=90):
    return SectionLine("S", np.array([5., 5.]), azimuth, 100)


def crossing(identifier="P", start=0, end=5, lo=3095, hi=3110, name="S"):
    return mod.SectionCrossing(name, identifier, start, end, end-start, lo, hi)


def flags(r, c, p=None, et=.5, bt=1):
    return mod.flag_benches(r, c, [polygon()] if p is None else p, elevation_tolerance_m=et, bench_level_tolerance_m=bt)


def test_hit_metadata_and_no_mutation():
    r = rows([bench()], [bench()])
    before = [dict(row) for row in r]
    f, = flags(r, [crossing()])
    assert (f.row_index, f.section, f.bench_num, f.row_type, f.level) == (0, r[0]['section'], r[0]['bench_num'], r[0]['type'], r[0]['level'])
    assert (f.affected, f.instability_ids, f.overlap_m, f.declared_level_matches) == (True, ('P',), 2, True)
    assert r == before and all(a.keys() == b.keys() for a, b in zip(r, before))


@pytest.mark.parametrize('c,expected', [(crossing(lo=3094.5, hi=3095.5), False), (crossing(lo=3095, hi=3095.5001), True), (crossing(start=4, end=6), False), (crossing(name='other'), False)])
def test_boundaries(c, expected):
    f, = flags(rows([bench()], [bench()]), [c])
    assert f.affected is expected
    if not expected:
        assert f.overlap_m is None and f.declared_level_matches is None


def test_upper_bench_and_vertical_face():
    f, = flags(rows([bench(3110, 3125)], [bench(3110, 3125)]), [crossing()])
    assert not f.affected and f.overlap_m is None and f.declared_level_matches is None
    f, = flags(rows([bench(a=2, b=2)], [bench(a=2, b=2)]), [crossing()])
    assert f.affected and f.overlap_m == 0


def test_missing_and_extra_rows():
    r = rows([bench()], [bench(3125, 3140), bench(3150, 3165)])
    assert sorted(x['type'] for x in r) == ['EXTRA', 'EXTRA', 'MISSING']
    ff = flags(r, [crossing(lo=3090, hi=3170)])
    assert all(x.affected for x in ff)
    assert len({x.row_index for x in ff}) == 3
    assert all(x.bench_num == 999 for x in ff if x.row_type == 'EXTRA')


def test_unevaluable_and_warnings():
    r = rows([bench()], [bench()])
    r += [{'section': 'S'}, {'section': 'S', 'bench_real': bench(a=float('nan'))}]
    assert len(flags(r, [])) == 1
    result = mod.build_instability_crossing([section()], r, [file([polygon()])])
    assert 'ROW_WITHOUT_BENCH_GEOMETRY' in result.warnings


def test_multiple_and_declared_levels():
    r = rows([bench()], [bench()])
    cs = [crossing('P'), crossing('Q', start=2, end=4)]
    f, = flags(r, cs, [polygon(), polygon('Q', 3100)])
    assert f.instability_ids == ('P', 'Q') and f.overlap_m == 2 and f.declared_level_matches is False
    assert flags(r, [crossing()], [polygon(level=None)])[0].declared_level_matches is None
    result = mod.build_instability_crossing([section()], r, [file([polygon(level=3100)])])
    assert 'DECLARED_BENCH_LEVEL_MISMATCH' in result.warnings


def test_builder_availability_fingerprint_and_defaults():
    for fs in (None, [], [file([])]):
        result = mod.build_instability_crossing(None, None, fs)
        assert result.status == 'NOT_AVAILABLE' and result.crossings == result.bench_flags == result.unsampled_instability_ids == result.warnings == ()
    r = rows([bench()], [bench()])
    fs = [file([polygon()]), file([polygon('Q', x=100)], sha='b')]
    result = mod.build_instability_crossing([section()], r, fs)
    assert result.status == 'AVAILABLE' and result.unsampled_instability_ids == ('Q',)
    assert 'INSTABILITY_NOT_SAMPLED' in result.warnings
    fp = result.fingerprint
    assert len(fp) == 64 and int(fp, 16) >= 0
    assert fp == mod.build_instability_crossing([section()], r, fs[::-1]).fingerprint
    assert fp == mod.build_instability_crossing([section()], r, fs, elevation_tolerance_m=INSTABILITY.elevation_tolerance_m, bench_level_tolerance_m=INSTABILITY.bench_level_tolerance_m).fingerprint
    assert fp != mod.build_instability_crossing([section()], r, fs, elevation_tolerance_m=2).fingerprint
    assert fp != mod.build_instability_crossing([section()], r, [replace(fs[0], sha256='c'), fs[1]]).fingerprint
    assert fp != mod.build_instability_crossing([section()], r, [replace(fs[0], declared_bench_level=2), fs[1]]).fingerprint
    assert fp != mod.build_instability_crossing([section(45)], r, fs).fingerprint
    rr = rows([bench()], [bench(a=2)])
    assert fp != mod.build_instability_crossing([section()], rr, fs).fingerprint
    with pytest.raises(FrozenInstanceError):
        result.status = 'bad'
    with pytest.raises(FrozenInstanceError):
        result.bench_flags[0].affected = False


def test_real_dxf_benches():
    path = Path(__file__).resolve().parents[1] / 'data-input' / 'INES_F12_B3095_M18_M19.dxf'
    if not path.exists():
        pytest.skip('real DXF file not present')
    f = import_instability_dxf(str(path))
    p = f.polygons[2]
    pt = plan_geometry(p).representative_point()
    s = SectionLine('S', np.array([pt.x, pt.y]), 30, 400)
    c = next(c for c in mod.cross_sections_with_instabilities([s], [p]) if c.d_start < 0 < c.d_end)
    a, b = c.d_start / 2, c.d_end / 2
    r = rows([bench(a=a,b=b), bench(3110,3125,a,b,2)], [bench(a=a,b=b), bench(3110,3125,a,b,2)])
    result = mod.build_instability_crossing([s], r, [f])
    by_level = {flag.level: flag for flag in result.bench_flags}
    assert by_level['3095'].affected and by_level['3095'].declared_level_matches is True
    assert not by_level['3110'].affected


@pytest.mark.parametrize(('hits', 'expected'), [
    ([('P', 0, 5), ('Q', 2, 4)], 2),
    ([('P', 0, 5), ('P', 0, 5)], 2),
    ([('P', 0, 1.5), ('Q', 2, 3)], 1.5),
    ([('P', -10, 10)], 2),
    ([('P', 0, 1), ('Q', 1, 3)], 2),
])
def test_overlap_is_union_length_of_clipped_intervals(hits, expected):
    face = bench(a=1, b=3)
    r = rows([face], [face])
    f, = flags(r, [crossing(identifier, start, end) for identifier, start, end in hits], [polygon(), polygon('Q')])
    assert f.affected and f.overlap_m == pytest.approx(expected)
    assert f.overlap_m <= 2


def test_real_overlapping_polygons_use_union_length():
    path = Path(__file__).resolve().parents[1] / 'data-input' / 'INES_F12_B3095_M18_M19.dxf'
    if not path.exists():
        pytest.skip('real DXF file not present')
    f = import_instability_dxf(str(path))
    p2, p3 = f.polygons[1], f.polygons[2]
    point = plan_geometry(p2).intersection(plan_geometry(p3)).representative_point()
    section = SectionLine('S', np.array([point.x, point.y]), 30, 400)
    direction = azimuth_to_direction(30)
    segment = LineString([section.origin[:2] - 200 * direction, section.origin[:2] + 200 * direction])
    expected = segment.intersection(unary_union([plan_geometry(p2), plan_geometry(p3)])).length
    naive = sum(c.length_m for c in mod.cross_sections_with_instabilities([section], [p2, p3]))
    assert naive > expected + 1
    r = rows([bench(a=-200, b=200)], [bench(a=-200, b=200)])
    result = mod.build_instability_crossing([section], r, [replace(f, polygons=(p2, p3))])
    flag, = result.bench_flags
    assert flag.overlap_m == pytest.approx(expected, abs=1e-6)
    assert flag.overlap_m <= 400


def flat_polygon(identifier='F', z=3100, level=3095, x=0, span=0):
    return InstabilityPolygon(identifier, 'f', 'L', 1, ((x, 0, z), (x + 10, 0, z), (x + 10, 10, z + span), (x, 10, z)),
                              z, z + span, 100, level)


def build(r, polys):
    return mod.build_instability_crossing([section()], r, [file(polys)])


def test_flat_footprint_inside_bench_height_is_not_evaluated():
    r = rows([bench(toe=3095, crest=3105)], [bench(toe=3095, crest=3105)])
    result = build(r, [flat_polygon()])
    assert result.bench_flags == ()
    assert 'UNEVALUABLE_FLAT_FOOTPRINT' in result.warnings and 'FLAT_INSTABILITY_GEOMETRY' in result.warnings
    assert 'ROW_WITHOUT_BENCH_GEOMETRY' not in result.warnings


def test_flat_footprint_outside_bench_height_is_not_affected():
    r = rows([bench(toe=3110, crest=3125)], [bench(toe=3110, crest=3125)])
    result = build(r, [flat_polygon()])
    flag, = result.bench_flags
    assert flag.affected is False and flag.overlap_m is None and flag.instability_ids == ()
    assert 'UNEVALUABLE_FLAT_FOOTPRINT' not in result.warnings


def test_flat_footprint_with_valid_3d_hit_still_affects_bench():
    r = rows([bench(toe=3095, crest=3105)], [bench(toe=3095, crest=3105)])
    result = build(r, [flat_polygon(), polygon()])
    flag, = result.bench_flags
    assert flag.affected and flag.instability_ids == ('P',) and flag.overlap_m == pytest.approx(2)
    assert 'UNEVALUABLE_FLAT_FOOTPRINT' not in result.warnings


def test_flat_footprint_at_zero_elevation_is_not_confused_with_missing_bench():
    omitted = build(rows([bench(toe=-5, crest=5)], [bench(toe=-5, crest=5)]), [flat_polygon(z=0)])
    assert omitted.bench_flags == () and 'UNEVALUABLE_FLAT_FOOTPRINT' in omitted.warnings
    outside = build(rows([bench(toe=1, crest=5)], [bench(toe=1, crest=5)]), [flat_polygon(z=0)])
    flag, = outside.bench_flags
    assert flag.affected is False and 'ROW_WITHOUT_BENCH_GEOMETRY' not in outside.warnings


def test_row_without_geometry_warning_is_separate_from_flat_rows():
    r = rows([bench(toe=3095, crest=3105)], [bench(toe=3095, crest=3105)]) + [{'section': 'S'}]
    result = build(r, [flat_polygon()])
    assert result.bench_flags == ()
    assert 'ROW_WITHOUT_BENCH_GEOMETRY' in result.warnings and 'UNEVALUABLE_FLAT_FOOTPRINT' in result.warnings


@pytest.mark.parametrize(('span', 'flat'), [(0, True), (0.5, True), (0.6, False)])
def test_flat_threshold_uses_elevation_tolerance(span, flat):
    r = rows([bench(toe=3095, crest=3105)], [bench(toe=3095, crest=3105)])
    result = build(r, [flat_polygon(span=span)])
    assert ('FLAT_INSTABILITY_GEOMETRY' in result.warnings) is flat


def test_non_flat_build_has_no_flat_warnings():
    r = rows([bench()], [bench()])
    result = build(r, [polygon()])
    assert not {'FLAT_INSTABILITY_GEOMETRY', 'UNEVALUABLE_FLAT_FOOTPRINT'} & set(result.warnings)


def _fingerprint(files, r=None):
    r = rows([bench()], [bench()]) if r is None else r
    return mod.build_instability_crossing([section()], r, files).fingerprint


BASE_FILE = file([polygon()], sha='a')


@pytest.mark.parametrize('variant', [
    [file([polygon(x=5)], sha='a')],
    [file([replace(polygon(), plan_area_m2=99.0)], sha='a')],
    [file([replace(polygon(), z_max=3111.0)], sha='a')],
    [file([polygon(level=3100)], sha='a')],
    [replace(BASE_FILE, declared_bench_level=3100)],
    [replace(BASE_FILE, bench_level_source='user')],
    [replace(BASE_FILE, source_file='other.dxf')],
    [file([replace(polygon(), instability_id='Q#1')], sha='a')],
    [replace(BASE_FILE, declared_units=4)],
    [replace(BASE_FILE, phase='F9')],
    [replace(BASE_FILE, pattern_ids=('M18',))],
])
def test_fingerprint_separates_same_sha_with_different_content(variant):
    assert _fingerprint(variant) != _fingerprint([BASE_FILE])


def test_fingerprint_includes_importer_and_crossing_version(monkeypatch):
    base = _fingerprint([BASE_FILE])
    assert mod.CROSSING_VERSION == 'instability-crossing.v2'
    monkeypatch.setattr(mod, 'CROSSING_VERSION', 'instability-crossing.v3')
    assert _fingerprint([BASE_FILE]) != base
    monkeypatch.setattr(mod, 'CROSSING_VERSION', 'instability-crossing.v2')
    monkeypatch.setattr(mod, 'IMPORTER_VERSION', 'instability-dxf.v3')
    assert _fingerprint([BASE_FILE]) != base


def test_fingerprint_keeps_row_order_and_file_order_is_canonical():
    r = rows([bench(), bench(3110, 3125, number=2)], [bench(), bench(3110, 3125, number=2)])
    files = [file([polygon()], sha='a'), file([polygon('Q', x=100)], sha='b')]
    assert _fingerprint(files, r) == _fingerprint(files[::-1], r)
    assert _fingerprint(files, r) != _fingerprint(files, r[::-1])


def test_fingerprint_is_strict_json_for_nonfinite_values():
    base = polygon()
    nan_vertex = replace(base, vertices=((0, 0, float('nan')),) + base.vertices[1:])
    inf_vertex = replace(base, vertices=((0, 0, float('inf')),) + base.vertices[1:])
    nan_fp = _fingerprint([file([nan_vertex], sha='a')])
    assert len(nan_fp) == 64
    assert nan_fp != _fingerprint([file([inf_vertex], sha='a')])
