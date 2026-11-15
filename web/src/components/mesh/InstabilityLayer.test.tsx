import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import {
  INSTABILITY_3D_COLOR,
  INSTABILITY_3D_OPACITY,
  buildInstabilityFillGeometry,
  buildInstabilityLayerGeometries,
  buildInstabilityOutlineGeometry,
  buildInstabilityPositions,
  disposeInstabilityLayerGeometries,
  toInstabilityLocalPosition,
  type InstabilityGeometryPolygon,
} from './InstabilityLayer';
import type { InstabilityVertex } from '../../api/types';
import es from '../../locales/es.json';
import en from '../../locales/en.json';

const CENTER_X = 7_000_000;
const CENTER_Y = 6_000_000;
const CENTER_Z = 500;
const CENTER = [CENTER_X, CENTER_Y, CENTER_Z] as const;

/** Centimetre-scale triangle on top of a georeferenced WCS origin (~7e6 m). */
function georeferencedVertices(): InstabilityVertex[] {
  return [
    [CENTER_X + 0.01, CENTER_Y + 0.02, CENTER_Z + 0.03],
    [CENTER_X + 3.01, CENTER_Y + 0.02, CENTER_Z + 0.13],
    [CENTER_X + 0.01, CENTER_Y + 2.02, CENTER_Z + 0.23],
  ];
}

function polygon(overrides: Partial<InstabilityGeometryPolygon> = {}): InstabilityGeometryPolygon {
  const vertices = [...(overrides.vertices ?? georeferencedVertices())] as InstabilityVertex[];
  return {
    file_id: '11111111-1111-4111-8111-111111111111',
    instability_id: 'I-001',
    index: 1,
    vertices,
    mesh: {
      vertices,
      faces: [[0, 1, 2]],
    },
    ...overrides,
  };
}

