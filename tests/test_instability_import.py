from __future__ import annotations

import hashlib
from dataclasses import FrozenInstanceError

import ezdxf
import numpy as np
import pytest
from ezdxf.math import OCS, Vec3
from shapely.geometry import Polygon

import core.instability_import as importer
from core.instability_crossing import build_instability_crossing
from core.profile_compliance import compare_design_vs_asbuilt
from core.profile_extract import BenchParams, ExtractionResult
from core.section_cutter import SectionLine
from tests.support import instability_dxf as synthetic


RECT = [(0, 0, 1), (4, 0, 2), (4, 3, 3), (0, 3, 4)]


@pytest.fixture
def make_dxf(tmp_path):
    def make(build, name='INES_F12_B3095_M18.dxf', units=6):
        doc = ezdxf.new('R2010')
        doc.header['$INSUNITS'] = units
        build(doc.modelspace())
        path = tmp_path / name
        doc.saveas(path)
        return path
    return make


def test_repeated_closure_and_metadata(make_dxf):
    path = make_dxf(lambda m: m.add_polyline3d(RECT + RECT[:1]))
    result = importer.import_instability_dxf(str(path))
    p = result.polygons[0]
    assert p.vertices == tuple(RECT)
    assert (p.z_min, p.z_max, p.plan_area_m2) == (1, 4, 12)
    assert p.instability_id == path.stem + '#1'
    assert result.sha256 == hashlib.sha256(path.read_bytes()).hexdigest()
    assert result == importer.import_instability_dxf(str(path))
    assert importer.plan_geometry(p).area == p.plan_area_m2
    with pytest.raises(FrozenInstanceError):
        p.index = 2
    with pytest.raises(FrozenInstanceError):
        result.source_file = 'x'


@pytest.mark.parametrize('kind', ['3d', '2d', 'lw'])
def test_closed_flag_and_elevation(make_dxf, kind):
    def build(m):
        if kind == '3d':
            e = m.add_polyline3d(RECT)
        elif kind == '2d':
            e = m.add_polyline2d(RECT)
        else:
            e = m.add_lwpolyline([(x, y) for x, y, _ in RECT], dxfattribs={'elevation': 7})
        e.close(True)
    p = importer.import_instability_dxf(str(make_dxf(build))).polygons[0]
    assert len(p.vertices) == 4
    assert p.plan_area_m2 == 12
    if kind == 'lw':
        assert all(v[2] == 7 for v in p.vertices)


@pytest.mark.parametrize(('points', 'closed', 'reason'), [
    (RECT, False, 'OPEN_POLYLINE'),
    (RECT[:2], True, 'TOO_FEW_VERTICES'),
    ([(0, 0, 0), (1, 0, 0), (2, 0, 0)], True, 'INVALID_PLAN_POLYGON'),
])
def test_rejected_polylines(make_dxf, points, closed, reason):
    def build(m):
        e = m.add_polyline3d(points)
        e.close(closed)
    result = importer.import_instability_dxf(str(make_dxf(build)))
    assert not result.polygons
    assert result.skipped[0]['reason'] == reason
    assert reason in result.warnings and 'NO_POLYGONS' in result.warnings


def test_repaired_polygon_preserves_original_vertices(make_dxf):
    points = [(0, 0, 0), (4, 0, 0), (4, 4, 0), (2, 4, 0), (2.1, 3.9, 0), (2, 3.9, 0), (2.1, 4, 0), (0, 4, 0)]
    def build(m):
        m.add_polyline3d(points, close=True)
    result = importer.import_instability_dxf(str(make_dxf(build)))
    p = result.polygons[0]
    assert 'PLAN_POLYGON_REPAIRED' in result.warnings
    assert p.plan_area_m2 == pytest.approx(15.9975, abs=0.01)
    assert p.vertices == tuple(points)
    assert importer.plan_geometry(p).area == p.plan_area_m2


def test_layers_and_order(make_dxf):
    def build(m):
        for layer in ['A', 'B', 'C']:
            m.add_polyline3d(RECT, close=True, dxfattribs={'layer': layer})
    path = make_dxf(build)
    result = importer.import_instability_dxf(str(path))
    assert [p.layer for p in result.polygons] == ['A', 'B', 'C']
    assert [p.index for p in result.polygons] == [1, 2, 3]
    assert [p.instability_id for p in result.polygons] == [f'{path.stem}#{i}' for i in (1, 2, 3)]


