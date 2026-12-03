import { describe, expect, it } from 'vitest';
import {
  axesSidesForCamera,
  boxFromArrays,
  boxFromHoles,
  boxFromPoints,
  buildAxesLabels,
  buildAxesPlanes,
  buildAxesTicks,
  buildAxisTicks,
  cameraSidesKey,
  elevationCornerLocal,
  formatAxisTick,
  isBackPlane,
  localToWorld,
  padDegenerateBox,
  resolveAxesBox,
  sidesFromKey,
  sidesKey,
  unionBoxes,
  worldToLocal,
  type AxesBox,
} from '../sceneAxes';

const box: AxesBox = { min: [91900, 20400, 2790], max: [93100, 21600, 3160] };
const center = [92500, 21000, 2975] as const;

describe('bounds', () => {
  it('builds a box from vertex arrays and ignores non-finite values', () => {
    expect(boxFromArrays([1, 5, NaN], [2, 8, 3], [10, 30, 20])).toEqual({ min: [1, 2, 10], max: [5, 8, 30] });
  });

  it('leaves elevation open when there is no z array', () => {
    const result = boxFromArrays([1, 5], [2, 8], null)!;
    expect(result.min[2]).toBe(Infinity);
    expect(result.max[2]).toBe(-Infinity);
  });

  it('unites boxes, skipping hidden layers (null)', () => {
    const a = boxFromArrays([0, 10], [0, 10], [0, 10]);
    const b = boxFromArrays([100, 200], [-50, 5], [90, 120]);
    expect(unionBoxes([a, b])).toEqual({ min: [0, -50, 0], max: [200, 10, 120] });
    expect(unionBoxes([a, null, undefined])).toEqual(a);
    expect(unionBoxes([null, null])).toBeNull();
  });

  it('includes collar and toe of every drawable hole', () => {
    const result = boxFromHoles([
      { collar: [10, 20, 100], toe: [12, 22, 85] },
      { collar: [30, 5, 110], toe: null },
      { collar: null, toe: [999, 999, 999] },
      { collar: [Number.NaN, 0, 0] },
    ]);
    expect(result).toEqual({ min: [10, 5, 85], max: [30, 22, 110] });
    expect(boxFromHoles([])).toBeNull();
  });

  it('takes xy only for layers without elevation and completes it from a fallback', () => {
    const sections = boxFromPoints([[10, 20], [30, 40]], false)!;
    const topo = boxFromArrays([0, 100], [0, 100], [2800, 3000]);
    expect(resolveAxesBox(sections, topo)).toEqual({ min: [10, 20, 2800], max: [30, 40, 3000] });
    expect(resolveAxesBox(sections, null)).toBeNull();
    expect(resolveAxesBox(null, topo)).toBeNull();
  });

  it('pads degenerate spans so ticks can still be generated', () => {
    const padded = padDegenerateBox({ min: [5, 5, 5], max: [5, 5, 5] });
    expect(padded.max[0] - padded.min[0]).toBeGreaterThan(0);
    expect(buildAxesTicks(padded).east.length).toBeGreaterThan(1);
  });
});

