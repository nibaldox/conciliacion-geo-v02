import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import {
  BLAST_COLLAR_HALO_SIZE_PX,
  BLAST_COLLAR_PICK_RADIUS_PX,
  BLAST_COLLAR_SIZE_PX,
  BLAST_TRAJECTORY_OPACITY,
  BLAST_TRAJECTORY_WIDTH_PX,
  getBlastPointSizePx,
  pickBlastHoleCollar,
} from './blastHoleView';

export type BlastHolePoint = readonly [number, number, number] | null | undefined;

export interface BlastHole3D {
  key: string;
  collar: BlastHolePoint;
  toe?: BlastHolePoint;
  color?: string;
}

export interface BlastHoleGeometryData {
  linePositions: Float32Array;
  lineColors: Float32Array;
  collarPositions: Float32Array;
  collarHoles: BlastHole3D[];
  completeCount: number;
  collarOnlyCount: number;
  excludedCount: number;
}

export interface BlastHolesLayerProps {
  holes: readonly BlastHole3D[];
  center: readonly [number, number, number];
  visible?: boolean;
  collarSizePx?: number;
  trajectoryWidthPx?: number;
  trajectoryColor?: THREE.ColorRepresentation;
  completeCollarColor?: THREE.ColorRepresentation;
  collarOnlyColor?: THREE.ColorRepresentation;
  selectedKey?: string | null;
  selectedColor?: THREE.ColorRepresentation;
  onSelect?: (key: string) => void;
  colorTrajectories?: boolean;
  colorCollars?: boolean;
}

const COLLAR_VERTEX_SHADER = `
uniform float uSize;
attribute vec3 aColor;
varying vec3 vColor;
void main() {
  vColor = aColor;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  gl_PointSize = uSize;
}`;

const COLLAR_FRAGMENT_SHADER = `
varying vec3 vColor;
void main() {
  vec2 p = gl_PointCoord - vec2(0.5);
  if (dot(p, p) > 0.25) discard;
  gl_FragColor = vec4(vColor, 1.0);
  #include <colorspace_fragment>
}`;

function isPoint(point: BlastHolePoint): point is readonly [number, number, number] {
  return Array.isArray(point) && point.length === 3 && point.every(Number.isFinite);
}

export function getBlastHoleKeyByInstanceId(
  holes: readonly BlastHole3D[],
  instanceId: number | undefined,
): string | null {
  if (instanceId === undefined || instanceId < 0) return null;
  let instanceIndex = 0;
  for (const hole of holes) {
    if (!isPoint(hole.collar)) continue;
    if (instanceIndex === instanceId) return hole.key;
    instanceIndex += 1;
  }
  return null;
}

export function handleBlastHoleInstanceSelection(
  holes: readonly BlastHole3D[],
  instanceId: number | undefined,
  onSelect: ((key: string) => void) | undefined,
  stopPropagation: () => void,
): void {
  stopPropagation();
  const key = getBlastHoleKeyByInstanceId(holes, instanceId);
  if (key !== null) onSelect?.(key);
}

export function getBlastHoleCollarColor(
  hole: BlastHole3D,
  completeCollarColor: THREE.ColorRepresentation,
  collarOnlyColor: THREE.ColorRepresentation,
  colorCollars = true,
): THREE.ColorRepresentation {
  if (colorCollars && hole.color) return hole.color;
  return isPoint(hole.toe) ? completeCollarColor : collarOnlyColor;
}

export function getBlastHoleMarkerColor(
  hole: BlastHole3D,
  completeCollarColor: THREE.ColorRepresentation,
  collarOnlyColor: THREE.ColorRepresentation,
): THREE.ColorRepresentation {
  return getBlastHoleCollarColor(hole, completeCollarColor, collarOnlyColor, true);
}

export function getBlastHoleLocalCollar(
  holes: readonly BlastHole3D[],
  key: string | null | undefined,
  center: readonly [number, number, number] = [0, 0, 0],
): [number, number, number] | null {
  if (key === null || key === undefined) return null;
  const hole = holes.find((candidate) => candidate.key === key);
  if (!hole || !isPoint(hole.collar)) return null;
  const [centerX, centerY, centerZ] = center;
  return [hole.collar[0] - centerX, hole.collar[2] - centerZ, -(hole.collar[1] - centerY)];
}

