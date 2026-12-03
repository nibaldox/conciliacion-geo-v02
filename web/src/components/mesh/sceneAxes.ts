export type AxesVec3 = readonly [number, number, number];
export type AxesAxis = 'east' | 'north' | 'elevation';
export type AxesSide = 1 | -1;

export interface AxesBox {
  min: AxesVec3;
  max: AxesVec3;
}

export interface AxisTick {
  value: number;
  text: string;
}

export interface AxesTicks {
  east: AxisTick[];
  north: AxisTick[];
  elevation: AxisTick[];
}

export interface AxesSides {
  east: AxesSide;
  north: AxesSide;
  up: AxesSide;
}

export interface AxesLabel {
  id: string;
  kind: 'tick' | 'title';
  axis: AxesAxis;
  text: string | null;
  world: AxesVec3;
  local: AxesVec3;
}

export interface AxesPlane {
  axis: AxesAxis;
  side: AxesSide;
  positions: Float32Array;
}

export const AXES_TICK_TARGET_MIN = 5;
export const AXES_TICK_TARGET_MAX = 7;
export const AXES_MIN_SPAN_M = 10;
export const AXES_COMPACT_THRESHOLD = 10000;
const AXES_LABEL_PAD_RATIO = 0.03;
const AXES_TITLE_PAD_FACTOR = 3.5;
const AXIS_ORDER: readonly AxesAxis[] = ['east', 'north', 'elevation'];
const AXIS_INDEX: Record<AxesAxis, 0 | 1 | 2> = { east: 0, north: 1, elevation: 2 };

const EMPTY_MIN = Infinity;
const EMPTY_MAX = -Infinity;

function includeValue(box: { min: number[]; max: number[] }, index: 0 | 1 | 2, value: number): void {
  if (!Number.isFinite(value)) return;
  if (value < box.min[index]!) box.min[index] = value;
  if (value > box.max[index]!) box.max[index] = value;
}

function finishBox(box: { min: number[]; max: number[] }): AxesBox | null {
  const any = box.min.some((value, index) => Number.isFinite(value) && Number.isFinite(box.max[index]));
  if (!any) return null;
  return {
    min: [box.min[0]!, box.min[1]!, box.min[2]!],
    max: [box.max[0]!, box.max[1]!, box.max[2]!],
  };
}

function newAccumulator(): { min: number[]; max: number[] } {
  return { min: [EMPTY_MIN, EMPTY_MIN, EMPTY_MIN], max: [EMPTY_MAX, EMPTY_MAX, EMPTY_MAX] };
}

export function boxFromArrays(
  x: ArrayLike<number>,
  y: ArrayLike<number>,
  z: ArrayLike<number> | null,
): AxesBox | null {
  const acc = newAccumulator();
  const count = Math.min(x.length, y.length, z ? z.length : Infinity);
  for (let i = 0; i < count; i += 1) {
    includeValue(acc, 0, x[i]!);
    includeValue(acc, 1, y[i]!);
    if (z) includeValue(acc, 2, z[i]!);
  }
  return finishBox(acc);
}

export function boxFromPoints(points: Iterable<readonly number[]>, useElevation = true): AxesBox | null {
  const acc = newAccumulator();
  for (const point of points) {
    if (point.length < 2) continue;
    includeValue(acc, 0, point[0]!);
    includeValue(acc, 1, point[1]!);
    if (useElevation && point.length >= 3) includeValue(acc, 2, point[2]!);
  }
  return finishBox(acc);
}

export interface AxesHolePoints {
  collar: readonly number[] | null | undefined;
  toe?: readonly number[] | null;
}

export function boxFromHoles(holes: readonly AxesHolePoints[]): AxesBox | null {
  const acc = newAccumulator();
  const include = (point: readonly number[] | null | undefined) => {
    if (!point || point.length !== 3 || !point.every(Number.isFinite)) return;
    includeValue(acc, 0, point[0]!);
    includeValue(acc, 1, point[1]!);
    includeValue(acc, 2, point[2]!);
  };
  for (const hole of holes) {
    if (!hole.collar || hole.collar.length !== 3 || !hole.collar.every(Number.isFinite)) continue;
    include(hole.collar);
    include(hole.toe);
  }
  return finishBox(acc);
}