describe('ticks and labels', () => {
  it('formats compact values like Plotly', () => {
    expect(formatAxisTick(92000)).toBe('92k');
    expect(formatAxisTick(92500)).toBe('92.5k');
    expect(formatAxisTick(20500)).toBe('20.5k');
    expect(formatAxisTick(2850)).toBe('2850');
    expect(formatAxisTick(-2850)).toBe('-2850');
    expect(formatAxisTick(0)).toBe('0');
    expect(formatAxisTick(Number.NaN)).toBe('');
  });

  it('keeps full integers when a fine step would make k labels ambiguous', () => {
    expect(formatAxisTick(92510, 10)).toBe('92510');
    expect(formatAxisTick(1.5, 0.5)).toBe('1.5');
  });

  it('generates 5 to 7 round ticks inside the range', () => {
    const east = buildAxisTicks(91900, 93100);
    expect(east.map((tick) => tick.text)).toEqual(['92k', '92.2k', '92.4k', '92.6k', '92.8k', '93k']);
    const elevation = buildAxisTicks(2790, 3160);
    expect(elevation.length).toBeGreaterThanOrEqual(4);
    expect(elevation.every((tick) => tick.value >= 2790 && tick.value <= 3160)).toBe(true);
    for (const [min, max] of [[0, 1], [91900, 93100], [20400, 21600], [2790, 3160], [0, 3000], [10, 12]] as const) {
      const count = buildAxisTicks(min, max).length;
      expect(count).toBeGreaterThanOrEqual(4);
      expect(count).toBeLessThanOrEqual(9);
    }
    expect(buildAxisTicks(5, 5)).toEqual([]);
  });

  it('maps world coordinates to the viewer frame and back', () => {
    expect(worldToLocal([92600, 21100, 3000], center)).toEqual([100, 25, -100]);
    expect(localToWorld([100, 25, -100], center)).toEqual([92600, 21100, 3000]);
  });

  it('places labels at real values and positions them relative to the scene centre', () => {
    const ticks = buildAxesTicks(box);
    const sides = { east: 1, north: 1, up: 1 } as const;
    const labels = buildAxesLabels(box, ticks, center, sides);
    const east = labels.filter((label) => label.kind === 'tick' && label.axis === 'east');
    expect(east.map((label) => label.text)).toEqual(ticks.east.map((tick) => tick.text));
    for (const label of east) {
      expect(label.world[0]).toBe(ticks.east.find((tick) => tick.text === label.text)!.value);
      expect(label.local[0]).toBe(label.world[0] - center[0]);
      expect(label.local[1]).toBe(label.world[2] - center[2]);
      expect(label.local[2]).toBe(-(label.world[1] - center[1]));
    }
    const elevation = labels.filter((label) => label.kind === 'tick' && label.axis === 'elevation');
    for (const label of elevation) expect(label.local[1]).toBe(label.world[2] - center[2]);
    expect(labels.filter((label) => label.kind === 'title').map((label) => label.axis)).toEqual(['east', 'north', 'elevation']);
  });

  it('keeps tick labels outside the box on the side away from the camera plane', () => {
    const ticks = buildAxesTicks(box);
    const above = buildAxesLabels(box, ticks, center, { east: 1, north: 1, up: 1 });
    const below = buildAxesLabels(box, ticks, center, { east: -1, north: -1, up: -1 });
    const eastAbove = above.find((label) => label.id === 'east-0')!;
    const eastBelow = below.find((label) => label.id === 'east-0')!;
    expect(eastAbove.world[2]).toBeLessThan(box.min[2]);
    expect(eastAbove.world[1]).toBeGreaterThan(box.max[1]);
    expect(eastBelow.world[2]).toBeGreaterThan(box.max[2]);
    expect(eastBelow.world[1]).toBeLessThan(box.min[1]);
  });
});

describe('elevation axis corner', () => {
  const sides = { east: 1, north: 1, up: 1 } as const;
  const ticks = buildAxesTicks(box);

  it('moves the elevation labels to the opposite vertical edge when asked', () => {
    const a = buildAxesLabels(box, ticks, center, sides, 'a').find((label) => label.id === 'elevation-0')!;
    const b = buildAxesLabels(box, ticks, center, sides, 'b').find((label) => label.id === 'elevation-0')!;
    expect(a.world[0]).toBeGreaterThan(box.max[0]);
    expect(a.world[1]).toBeLessThan(box.min[1]);
    expect(b.world[0]).toBeLessThan(box.min[0]);
    expect(b.world[1]).toBeGreaterThan(box.max[1]);
    expect(a.world[2]).toBe(b.world[2]);
    expect(b.local[0]).toBe(b.world[0] - center[0]);
  });

  it('exposes both candidate corners on the back floor in viewer coordinates', () => {
    expect(elevationCornerLocal(box, center, sides, 'a')).toEqual(worldToLocal([box.max[0], box.min[1], box.min[2]], center));
    expect(elevationCornerLocal(box, center, sides, 'b')).toEqual(worldToLocal([box.min[0], box.max[1], box.min[2]], center));
  });
});

describe('planes and camera sides', () => {
  it('builds one grid per box face with segment pairs', () => {
    const planes = buildAxesPlanes(box, buildAxesTicks(box), center);
    expect(planes).toHaveLength(6);
    for (const plane of planes) {
      expect(plane.positions.length % 6).toBe(0);
      expect(plane.positions.length).toBeGreaterThan(24);
    }
  });

  it('writes plane vertices relative to the centre', () => {
    const planes = buildAxesPlanes(box, buildAxesTicks(box), center);
    const floor = planes.find((plane) => plane.axis === 'elevation' && plane.side === -1)!;
    for (let i = 1; i < floor.positions.length; i += 3) expect(floor.positions[i]).toBe(box.min[2] - center[2]);
  });

  it('derives the camera side and shows only the planes behind the data', () => {
    const sides = axesSidesForCamera(box, center, [800, 700, 900]);
    expect(sides).toEqual({ east: 1, north: -1, up: 1 });
    const planes = buildAxesPlanes(box, buildAxesTicks(box), center);
    const back = planes.filter((plane) => isBackPlane(plane, sides));
    expect(back.map((plane) => `${plane.axis}:${plane.side}`).sort()).toEqual(['east:-1', 'elevation:-1', 'north:1']);
  });

  it('keeps the allocation-free key consistent with the sides object', () => {
    for (const camera of [[800, 700, 900], [-800, -700, -900], [10, -10, 10]] as const) {
      const sides = axesSidesForCamera(box, center, camera);
      expect(cameraSidesKey(box, center, camera[0], camera[1], camera[2])).toBe(sidesKey(sides));
      expect(sidesFromKey(sidesKey(sides))).toEqual(sides);
    }
  });
});
