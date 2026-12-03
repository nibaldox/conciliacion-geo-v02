import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import * as THREE from 'three';
import { useSession } from '../../../stores/session';
import { useBlastView } from '../../../stores/blastView';
import { initialLocalTopoState, useLocalTopo } from '../../../stores/localTopo';
import { localMeshId, type ExpectedTopo } from '../../../localTopo/contract';
import { LOCAL_VIEWER_MAX_FACES } from '../../../localTopo/hooks';
import type { LoadedTopo } from '../../../engine/contract';
import type { HorizontalDeviationMeshResponse, VerticesResponse } from '../../../api/types';
import { decimateMesh } from '../../../engine/decimate';
import { getHorizontalDeviationColor } from '../../../utils/horizontalDeviation';
import { buildTopoHeightIndex, triangleHeightAt } from '../topoSurfaceHeight';
import { Mesh3DViewer } from '../Mesh3DViewer';

const view = { raycaster: { params: {} }, camera: new THREE.PerspectiveCamera(), size: { width: 800, height: 600 }, gl: { domElement: document.createElement('canvas') } };
let topoData: VerticesResponse | undefined;
let designData: VerticesResponse | undefined;
let mapData: HorizontalDeviationMeshResponse | undefined;
const requestedMeshIds: Array<string | null> = [];

vi.mock('@react-three/fiber', () => ({ Canvas: ({ children }: { children: ReactNode }) => <div>{children}</div>, useFrame: () => undefined, useThree: () => view }));
vi.mock('@react-three/drei', () => ({ Html: ({ children }: { children: ReactNode }) => <div>{children}</div>, OrbitControls: () => null, GizmoHelper: ({ children }: { children: ReactNode }) => <>{children}</>, GizmoViewport: () => null }));
const i18nState = vi.hoisted(() => ({ language: 'es' }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, options?: Record<string, unknown>) => (options?.faces !== undefined ? `${key}:${String(options.faces)}` : key), i18n: { language: i18nState.language } }) }));
vi.mock('../../../stores/theme', () => ({ useTheme: (selector: (state: { isDark: boolean }) => unknown) => selector({ isDark: false }) }));
vi.mock('../../../api/hooks', () => ({
  useMeshVertices: (id: string | null) => {
    requestedMeshIds.push(id);
    if (id === 'design') return { data: designData, isLoading: false };
    return { data: id === localMeshId('a'.repeat(64)) || id === 'topo' ? topoData : undefined, isLoading: false };
  },
  useMeshBreaklines: () => ({ data: undefined, isLoading: false }),
  useSections: () => ({ data: [{ id: 's1', name: 'S-1', origin: [0, 0], azimuth: 0, length: 10, sector: 'Norte' }] }),
  useResults: () => ({ data: [] }),
  useHorizontalDeviationMesh: () => ({ data: mapData, isFetching: false, isError: false, refetch: vi.fn() }),
}));
vi.mock('../../../api/instabilities', () => ({
  useInstabilityFiles: () => ({ data: null, isFetching: false, isError: false }),
  useInstabilityOverlay: () => ({ data: null, isFetching: false, isError: false }),
}));
vi.mock('../useBlastHoles3D', () => ({ useBlastHoles3D: () => ({ data: undefined, isLoading: false, isError: false }) }));

const LOCAL_ID = localMeshId('a'.repeat(64));

function props(element: Element): Record<string, unknown> {
  const key = Object.keys(element).find((entry) => entry.startsWith('__reactProps$'));
  if (!key) throw new Error('React props missing');
  return (element as unknown as Record<string, Record<string, unknown>>)[key]!;
}

/** Plano z = 100 + x en [0,10] × [0,10] (dos triángulos), con buffers del motor local. */
function localTopoVertices(): VerticesResponse {
  return {
    x: new Float64Array([0, 10, 0, 10]),
    y: new Float64Array([0, 0, 10, 10]),
    z: new Float64Array([100, 110, 100, 110]),
    flatFaces: new Uint32Array([0, 1, 2, 1, 3, 2]),
  };
}

/** Malla local con `n` caras, todas sobre el triángulo de prueba: la leyenda solo cuenta caras dibujadas. */
function localTopoWithFaces(n: number): VerticesResponse {
  const flatFaces = new Uint32Array(n * 3);
  for (let i = 0; i < n; i++) flatFaces.set([0, 1, 2], i * 3);
  return { ...localTopoVertices(), flatFaces };
}

