import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { forwardRef, useImperativeHandle, type ReactNode } from 'react';
import { useSession } from '../../../stores/session';
import { useBlastView } from '../../../stores/blastView';
import { Mesh3DViewer } from '../Mesh3DViewer';

type HoleRecord = { row_id: string; hole_id: string; collar: number[] | null; toe: number[] | null; geometry_status: string; provenance: Record<string, unknown>; attributes: Record<string, unknown>; section_relation: string | null; section_distance_m: number | null };
let blastHolesData: {
  session_id: string; section_id: number | null; corridor_m: number | null; data_revision?: string | null;
  holes: HoleRecord[];
  summary: { total_loaded: number; drawable: number; complete_geometry: number; collar_only: number; without_geometry: number; rejected: number };
} | undefined;

const fakeOrbit = { target: new THREE.Vector3(), enableDamping: true, update: vi.fn() };
const fakeView = {
  raycaster: { params: {} as Record<string, unknown> },
  camera: new THREE.PerspectiveCamera(50, 800 / 600, 1, 50000),
  size: { width: 800, height: 600 },
  gl: { domElement: document.createElement('canvas') },
};
const frameCallbacks: Array<() => void> = [];

vi.mock('@react-three/fiber', () => ({
  Canvas: (props: { children?: ReactNode }) => <div data-testid="canvas">{props.children}</div>,
  useFrame: (callback: () => void) => { frameCallbacks.push(callback); },
  useThree: () => fakeView,
}));

vi.mock('@react-three/drei', () => ({
  Html: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  OrbitControls: forwardRef((_props: object, ref) => { useImperativeHandle(ref, () => fakeOrbit); return null; }),
  GizmoHelper: (props: { children?: ReactNode }) => <>{props.children}</>,
  GizmoViewport: () => null,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => (key.startsWith('blast.overlay.') ? options?.defaultValue ?? key : key) }),
}));

vi.mock('../../../stores/theme', () => ({
  useTheme: (selector: (state: { isDark: boolean }) => unknown) => selector({ isDark: false }),
}));

vi.mock('../../../api/hooks', () => ({
  useMeshVertices: (id: string | null) => ({
    data: id === null ? undefined : { x: [0, 10, 0, 10], y: [0, 0, 10, 10], z: [0, 0, 0, 0] },
    isLoading: false,
  }),
  useMeshBreaklines: () => ({ data: undefined, isLoading: false }),
  useSections: () => ({ data: [] }),
  useResults: () => ({ data: [] }),
  useHorizontalDeviationMesh: () => ({ data: undefined, isFetching: false, isError: false, refetch: vi.fn() }),
}));

vi.mock('../../../api/instabilities', () => ({
  useInstabilityFiles: () => ({ data: null, isFetching: false, isError: false }),
  useInstabilityOverlay: () => ({ data: null, isFetching: false, isError: false }),
}));

vi.mock('../useBlastHoles3D', () => ({
  useBlastHoles3D: () => ({ data: blastHolesData, isLoading: false, isError: false }),
}));

vi.mock('../BlastHolesLayer', () => ({
  BlastHolesLayer: ({ holes }: { holes: Array<{ key: string }> }) => <output data-testid="blast-layer" data-count={holes.length} />,
}));

function holesData(withCharge: boolean) {
  const holes: HoleRecord[] = [
    { row_id: 'row-1', hole_id: 'H-1', collar: [1000, 2000, 100], toe: [1000, 2000, 85], geometry_status: 'complete', provenance: {}, attributes: { Banco_Original: 'B1', Kilos_Cargados_real: withCharge ? 100 : null, Diam_mm: 251 }, section_relation: null, section_distance_m: null },
    { row_id: 'row-2', hole_id: 'H-2', collar: [1100, 2060, 103], toe: [1100, 2060, 88], geometry_status: 'complete', provenance: {}, attributes: { Banco_Original: 'B2', Kilos_Cargados_real: withCharge ? 900 : null, Diam_mm: 270 }, section_relation: null, section_distance_m: null },
  ];
  return {
    session_id: 'session-overlay', section_id: null, corridor_m: null, data_revision: 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
    holes,
    summary: { total_loaded: 2, drawable: 2, complete_geometry: 2, collar_only: 0, without_geometry: 0, rejected: 0 },
  };
}