def test_units(make_dxf):
    points = [(x * 1000, y * 1000, z * 1000) for x, y, z in RECT]
    build = lambda m: m.add_polyline3d(points, close=True)
    mm = importer.import_instability_dxf(str(make_dxf(build, units=4)))
    assert mm.polygons[0].vertices == tuple(RECT)
    assert mm.polygons[0].plan_area_m2 == 12
    path = make_dxf(build, units=0)
    unknown = importer.import_instability_dxf(str(path))
    assert 'UNITS_UNKNOWN' in unknown.warnings
    assert unknown.polygons[0].vertices == tuple(points)
    override = importer.import_instability_dxf(str(path), units=4)
    assert 'UNITS_UNKNOWN' not in override.warnings
    assert override.polygons[0].vertices == tuple(RECT)
    with pytest.raises(ValueError, match='^DXF_UNITS_UNSUPPORTED:'):
        importer.import_instability_dxf(str(path), units=99)


def test_bench_and_source_name(make_dxf):
    path = make_dxf(lambda m: m.add_polyline3d(RECT, close=True), name='random.dxf')
    unknown = importer.import_instability_dxf(str(path))
    assert unknown.declared_bench_level is None and unknown.bench_level_source is None
    assert 'BENCH_LEVEL_UNKNOWN' in unknown.warnings
    name = 'INES_F9_B2930_M33.dxf'
    parsed = importer.import_instability_dxf(str(path), source_name=name)
    assert (parsed.source_file, parsed.phase, parsed.pattern_ids) == (name, 'F9', ('M33',))
    assert (parsed.declared_bench_level, parsed.bench_level_source) == (2930, 'filename')
    assert parsed.polygons[0].instability_id == 'INES_F9_B2930_M33#1'
    user = importer.import_instability_dxf(str(path), source_name=name, bench_level=42)
    assert (user.declared_bench_level, user.bench_level_source, user.polygons[0].declared_bench_level) == (42, 'user', 42)
    assert importer.import_instability_dxf(str(path), source_name=name, bench_level=float('nan')).bench_level_source == 'filename'


def test_unsupported_entities(make_dxf):
    def build(m):
        m.add_line((0, 0), (1, 1))
        m.add_3dface([(0, 0, 0), (1, 0, 0), (0, 1, 0)])
    result = importer.import_instability_dxf(str(make_dxf(build)))
    assert not result.polygons
    assert [s['entity_type'] for s in result.skipped] == ['LINE', '3DFACE']
    assert all(s['reason'] == 'UNSUPPORTED_ENTITY' for s in result.skipped)
    assert result.warnings.count('UNSUPPORTED_ENTITY') == 1
    assert 'NO_POLYGONS' in result.warnings


def test_large_coordinates(make_dxf):
    pts = [(92000+x, 21000+y, 3100+z) for x, y, z in RECT]
    result = importer.import_instability_dxf(str(make_dxf(lambda m: m.add_polyline3d(pts, close=True))))
    assert result.polygons[0].vertices == tuple(pts)
    assert result.polygons[0].plan_area_m2 == pytest.approx(12, abs=1e-6)


def test_invalid_dxf(tmp_path):
    path = tmp_path / 'bad.dxf'
    path.write_text('not a dxf')
    with pytest.raises(ValueError, match='^DXF_INVALID:'):
        importer.import_instability_dxf(str(path))


@pytest.mark.parametrize(('name', 'areas', 'bench', 'phase', 'patterns', 'repaired'), [
    ('INES_F12_B3095_M18_M19.dxf', [181.1, 1611.8, 269.6, 244.8], 3095, 'F12', ('M18', 'M19'), False),
    ('INES_F9_B2930_M33.dxf', [169.8, 264.0, 28.4, 218.4, 18.6], 2930, 'F9', ('M33',), True),
])
def test_real_files(name, areas, bench, phase, patterns, repaired):
    path = synthetic.require_real_dxf(synthetic.REAL_DATA_INPUT / name)
    result = importer.import_instability_dxf(str(path))
    assert len(result.polygons) == len(areas)
    assert [p.plan_area_m2 for p in result.polygons] == pytest.approx(areas, abs=0.5)
    assert (result.declared_bench_level, result.phase, result.pattern_ids) == (bench, phase, patterns)
    assert ('PLAN_POLYGON_REPAIRED' in result.warnings) == repaired
    if repaired:
        assert len({p.layer for p in result.polygons}) == 5
    else:
        assert not result.skipped
        assert all(p.z_min >= 3094.99 and p.z_max <= 3110.05 for p in result.polygons)