export function buildBlastHoleCollarColors(
  collarHoles: readonly BlastHole3D[],
  completeCollarColor: THREE.ColorRepresentation,
  collarOnlyColor: THREE.ColorRepresentation,
  colorCollars = true,
): Float32Array {
  const colors = new Float32Array(collarHoles.length * 3);
  const color = new THREE.Color();
  for (let index = 0; index < collarHoles.length; index += 1) {
    color.set(getBlastHoleCollarColor(collarHoles[index]!, completeCollarColor, collarOnlyColor, colorCollars));
    colors[index * 3] = color.r;
    colors[index * 3 + 1] = color.g;
    colors[index * 3 + 2] = color.b;
  }
  return colors;
}

export function buildBlastHoleGeometry(
  holes: readonly BlastHole3D[],
  center: readonly [number, number, number] = [0, 0, 0],
): BlastHoleGeometryData {
  const linePositions: number[] = [];
  const lineColors: number[] = [];
  const collarPositions: number[] = [];
  const collarHoles: BlastHole3D[] = [];
  let completeCount = 0;
  let collarOnlyCount = 0;
  let excludedCount = 0;
  const lineColor = new THREE.Color();
  const [centerX, centerY, centerZ] = center;
  const toLocal = (point: readonly [number, number, number]): [number, number, number] => [
    point[0] - centerX,
    point[2] - centerZ,
    -(point[1] - centerY),
  ];

  for (const hole of holes) {
    if (!isPoint(hole.collar)) {
      excludedCount += 1;
      continue;
    }
    const localCollar = toLocal(hole.collar);
    collarPositions.push(localCollar[0], localCollar[1], localCollar[2]);
    collarHoles.push(hole);
    if (isPoint(hole.toe)) {
      const localToe = toLocal(hole.toe);
      linePositions.push(localCollar[0], localCollar[1], localCollar[2], localToe[0], localToe[1], localToe[2]);
      lineColor.set(hole.color ?? '#969696');
      lineColors.push(lineColor.r, lineColor.g, lineColor.b, lineColor.r, lineColor.g, lineColor.b);
      completeCount += 1;
    } else {
      collarOnlyCount += 1;
    }
  }

  return {
    linePositions: new Float32Array(linePositions),
    lineColors: new Float32Array(lineColors),
    collarPositions: new Float32Array(collarPositions),
    collarHoles,
    completeCount,
    collarOnlyCount,
    excludedCount,
  };
}

function createPointsGeometry(positions: Float32Array, colors: Float32Array): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('aColor', new THREE.BufferAttribute(colors, 3));
  return geometry;
}

function createCollarMaterial(sizePx: number): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { uSize: { value: sizePx } },
    vertexShader: COLLAR_VERTEX_SHADER,
    fragmentShader: COLLAR_FRAGMENT_SHADER,
  });
}

function readMaxPointSize(gl: THREE.WebGLRenderer | undefined): number {
  try {
    const context = gl?.getContext?.();
    const range = context?.getParameter(context.ALIASED_POINT_SIZE_RANGE) as ArrayLike<number> | null | undefined;
    return range && Number.isFinite(range[1]) ? range[1]! : Infinity;
  } catch {
    return Infinity;
  }
}