export function unionBoxes(boxes: ReadonlyArray<AxesBox | null | undefined>): AxesBox | null {
  const acc = newAccumulator();
  for (const box of boxes) {
    if (!box) continue;
    for (const index of [0, 1, 2] as const) {
      includeValue(acc, index, box.min[index]);
      includeValue(acc, index, box.max[index]);
    }
  }
  return finishBox(acc);
}

export function resolveAxesBox(partial: AxesBox | null, fallback: AxesBox | null): AxesBox | null {
  if (!partial) return null;
  const min = [...partial.min];
  const max = [...partial.max];
  for (const index of [0, 1, 2] as const) {
    if (Number.isFinite(min[index]) && Number.isFinite(max[index])) continue;
    const fbMin = fallback?.min[index];
    const fbMax = fallback?.max[index];
    if (fbMin === undefined || fbMax === undefined || !Number.isFinite(fbMin) || !Number.isFinite(fbMax)) return null;
    min[index] = fbMin;
    max[index] = fbMax;
  }
  return padDegenerateBox({ min: [min[0]!, min[1]!, min[2]!], max: [max[0]!, max[1]!, max[2]!] });
}

export function padDegenerateBox(box: AxesBox, minSpan = AXES_MIN_SPAN_M): AxesBox {
  const min = [...box.min] as [number, number, number];
  const max = [...box.max] as [number, number, number];
  for (const index of [0, 1, 2] as const) {
    const span = max[index] - min[index];
    if (span < minSpan) {
      const mid = (max[index] + min[index]) / 2;
      min[index] = mid - minSpan / 2;
      max[index] = mid + minSpan / 2;
    }
  }
  return { min, max };
}

export function boxEquals(a: AxesBox | null, b: AxesBox | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.min.every((value, index) => value === b.min[index]) && a.max.every((value, index) => value === b.max[index]);
}

export function formatAxisTick(value: number, step = 1000): string {
  if (!Number.isFinite(value)) return '';
  const rounded = Math.abs(value) < 1e-9 ? 0 : value;
  if (Math.abs(rounded) >= AXES_COMPACT_THRESHOLD && step >= 100) {
    const compact = Number((rounded / 1000).toFixed(3));
    return `${compact}k`;
  }
  const decimals = step >= 1 ? 0 : Math.min(3, Math.max(0, Math.ceil(-Math.log10(step) - 1e-9)));
  const fixed = rounded.toFixed(decimals);
  return decimals > 0 ? String(Number(fixed)) : fixed.replace(/^-0$/, '0');
}

export function pickNiceStep(min: number, max: number): number {
  const span = max - min;
  if (!Number.isFinite(span) || span <= 0) return 1;
  const base = Math.floor(Math.log10(span / ((AXES_TICK_TARGET_MIN + AXES_TICK_TARGET_MAX) / 2)));
  const target = (AXES_TICK_TARGET_MIN + AXES_TICK_TARGET_MAX) / 2;
  let best = 10 ** base;
  let bestScore = Infinity;
  let bestCount = 0;
  for (let exponent = base - 1; exponent <= base + 1; exponent += 1) {
    for (const multiplier of [1, 2, 5]) {
      const step = multiplier * 10 ** exponent;
      const count = Math.floor(max / step + 1e-9) - Math.ceil(min / step - 1e-9) + 1;
      const score = count < AXES_TICK_TARGET_MIN ? AXES_TICK_TARGET_MIN - count : count > AXES_TICK_TARGET_MAX ? count - AXES_TICK_TARGET_MAX : 0;
      const distance = Math.abs(count - target);
      if (score < bestScore || (score === bestScore && distance < Math.abs(bestCount - target))) {
        best = step;
        bestScore = score;
        bestCount = count;
      }
    }
  }
  return best;
}

export function buildAxisTicks(min: number, max: number): AxisTick[] {
  if (!Number.isFinite(min) || !Number.isFinite(max) || min >= max) return [];
  const step = pickNiceStep(min, max);
  const ticks: AxisTick[] = [];
  const first = Math.ceil(min / step - 1e-9);
  const last = Math.floor(max / step + 1e-9);
  for (let index = first; index <= last; index += 1) {
    const value = Number((index * step).toPrecision(12));
    ticks.push({ value, text: formatAxisTick(value, step) });
  }
  return ticks;
}