function positionArray(geometry: THREE.BufferGeometry): Float32Array {
  return geometry.getAttribute('position').array as Float32Array;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('InstabilityLayer geometry builder', () => {
  it('subtracts the viewer center in doubles before narrowing to Float32', () => {
    const positions = buildInstabilityPositions(georeferencedVertices(), CENTER)!;

    // If the absolute 7e6 coordinate were narrowed to Float32 first, the
    // 0.01 m delta would quantize to 0 (Float32 spacing is ~0.5 m at 7e6).
    expect(positions[0]).toBeCloseTo(0.01, 5);
    expect(positions[1]).toBeCloseTo(0.03, 5);
    expect(positions[2]).toBeCloseTo(-0.02, 5);
    expect(positions[3]).toBeCloseTo(3.01, 5);
    expect(positions[4]).toBeCloseTo(0.13, 5);
    expect(Array.from(positions.slice(6, 9))).toEqual([
      expect.closeTo(0.01, 5),
      expect.closeTo(0.23, 5),
      expect.closeTo(-2.02, 5),
    ]);
  });

  it('maps geographic x/y/z to viewer x/z/-y with a rotation (no mirroring)', () => {
    const local = toInstabilityLocalPosition([CENTER_X + 4, CENTER_Y + 6, CENTER_Z + 8], CENTER);
    expect(local).toEqual([4, 8, -6]);
  });

  it('keeps the server triangle indices and winding exactly', () => {
    const vertices = [
      ...georeferencedVertices(),
      [CENTER_X + 3.01, CENTER_Y + 2.02, CENTER_Z + 0.33] as InstabilityVertex,
    ];
    const mesh = { vertices, faces: [[0, 1, 2], [1, 3, 2]] as [number, number, number][] };
    const fill = buildInstabilityFillGeometry(mesh, CENTER)!;

    expect(Array.from(fill.index!.array)).toEqual([0, 1, 2, 1, 3, 2]);
    expect(fill.getAttribute('position').count).toBe(4);

    // Server faces are CCW seen from +Z (up). The (x, y, z) -> (x, z, -y)
    // mapping has determinant +1, so the first triangle still points up.
    const positions = positionArray(fill);
    const a = new THREE.Vector3(positions[3]! - positions[0]!, positions[4]! - positions[1]!, positions[5]! - positions[2]!);
    const b = new THREE.Vector3(positions[6]! - positions[0]!, positions[7]! - positions[1]!, positions[8]! - positions[2]!);
    const normal = a.cross(b).normalize();
    expect(normal.y).toBeGreaterThan(0.99);
  });

  it('renders the original contour closed and without invented vertical walls', () => {
    const vertices = georeferencedVertices();
    const outline = buildInstabilityOutlineGeometry(vertices, CENTER)!;
    const positions = positionArray(outline);

    // Three original vertices plus the closing point (same local coordinates).
    expect(positions).toHaveLength(12);
    expect(Array.from(positions.slice(9, 12))).toEqual(Array.from(positions.slice(0, 3)));

    // Elevations come from the DXF vertices (z - centerZ); there is no
    // z_min/z_max prism or bottom ring.
    expect(positions[1]).toBeCloseTo(0.03, 5);
    expect(positions[4]).toBeCloseTo(0.13, 5);
    expect(positions[7]).toBeCloseTo(0.23, 5);
  });

  it('works without a server mesh using only the original contour', () => {
    const entries = buildInstabilityLayerGeometries([polygon({ mesh: null })], CENTER);

    expect(entries).toHaveLength(1);
    expect(entries[0]!.fill).toBeNull();
    expect(entries[0]!.outline.getAttribute('position').count).toBe(4);
  });

  it('does not duplicate a ring that already repeats its first vertex', () => {
    const vertices = georeferencedVertices();
    const closed = [...vertices, vertices[0]!] as InstabilityVertex[];
    const outline = buildInstabilityOutlineGeometry(closed, CENTER)!;
    expect(outline.getAttribute('position').count).toBe(4);
  });

  it('skips invalid polygons instead of emitting stale or NaN geometry', () => {
    const invalid = polygon();
    invalid.vertices = [[CENTER_X, CENTER_Y, Number.NaN], ...georeferencedVertices().slice(1)] as InstabilityVertex[];
    const entries = buildInstabilityLayerGeometries([invalid, polygon({ index: 2, instability_id: 'I-002' })], CENTER);

    expect(entries).toHaveLength(1);
    expect(entries[0]!.instabilityId).toBe('I-002');
    expect(buildInstabilityPositions([[0, 0, 0], [1, 0, 0]], CENTER)).toBeNull();
  });

  it('returns no layer for empty input and keeps the exported legend constants', () => {
    expect(buildInstabilityLayerGeometries(null, CENTER)).toEqual([]);
    expect(buildInstabilityLayerGeometries([], CENTER)).toEqual([]);
    expect(INSTABILITY_3D_COLOR).toBe('#D81B60');
    expect(INSTABILITY_3D_OPACITY).toBeCloseTo(0.35, 5);
    for (const locale of [es, en]) {
      expect((locale.instability as Record<string, unknown>).show3d).toEqual(expect.stringMatching(/\S/));
    }
  });
});

describe('InstabilityLayer disposal', () => {
  it('disposes fill and outline once even if cleanup runs twice', () => {
    const entries = buildInstabilityLayerGeometries([polygon(), polygon({ index: 2, instability_id: 'I-002' })], CENTER);
    const fill = entries[0]!.fill!;
    const outline = entries[0]!.outline;
    const fillDispose = vi.spyOn(fill, 'dispose');
    const outlineDispose = vi.spyOn(outline, 'dispose');

    disposeInstabilityLayerGeometries(entries);
    disposeInstabilityLayerGeometries(entries);

    expect(fillDispose).toHaveBeenCalledTimes(1);
    expect(outlineDispose).toHaveBeenCalledTimes(1);
    expect(entries[1]!.fill).not.toBeNull();
  });
});