export function BlastHolesLayer({
  holes,
  center,
  visible = true,
  collarSizePx = BLAST_COLLAR_SIZE_PX,
  trajectoryWidthPx = BLAST_TRAJECTORY_WIDTH_PX,
  trajectoryColor = '#969696',
  completeCollarColor = '#f97316',
  collarOnlyColor = '#38bdf8',
  selectedKey = null,
  selectedColor = '#fde047',
  onSelect,
  colorTrajectories = false,
  colorCollars = true,
}: BlastHolesLayerProps) {
  const get = useThree((state) => state.get);
  const size = useThree((state) => state.size);
  const gl = useThree((state) => state.gl);
  const pixelRatio = useThree((state) => state.viewport?.dpr) ?? 1;
  const data = useMemo(() => buildBlastHoleGeometry(holes, center), [holes, center]);
  const selectedPosition = useMemo(() => getBlastHoleLocalCollar(holes, selectedKey, center), [holes, selectedKey, center]);
  const maxPointSize = useMemo(() => readMaxPointSize(gl), [gl]);
  const collarDevicePx = getBlastPointSizePx(collarSizePx, pixelRatio, maxPointSize);
  const haloDevicePx = getBlastPointSizePx(Math.max(BLAST_COLLAR_HALO_SIZE_PX, collarSizePx + 8), pixelRatio, maxPointSize);

  const collarGeometry = useMemo(() => createPointsGeometry(
    data.collarPositions,
    buildBlastHoleCollarColors(data.collarHoles, completeCollarColor, collarOnlyColor, colorCollars),
  ), [data, completeCollarColor, collarOnlyColor, colorCollars]);
  const collarMaterial = useMemo(() => createCollarMaterial(collarDevicePx), [collarDevicePx]);
  const haloGeometry = useMemo(() => {
    if (!selectedPosition) return null;
    const color = new THREE.Color(selectedColor);
    return createPointsGeometry(new Float32Array(selectedPosition), new Float32Array([color.r, color.g, color.b]));
  }, [selectedPosition, selectedColor]);
  const haloMaterial = useMemo(() => {
    const material = createCollarMaterial(haloDevicePx);
    material.depthTest = false;
    material.depthWrite = false;
    return material;
  }, [haloDevicePx]);

  const lines = useMemo(() => {
    if (data.linePositions.length === 0) return null;
    const geometry = new LineSegmentsGeometry();
    geometry.setPositions(data.linePositions);
    if (colorTrajectories) geometry.setColors(data.lineColors);
    const material = new LineMaterial({
      color: new THREE.Color(trajectoryColor).getHex(),
      vertexColors: colorTrajectories,
      transparent: true,
      opacity: colorTrajectories ? 0.78 : BLAST_TRAJECTORY_OPACITY,
      depthWrite: false,
    });
    const object = new LineSegments2(geometry, material);
    object.raycast = () => undefined;
    object.frustumCulled = false;
    return object;
  }, [data, colorTrajectories, trajectoryColor]);

  useEffect(() => {
    if (!lines) return;
    lines.material.linewidth = trajectoryWidthPx * pixelRatio;
    lines.material.resolution.set(size.width * pixelRatio, size.height * pixelRatio);
  }, [lines, trajectoryWidthPx, pixelRatio, size.width, size.height]);

  useEffect(() => () => collarGeometry.dispose(), [collarGeometry]);
  useEffect(() => () => collarMaterial.dispose(), [collarMaterial]);
  useEffect(() => () => haloGeometry?.dispose(), [haloGeometry]);
  useEffect(() => () => haloMaterial.dispose(), [haloMaterial]);
  useEffect(() => () => {
    lines?.geometry.dispose();
    lines?.material.dispose();
  }, [lines]);

  const collarsRef = useRef<THREE.Points>(null);
  const viewProjection = useMemo(() => new THREE.Matrix4(), []);
  const raycastCollars = useCallback((raycaster: THREE.Raycaster, intersects: THREE.Intersection[]) => {
    const { pointer, size: viewSize, camera } = get();
    viewProjection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const pick = pickBlastHoleCollar(
      data.collarPositions, viewProjection.elements, pointer.x, pointer.y,
      viewSize.width, viewSize.height, BLAST_COLLAR_PICK_RADIUS_PX,
    );
    const object = collarsRef.current;
    if (!pick || !object) return;
    const offset = pick.index * 3;
    const point = new THREE.Vector3(data.collarPositions[offset], data.collarPositions[offset + 1], data.collarPositions[offset + 2]);
    intersects.push({ distance: raycaster.ray.origin.distanceTo(point) * 0.995, point, object, index: pick.index });
  }, [get, data, viewProjection]);

  if (!visible) return null;
  return (
    <group name="blast-holes-layer">
      {lines && <primitive object={lines} name="blast-hole-trajectories" renderOrder={1} />}
      {haloGeometry && (
        <points name="blast-hole-selection-halo" geometry={haloGeometry} material={haloMaterial} renderOrder={2} frustumCulled={false} raycast={() => undefined} />
      )}
      {data.collarPositions.length > 0 && (
        <points
          ref={collarsRef}
          name="blast-hole-collars"
          geometry={collarGeometry}
          material={collarMaterial}
          renderOrder={3}
          frustumCulled={false}
          raycast={raycastCollars}
          onClick={(event) => handleBlastHoleInstanceSelection(data.collarHoles, event.index, onSelect, () => event.stopPropagation())}
        />
      )}
    </group>
  );
}
