export type BlastViewVec3 = readonly [number, number, number];

export interface BlastHoleViewPoint {
  collar: readonly number[] | null | undefined;
  toe?: readonly number[] | null;
}

export interface BlastHolesBounds {
  min: BlastViewVec3;
  max: BlastViewVec3;
  center: BlastViewVec3;
  radius: number;
}

export interface BlastHolesFit {
  target: BlastViewVec3;
  distance: number;
}

export interface BlastCollarPick {
  index: number;
  screenDistancePx: number;
}

export const BLAST_COLLAR_SIZE_PX = 8;
export const BLAST_COLLAR_HALO_SIZE_PX = 18;
export const BLAST_TRAJECTORY_WIDTH_PX = 2;
export const BLAST_TRAJECTORY_OPACITY = 0.5;
export const BLAST_COLLAR_PICK_RADIUS_PX = 8;
const MIN_FIT_RADIUS_M = 15;
const MIN_FIT_DISTANCE_M = 10;

function isFinitePoint(point: readonly number[] | null | undefined): point is readonly [number, number, number] {
  return Array.isArray(point) && point.length === 3 && point.every(Number.isFinite);
}

export function computeBlastHolesBounds(
  holes: readonly BlastHoleViewPoint[],
  center: BlastViewVec3 = [0, 0, 0],
): BlastHolesBounds | null {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  let count = 0;
  const include = (point: readonly [number, number, number]) => {
    const x = point[0] - center[0];
    const y = point[2] - center[2];
    const z = -(point[1] - center[1]);
    if (x < min[0]!) min[0] = x;
    if (y < min[1]!) min[1] = y;
    if (z < min[2]!) min[2] = z;
    if (x > max[0]!) max[0] = x;
    if (y > max[1]!) max[1] = y;
    if (z > max[2]!) max[2] = z;
  };
  for (const hole of holes) {
    if (!isFinitePoint(hole.collar)) continue;
    include(hole.collar);
    if (isFinitePoint(hole.toe)) include(hole.toe);
    count += 1;
  }
  if (count === 0) return null;
  const mid: BlastViewVec3 = [(min[0]! + max[0]!) / 2, (min[1]! + max[1]!) / 2, (min[2]! + max[2]!) / 2];
  const radius = Math.hypot(max[0]! - min[0]!, max[1]! - min[1]!, max[2]! - min[2]!) / 2;
  return {
    min: [min[0]!, min[1]!, min[2]!],
    max: [max[0]!, max[1]!, max[2]!],
    center: mid,
    radius,
  };
}

export function computeBlastHolesFit(
  bounds: BlastHolesBounds,
  fovDegrees: number,
  aspect: number,
  margin = 1.15,
  viewDirection?: BlastViewVec3,
): BlastHolesFit {
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  const verticalHalf = (Math.min(Math.max(fovDegrees, 1), 170) * Math.PI) / 360;
  const tanVertical = Math.tan(verticalHalf);
  const tanHorizontal = tanVertical * safeAspect;
  const direction = viewDirection ? normalize(viewDirection) : null;
  if (!direction) {
    const half = Math.min(verticalHalf, Math.atan(tanHorizontal));
    const radius = Math.max(bounds.radius, MIN_FIT_RADIUS_M);
    return { target: bounds.center, distance: Math.max(MIN_FIT_DISTANCE_M, (radius * margin) / Math.sin(half)) };
  }
  const [dx, dy, dz] = direction;
  let right: BlastViewVec3 = [dz, 0, -dx];
  const rightLength = Math.hypot(right[0], right[2]);
  right = rightLength < 1e-9 ? [1, 0, 0] : [right[0] / rightLength, 0, right[2] / rightLength];
  const up: BlastViewVec3 = [
    dy * right[2] - dz * right[1],
    dz * right[0] - dx * right[2],
    dx * right[1] - dy * right[0],
  ];
  const floorHalf = MIN_FIT_RADIUS_M;
  let required = 0;
  for (let corner = 0; corner < 8; corner += 1) {
    const x = (corner & 1 ? bounds.max[0] : bounds.min[0]) - bounds.center[0];
    const y = (corner & 2 ? bounds.max[1] : bounds.min[1]) - bounds.center[1];
    const z = (corner & 4 ? bounds.max[2] : bounds.min[2]) - bounds.center[2];
    const depth = x * dx + y * dy + z * dz;
    const lateral = Math.max(Math.abs(x * right[0] + y * right[1] + z * right[2]), floorHalf);
    const vertical = Math.max(Math.abs(x * up[0] + y * up[1] + z * up[2]), floorHalf);
    required = Math.max(required, depth + lateral / tanHorizontal, depth + vertical / tanVertical);
  }
  return { target: bounds.center, distance: Math.max(MIN_FIT_DISTANCE_M, required * margin) };
}

function normalize(vector: BlastViewVec3): BlastViewVec3 | null {
  const length = Math.hypot(vector[0], vector[1], vector[2]);
  return length < 1e-9 || !Number.isFinite(length) ? null : [vector[0] / length, vector[1] / length, vector[2] / length];
}

export function getBlastPointSizePx(cssPx: number, pixelRatio: number, maxDevicePx = Infinity): number {
  const ratio = Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : 1;
  return Math.min(maxDevicePx, Math.max(1, cssPx * ratio));
}

export function pickBlastHoleCollar(
  positions: ArrayLike<number>,
  viewProjection: ArrayLike<number>,
  pointerNdcX: number,
  pointerNdcY: number,
  widthPx: number,
  heightPx: number,
  radiusPx = BLAST_COLLAR_PICK_RADIUS_PX,
): BlastCollarPick | null {
  const e = viewProjection;
  const halfWidth = widthPx / 2;
  const halfHeight = heightPx / 2;
  const limit = radiusPx * radiusPx;
  let best = -1;
  let bestDistance = limit;
  for (let offset = 0, index = 0; offset + 2 < positions.length; offset += 3, index += 1) {
    const x = positions[offset]!;
    const y = positions[offset + 1]!;
    const z = positions[offset + 2]!;
    const w = e[3]! * x + e[7]! * y + e[11]! * z + e[15]!;
    if (w <= 0) continue;
    const clipZ = e[2]! * x + e[6]! * y + e[10]! * z + e[14]!;
    if (clipZ < -w || clipZ > w) continue;
    const dx = ((e[0]! * x + e[4]! * y + e[8]! * z + e[12]!) / w - pointerNdcX) * halfWidth;
    const dy = ((e[1]! * x + e[5]! * y + e[9]! * z + e[13]!) / w - pointerNdcY) * halfHeight;
    const squared = dx * dx + dy * dy;
    if (squared <= bestDistance) {
      bestDistance = squared;
      best = index;
    }
  }
  return best < 0 ? null : { index: best, screenDistancePx: Math.sqrt(bestDistance) };
}

export function buildColorbarTicks(min: number, max: number, target = 5): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max) || min >= max || target < 1) return [];
  const raw = (max - min) / target;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const normalized = raw / magnitude;
  const step = (normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10) * magnitude;
  const ticks: number[] = [];
  const epsilon = step * 1e-9;
  for (let value = Math.ceil(min / step - 1e-9) * step; value <= max + epsilon; value += step) {
    ticks.push(Number(value.toPrecision(12)));
  }
  return ticks;
}

export function colorbarTickPosition(value: number, min: number, max: number): number {
  return Math.min(1, Math.max(0, (value - min) / (max - min)));
}
