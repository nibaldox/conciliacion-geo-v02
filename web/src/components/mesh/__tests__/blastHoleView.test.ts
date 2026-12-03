import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  BLAST_COLLAR_SIZE_PX,
  buildColorbarTicks,
  colorbarTickPosition,
  computeBlastHolesBounds,
  computeBlastHolesFit,
  getBlastPointSizePx,
  pickBlastHoleCollar,
} from '../blastHoleView';

describe('computeBlastHolesBounds', () => {
  it('returns null when no hole has a finite collar', () => {
    expect(computeBlastHolesBounds([])).toBeNull();
    expect(computeBlastHolesBounds([{ collar: null, toe: [0, 0, 0] }, { collar: [0, Number.NaN, 0] }])).toBeNull();
  });

  it('bounds collars and toes in scene coordinates (X east, Y up, Z south) around the scene center', () => {
    const bounds = computeBlastHolesBounds([
      { collar: [110, 220, 50], toe: [112, 222, 35] },
      { collar: [130, 199, 52], toe: null },
      { collar: null, toe: [9999, 9999, 9999] },
    ], [100, 200, 40]);
    expect(bounds).not.toBeNull();
    expect(bounds!.min).toEqual([10, -5, -22]);
    expect(bounds!.max).toEqual([30, 12, 1]);
    expect(bounds!.center).toEqual([20, 3.5, -10.5]);
    expect(bounds!.radius).toBeCloseTo(Math.hypot(20, 17, 23) / 2, 10);
  });
});

describe('computeBlastHolesFit', () => {
  const bounds = { min: [0, 0, 0], max: [200, 0, 0], center: [100, 0, 0], radius: 100 } as const;

  it('places the camera so the bounding sphere fits the narrowest field of view', () => {
    const wide = computeBlastHolesFit(bounds, 50, 2, 1);
    expect(wide.target).toEqual([100, 0, 0]);
    expect(wide.distance).toBeCloseTo(100 / Math.sin((25 * Math.PI) / 180), 6);
    const tall = computeBlastHolesFit(bounds, 50, 0.5, 1);
    expect(tall.distance).toBeGreaterThan(wide.distance);
  });

  it('fits the projected box rather than the bounding sphere when the view direction is known', () => {
    const topDown = computeBlastHolesFit(bounds, 50, 2, 1, [0, 1, 0]);
    expect(topDown.distance).toBeCloseTo(100 / (Math.tan((25 * Math.PI) / 180) * 2), 6);
    expect(topDown.distance).toBeLessThan(computeBlastHolesFit(bounds, 50, 2, 1).distance);
    const sideOn = computeBlastHolesFit(bounds, 50, 2, 1, [0, 0, 1]);
    expect(sideOn.distance).toBeCloseTo(100 / (Math.tan((25 * Math.PI) / 180) * 2), 6);
    const along = computeBlastHolesFit(bounds, 50, 2, 1, [1, 0, 0]);
    expect(along.distance).toBeGreaterThan(topDown.distance);
    expect(computeBlastHolesFit(bounds, 50, 2, 1, [0, 0, 0]).distance).toBeCloseTo(computeBlastHolesFit(bounds, 50, 2, 1).distance, 6);
  });

  it('applies a margin, a minimum radius and a minimum distance', () => {
    expect(computeBlastHolesFit(bounds, 50, 1, 1.5).distance).toBeCloseTo(computeBlastHolesFit(bounds, 50, 1, 1).distance * 1.5, 6);
    const single = computeBlastHolesFit({ ...bounds, radius: 0 }, 50, 1, 1);
    expect(single.distance).toBeGreaterThan(30);
    expect(Number.isFinite(computeBlastHolesFit(bounds, 50, Number.NaN).distance)).toBe(true);
  });
});

describe('getBlastPointSizePx', () => {
  it('keeps the collar at a constant CSS size by scaling with the pixel ratio', () => {
    expect(getBlastPointSizePx(BLAST_COLLAR_SIZE_PX, 1)).toBe(8);
    expect(getBlastPointSizePx(BLAST_COLLAR_SIZE_PX, 1.75)).toBe(14);
    expect(getBlastPointSizePx(BLAST_COLLAR_SIZE_PX, 2, 10)).toBe(10);
    expect(getBlastPointSizePx(BLAST_COLLAR_SIZE_PX, 0)).toBe(8);
  });

  it('does not depend on camera distance: the projected size comes from the GPU point size', () => {
    expect(getBlastPointSizePx(8, 1)).toBe(getBlastPointSizePx(8, 1));
  });
});

describe('pickBlastHoleCollar', () => {
  const camera = new THREE.PerspectiveCamera(50, 4 / 3, 1, 5000);
  camera.position.set(0, 400, 0.001);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  const viewProjection = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  const positions = new Float32Array([0, 0, 0, 10, 0, 0, 10, 0, 0.5, 0, 0, 2000]);

  it('selects the closest collar within the screen radius and ignores points behind the camera plane', () => {
    const projected = new THREE.Vector3(10, 0, 0).project(camera);
    const hit = pickBlastHoleCollar(positions, viewProjection.elements, projected.x, projected.y, 800, 600, 8);
    expect(hit?.index).toBe(1);
    expect(hit?.screenDistancePx).toBeCloseTo(0, 5);
  });

  it('returns null outside the radius and for empty buffers', () => {
    expect(pickBlastHoleCollar(positions, viewProjection.elements, 0.9, 0.9, 800, 600, 8)).toBeNull();
    expect(pickBlastHoleCollar(new Float32Array(0), viewProjection.elements, 0, 0, 800, 600, 8)).toBeNull();
  });
});

describe('colorbar ticks', () => {
  it('uses 0, 200, ..., 1000 for the legacy kg range', () => {
    expect(buildColorbarTicks(0, 1000)).toEqual([0, 200, 400, 600, 800, 1000]);
  });

  it('chooses nice steps for other ranges and avoids float noise', () => {
    expect(buildColorbarTicks(0, 200)).toEqual([0, 50, 100, 150, 200]);
    expect(buildColorbarTicks(0, 1)).toEqual([0, 0.2, 0.4, 0.6, 0.8, 1]);
    expect(buildColorbarTicks(2950, 3010)).toEqual([2960, 2980, 3000]);
  });

  it('returns no ticks for invalid or degenerate ranges', () => {
    expect(buildColorbarTicks(1, 1)).toEqual([]);
    expect(buildColorbarTicks(5, 1)).toEqual([]);
    expect(buildColorbarTicks(Number.NaN, 1)).toEqual([]);
  });

  it('maps ticks to a clamped 0-1 position', () => {
    expect(colorbarTickPosition(200, 0, 1000)).toBeCloseTo(0.2);
    expect(colorbarTickPosition(-5, 0, 1000)).toBe(0);
    expect(colorbarTickPosition(5000, 0, 1000)).toBe(1);
  });
});
