import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import type { ReactNode } from 'react';
import { DEMO_MESH_IDS, useSession } from '../../../stores/session';
import { useBlastView } from '../../../stores/blastView';
import { Mesh3DViewer } from '../Mesh3DViewer';
import type {
  InstabilityFilesResponse,
  InstabilityOverlayResponse,
  InstabilityPolygonOverlay,
} from '../../../api/types';

const REV_A = 'a'.repeat(64);
const REV_B = 'b'.repeat(64);
const CENTER_X = 7_000_000;
const CENTER_Y = 6_000_000;
const CENTER_Z = 500;

const TOPO = {
  x: [CENTER_X - 50, CENTER_X + 50, CENTER_X - 50, CENTER_X + 50],
  y: [CENTER_Y - 50, CENTER_Y - 50, CENTER_Y + 50, CENTER_Y + 50],
  z: [CENTER_Z, CENTER_Z, CENTER_Z, CENTER_Z],
  faces: [[0, 1, 2], [1, 3, 2]],
};

const OVERLAY_VERTICES: InstabilityPolygonOverlay['vertices'] = [
  [CENTER_X + 0.01, CENTER_Y + 0.02, CENTER_Z + 0.03],
  [CENTER_X + 3.01, CENTER_Y + 0.02, CENTER_Z + 0.13],
  [CENTER_X + 0.01, CENTER_Y + 2.02, CENTER_Z + 0.23],
];

function overlayPolygon(instabilityId = 'I-001'): InstabilityPolygonOverlay {
  return {
    file_id: '11111111-1111-4111-8111-111111111111',
    instability_id: instabilityId,
    source_file: 'F12.dxf',
    layer: 'INESTABILIDADES',
    index: 1,
    phase: null,
    pattern_ids: [],
    declared_bench_level: null,
    z_min: CENTER_Z + 0.03,
    z_max: CENTER_Z + 0.23,
    plan_area_m2: 3,
    vertices: OVERLAY_VERTICES,
    plan_parts: [{ exterior: OVERLAY_VERTICES.map((v) => [v[0], v[1]]), holes: [] }],
    mesh: { vertices: OVERLAY_VERTICES, faces: [[0, 1, 2]] },
  };
}

let overlayData: InstabilityOverlayResponse | null = null;
let filesData: InstabilityFilesResponse | null = null;
let overlayFetching = false;
let overlayError = false;
let filesFetching = false;
let filesError = false;

function setMatchingBank(revision = REV_A): void {
  overlayData = { revision, polygons: [overlayPolygon()] };
  filesData = { revision, files: [] };
}

const view = {
  raycaster: { params: {} },
  camera: new THREE.PerspectiveCamera(),
  size: { width: 800, height: 600 },
  gl: { domElement: document.createElement('canvas') },
};

vi.mock('@react-three/fiber', () => ({
  Canvas: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  useFrame: () => undefined,
  useThree: () => view,
}));