function loaded(nFaces: number): LoadedTopo {
  return {
    handle: 1, sha256: 'a'.repeat(64), hashBackend: 'subtle', sizeBytes: 84 + 50 * nFaces,
    nVertices: nFaces, nFaces, bounds: { xmin: 0, xmax: 10, ymin: 0, ymax: 10, zmin: 100, zmax: 110 },
  };
}

function expected(nFaces: number): ExpectedTopo {
  return { sha256: 'a'.repeat(64), filename: 'topo.stl', nVertices: nFaces, nFaces, sizeBytes: 1, bounds: { xmin: 0, xmax: 10, ymin: 0, ymax: 10, zmin: 100, zmax: 110 } };
}

type MapOptions = { drape_source?: HorizontalDeviationMeshResponse['drape_source']; drape_lift_m?: number; z?: number[]; x?: number[]; y?: number[]; faces?: number[][] };

function map(options: MapOptions = {}): HorizontalDeviationMeshResponse {
  const faces = options.faces ?? [[0, 1, 2], [3, 4, 5]];
  return {
    vertices: {
      x: options.x ?? [1, 4, 1, 6, 9, 6],
      y: options.y ?? [1, 1, 4, 6, 6, 9],
      z: options.z ?? [0, 0, 0, 0, 0, 0],
    },
    faces,
    cell_index_by_face: faces.map((_, index) => index),
    cells: faces.map(() => ({ deviation_m: 0.1, category: 'within_tolerance' })) as unknown as HorizontalDeviationMeshResponse['cells'],
    unit: 'm',
    method: 'horizontal_at_equal_elevation',
    direction: 'positive_overbreak_negative_underbreak',
    thresholds: {} as HorizontalDeviationMeshResponse['thresholds'],
    resolution: { longitudinal_step: 2, vertical_step: 1 },
    summary: { measured: 2 } as unknown as HorizontalDeviationMeshResponse['summary'],
    warnings: [],
    sector: 'Norte',
    bench_num: null,
    ...(options.drape_source ? { drape_source: options.drape_source } : {}),
    ...(options.drape_lift_m !== undefined ? { drape_lift_m: options.drape_lift_m } : {}),
  };
}

function showMap() {
  fireEvent.click(screen.getByTestId('horizontal-deviation-toggle'));
}

/** Elevaciones (Three.js Y) del mesh del mapa de calor, o `null` si no se dibuja. */
function deviationElevations(container: HTMLElement): number[] | null {
  const mesh = Array.from(container.querySelectorAll('mesh')).find((element) => (props(element).geometry as THREE.BufferGeometry | undefined)?.getAttribute('color'));
  if (!mesh) return null;
  const position = (props(mesh).geometry as THREE.BufferGeometry).getAttribute('position');
  return Array.from({ length: position.count }, (_, i) => position.getY(i));
}

/** Color (r, g, b) por vértice del mesh del mapa de calor, o `null` si no se dibuja. */
function deviationColors(container: HTMLElement): number[][] | null {
  const mesh = Array.from(container.querySelectorAll('mesh')).find((element) => (props(element).geometry as THREE.BufferGeometry | undefined)?.getAttribute('color'));
  if (!mesh) return null;
  const color = (props(mesh).geometry as THREE.BufferGeometry).getAttribute('color');
  return Array.from({ length: color.count }, (_, i) => [color.getX(i), color.getY(i), color.getZ(i)]);
}

function rgb(category: string): number[] {
  const { r, g, b } = new THREE.Color(getHorizontalDeviationColor(category));
  return [r, g, b];
}

/** Malla sintética ondulada (rejilla 21×21, 800 caras) sobre [0,100]², con el borde exacto del dominio. */
function syntheticGrid(): { positions: Float64Array; indices: Uint32Array } {
  const n = 21;
  const positions = new Float64Array(n * n * 3);
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const k = (j * n + i) * 3;
      positions[k] = i * 5;
      positions[k + 1] = j * 5;
      positions[k + 2] = 100 + 0.3 * i + 2 * Math.sin(i / 3) * Math.cos(j / 4);
    }
  }
  const indices: number[] = [];
  for (let j = 0; j < n - 1; j++) {
    for (let i = 0; i < n - 1; i++) {
      const a = j * n + i;
      indices.push(a, a + 1, a + n, a + 1, a + n + 1, a + n);
    }
  }
  return { positions, indices: new Uint32Array(indices) };
}

beforeEach(() => {
  i18nState.language = 'es';
  topoData = localTopoVertices();
  mapData = undefined;
  designData = undefined;
  requestedMeshIds.length = 0;
  useLocalTopo.setState({ ...initialLocalTopoState });
  useSession.setState({ topoMeshId: LOCAL_ID, designMeshId: 'design' });
});
afterEach(() => {
  cleanup();
  useSession.getState().reset();
  useBlastView.getState().reset();
  useLocalTopo.setState({ ...initialLocalTopoState });
});