export function buildAxesTicks(box: AxesBox): AxesTicks {
  return {
    east: buildAxisTicks(box.min[0], box.max[0]),
    north: buildAxisTicks(box.min[1], box.max[1]),
    elevation: buildAxisTicks(box.min[2], box.max[2]),
  };
}

export function worldToLocal(world: AxesVec3, center: AxesVec3): [number, number, number] {
  return [world[0] - center[0], world[2] - center[2], -(world[1] - center[1])];
}

export function localToWorld(local: AxesVec3, center: AxesVec3): [number, number, number] {
  return [local[0] + center[0], -local[2] + center[1], local[1] + center[2]];
}

export function axesSidesForCamera(box: AxesBox, center: AxesVec3, cameraLocal: AxesVec3): AxesSides {
  const world = localToWorld(cameraLocal, center);
  return {
    east: world[0] >= (box.min[0] + box.max[0]) / 2 ? 1 : -1,
    north: world[1] >= (box.min[1] + box.max[1]) / 2 ? 1 : -1,
    up: world[2] >= (box.min[2] + box.max[2]) / 2 ? 1 : -1,
  };
}

export function sidesKey(sides: AxesSides): number {
  return (sides.east > 0 ? 1 : 0) | (sides.north > 0 ? 2 : 0) | (sides.up > 0 ? 4 : 0);
}

export function sidesFromKey(key: number): AxesSides {
  return { east: key & 1 ? 1 : -1, north: key & 2 ? 1 : -1, up: key & 4 ? 1 : -1 };
}

export function cameraSidesKey(box: AxesBox, center: AxesVec3, localX: number, localY: number, localZ: number): number {
  const east = localX + center[0] >= (box.min[0] + box.max[0]) / 2 ? 1 : 0;
  const north = -localZ + center[1] >= (box.min[1] + box.max[1]) / 2 ? 2 : 0;
  const up = localY + center[2] >= (box.min[2] + box.max[2]) / 2 ? 4 : 0;
  return east | north | up;
}

function edge(box: AxesBox, axis: AxesAxis, side: AxesSide): number {
  const index = AXIS_INDEX[axis];
  return side > 0 ? box.max[index] : box.min[index];
}

function maxSpan(box: AxesBox): number {
  return Math.max(box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]);
}

export type ElevationCorner = 'a' | 'b';

export function elevationCornerLocal(box: AxesBox, center: AxesVec3, sides: AxesSides, corner: ElevationCorner): [number, number, number] {
  const east = corner === 'a' ? edge(box, 'east', sides.east) : edge(box, 'east', (sides.east * -1) as AxesSide);
  const north = corner === 'a' ? edge(box, 'north', (sides.north * -1) as AxesSide) : edge(box, 'north', sides.north);
  return worldToLocal([east, north, edge(box, 'elevation', (sides.up * -1) as AxesSide)], center);
}

