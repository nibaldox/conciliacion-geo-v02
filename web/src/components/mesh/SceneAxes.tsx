import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import {
  buildAxesLabels,
  boxEquals,
  buildAxesPlanes,
  buildAxesTicks,
  cameraSidesKey,
  elevationCornerLocal,
  formatAxesTitleKey,
  isBackPlane,
  sidesFromKey,
  type AxesBox,
  type AxesLabel,
  type AxesSides,
  type AxesVec3,
  type ElevationCorner,
} from './sceneAxes';

export const AXES_CONTAINER_TEST_ID = 'scene-axes-labels';
const NO_KEY = -1;

const noRaycast = () => undefined;

export interface SceneAxesProps {
  box: AxesBox;
  center: AxesVec3;
  lineColor: string;
}

interface LabelRuntime {
  labels: AxesLabel[];
  nodes: HTMLElement[];
  positions: Float32Array;
  shown: boolean[];
  sidesKey: number;
  corner: ElevationCorner;
  sides: AxesSides;
  view: Float64Array;
  viewWidth: number;
  viewHeight: number;
  dirty: boolean;
}

function createRuntime(): LabelRuntime {
  return {
    labels: [],
    nodes: [],
    positions: new Float32Array(0),
    shown: [],
    sidesKey: NO_KEY,
    corner: 'a',
    sides: sidesFromKey(0),
    view: new Float64Array(32),
    viewWidth: 0,
    viewHeight: 0,
    dirty: true,
  };
}

function styleLabel(node: HTMLElement, kind: AxesLabel['kind']): void {
  node.style.cssText = [
    'position:absolute',
    'left:0',
    'top:0',
    'white-space:nowrap',
    'pointer-events:none',
    'user-select:none',
    'will-change:transform',
    'visibility:hidden',
    kind === 'title'
      ? 'font-size:12px;font-weight:600;color:var(--color-text-primary)'
      : 'font-size:10px;font-weight:500;color:var(--color-text-secondary)',
    'font-variant-numeric:tabular-nums',
    'text-shadow:0 0 3px var(--color-viewer-bg),0 0 2px var(--color-viewer-bg)',
  ].join(';');
}

function useStableBox(box: AxesBox): AxesBox {
  const [stable, setStable] = useState(box);
  const same = boxEquals(stable, box);
  if (!same) setStable(box);
  return same ? stable : box;
}