describe('Mesh3DViewer con topografía local', () => {
  it('dibuja la malla local indexada desde flatFaces (sin faces)', () => {
    const { container } = render(<Mesh3DViewer />);
    const mesh = container.querySelector('mesh')!;
    const geometry = props(mesh).geometry as THREE.BufferGeometry;
    expect(geometry.index).not.toBeNull();
    expect(Array.from(geometry.index!.array)).toEqual([0, 1, 2, 1, 3, 2]);
    expect(geometry.getAttribute('position').count).toBe(4);
    expect(requestedMeshIds).toContain(LOCAL_ID);
  });

  it('con faces (servidor o demo) conserva el índice de siempre', () => {
    useSession.setState({ topoMeshId: 'topo' });
    topoData = { x: [0, 10, 0], y: [0, 0, 10], z: [0, 0, 0], faces: [[0, 1, 2]] };
    const { container } = render(<Mesh3DViewer />);
    const geometry = props(container.querySelector('mesh')!).geometry as THREE.BufferGeometry;
    expect(Array.from(geometry.index!.array)).toEqual([0, 1, 2]);
  });

  it('sin faces ni flatFaces cae a la nube de puntos', () => {
    topoData = { x: new Float64Array([0, 1]), y: new Float64Array([0, 1]), z: new Float64Array([0, 1]) };
    const { container } = render(<Mesh3DViewer />);
    expect(container.querySelector('points')).not.toBeNull();
    expect(container.querySelector('mesh')).toBeNull();
  });

  describe('leyenda de malla simplificada', () => {
    it('aparece con info.nFaces por encima del presupuesto (expected es null tras loadFile)', () => {
      useLocalTopo.setState({ status: 'ready', info: loaded(LOCAL_VIEWER_MAX_FACES + 1), expected: null });
      render(<Mesh3DViewer />);
      // Cuenta las caras dibujadas (2 en la malla de la prueba), no las del archivo original.
      expect(screen.getByText('localTopo.viewer.simplified:2')).toBeTruthy();
    });

    it('aparece con expected.nFaces cuando no hay info (needs_reload)', () => {
      useLocalTopo.setState({ status: 'needs_reload', info: null, expected: expected(700_000) });
      render(<Mesh3DViewer />);
      expect(screen.getByText('localTopo.viewer.simplified:2')).toBeTruthy();
    });

    it('formatea las caras con separador de miles en español', () => {
      topoData = localTopoWithFaces(599_994);
      useLocalTopo.setState({ status: 'ready', info: loaded(900_000), expected: null });
      render(<Mesh3DViewer />);
      expect(screen.getByText('localTopo.viewer.simplified:599.994')).toBeTruthy();
    });

    it('formatea las caras con separador de miles en inglés', () => {
      i18nState.language = 'en';
      topoData = localTopoWithFaces(599_994);
      useLocalTopo.setState({ status: 'ready', info: loaded(900_000), expected: null });
      render(<Mesh3DViewer />);
      expect(screen.getByText('localTopo.viewer.simplified:599,994')).toBeTruthy();
    });

    it('no aparece con exactamente el presupuesto (malla completa)', () => {
      useLocalTopo.setState({ status: 'ready', info: loaded(LOCAL_VIEWER_MAX_FACES), expected: null });
      render(<Mesh3DViewer />);
      expect(screen.queryByText(/localTopo\.viewer\.simplified/)).toBeNull();
    });

    it('no aparece sin caras conocidas', () => {
      render(<Mesh3DViewer />);
      expect(screen.queryByText(/localTopo\.viewer\.simplified/)).toBeNull();
    });

    it('no aparece con una malla del servidor aunque el store local tenga muchas caras', () => {
      useSession.setState({ topoMeshId: 'topo' });
      useLocalTopo.setState({ status: 'ready', info: loaded(900_000), expected: null });
      render(<Mesh3DViewer />);
      expect(screen.queryByText(/localTopo\.viewer\.simplified/)).toBeNull();
    });
  });

  describe('leyenda de preparación del mapa de calor', () => {
    it('aparece con heatmapSync preparing y el mapa activado', () => {
      useLocalTopo.setState({ heatmapSync: 'preparing' });
      render(<Mesh3DViewer />);
      showMap();
      expect(screen.getByText('localTopo.heatmap.preparing')).toBeTruthy();
    });

    it('no aparece en idle ni en error', () => {
      render(<Mesh3DViewer />);
      showMap();
      expect(screen.queryByText('localTopo.heatmap.preparing')).toBeNull();
      cleanup();
      useLocalTopo.setState({ heatmapSync: 'error' });
      render(<Mesh3DViewer />);
      showMap();
      expect(screen.queryByText('localTopo.heatmap.preparing')).toBeNull();
    });

    it('no aparece con el mapa apagado', () => {
      useLocalTopo.setState({ heatmapSync: 'preparing' });
      render(<Mesh3DViewer />);
      expect(screen.queryByText('localTopo.heatmap.preparing')).toBeNull();
    });
  });

  describe('parche drape_source=client', () => {
    it('sustituye z por triangleHeightAt + drape_lift_m (malla local con flatFaces)', () => {
      mapData = map({ drape_source: 'client', drape_lift_m: 0.05 });
      const { container } = render(<Mesh3DViewer />);
      showMap();
      const elevations = deviationElevations(container)!;
      // centerZ = (100 + 110) / 2 = 105; z real = 100 + x (+ 0,05 de elevación).
      const xs = [1, 4, 1, 6, 9, 6];
      expect(elevations).toHaveLength(6);
      xs.forEach((x, i) => expect(elevations[i]).toBeCloseTo(100 + x + 0.05 - 105, 4));
    });

    it('descarta las caras con algún vértice sin cobertura y conserva las demás', () => {
      // El vértice 5 queda fuera del plano [0,10]²: la segunda cara se descarta.
      mapData = map({ drape_source: 'client', drape_lift_m: 0.05, y: [1, 1, 4, 6, 6, 25] });
      const { container } = render(<Mesh3DViewer />);
      showMap();
      const elevations = deviationElevations(container)!;
      expect(elevations).toHaveLength(3);
      [1, 4, 1].forEach((x, i) => expect(elevations[i]).toBeCloseTo(100 + x + 0.05 - 105, 4));
    });

    it('sin ninguna cara cubierta no dibuja el parche', () => {
      mapData = map({ drape_source: 'client', drape_lift_m: 0.05, x: [50, 51, 50, 52, 53, 52] });
      const { container } = render(<Mesh3DViewer />);
      showMap();
      expect(deviationElevations(container)).toBeNull();
    });

    it('sin drape_lift_m usa 0', () => {
      mapData = map({ drape_source: 'client', faces: [[0, 1, 2]] });
      const { container } = render(<Mesh3DViewer />);
      showMap();
      const elevations = deviationElevations(container)!;
      [1, 4, 1].forEach((x, i) => expect(elevations[i]).toBeCloseTo(100 + x - 105, 4));
    });

    it('sobre la salida real de decimateMesh (maxFaces bajo) cada vértice del borde queda cubierto o su cara se descarta', async () => {
      const source = syntheticGrid();
      const maxFaces = 40;
      const decimated = await decimateMesh(source, { maxFaces });
      const nDecimated = decimated.faces.length / 3;
      expect(nDecimated).toBeGreaterThan(0);
      expect(nDecimated).toBeLessThanOrEqual(maxFaces);
      expect(nDecimated).toBeLessThan(source.indices.length / 3);
      topoData = { x: decimated.x, y: decimated.y, z: decimated.z, flatFaces: decimated.faces };

      // Parche con vértices exactamente sobre el borde del dominio original, sobre sus esquinas y algunos fuera.
      const border: Array<[number, number]> = [];
      for (let t = 0; t <= 100; t += 10) border.push([t, 0], [100, t], [100 - t, 100], [0, 100 - t]);
      border.push([-3, 50], [103, 50], [50, -3], [50, 103]);
      const faces: number[][] = [];
      const x: number[] = [50];
      const y: number[] = [50];
      border.forEach(([bx, by]) => { x.push(bx); y.push(by); });
      for (let k = 1; k <= border.length; k++) faces.push([0, k, k === border.length ? 1 : k + 1]);
      mapData = map({ drape_source: 'client', drape_lift_m: 0.05, x, y, z: x.map(() => 0), faces });

      const index = buildTopoHeightIndex(topoData);
      const heights = x.map((vx, i) => triangleHeightAt(index, vx, y[i]!));
      const expectedKept = faces.filter((face) => face.every((v) => heights[v] !== null));
      // El caso es significativo solo si hay caras cubiertas y descartadas.
      expect(expectedKept.length).toBeGreaterThan(0);
      expect(expectedKept.length).toBeLessThan(faces.length);

      const { container } = render(<Mesh3DViewer />);
      showMap();
      const elevations = deviationElevations(container)!;
      expect(elevations).toHaveLength(expectedKept.length * 3);
      expect(elevations.every((value) => Number.isFinite(value))).toBe(true);
      const zs = Array.from(decimated.z);
      const centerZ = (Math.min(...zs) + Math.max(...zs)) / 2;
      expectedKept.forEach((face, f) => face.forEach((v, k) => {
        expect(elevations[f * 3 + k]).toBeCloseTo(heights[v]! + 0.05 - centerZ, 3);
      }));
    });

    it('al descartar la primera cara la restante conserva su categoría y su color', () => {
      // La cara 0 queda fuera de la malla; la cara 1 es la única que se dibuja y debe ser overbreak_severe.
      const base = map({ drape_source: 'client', drape_lift_m: 0.05, y: [1, 1, 4, 6, 6, 9], x: [50, 51, 50, 6, 9, 6] });
      mapData = {
        ...base,
        cells: [
          { deviation_m: 0.1, category: 'within_tolerance' },
          { deviation_m: 2.4, category: 'overbreak_severe' },
        ] as unknown as HorizontalDeviationMeshResponse['cells'],
      };
      const { container } = render(<Mesh3DViewer />);
      showMap();
      const colors = deviationColors(container)!;
      expect(deviationElevations(container)).toHaveLength(3);
      expect(colors).toHaveLength(3);
      colors.forEach((color) => color.forEach((channel, i) => expect(channel).toBeCloseTo(rgb('overbreak_severe')[i]!, 5)));
      expect(rgb('overbreak_severe')).not.toEqual(rgb('within_tolerance'));
    });

    it('con varias caras descartadas (la primera y una intermedia) cada superviviente conserva su categoría', () => {
      // Caras: 0 fuera (within), 1 dentro (underbreak_minor), 2 fuera (overbreak_minor), 3 dentro (unmeasured).
      const x = [50, 51, 50, 1, 4, 1, 60, 61, 60, 6, 9, 6];
      const y = [1, 1, 4, 1, 1, 4, 1, 1, 4, 6, 6, 9];
      const base = map({ drape_source: 'client', drape_lift_m: 0, x, y, z: x.map(() => 0), faces: [[0, 1, 2], [3, 4, 5], [6, 7, 8], [9, 10, 11]] });
      mapData = {
        ...base,
        cells: [
          { deviation_m: 0, category: 'within_tolerance' },
          { deviation_m: -0.5, category: 'underbreak_minor' },
          { deviation_m: 0.5, category: 'overbreak_minor' },
          { deviation_m: null, category: 'overbreak_severe' },
        ] as unknown as HorizontalDeviationMeshResponse['cells'],
      };
      const { container } = render(<Mesh3DViewer />);
      showMap();
      const colors = deviationColors(container)!;
      expect(colors).toHaveLength(6);
      const expectedColors = [...Array(3).fill(rgb('underbreak_minor')), ...Array(3).fill(rgb('unmeasured'))] as number[][];
      colors.forEach((color, i) => color.forEach((channel, c) => expect(channel).toBeCloseTo(expectedColors[i]![c]!, 5)));
    });

    it('sin malla del visor todavía no dibuja el parche (z = 0 sería engañoso)', () => {
      topoData = undefined;
      designData = { x: [0, 10, 0], y: [0, 0, 10], z: [100, 110, 100], faces: [[0, 1, 2]] };
      mapData = map({ drape_source: 'client', drape_lift_m: 0.05 });
      const { container } = render(<Mesh3DViewer />);
      showMap();
      expect(deviationElevations(container)).toBeNull();
    });
  });

  describe('mapas heredados (servidor y demo) no cambian', () => {
    it.each([
      ['sin drape_source', undefined],
      ['drape_source mesh', 'mesh' as const],
    ])('%s conserva z y caras tal cual llegan', (_label, drapeSource) => {
      useSession.setState({ topoMeshId: 'topo' });
      topoData = { x: [0, 10, 0], y: [0, 0, 10], z: [100, 110, 100], faces: [[0, 1, 2]] };
      mapData = map({ drape_source: drapeSource, z: [90, 91, 92, 93, 94, 95], x: [50, 51, 50, 52, 53, 52] });
      const { container } = render(<Mesh3DViewer />);
      showMap();
      const elevations = deviationElevations(container)!;
      // centerZ = 105: z del payload intacto aunque estén fuera de la malla del visor.
      expect(elevations).toEqual([90, 91, 92, 93, 94, 95].map((z) => Math.fround(z - 105)));
    });
  });
});