def test_synthetic_f12_file_matches_independent_expectations():
    result = importer.import_instability_dxf(str(synthetic.synthetic_f12_path()))
    assert result.source_file == synthetic.F12_NAME
    assert (result.declared_bench_level, result.phase, result.pattern_ids) == (3095.0, 'F12', ('M18', 'M19'))
    assert (result.bench_level_source, result.declared_units) == ('filename', 6)
    assert not result.skipped and not result.warnings
    assert len(result.polygons) == 4
    assert [p.plan_area_m2 for p in result.polygons] == pytest.approx(
        [synthetic.shoelace_area(ring) for ring in synthetic.F12_RINGS], abs=1e-6)
    for polygon, ring in zip(result.polygons, synthetic.F12_RINGS):
        assert polygon.vertices == tuple(tuple(v) for v in ring)
        assert polygon.z_min >= 3094.99 and polygon.z_max <= 3110.05


def test_synthetic_f9_file_repairs_its_bowtie_polygon_with_independent_area():
    result = importer.import_instability_dxf(str(synthetic.synthetic_f9_path()))
    assert (result.declared_bench_level, result.phase, result.pattern_ids) == (2930.0, 'F9', ('M33',))
    assert 'PLAN_POLYGON_REPAIRED' in result.warnings and not result.skipped
    assert len(result.polygons) == 5 and len({p.layer for p in result.polygons}) == 5
    bowtie = synthetic.F9_BOWTIE_INDEX
    expected = [synthetic.shoelace_area(ring) for ring in synthetic.F9_RINGS]
    expected[bowtie] = 2 * (16 * 16 / 4)
    assert [p.plan_area_m2 for p in result.polygons] == pytest.approx(expected, abs=1e-6)
    assert len(getattr(importer.plan_geometry(result.polygons[bowtie]), 'geoms', ())) == 2
    repaired = result.polygons[bowtie]
    assert (repaired.z_min, repaired.z_max) == (2930.0, 2945.0)


@pytest.mark.parametrize(("unit", "factor"), [(21, 1200 / 3937), (22, 100 / 3937), (23, 3600 / 3937), (24, 1200 * 5280 / 3937)])
def test_survey_units(make_dxf, unit, factor):
    points = [(x * 10, y * 10, z * 10) for x, y, z in RECT]
    path = make_dxf(lambda m: m.add_polyline3d(points, close=True))
    result = importer.import_instability_dxf(str(path), units=unit)
    assert result.polygons[0].vertices[1] == pytest.approx(tuple(v * factor for v in points[1]))
    assert result.polygons[0].plan_area_m2 == pytest.approx(1200 * factor ** 2)


def test_closure_uses_three_dimensions(make_dxf):
    def build(m):
        m.add_polyline3d(RECT + [(0, 0, 1.005)])
        m.add_polyline3d(RECT + [(0, 0, 1.02)])
    result = importer.import_instability_dxf(str(make_dxf(build)))
    assert len(result.polygons) == 1
    assert result.polygons[0].vertices == tuple(RECT)
    assert result.skipped[0]["reason"] == "OPEN_POLYLINE"


def test_polyface_and_mesh_are_unsupported(make_dxf):
    def build(m):
        m.add_polyface()
        m.add_polymesh((2, 2))
    result = importer.import_instability_dxf(str(make_dxf(build)))
    assert len(result.skipped) == 2
    assert all(s["reason"] == "UNSUPPORTED_ENTITY" for s in result.skipped)
    assert not result.polygons


CORNERS = [(0, 0), (4, 0), (4, 3), (0, 3)]


@pytest.mark.parametrize('kind', ['2d', 'lw'])
def test_planar_elevation_is_applied_to_z(make_dxf, kind):
    def build(m):
        if kind == '2d':
            m.add_polyline2d(CORNERS, close=True, dxfattribs={'elevation': (0, 0, 3100)})
        else:
            m.add_lwpolyline(CORNERS, close=True, dxfattribs={'elevation': 3100})
    p = importer.import_instability_dxf(str(make_dxf(build))).polygons[0]
    assert [v[2] for v in p.vertices] == [3100] * 4
    assert (p.z_min, p.z_max, p.plan_area_m2) == (3100, 3100, 12)


@pytest.mark.parametrize('kind', ['2d', 'lw'])
@pytest.mark.parametrize('extrusion', [(0.6, 0, 0.8), (0, 0.6, 0.8)])
def test_nonstandard_normal_matches_ezdxf_wcs(make_dxf, kind, extrusion):
    def build(m):
        if kind == '2d':
            m.add_polyline2d(CORNERS, close=True, dxfattribs={'elevation': (0, 0, 3100), 'extrusion': extrusion})
        else:
            m.add_lwpolyline(CORNERS, close=True, dxfattribs={'elevation': 3100, 'extrusion': extrusion})
    ocs = OCS(extrusion)
    expected = np.array([tuple(ocs.to_wcs(Vec3(x, y, 3100))) for x, y in CORNERS])
    p = importer.import_instability_dxf(str(make_dxf(build))).polygons[0]
    np.testing.assert_allclose(np.array(p.vertices), expected, atol=1e-9)