export function buildAxesLabels(
  box: AxesBox,
  ticks: AxesTicks,
  center: AxesVec3,
  sides: AxesSides,
  corner: ElevationCorner = 'a',
): AxesLabel[] {
  const pad = maxSpan(box) * AXES_LABEL_PAD_RATIO;
  const titlePad = pad * AXES_TITLE_PAD_FACTOR;
  const nearE = edge(box, 'east', sides.east);
  const nearN = edge(box, 'north', sides.north);
  const farN = edge(box, 'north', (sides.north * -1) as AxesSide);
  const backZ = edge(box, 'elevation', (sides.up * -1) as AxesSide);
  const outZ = (amount: number) => backZ - sides.up * amount;
  const farE = edge(box, 'east', (sides.east * -1) as AxesSide);
  const outE = (amount: number) => nearE + sides.east * amount;
  const outNNear = (amount: number) => nearN + sides.north * amount;
  const outNFar = (amount: number) => farN - sides.north * amount;
  const make = (id: string, kind: AxesLabel['kind'], axis: AxesAxis, text: string | null, world: AxesVec3): AxesLabel => ({
    id,
    kind,
    axis,
    text,
    world,
    local: worldToLocal(world, center),
  });
  const labels: AxesLabel[] = [];
  ticks.east.forEach((tick, index) => labels.push(make(`east-${index}`, 'tick', 'east', tick.text, [tick.value, outNNear(pad), outZ(pad)])));
  ticks.north.forEach((tick, index) => labels.push(make(`north-${index}`, 'tick', 'north', tick.text, [outE(pad), tick.value, outZ(pad)])));
  const elevationE = (amount: number) => (corner === 'a' ? outE(amount) : farE - sides.east * amount);
  const elevationN = (amount: number) => (corner === 'a' ? outNFar(amount) : outNNear(amount));
  ticks.elevation.forEach((tick, index) => labels.push(make(`elevation-${index}`, 'tick', 'elevation', tick.text, [elevationE(pad), elevationN(pad), tick.value])));
  labels.push(make('title-east', 'title', 'east', null, [(box.min[0] + box.max[0]) / 2, outNNear(titlePad), outZ(titlePad)]));
  labels.push(make('title-north', 'title', 'north', null, [outE(titlePad), (box.min[1] + box.max[1]) / 2, outZ(titlePad)]));
  labels.push(make('title-elevation', 'title', 'elevation', null, [elevationE(titlePad), elevationN(titlePad), (box.min[2] + box.max[2]) / 2]));
  return labels;
}

function pushSegment(out: number[], a: AxesVec3, b: AxesVec3, center: AxesVec3): void {
  const la = worldToLocal(a, center);
  const lb = worldToLocal(b, center);
  out.push(la[0], la[1], la[2], lb[0], lb[1], lb[2]);
}

function planePoint(axis: AxesAxis, fixed: number, u: number, v: number): AxesVec3 {
  if (axis === 'east') return [fixed, u, v];
  if (axis === 'north') return [u, fixed, v];
  return [u, v, fixed];
}

function planeAxes(axis: AxesAxis): [AxesAxis, AxesAxis] {
  if (axis === 'east') return ['north', 'elevation'];
  if (axis === 'north') return ['east', 'elevation'];
  return ['east', 'north'];
}

export function buildAxesPlanes(box: AxesBox, ticks: AxesTicks, center: AxesVec3): AxesPlane[] {
  const planes: AxesPlane[] = [];
  for (const axis of AXIS_ORDER) {
    const [uAxis, vAxis] = planeAxes(axis);
    const uIndex = AXIS_INDEX[uAxis];
    const vIndex = AXIS_INDEX[vAxis];
    const uMin = box.min[uIndex];
    const uMax = box.max[uIndex];
    const vMin = box.min[vIndex];
    const vMax = box.max[vIndex];
    for (const side of [-1, 1] as const) {
      const fixed = edge(box, axis, side);
      const out: number[] = [];
      for (const tick of ticks[uAxis]) pushSegment(out, planePoint(axis, fixed, tick.value, vMin), planePoint(axis, fixed, tick.value, vMax), center);
      for (const tick of ticks[vAxis]) pushSegment(out, planePoint(axis, fixed, uMin, tick.value), planePoint(axis, fixed, uMax, tick.value), center);
      pushSegment(out, planePoint(axis, fixed, uMin, vMin), planePoint(axis, fixed, uMax, vMin), center);
      pushSegment(out, planePoint(axis, fixed, uMin, vMax), planePoint(axis, fixed, uMax, vMax), center);
      pushSegment(out, planePoint(axis, fixed, uMin, vMin), planePoint(axis, fixed, uMin, vMax), center);
      pushSegment(out, planePoint(axis, fixed, uMax, vMin), planePoint(axis, fixed, uMax, vMax), center);
      planes.push({ axis, side, positions: new Float32Array(out) });
    }
  }
  return planes;
}

export function isBackPlane(plane: Pick<AxesPlane, 'axis' | 'side'>, sides: AxesSides): boolean {
  const near = plane.axis === 'east' ? sides.east : plane.axis === 'north' ? sides.north : sides.up;
  return plane.side !== near;
}

export function formatAxesTitleKey(axis: AxesAxis): string {
  return `viewer.axes.${axis}`;
}