function renderViewer(mode?: 'blast') {
  const view = render(<Mesh3DViewer mode={mode} />);
  fireEvent.click(screen.getByLabelText('viewer.camera.pivot'));
  return view;
}

function runFrames() {
  act(() => { frameCallbacks.forEach((callback) => callback()); });
}

function confirmSpatial() {
  fireEvent.click(screen.getByLabelText('blast.confirmSpatial3d'));
}

beforeEach(() => {
  blastHolesData = holesData(true);
  frameCallbacks.length = 0;
  fakeOrbit.target.set(0, 0, 0);
  fakeOrbit.update.mockClear();
  fakeView.camera.position.set(100, 80, 100);
  useSession.getState().reset();
  useBlastView.getState().reset();
  useSession.setState({ designMeshId: 'design-overlay', topoMeshId: 'topo-overlay' });
});

afterEach(() => {
  cleanup();
  useSession.getState().reset();
  useBlastView.getState().reset();
});

describe('Mesh3DViewer · overlay y encuadre de pozos', () => {
  it('muestra leyenda Trayectorias/Collares y barra kg 0-1000 sobre el canvas al confirmar la referencia', () => {
    renderViewer('blast');
    expect(screen.queryByTestId('blast-canvas-overlay')).toBeNull();
    confirmSpatial();
    expect(screen.getByTestId('blast-trace-legend')).toHaveTextContent('Trayectorias');
    expect(screen.getByTestId('blast-trace-legend')).toHaveTextContent('Collares');
    expect(screen.getByTestId('blast-colorbar-title')).toHaveTextContent('kg');
    expect(screen.getAllByTestId('blast-colorbar-tick').map((tick) => tick.textContent)).toEqual(['0', '200', '400', '600', '800', '1000']);
  });

  it('sin datos de carga elige la primera variable con valores y rotula la barra con su unidad', () => {
    blastHolesData = holesData(false);
    renderViewer('blast');
    confirmSpatial();
    expect(screen.getByTestId('blast-colorbar-title')).toHaveTextContent('mm');
  });

  it('en la vista 3D general ofrece el botón Encuadrar pozos solo con pozos visibles y no encuadra solo', () => {
    renderViewer();
    expect(screen.queryByLabelText('viewer.camera.fitHoles')).toBeNull();
    fireEvent.click(screen.getByTestId('blast-holes-toggle'));
    confirmSpatial();
    runFrames();
    expect(fakeOrbit.target.toArray()).toEqual([0, 0, 0]);
    const button = screen.getByLabelText('viewer.camera.fitHoles');
    fireEvent.click(button);
    runFrames();
    expect(fakeOrbit.target.length()).toBeGreaterThan(0);
  });

  it('en Explorar encuadra automáticamente una sola vez al hacerse visibles los pozos', () => {
    renderViewer('blast');
    runFrames();
    expect(fakeOrbit.target.toArray()).toEqual([0, 0, 0]);
    confirmSpatial();
    runFrames();
    const targetAfterFit = fakeOrbit.target.clone();
    expect(targetAfterFit.length()).toBeGreaterThan(0);
    const offset = fakeView.camera.position.clone().sub(targetAfterFit);
    expect(offset.clone().normalize().toArray()).toEqual(new THREE.Vector3(100, 80, 100).normalize().toArray().map((value) => expect.closeTo(value, 6)));
    expect(offset.length()).toBeGreaterThan(Math.hypot(100, 18, 60) / 2);

    fakeView.camera.position.set(5, 5, 5);
    fakeOrbit.target.set(1, 2, 3);
    fireEvent.change(screen.getByLabelText('blast.holeFilters.bench'), { target: { value: 'B2' } });
    runFrames();
    expect(fakeOrbit.target.toArray()).toEqual([1, 2, 3]);
    expect(fakeView.camera.position.toArray()).toEqual([5, 5, 5]);
  });

  it('el botón Encuadrar pozos reencuadra a los pozos visibles bajo demanda', () => {
    renderViewer('blast');
    confirmSpatial();
    runFrames();
    fakeOrbit.target.set(1, 2, 3);
    fireEvent.click(screen.getByLabelText('viewer.camera.fitHoles'));
    runFrames();
    expect(fakeOrbit.target.toArray()).not.toEqual([1, 2, 3]);
  });
});