export function SceneAxes({ box: boxProp, center, lineColor }: SceneAxesProps) {
  const box = useStableBox(boxProp);
  const { t, i18n } = useTranslation();
  const language = i18n?.language;
  const { gl, camera, size } = useThree();
  const runtime = useRef<LabelRuntime>(createRuntime());
  const ticks = useMemo(() => buildAxesTicks(box), [box]);
  const planes = useMemo(() => buildAxesPlanes(box, ticks, center), [box, ticks, center]);
  const material = useMemo(
    () => new THREE.LineBasicMaterial({ color: lineColor, transparent: true, opacity: 0.55, depthWrite: false }),
    [lineColor],
  );
  const group = useMemo(() => {
    const root = new THREE.Group();
    root.name = 'scene-axes';
    root.raycast = noRaycast;
    for (const plane of planes) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(plane.positions, 3));
      const lines = new THREE.LineSegments(geometry, material);
      lines.raycast = noRaycast;
      lines.frustumCulled = false;
      lines.renderOrder = -1;
      lines.visible = false;
      root.add(lines);
    }
    return root;
  }, [planes, material]);

  useEffect(() => () => {
    for (const child of group.children) (child as THREE.LineSegments).geometry.dispose();
  }, [group]);
  useEffect(() => () => material.dispose(), [material]);

  const titles = useMemo(() => ({
    east: t(formatAxesTitleKey('east')),
    north: t(formatAxesTitleKey('north')),
    elevation: t(formatAxesTitleKey('elevation')),
  }), [t, language]);

  useEffect(() => {
    const parent = gl.domElement.parentElement;
    if (!parent) return undefined;
    const container = document.createElement('div');
    container.dataset.testid = AXES_CONTAINER_TEST_ID;
    container.setAttribute('aria-hidden', 'true');
    container.style.cssText = 'position:absolute;inset:0;overflow:hidden;pointer-events:none;z-index:1';
    parent.appendChild(container);
    const state = runtime.current;
    state.labels = buildAxesLabels(box, ticks, center, sidesFromKey(0));
    state.sidesKey = NO_KEY;
    state.corner = 'a';
    state.positions = new Float32Array(state.labels.length * 3);
    state.shown = state.labels.map(() => false);
    state.nodes = state.labels.map((label) => {
      const node = document.createElement('span');
      node.dataset.axis = label.axis;
      node.dataset.kind = label.kind;
      styleLabel(node, label.kind);
      node.textContent = label.text ?? titles[label.axis];
      container.appendChild(node);
      return node;
    });
    state.dirty = true;
    return () => {
      container.remove();
      state.nodes = [];
      state.labels = [];
    };
  }, [gl, box, ticks, center, titles]);

  const projected = useMemo(() => new THREE.Vector3(), []);

  useFrame(() => {
    const state = runtime.current;
    if (state.nodes.length === 0) return;
    camera.updateMatrixWorld();
    const key = cameraSidesKey(box, center, camera.position.x, camera.position.y, camera.position.z);
    let layoutChanged = false;
    if (key !== state.sidesKey) {
      state.sidesKey = key;
      state.sides = sidesFromKey(key);
      const sides = state.sides;
      for (let i = 0; i < planes.length; i += 1) group.children[i]!.visible = isBackPlane(planes[i]!, sides);
      layoutChanged = true;
    }
    const view = state.view;
    const inverse = camera.matrixWorldInverse.elements;
    const projection = camera.projectionMatrix.elements;
    for (let i = 0; i < 16; i += 1) {
      if (view[i] !== inverse[i] || view[16 + i] !== projection[i]) {
        state.dirty = true;
        view[i] = inverse[i]!;
        view[16 + i] = projection[i]!;
      }
    }
    if (state.viewWidth !== size.width || state.viewHeight !== size.height) {
      state.viewWidth = size.width;
      state.viewHeight = size.height;
      state.dirty = true;
    }
    if (!state.dirty && !layoutChanged) return;
    state.dirty = false;
    const cornerA = elevationCornerLocal(box, center, state.sides, 'a');
    const cornerB = elevationCornerLocal(box, center, state.sides, 'b');
    const ax = projected.set(cornerA[0], cornerA[1], cornerA[2]).project(camera).x;
    const bx = projected.set(cornerB[0], cornerB[1], cornerB[2]).project(camera).x;
    const corner: ElevationCorner = ax <= bx ? 'a' : 'b';
    if (corner !== state.corner || layoutChanged) {
      state.corner = corner;
      state.labels = buildAxesLabels(box, ticks, center, state.sides, corner);
      for (let i = 0; i < state.labels.length; i += 1) {
        const local = state.labels[i]!.local;
        state.positions[i * 3] = local[0];
        state.positions[i * 3 + 1] = local[1];
        state.positions[i * 3 + 2] = local[2];
      }
    }
    for (let i = 0; i < state.nodes.length; i += 1) {
      projected.set(state.positions[i * 3]!, state.positions[i * 3 + 1]!, state.positions[i * 3 + 2]!).project(camera);
      const inside = projected.z > -1 && projected.z < 1 && Math.abs(projected.x) <= 1.05 && Math.abs(projected.y) <= 1.05;
      const node = state.nodes[i]!;
      if (inside !== state.shown[i]) {
        state.shown[i] = inside;
        node.style.visibility = inside ? 'visible' : 'hidden';
      }
      if (inside) {
        const x = Math.round((projected.x * 0.5 + 0.5) * size.width * 10) / 10;
        const y = Math.round((-projected.y * 0.5 + 0.5) * size.height * 10) / 10;
        node.style.transform = `translate3d(${x}px,${y}px,0) translate(-50%,-50%)`;
      }
    }
  });

  return <primitive object={group} />;
}