def test_elevation_scales_with_units(make_dxf):
    def build(m):
        m.add_polyline2d([(0, 0), (4000, 0), (4000, 3000), (0, 3000)], close=True,
                         dxfattribs={'elevation': (0, 0, 3100000)})
    p = importer.import_instability_dxf(str(make_dxf(build, units=4))).polygons[0]
    assert [v[2] for v in p.vertices] == pytest.approx([3100] * 4)
    assert p.plan_area_m2 == pytest.approx(12)


def test_bowtie_keeps_both_lobes_in_either_order(make_dxf):
    bowtie = [(0, 0, 0), (10, 10, 0), (0, 10, 0), (10, 0, 0)]
    for name, points in (('bow_direct.dxf', bowtie), ('bow_reversed.dxf', bowtie[::-1])):
        def build(m, points=points):
            m.add_polyline3d(points, close=True)
        result = importer.import_instability_dxf(str(make_dxf(build, name=name)))
        p = result.polygons[0]
        assert 'PLAN_POLYGON_REPAIRED' in result.warnings
        assert p.vertices == tuple(points)
        assert p.plan_area_m2 == pytest.approx(50, abs=1e-9)
        assert len(getattr(importer.plan_geometry(p), 'geoms', ())) == 2


SLIVER = [(0, 0, 3100), (10, 10, 3100), (10, 0, 3100), (0, 0.1, 3125)]
TOL = {"bench_height": {"neg": 1.0, "pos": 1.0}, "face_angle": {"neg": 1.0, "pos": 1.0}, "berm_width": {"min": 7.0}}


def _bench_rows(toe, crest, a, b):
    params = BenchParams(1, crest, a, toe, b, crest - toe, 70.0, 8.0)
    return compare_design_vs_asbuilt(ExtractionResult('S1', 'N', [params]), ExtractionResult('S1', 'N', [params]), TOL)


def test_discarded_sliver_does_not_extend_z_range(make_dxf):
    def build(m):
        m.add_polyline3d(SLIVER, close=True)
    result = importer.import_instability_dxf(str(make_dxf(build)))
    p = result.polygons[0]
    assert 'PLAN_POLYGON_REPAIRED' in result.warnings
    assert p.vertices == tuple(SLIVER)
    assert p.plan_area_m2 == pytest.approx(49.50495, abs=1e-5)
    assert (p.z_min, p.z_max) == (3100, 3100)


def test_discarded_sliver_does_not_flag_bench_above_footprint(make_dxf):
    def build(m):
        m.add_polyline3d(SLIVER, close=True)
    instability = importer.import_instability_dxf(str(make_dxf(build)))
    section = SectionLine(name='S1', origin=np.array([0.0, 5.0]), azimuth=90.0, length=30.0, length_up=20.0, length_down=10.0)
    result = build_instability_crossing([section], _bench_rows(3110, 3120, 0, 20), [instability])
    flag, = result.bench_flags
    assert flag.affected is False


def test_both_significant_lobes_keep_their_elevations(make_dxf):
    points = [(0, 0, 3100), (10, 10, 3130), (10, 0, 3120), (0, 10, 3110)]
    def build(m):
        m.add_polyline3d(points, close=True)
    result = importer.import_instability_dxf(str(make_dxf(build)))
    p = result.polygons[0]
    assert len(getattr(importer.plan_geometry(p), 'geoms', ())) == 2
    assert p.plan_area_m2 == pytest.approx(50, abs=1e-9)
    assert (p.z_min, p.z_max) == (3100, 3130)


def test_retained_footprint_without_vertices_uses_crossing_elevations():
    square = [(0, 0, 0), (4, 0, 4), (4, 4, 8), (0, 4, 4)]
    triangle = Polygon([(2, 0), (4, 2), (0, 2)])
    assert importer._retained_z_range(square, triangle) == pytest.approx((2, 6))


def test_real_f9_repaired_polygon_keeps_elevation_extremes():
    path = synthetic.require_real_dxf(synthetic.REAL_DATA_INPUT / 'INES_F9_B2930_M33.dxf')
    result = importer.import_instability_dxf(str(path))
    p = next(p for p in result.polygons if p.index == 4)
    assert (p.z_min, p.z_max) == pytest.approx((2933.9372, 2945.0), abs=1e-4)
