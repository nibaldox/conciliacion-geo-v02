import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import type { ReactNode } from 'react';
import { useSession } from '../../../stores/session';
import { useBlastView } from '../../../stores/blastView';
import { Mesh3DViewer } from '../Mesh3DViewer';
import type { AxesBox, AxesVec3 } from '../sceneAxes';

let blastHolesData: unknown;
const axesCalls: Array<{ box: AxesBox; center: AxesVec3 }> = [];

const fakeView = {
  raycaster: { params: {} as Record<string, unknown> },
  camera: new THREE.PerspectiveCamera(),
  size: { width: 800, height: 600 },
  gl: { domElement: document.createElement('canvas') },
};

vi.mock('@react-three/fiber', () => ({
  Canvas: (props: { children?: ReactNode }) => <div data-testid="canvas">{props.children}</div>,
  useFrame: () => undefined,
  useThree: () => fakeView,
}));

vi.mock('@react-three/drei', () => ({
  Html: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  OrbitControls: () => null,
  GizmoHelper: (props: { children?: ReactNode }) => <>{props.children}</>,
  GizmoViewport: () => null,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'es' } }),
}));

vi.mock('../../../stores/theme', () => ({
  useTheme: (selector: (state: { isDark: boolean }) => unknown) => selector({ isDark: false }),
}));

vi.mock('../../../api/hooks', () => ({
  useMeshVertices: (id: string | null) => ({
    data: id === null ? undefined : { x: [92000, 92100, 92000, 92100], y: [21000, 21000, 21100, 21100], z: [3000, 3000, 3050, 3050] },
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

vi.mock('../BlastHolesLayer', () => ({ BlastHolesLayer: () => null }));

vi.mock('../SceneAxes', () => ({
  SceneAxes: (props: { box: AxesBox; center: AxesVec3 }) => {
    axesCalls.push({ box: props.box, center: props.center });
    return <output data-testid="scene-axes" />;
  },
}));

function setSources() {
  blastHolesData = {
    session_id: 'session-axes', section_id: null, corridor_m: null, data_revision: 'e'.repeat(64),
    holes: [
      { row_id: 'row-1', hole_id: 'H-1', collar: [92500, 21500, 3100], toe: [92500, 21500, 3085], geometry_status: 'complete', provenance: {}, attributes: {}, section_relation: null, section_distance_m: null },
      { row_id: 'row-2', hole_id: 'H-2', collar: [92300, 21300, 3080], toe: [92300, 21300, 3060], geometry_status: 'complete', provenance: {}, attributes: {}, section_relation: null, section_distance_m: null },
    ],
    summary: { total_loaded: 2, drawable: 2, complete_geometry: 2, collar_only: 0, without_geometry: 0, rejected: 0 },
  };
  useSession.setState({ designMeshId: 'design-axes', topoMeshId: 'topo-axes' });
}

beforeEach(() => {
  blastHolesData = undefined;
  axesCalls.length = 0;
  useSession.getState().reset();
  useBlastView.getState().reset();
});

afterEach(() => {
  cleanup();
});

describe('Mesh3DViewer · ejes', () => {
  it('muestra el toggle de ejes activado por defecto en la vista general y lo apaga', () => {
    setSources();
    render(<Mesh3DViewer />);

    const toggle = screen.getByTestId('axes-toggle') as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    expect(within(screen.getByTestId('mesh-layer-panel')).getByTestId('axes-toggle')).toBe(toggle);
    expect(screen.getByTestId('scene-axes')).toBeTruthy();

    fireEvent.click(toggle);
    expect(toggle.checked).toBe(false);
    expect(screen.queryByTestId('scene-axes')).toBeNull();

    fireEvent.click(toggle);
    expect(screen.getByTestId('scene-axes')).toBeTruthy();
  });

  it('muestra el toggle activado por defecto en Tronadura › Explorar', () => {
    setSources();
    render(<Mesh3DViewer mode="blast" />);

    const toolbar = screen.getByTestId('blast-view-toolbar');
    expect((within(toolbar).getByTestId('axes-toggle') as HTMLInputElement).checked).toBe(true);
    expect(screen.getByTestId('scene-axes')).toBeTruthy();
  });

  it('usa coordenadas reales de la malla y el mismo centro que la escena', () => {
    setSources();
    render(<Mesh3DViewer />);

    const last = axesCalls[axesCalls.length - 1]!;
    expect(last.box).toEqual({ min: [92000, 21000, 3000], max: [92100, 21100, 3050] });
    expect(last.center).toEqual([92050, 21050, 3025]);
  });

  it('sin capas visibles con datos no se dibujan ejes', () => {
    setSources();
    render(<Mesh3DViewer />);
    fireEvent.click(screen.getByRole('checkbox', { name: /viewer.layer_topo$/ }));

    expect(screen.queryByTestId('scene-axes')).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: /viewer.layer_topo$/ }));
    expect(screen.getByTestId('scene-axes')).toBeTruthy();
  });

  it('en Explorar sin pozos confirmados la caja de ejes sigue siendo la de la malla', () => {
    setSources();
    render(<Mesh3DViewer mode="blast" />);

    const last = axesCalls[axesCalls.length - 1]!;
    expect(last.box).toEqual({ min: [92000, 21000, 3000], max: [92100, 21100, 3050] });
  });

  it('en Explorar la caja de ejes se ajusta a los pozos visibles confirmados, no a la topografía', () => {
    setSources();
    render(<Mesh3DViewer mode="blast" />);
    fireEvent.click(screen.getByLabelText('blast.confirmSpatial3d'));

    const last = axesCalls[axesCalls.length - 1]!;
    expect(last.box).toEqual({ min: [92300, 21300, 3060], max: [92500, 21500, 3100] });
  });

  it('en Vista 3D la caja de ejes une la topografía con los pozos visibles confirmados', () => {
    setSources();
    render(<Mesh3DViewer />);
    fireEvent.click(screen.getByTestId('blast-holes-toggle'));
    fireEvent.click(screen.getByLabelText('blast.confirmSpatial3d'));

    const last = axesCalls[axesCalls.length - 1]!;
    expect(last.box).toEqual({ min: [92000, 21000, 3000], max: [92500, 21500, 3100] });
  });
});
