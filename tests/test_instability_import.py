from __future__ import annotations

import hashlib
from dataclasses import FrozenInstanceError
from pathlib import Path

import ezdxf
import pytest

import core.instability_import as importer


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
    path = Path(__file__).resolve().parents[1] / 'data-input' / name
    if not path.exists():
        pytest.skip('Real DXF not available')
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