vi.mock('@react-three/drei', () => ({
  Html: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  OrbitControls: () => null,
  GizmoHelper: ({ children }: { children: ReactNode }) => <>{children}</>,
  GizmoViewport: () => null,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('../../../stores/theme', () => ({
  useTheme: (selector: (state: { isDark: boolean }) => unknown) => selector({ isDark: false }),
}));

vi.mock('../../../api/hooks', () => ({
  useMeshVertices: (id: string | null) => ({ data: id ? TOPO : undefined, isLoading: false }),
  useMeshBreaklines: () => ({ data: undefined, isLoading: false }),
  useSections: () => ({ data: [] }),
  useResults: () => ({ data: [] }),
  useHorizontalDeviationMesh: () => ({ data: undefined, isFetching: false, isError: false, refetch: vi.fn() }),
}));

vi.mock('../useBlastHoles3D', () => ({
  useBlastHoles3D: () => ({ data: undefined, isLoading: false, isError: false }),
}));

vi.mock('../../../api/instabilities', () => ({
  useInstabilityFiles: () => ({ data: filesData, isFetching: filesFetching, isError: filesError }),
  useInstabilityOverlay: () => ({ data: overlayData, isFetching: overlayFetching, isError: overlayError }),
}));

function props(element: Element): Record<string, unknown> {
  const key = Object.keys(element).find((entry) => entry.startsWith('__reactProps$'));
  if (!key) throw new Error('React props missing');
  return (element as unknown as Record<string, Record<string, unknown>>)[key]!;
}

function instabilityMesh(container: HTMLElement): Element | undefined {
  return Array.from(container.querySelectorAll('mesh')).find((element) => {
    const name = props(element).name;
    return typeof name === 'string' && name.startsWith('instability-fill-');
  });
}

beforeEach(() => {
  overlayData = null;
  filesData = null;
  overlayFetching = false;
  overlayError = false;
  filesFetching = false;
  filesError = false;
  useSession.setState({ topoMeshId: 'topo-instability', designMeshId: null });
  useBlastView.getState().reset();
});

afterEach(() => {
  cleanup();
  useSession.getState().reset();
  useBlastView.getState().reset();
});

describe('Mesh3DViewer · capa 3D de inestabilidades', () => {
  it('shows the layer by default with the exact server mesh and viewer-space precision', () => {
    setMatchingBank();
    const { container } = render(<Mesh3DViewer />);

    const toggle = screen.getByTestId('instability-3d-toggle') as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    expect(screen.getByLabelText('instability.show3d')).toBe(toggle);

    const mesh = instabilityMesh(container);
    expect(mesh).toBeDefined();
    const geometry = props(mesh!).geometry as THREE.BufferGeometry;
    const positions = geometry.getAttribute('position').array as Float32Array;
    expect(positions[0]).toBeCloseTo(0.01, 5);
    expect(positions[1]).toBeCloseTo(0.03, 5);
    expect(positions[2]).toBeCloseTo(-0.02, 5);
    expect(Array.from(geometry.index!.array)).toEqual([0, 1, 2]);

    const material = props(mesh!.querySelector('meshstandardmaterial')!);
    expect(material).toMatchObject({
      color: '#D81B60',
      transparent: true,
      opacity: 0.35,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    // The contour is rendered too (original DXF vertices, no synthetic prism).
    expect(container.querySelector('line[name^="instability-outline-"]')).not.toBeNull();
  });

  it('toggles independently from the topography/design/section layers', () => {
    setMatchingBank();
    const { container } = render(<Mesh3DViewer />);

    fireEvent.click(screen.getByLabelText('viewer.layer_topo'));
    expect(instabilityMesh(container)).toBeDefined();

    const toggle = screen.getByTestId('instability-3d-toggle') as HTMLInputElement;
    fireEvent.click(toggle);
    expect(toggle.checked).toBe(false);
    expect(instabilityMesh(container)).toBeUndefined();

    fireEvent.click(toggle);
    expect(toggle.checked).toBe(true);
    expect(instabilityMesh(container)).toBeDefined();
  });

  it('never draws a bank whose revision does not match the file bank', () => {
    overlayData = { revision: REV_B, polygons: [overlayPolygon('I-NEW')] };
    filesData = { revision: REV_A, files: [] };
    const { container } = render(<Mesh3DViewer />);

    expect(screen.queryByTestId('instability-3d-toggle')).toBeNull();
    expect(instabilityMesh(container)).toBeUndefined();
  });

  it('hides both while either instability query is fetching, then recovers', () => {
    setMatchingBank();
    const { container, rerender } = render(<Mesh3DViewer />);
    expect(instabilityMesh(container)).toBeDefined();

    overlayFetching = true;
    rerender(<Mesh3DViewer />);
    expect(screen.queryByTestId('instability-3d-toggle')).toBeNull();
    expect(instabilityMesh(container)).toBeUndefined();

    overlayFetching = false;
    filesFetching = true;
    rerender(<Mesh3DViewer />);
    expect(instabilityMesh(container)).toBeUndefined();

    filesFetching = false;
    rerender(<Mesh3DViewer />);
    expect(instabilityMesh(container)).toBeDefined();
  });

  it('drops the previous geometry when the overlay becomes empty', () => {
    setMatchingBank();
    const { container, rerender } = render(<Mesh3DViewer />);
    expect(instabilityMesh(container)).toBeDefined();

    overlayData = { revision: REV_A, polygons: [] };
    rerender(<Mesh3DViewer />);
    expect(screen.queryByTestId('instability-3d-toggle')).toBeNull();
    expect(instabilityMesh(container)).toBeUndefined();
  });

  it('does not render in demo mode even if a cached bank is present', () => {
    setMatchingBank();
    useSession.setState({ topoMeshId: DEMO_MESH_IDS.topo });
    const { container } = render(<Mesh3DViewer />);

    expect(screen.queryByTestId('instability-3d-toggle')).toBeNull();
    expect(instabilityMesh(container)).toBeUndefined();
  });
});
