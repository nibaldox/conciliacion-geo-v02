/**
 * F4.6 — hooks locales de malla servidos por el motor (`getEngine()`).
 * Motor: `FakeEngine` (con espías) inyectado con `setEngine`. Las formas devueltas
 * deben ser las de los hooks de red (`useMeshInfo`, `useMeshVertices`,
 * `useMeshVerticesRoi`, `useMeshContours`).
 */

import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContourData, MeshInfo, VerticesResponse } from '../../api/types';
import { setEngine, type DecimatedMesh, type LoadedTopo } from '../../engine';
import { FakeEngine } from '../../engine/fake';
import { initialLocalTopoState, useLocalTopo } from '../../stores/localTopo';
import { localMeshId, type ExpectedTopo } from '../contract';
import {
  LOCAL_VIEWER_MAX_FACES,
  useLocalMeshContours,
  useLocalMeshCachePurgeMount,
  useLocalMeshInfo,
  useLocalMeshVertices,
  useLocalMeshVerticesRoi,
  type LocalMeshQueryOptions,
} from '../hooks';

function stlFile(name: string, fill: number, faces = 3): File {
  const bytes = new Uint8Array(84 + 50 * faces).fill(fill);
  return new File([bytes], name, { type: 'model/stl' });
}

function makeClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function wrapperFor(qc: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: qc }, children);
  };
}

/** Carga una topografía en el `FakeEngine` y deja el store en `ready`. */
async function readyTopo(engine: FakeEngine, name = 'topo.stl', fill = 7): Promise<LoadedTopo> {
  const info = await engine.loadStl(stlFile(name, fill));
  act(() => {
    useLocalTopo.getState().patch({
      status: 'ready',
      sha256: info.sha256,
      filename: name,
      handle: info.handle,
      info,
      expected: null,
    });
  });
  return info;
}

const EXPECTED: ExpectedTopo = {
  sha256: 'ab'.repeat(32),
  filename: 'otro-pc.stl',
  nVertices: 4321,
  nFaces: 8000,
  sizeBytes: 400_084,
  bounds: { xmin: 1, xmax: 2, ymin: 3, ymax: 4, zmin: 5, zmax: 6 },
};

let engine: FakeEngine;

beforeEach(() => {
  engine = new FakeEngine();
  setEngine(engine);
  useLocalTopo.setState({ ...initialLocalTopoState });
});

afterEach(() => {
  setEngine(null);
  useLocalTopo.setState({ ...initialLocalTopoState });
  vi.restoreAllMocks();
});

describe('LOCAL_VIEWER_MAX_FACES', () => {
  it('es 600 000 (W4-04)', () => {
    expect(LOCAL_VIEWER_MAX_FACES).toBe(600_000);
  });
});

describe('useLocalMeshInfo', () => {
  it('con la topo en memoria devuelve un MeshInfo con las formas de la red', async () => {
    const info = await readyTopo(engine, 'mina.stl');
    const { result } = renderHook(() => useLocalMeshInfo(), { wrapper: wrapperFor(makeClient()) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const data: MeshInfo = result.current.data!;
    expect(data).toEqual({
      id: localMeshId(info.sha256),
      type: 'topo',
      n_vertices: info.nVertices,
      n_faces: info.nFaces,
      bounds: info.bounds,
      filename: 'mina.stl',
      uploaded_at: '',
    });
  });

  it('en needs_reload sintetiza el MeshInfo desde `expected`', async () => {
    useLocalTopo.getState().patch({
      status: 'needs_reload',
      sha256: EXPECTED.sha256,
      filename: EXPECTED.filename,
      handle: null,
      info: null,
      expected: EXPECTED,
    });
    const { result } = renderHook(() => useLocalMeshInfo(), { wrapper: wrapperFor(makeClient()) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual({
      id: localMeshId(EXPECTED.sha256),
      type: 'topo',
      n_vertices: 4321,
      n_faces: 8000,
      bounds: EXPECTED.bounds,
      filename: 'otro-pc.stl',
      uploaded_at: '',
    } satisfies MeshInfo);
  });

  it('sin topo (idle) o sin `expected` queda deshabilitado', () => {
    const { result } = renderHook(() => useLocalMeshInfo(), { wrapper: wrapperFor(makeClient()) });
    expect(result.current.fetchStatus).toBe('idle');
    expect(result.current.data).toBeUndefined();
    act(() => {
      useLocalTopo.getState().patch({ status: 'needs_reload', expected: null });
    });
    expect(result.current.fetchStatus).toBe('idle');
    expect(result.current.data).toBeUndefined();
  });

  it.each(['mismatch', 'error', 'loading'] as const)(
    'en %s con `expected` sigue sintetizando el MeshInfo (W8-04)',
    async (status) => {
      useLocalTopo.getState().patch({ status, sha256: null, handle: null, info: null, expected: EXPECTED });
      const { result } = renderHook(() => useLocalMeshInfo(), { wrapper: wrapperFor(makeClient()) });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(result.current.data?.id).toBe(localMeshId(EXPECTED.sha256));
      expect(result.current.data?.n_faces).toBe(8000);
      expect(result.current.data?.filename).toBe('otro-pc.stl');
    },
  );

  it('ready con `info` no usa `expected` aunque exista', async () => {
    const info = await readyTopo(engine, 'mina.stl');
    act(() => {
      useLocalTopo.getState().patch({ expected: EXPECTED });
    });
    const { result } = renderHook(() => useLocalMeshInfo(), { wrapper: wrapperFor(makeClient()) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.id).toBe(localMeshId(info.sha256));
    expect(result.current.data?.filename).toBe('mina.stl');
  });

  it('el mismo contenido con otro nombre no reutiliza el filename anterior (W8-04)', async () => {
    const qc = makeClient();
    await readyTopo(engine, 'uno.stl', 7);
    const { result } = renderHook(() => useLocalMeshInfo(), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(result.current.data?.filename).toBe('uno.stl'));
    // Mismos bytes, otro nombre: misma huella.
    const again = await engine.loadStl(stlFile('dos.stl', 7));
    act(() => {
      useLocalTopo.getState().patch({ handle: again.handle, info: again, filename: 'dos.stl' });
    });
    await waitFor(() => expect(result.current.data?.filename).toBe('dos.stl'));
  });

  it('pasa de needs_reload a ready cuando el archivo se carga', async () => {
    useLocalTopo.getState().patch({ status: 'needs_reload', sha256: EXPECTED.sha256, expected: EXPECTED });
    const { result } = renderHook(() => useLocalMeshInfo(), { wrapper: wrapperFor(makeClient()) });
    await waitFor(() => expect(result.current.data?.filename).toBe('otro-pc.stl'));
    const info = await readyTopo(engine, 'nuevo.stl', 9);
    await waitFor(() => expect(result.current.data?.id).toBe(localMeshId(info.sha256)));
    expect(result.current.data?.filename).toBe('nuevo.stl');
  });
});

describe('useLocalMeshVertices', () => {
  it('pide al motor LOCAL_VIEWER_MAX_FACES y adapta DecimatedMesh a VerticesResponse', async () => {
    const info = await readyTopo(engine);
    const spy = vi.spyOn(engine, 'decimate');
    const { result } = renderHook(() => useLocalMeshVertices(), { wrapper: wrapperFor(makeClient()) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(info.handle, { maxFaces: 600_000 });
    const data: VerticesResponse = result.current.data!;
    expect(data.x).toBeInstanceOf(Float64Array);
    expect(data.y).toBeInstanceOf(Float64Array);
    expect(data.z).toBeInstanceOf(Float64Array);
    expect(data.flatFaces).toBeInstanceOf(Uint32Array);
    expect(Array.from(data.flatFaces!)).toEqual([0, 1, 2, 0, 2, 3]);
    expect(data.faces).toBeUndefined();
    expect(data.x).toHaveLength(4);
  });

  it('ignora el `step` del servidor: no recibe parámetros', async () => {
    await readyTopo(engine);
    const spy = vi.spyOn(engine, 'decimate');
    // Un llamador de red pasaría `150000`; el hook local fija siempre el presupuesto del visor.
    const { result } = renderHook(
      () => (useLocalMeshVertices as (step?: number) => ReturnType<typeof useLocalMeshVertices>)(150000),
      { wrapper: wrapperFor(makeClient()) },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(spy.mock.calls[0][1].maxFaces).toBe(LOCAL_VIEWER_MAX_FACES);
  });

  it('con `maxFaces` pide ese presupuesto al motor y la clave lo incluye (distinta de la del visor)', async () => {
    const qc = makeClient();
    const info = await readyTopo(engine);
    const spy = vi.spyOn(engine, 'decimate');
    const { result } = renderHook(
      () => ({ plan: useLocalMeshVertices({ maxFaces: 150_000 }), viewer: useLocalMeshVertices() }),
      { wrapper: wrapperFor(qc) },
    );
    await waitFor(() => expect(result.current.plan.isSuccess && result.current.viewer.isSuccess).toBe(true));
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenCalledWith(info.handle, { maxFaces: 150_000 });
    expect(spy).toHaveBeenCalledWith(info.handle, { maxFaces: LOCAL_VIEWER_MAX_FACES });
    const keys = qc.getQueryCache().getAll().map((q) => q.queryKey);
    expect(keys).toContainEqual(['local-mesh-vertices', info.sha256, 150_000]);
    expect(keys).toContainEqual(['local-mesh-vertices', info.sha256, LOCAL_VIEWER_MAX_FACES]);
  });

  it('el mismo `maxFaces` reutiliza la caché y un presupuesto no válido cae al del visor', async () => {
    const qc = makeClient();
    await readyTopo(engine);
    const spy = vi.spyOn(engine, 'decimate');
    const a = renderHook(() => useLocalMeshVertices({ maxFaces: 150_000 }), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(a.result.current.isSuccess).toBe(true));
    const b = renderHook(() => useLocalMeshVertices({ maxFaces: 150_000 }), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(b.result.current.isSuccess).toBe(true));
    expect(spy).toHaveBeenCalledTimes(1);
    const c = renderHook(() => useLocalMeshVertices({ maxFaces: Number.NaN }), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(c.result.current.isSuccess).toBe(true));
    expect(spy).toHaveBeenLastCalledWith(expect.anything(), { maxFaces: LOCAL_VIEWER_MAX_FACES });
  });

  it('la segunda llamada con la misma huella usa la caché (aunque cambie el handle)', async () => {
    const qc = makeClient();
    const first = await readyTopo(engine, 'a.stl', 7);
    const spy = vi.spyOn(engine, 'decimate');
    const one = renderHook(() => useLocalMeshVertices(), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(one.result.current.isSuccess).toBe(true));
    one.unmount();

    // Mismo archivo recargado en otro Worker: handle nuevo, misma huella.
    const again = await engine.loadStl(stlFile('a.stl', 7));
    expect(again.sha256).toBe(first.sha256);
    expect(again.handle).not.toBe(first.handle);
    act(() => {
      useLocalTopo.getState().patch({ handle: again.handle, info: again });
    });
    const two = renderHook(() => useLocalMeshVertices(), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(two.result.current.isSuccess).toBe(true));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(two.result.current.data).toBe(one.result.current.data);
  });

  it('otra huella consulta de nuevo', async () => {
    const qc = makeClient();
    await readyTopo(engine, 'a.stl', 7);
    const spy = vi.spyOn(engine, 'decimate');
    const { result } = renderHook(() => useLocalMeshVertices(), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(spy).toHaveBeenCalledTimes(1);
    await readyTopo(engine, 'b.stl', 8);
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
  });

  it('sin handle en memoria o sin estado ready queda deshabilitado', async () => {
    const spy = vi.spyOn(engine, 'decimate');
    useLocalTopo.getState().patch({ status: 'needs_reload', sha256: EXPECTED.sha256, expected: EXPECTED });
    const { result } = renderHook(() => useLocalMeshVertices(), { wrapper: wrapperFor(makeClient()) });
    expect(result.current.fetchStatus).toBe('idle');
    expect(result.current.data).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
  });

  it('propaga el error del motor', async () => {
    const info = await readyTopo(engine);
    vi.spyOn(engine, 'decimate').mockRejectedValue(new Error('boom'));
    const { result } = renderHook(() => useLocalMeshVertices(), { wrapper: wrapperFor(makeClient()) });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(info.handle).toBeGreaterThan(0);
    expect(result.current.error?.message).toBe('boom');
  });
});

describe('useLocalMeshVerticesRoi', () => {
  it('conserva el step recibido (60 000 por defecto) y redondea el ROI a 2 decimales', async () => {
    const info = await readyTopo(engine);
    const spy = vi.spyOn(engine, 'decimate');
    const { result } = renderHook(
      () => useLocalMeshVerticesRoi([10.004, 20.006, 30.123, 40.999]),
      { wrapper: wrapperFor(makeClient()) },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(spy).toHaveBeenCalledWith(info.handle, { maxFaces: 60_000, roi: [10, 20.01, 30.12, 41] });
    expect(result.current.data?.flatFaces).toBeInstanceOf(Uint32Array);
    expect(result.current.data?.x).toBeInstanceOf(Float64Array);
  });

  it('usa el step explícito y no LOCAL_VIEWER_MAX_FACES', async () => {
    await readyTopo(engine);
    const spy = vi.spyOn(engine, 'decimate');
    const { result } = renderHook(() => useLocalMeshVerticesRoi([0, 0, 50, 50], 12_345), {
      wrapper: wrapperFor(makeClient()),
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(spy.mock.calls[0][1].maxFaces).toBe(12_345);
  });

  it('un ROI que difiere por debajo del redondeo comparte caché', async () => {
    const qc = makeClient();
    await readyTopo(engine);
    const spy = vi.spyOn(engine, 'decimate');
    const one = renderHook(() => useLocalMeshVerticesRoi([1.001, 2, 30, 40]), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(one.result.current.isSuccess).toBe(true));
    const two = renderHook(() => useLocalMeshVerticesRoi([1.002, 2, 30, 40]), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(two.result.current.isSuccess).toBe(true));
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['null', null],
    ['no finito', [0, 0, Number.NaN, 10] as const],
    ['invertido en x', [10, 0, 5, 10] as const],
    ['invertido en y', [0, 10, 10, 5] as const],
  ])('ROI %s deja la consulta deshabilitada', async (_label, bounds) => {
    await readyTopo(engine);
    const spy = vi.spyOn(engine, 'decimate');
    const { result } = renderHook(() => useLocalMeshVerticesRoi(bounds), {
      wrapper: wrapperFor(makeClient()),
    });
    expect(result.current.fetchStatus).toBe('idle');
    expect(spy).not.toHaveBeenCalled();
  });

  it('sin topo lista queda deshabilitado', () => {
    const spy = vi.spyOn(engine, 'decimate');
    const { result } = renderHook(() => useLocalMeshVerticesRoi([0, 0, 10, 10]), {
      wrapper: wrapperFor(makeClient()),
    });
    expect(result.current.fetchStatus).toBe('idle');
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('useLocalMeshContours', () => {
  it('devuelve ContourData con las formas de la red y pide el intervalo al motor', async () => {
    const info = await readyTopo(engine);
    const spy = vi.spyOn(engine, 'contours');
    const { result } = renderHook(() => useLocalMeshContours(5), { wrapper: wrapperFor(makeClient()) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(spy).toHaveBeenCalledWith(info.handle, { interval: 5 });
    const data: ContourData = result.current.data!;
    expect(data.interval).toBe(5);
    expect(data.elevation_min).toBe(90);
    expect(data.elevation_max).toBe(110);
    expect(data.bounds).toEqual(info.bounds);
    expect(data.lines.length).toBeGreaterThan(0);
    expect(data.lines[0]).toEqual({
      elevation: 90,
      segments: [
        [
          [0, 0],
          [100, 100],
        ],
      ],
    });
  });

  it('el intervalo por defecto es 15 (como useMeshContours)', async () => {
    await readyTopo(engine);
    const spy = vi.spyOn(engine, 'contours');
    const { result } = renderHook(() => useLocalMeshContours(), { wrapper: wrapperFor(makeClient()) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(spy.mock.calls[0][1]).toEqual({ interval: 15 });
  });

  it('resolution = 2 deja cada segmento con la mitad de los puntos (stride)', async () => {
    await readyTopo(engine);
    const points = Array.from({ length: 8 }, (_, i): [number, number] => [i, i * 10]);
    vi.spyOn(engine, 'contours').mockResolvedValue({
      bounds: { xmin: 0 },
      elevation_min: 0,
      elevation_max: 10,
      interval: 2,
      lines: [{ elevation: 4, segments: [points, points.slice(0, 4)] }],
    });
    const full = renderHook(() => useLocalMeshContours(2, 1), { wrapper: wrapperFor(makeClient()) });
    const half = renderHook(() => useLocalMeshContours(2, 2), { wrapper: wrapperFor(makeClient()) });
    await waitFor(() => expect(full.result.current.isSuccess).toBe(true));
    await waitFor(() => expect(half.result.current.isSuccess).toBe(true));
    expect(full.result.current.data!.lines[0].segments[0]).toHaveLength(8);
    expect(half.result.current.data!.lines[0].segments).toEqual([
      [
        [0, 0],
        [2, 20],
        [4, 40],
        [6, 60],
      ],
      [
        [0, 0],
        [2, 20],
      ],
    ]);
    expect(half.result.current.data!.lines[0].elevation).toBe(4);
  });

  it('la caché es por huella, intervalo y resolución', async () => {
    const qc = makeClient();
    await readyTopo(engine);
    const spy = vi.spyOn(engine, 'contours');
    const a = renderHook(() => useLocalMeshContours(10, 1), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(a.result.current.isSuccess).toBe(true));
    const b = renderHook(() => useLocalMeshContours(10, 1), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(b.result.current.isSuccess).toBe(true));
    expect(spy).toHaveBeenCalledTimes(1);
    const c = renderHook(() => useLocalMeshContours(20, 1), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(c.result.current.isSuccess).toBe(true));
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('sin handle queda deshabilitado', () => {
    const spy = vi.spyOn(engine, 'contours');
    const { result } = renderHook(() => useLocalMeshContours(10), { wrapper: wrapperFor(makeClient()) });
    expect(result.current.fetchStatus).toBe('idle');
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('forma de DecimatedMesh', () => {
  it('el adaptador no copia ni construye `faces` por cara', async () => {
    await readyTopo(engine);
    const mesh: DecimatedMesh = {
      x: Float64Array.of(0, 1, 0),
      y: Float64Array.of(0, 0, 1),
      z: Float64Array.of(5, 5, 5),
      faces: Uint32Array.of(0, 1, 2),
    };
    vi.spyOn(engine, 'decimate').mockResolvedValue(mesh);
    const { result } = renderHook(() => useLocalMeshVertices(), { wrapper: wrapperFor(makeClient()) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data!.x).toBe(mesh.x);
    expect(result.current.data!.flatFaces).toBe(mesh.faces);
    expect('faces' in result.current.data!).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// W8-01: opciones { enabled, meshId }
// ---------------------------------------------------------------------------

describe('opciones enabled/meshId (W8-01)', () => {
  let currentOptions: LocalMeshQueryOptions | undefined;

  function allHooks() {
    const qc = makeClient();
    const wrapper = wrapperFor(qc);
    return {
      info: renderHook(() => useLocalMeshInfo(currentOptions), { wrapper }),
      vertices: renderHook(() => useLocalMeshVertices(currentOptions), { wrapper }),
      roi: renderHook(() => useLocalMeshVerticesRoi([0, 0, 10, 10], 5000, currentOptions), { wrapper }),
      contours: renderHook(() => useLocalMeshContours(10, 1, currentOptions), { wrapper }),
    };
  }

  function expectAllOff(h: ReturnType<typeof allHooks>) {
    for (const r of [h.info, h.vertices, h.roi, h.contours]) {
      expect(r.result.current.fetchStatus).toBe('idle');
      expect(r.result.current.data).toBeUndefined();
    }
  }

  beforeEach(() => {
    currentOptions = undefined;
  });

  it('por defecto (sin opciones) quedan habilitados', async () => {
    await readyTopo(engine);
    const h = allHooks();
    for (const r of [h.info, h.vertices, h.roi, h.contours]) {
      await waitFor(() => expect(r.result.current.isSuccess).toBe(true));
    }
  });

  it('`enabled: true` y `meshId` igual al vigente habilitan los cuatro', async () => {
    const info = await readyTopo(engine);
    currentOptions = { enabled: true, meshId: localMeshId(info.sha256) };
    const h = allHooks();
    for (const r of [h.info, h.vertices, h.roi, h.contours]) {
      await waitFor(() => expect(r.result.current.isSuccess).toBe(true));
    }
  });

  it('`enabled: false` deshabilita los cuatro sin llamar al motor', async () => {
    await readyTopo(engine);
    const dec = vi.spyOn(engine, 'decimate');
    const con = vi.spyOn(engine, 'contours');
    currentOptions = { enabled: false };
    expectAllOff(allHooks());
    expect(dec).not.toHaveBeenCalled();
    expect(con).not.toHaveBeenCalled();
  });

  it.each([
    ['null', null],
    ['id de diseño/servidor', '3f2b8c1e-9d4a-4b7e-a1c5-0123456789ab'],
    ['id de demo', 'demo-topo'],
    ['prefijo sin huella', 'local:'],
  ])('meshId %s no llama al motor', async (_label, meshId) => {
    await readyTopo(engine);
    const dec = vi.spyOn(engine, 'decimate');
    const con = vi.spyOn(engine, 'contours');
    currentOptions = { meshId };
    expectAllOff(allHooks());
    expect(dec).not.toHaveBeenCalled();
    expect(con).not.toHaveBeenCalled();
  });

  it('meshId de otra huella no devuelve los datos de la vigente', async () => {
    const info = await readyTopo(engine);
    const dec = vi.spyOn(engine, 'decimate');
    const con = vi.spyOn(engine, 'contours');
    currentOptions = { meshId: localMeshId('cd'.repeat(32)) };
    expect(currentOptions.meshId).not.toBe(localMeshId(info.sha256));
    expectAllOff(allHooks());
    expect(dec).not.toHaveBeenCalled();
    expect(con).not.toHaveBeenCalled();
  });

  it('meshId de la huella del registro habilita el info sintetizado; otro no', async () => {
    useLocalTopo.getState().patch({ status: 'needs_reload', sha256: null, expected: EXPECTED });
    currentOptions = { meshId: localMeshId(EXPECTED.sha256) };
    const ok = renderHook(() => useLocalMeshInfo(currentOptions), { wrapper: wrapperFor(makeClient()) });
    await waitFor(() => expect(ok.result.current.isSuccess).toBe(true));
    currentOptions = { meshId: localMeshId('cd'.repeat(32)) };
    const other = renderHook(() => useLocalMeshInfo(currentOptions), { wrapper: wrapperFor(makeClient()) });
    expect(other.result.current.fetchStatus).toBe('idle');
    expect(other.result.current.data).toBeUndefined();
  });

  it('cambiar `meshId` a otra huella apaga la consulta ya resuelta', async () => {
    const info = await readyTopo(engine);
    currentOptions = { meshId: localMeshId(info.sha256) };
    const { result, rerender } = renderHook(() => useLocalMeshVertices(currentOptions), {
      wrapper: wrapperFor(makeClient()),
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    currentOptions = { meshId: null };
    rerender();
    expect(result.current.fetchStatus).toBe('idle');
  });
});

// ---------------------------------------------------------------------------
// W8-05: reintentos, memoria y purga
// ---------------------------------------------------------------------------

describe('reintentos y memoria (W8-05)', () => {
  it('un fallo del motor no se reintenta aunque el cliente tenga retry: 1', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 1 } } });
    await readyTopo(engine);
    const dec = vi.spyOn(engine, 'decimate').mockRejectedValue(new Error('boom'));
    const con = vi.spyOn(engine, 'contours').mockRejectedValue(new Error('boom'));
    const v = renderHook(() => useLocalMeshVertices(), { wrapper: wrapperFor(qc) });
    const r = renderHook(() => useLocalMeshVerticesRoi([0, 0, 10, 10]), { wrapper: wrapperFor(qc) });
    const c = renderHook(() => useLocalMeshContours(10), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(v.result.current.isError).toBe(true));
    await waitFor(() => expect(r.result.current.isError).toBe(true));
    await waitFor(() => expect(c.result.current.isError).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(dec).toHaveBeenCalledTimes(2); // una por hook (vértices y ROI), sin reintento
    expect(con).toHaveBeenCalledTimes(1);
  });

  it('vértices y ROI no usan structuralSharing; el ROI libera a los 60 s', async () => {
    const qc = makeClient();
    await readyTopo(engine);
    const v = renderHook(() => useLocalMeshVertices(), { wrapper: wrapperFor(qc) });
    const r = renderHook(() => useLocalMeshVerticesRoi([0, 0, 10, 10]), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(v.result.current.isSuccess).toBe(true));
    await waitFor(() => expect(r.result.current.isSuccess).toBe(true));
    const queries = qc.getQueryCache().getAll();
    const vq = queries.find((q) => q.queryKey[0] === 'local-mesh-vertices')!;
    const rq = queries.find((q) => q.queryKey[0] === 'local-mesh-vertices-roi')!;
    expect(vq.options.structuralSharing).toBe(false);
    expect(rq.options.structuralSharing).toBe(false);
    expect(rq.options.gcTime).toBe(60_000);
    expect(vq.options.retry).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// W8-01 (parcial): un hook deshabilitado no sirve la caché de la huella vigente
// ---------------------------------------------------------------------------

describe('opciones con la caché ya poblada (W8-01)', () => {
  it('enabled: false / meshId ajeno devuelven data undefined aunque la huella vigente esté en caché', async () => {
    const qc = makeClient();
    const info = await readyTopo(engine);
    const own = localMeshId(info.sha256);
    // Puebla la caché con los cuatro hooks habilitados.
    const on = renderHook(
      () => ({
        info: useLocalMeshInfo(),
        vertices: useLocalMeshVertices(),
        roi: useLocalMeshVerticesRoi([0, 0, 10, 10], 5000),
        contours: useLocalMeshContours(10),
      }),
      { wrapper: wrapperFor(qc) },
    );
    await waitFor(() => {
      const r = on.result.current;
      expect([r.info, r.vertices, r.roi, r.contours].every((q) => q.isSuccess)).toBe(true);
    });
    on.unmount();

    const variants: Array<[string, LocalMeshQueryOptions]> = [
      ['enabled false', { enabled: false }],
      ['meshId null', { meshId: null }],
      ['meshId de servidor', { meshId: '3f2b8c1e-9d4a-4b7e-a1c5-0123456789ab' }],
      ['meshId de otra huella', { meshId: localMeshId('cd'.repeat(32)) }],
    ];
    const dec = vi.spyOn(engine, 'decimate');
    const con = vi.spyOn(engine, 'contours');
    for (const [, options] of variants) {
      const off = renderHook(
        () => ({
          info: useLocalMeshInfo(options),
          vertices: useLocalMeshVertices(options),
          roi: useLocalMeshVerticesRoi([0, 0, 10, 10], 5000, options),
          contours: useLocalMeshContours(10, 1, options),
        }),
        { wrapper: wrapperFor(qc) },
      );
      for (const q of Object.values(off.result.current)) {
        expect(q.data).toBeUndefined();
        expect(q.isSuccess).toBe(false);
        expect(q.fetchStatus).toBe('idle');
      }
      off.unmount();
    }
    expect(dec).not.toHaveBeenCalled();
    expect(con).not.toHaveBeenCalled();

    // El meshId propio sí lee la caché sin llamar al motor.
    const own$ = renderHook(() => useLocalMeshVertices({ meshId: own }), { wrapper: wrapperFor(qc) });
    expect(own$.result.current.isSuccess).toBe(true);
    expect(dec).not.toHaveBeenCalled();
  });

  it('cambiar `meshId` a null tras resolver deja data undefined', async () => {
    const qc = makeClient();
    const info = await readyTopo(engine);
    let options: LocalMeshQueryOptions = { meshId: localMeshId(info.sha256) };
    const { result, rerender } = renderHook(
      () => ({ v: useLocalMeshVertices(options), i: useLocalMeshInfo(options) }),
      { wrapper: wrapperFor(qc) },
    );
    await waitFor(() => expect(result.current.v.isSuccess && result.current.i.isSuccess).toBe(true));
    options = { meshId: null };
    rerender();
    expect(result.current.v.data).toBeUndefined();
    expect(result.current.v.isSuccess).toBe(false);
    expect(result.current.i.data).toBeUndefined();
    expect(result.current.i.isSuccess).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// W8C-02/03/04: purga única por QueryClient
// ---------------------------------------------------------------------------

describe('purga única de la caché local-mesh-* (W8C-02/03/04)', () => {
  const SHA_A = 'aa'.repeat(32);
  const SHA_B = 'bb'.repeat(32);
  const keyOf = (sha: string) => ['local-mesh-vertices', sha, 600_000];
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 20));
  const shas = (qc: QueryClient) =>
    qc
      .getQueryCache()
      .getAll()
      .filter((q) => String(q.queryKey[0]).startsWith('local-mesh-'))
      .map((q) => q.queryKey[1]);

  function mountPurge(qc: QueryClient) {
    return renderHook(() => useLocalMeshCachePurgeMount(), { wrapper: wrapperFor(qc) });
  }

  it('purga tras clear() sin ningún hook de malla montado', async () => {
    const qc = makeClient();
    const info = await readyTopo(engine);
    const probe = renderHook(() => useLocalMeshVertices(), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(probe.result.current.isSuccess).toBe(true));
    probe.unmount(); // la vista se desmonta; la entrada queda sin observadores
    mountPurge(qc);
    await tick();
    expect(shas(qc)).toEqual([info.sha256]); // vigente: se conserva
    act(() => {
      useLocalTopo.getState().reset();
    });
    await tick();
    expect(shas(qc)).toEqual([]);
  });

  it('al cambiar la huella purga las claves local-mesh-* de la anterior (todos los hooks)', async () => {
    const qc = makeClient();
    mountPurge(qc);
    const a = await readyTopo(engine, 'a.stl', 7);
    const hooks = renderHook(
      () => ({
        info: useLocalMeshInfo(),
        vertices: useLocalMeshVertices(),
        roi: useLocalMeshVerticesRoi([0, 0, 10, 10]),
        contours: useLocalMeshContours(10),
      }),
      { wrapper: wrapperFor(qc) },
    );
    await waitFor(() => {
      const r = hooks.result.current;
      expect([r.info, r.vertices, r.roi, r.contours].every((q) => q.isSuccess)).toBe(true);
    });
    expect(new Set(shas(qc))).toEqual(new Set([a.sha256]));
    expect(shas(qc)).toHaveLength(4);
    const b = await readyTopo(engine, 'b.stl', 8);
    await waitFor(() => expect(new Set(shas(qc))).toEqual(new Set([b.sha256])));
    expect(shas(qc)).toHaveLength(4);
  });

  it('al cambiar la huella purga también las mallas con presupuesto distinto (clave de tres elementos)', async () => {
    const qc = makeClient();
    mountPurge(qc);
    const a = await readyTopo(engine, 'a.stl', 7);
    const hooks = renderHook(
      () => ({ viewer: useLocalMeshVertices(), plan: useLocalMeshVertices({ maxFaces: 150_000 }) }),
      { wrapper: wrapperFor(qc) },
    );
    await waitFor(() => expect(hooks.result.current.viewer.isSuccess && hooks.result.current.plan.isSuccess).toBe(true));
    expect(shas(qc)).toEqual([a.sha256, a.sha256]);
    const b = await readyTopo(engine, 'b.stl', 8);
    await waitFor(() => expect(new Set(shas(qc))).toEqual(new Set([b.sha256])));
    expect(shas(qc)).toHaveLength(2);
  });

  it('transición rápida A→B no purga las entradas de B ya cacheadas', async () => {
    const qc = makeClient();
    const a = await engine.loadStl(stlFile('a.stl', 7));
    const b = await engine.loadStl(stlFile('b.stl', 8));
    mountPurge(qc);
    await tick();
    qc.setQueryData(keyOf(a.sha256), { x: [], y: [], z: [] });
    qc.setQueryData(keyOf(b.sha256), { x: [], y: [], z: [] });
    // A y B pasan por el store en el mismo tick: la purga debe usar el estado vivo (B).
    act(() => {
      useLocalTopo.getState().patch({ status: 'ready', sha256: a.sha256, handle: a.handle, info: a });
      useLocalTopo.getState().patch({ status: 'ready', sha256: b.sha256, handle: b.handle, info: b });
    });
    await tick();
    expect(shas(qc)).toEqual([b.sha256]);
  });

  it('un solo barrido por ráfaga de cambios (temporizador coalescido)', async () => {
    const qc = makeClient();
    mountPurge(qc);
    await tick();
    const sweep = vi.spyOn(qc, 'removeQueries');
    act(() => {
      for (const sha of [SHA_A, SHA_B, SHA_A, SHA_B]) {
        useLocalTopo.getState().patch({ status: 'needs_reload', sha256: null, expected: { ...EXPECTED, sha256: sha } });
      }
    });
    await tick();
    expect(sweep).toHaveBeenCalledTimes(1);
    // Un cambio posterior programa otro barrido, uno solo.
    act(() => {
      useLocalTopo.getState().reset();
    });
    await tick();
    expect(sweep).toHaveBeenCalledTimes(2);
  });

  it('cambios que no alteran la huella vigente no programan barridos', async () => {
    const qc = makeClient();
    useLocalTopo.getState().patch({ status: 'needs_reload', expected: EXPECTED });
    mountPurge(qc);
    await tick();
    const sweep = vi.spyOn(qc, 'removeQueries');
    act(() => {
      useLocalTopo.getState().patch({ progress: null, filename: 'x.stl' });
    });
    await tick();
    expect(sweep).not.toHaveBeenCalled();
  });

  it('la huella vigente fuera de ready es la de `expected`; el sha256 residual no cuenta', async () => {
    const qc = makeClient();
    qc.setQueryData(keyOf(SHA_A), { x: [], y: [], z: [] }); // sha256 residual
    qc.setQueryData(keyOf(EXPECTED.sha256), { x: [], y: [], z: [] });
    useLocalTopo.getState().patch({ status: 'needs_reload', sha256: SHA_A, expected: EXPECTED });
    mountPurge(qc);
    await tick();
    expect(shas(qc)).toEqual([EXPECTED.sha256]);
    // error sin `expected`: ninguna huella vigente, aunque quede `sha256` residual.
    qc.setQueryData(keyOf(SHA_A), { x: [], y: [], z: [] });
    act(() => {
      useLocalTopo.getState().patch({ status: 'error', sha256: SHA_A, expected: null });
    });
    await tick();
    expect(shas(qc)).toEqual([]);
  });

  it('en ready sin `info` manda `sha256` y no `expected`', async () => {
    const qc = makeClient();
    qc.setQueryData(keyOf(SHA_B), { x: [], y: [], z: [] });
    qc.setQueryData(keyOf(EXPECTED.sha256), { x: [], y: [], z: [] });
    useLocalTopo.getState().patch({ status: 'ready', sha256: SHA_B, info: null, expected: EXPECTED });
    mountPurge(qc);
    await tick();
    expect(shas(qc)).toEqual([SHA_B]);
  });

  it('no purga entradas con observadores activos ni claves ajenas', async () => {
    const qc = makeClient();
    mountPurge(qc);
    await tick();
    qc.setQueryData(keyOf(SHA_A), { x: [], y: [], z: [] });
    qc.setQueryData(keyOf(SHA_B), { x: [], y: [], z: [] });
    qc.setQueryData(['mesh-vertices', 'srv', false, 150000], { x: [1], y: [1], z: [1] });
    const observer = new QueryObserver(qc, { queryKey: keyOf(SHA_A), staleTime: Infinity });
    const unsubscribe = observer.subscribe(() => {});
    act(() => {
      useLocalTopo.getState().patch({ expected: EXPECTED, status: 'needs_reload' });
    });
    await tick();
    // SHA_A sigue observada: se conserva; SHA_B (sin observadores) se purga.
    expect(shas(qc)).toEqual([SHA_A]);
    expect(qc.getQueryData(['mesh-vertices', 'srv', false, 150000])).toBeDefined();
    unsubscribe();
  });

  it('al desmontar se cancelan la suscripción y el temporizador', async () => {
    const qc = makeClient();
    const view = mountPurge(qc);
    await tick();
    const sweep = vi.spyOn(qc, 'removeQueries');
    act(() => {
      useLocalTopo.getState().patch({ status: 'needs_reload', expected: EXPECTED });
    });
    view.unmount(); // antes de que corra el setTimeout(0)
    act(() => {
      useLocalTopo.getState().reset();
    });
    await tick();
    expect(sweep).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// W8C2-01: reintento tardío si el barrido aún ve observadores (temporizadores falsos)
// ---------------------------------------------------------------------------

describe('reintento de la purga con observadores vivos (W8C2-01)', () => {
  const keyOf = (sha: string) => ['local-mesh-vertices', sha, 600_000];
  const shas = (qc: QueryClient) =>
    qc
      .getQueryCache()
      .getAll()
      .filter((q) => String(q.queryKey[0]).startsWith('local-mesh-'))
      .map((q) => q.queryKey[1]);

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Observador vivo de `sha` (como el del visor antes de reasignar sus observadores). */
  function observe(qc: QueryClient, sha: string): () => void {
    qc.setQueryData(keyOf(sha), { x: [], y: [], z: [] });
    const observer = new QueryObserver(qc, { queryKey: keyOf(sha), staleTime: Infinity });
    return observer.subscribe(() => {});
  }

  const advance = (ms: number) =>
    act(() => {
      vi.advanceTimersByTime(ms);
    });

  it('transición A→null sin desmontar: si el barrido aún ve el observador de A, reintenta a los 50 ms', async () => {
    const qc = makeClient();
    const a = await readyTopo(engine, 'a.stl', 7);
    vi.useFakeTimers();
    renderHook(() => useLocalMeshCachePurgeMount(), { wrapper: wrapperFor(qc) });
    advance(0); // barrido inicial: A es la vigente y se conserva
    const sweep = vi.spyOn(qc, 'removeQueries');
    const unobserve = observe(qc, a.sha256); // el visor aún observa A

    act(() => {
      useLocalTopo.getState().reset(); // A → null sin desmontar
    });
    advance(0); // primer barrido: A tiene observador y se omite
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(shas(qc)).toEqual([a.sha256]);

    unobserve(); // React Query reasigna los observadores (efecto pasivo)
    advance(49);
    expect(shas(qc)).toEqual([a.sha256]);
    advance(1); // reintento a los 50 ms: ya sin observadores
    expect(shas(qc)).toEqual([]);
    expect(sweep).toHaveBeenCalledTimes(2);
  });

  it('como máximo un reintento por cambio de huella; un cambio nuevo renueva el reintento', async () => {
    const qc = makeClient();
    const a = await readyTopo(engine, 'a.stl', 7);
    vi.useFakeTimers();
    renderHook(() => useLocalMeshCachePurgeMount(), { wrapper: wrapperFor(qc) });
    advance(0);
    const sweep = vi.spyOn(qc, 'removeQueries');
    const unobserve = observe(qc, a.sha256);

    act(() => {
      useLocalTopo.getState().reset();
    });
    advance(0); // barrido de A → null
    advance(50); // único reintento: A sigue observada
    advance(1000);
    expect(sweep).toHaveBeenCalledTimes(2);
    expect(shas(qc)).toEqual([a.sha256]);

    // Otro cambio de huella (null → EXPECTED): barrido y un reintento propio.
    act(() => {
      useLocalTopo.getState().patch({ status: 'needs_reload', expected: EXPECTED });
    });
    advance(0);
    advance(50);
    advance(1000);
    expect(sweep).toHaveBeenCalledTimes(4);
    expect(shas(qc)).toEqual([a.sha256]);
    unobserve();
  });

  it('sin observadores no programa reintento', async () => {
    const qc = makeClient();
    const a = await readyTopo(engine, 'a.stl', 7);
    qc.setQueryData(keyOf(a.sha256), { x: [], y: [], z: [] });
    vi.useFakeTimers();
    renderHook(() => useLocalMeshCachePurgeMount(), { wrapper: wrapperFor(qc) });
    advance(0);
    const sweep = vi.spyOn(qc, 'removeQueries');
    act(() => {
      useLocalTopo.getState().reset();
    });
    advance(0);
    expect(shas(qc)).toEqual([]);
    advance(100);
    expect(sweep).toHaveBeenCalledTimes(1);
  });

  it('al desmontar cancela el reintento pendiente', async () => {
    const qc = makeClient();
    const a = await readyTopo(engine, 'a.stl', 7);
    vi.useFakeTimers();
    const view = renderHook(() => useLocalMeshCachePurgeMount(), { wrapper: wrapperFor(qc) });
    advance(0);
    const sweep = vi.spyOn(qc, 'removeQueries');
    const unobserve = observe(qc, a.sha256);
    act(() => {
      useLocalTopo.getState().reset();
    });
    advance(0); // primer barrido: queda el reintento programado
    expect(sweep).toHaveBeenCalledTimes(1);
    view.unmount();
    advance(100);
    expect(sweep).toHaveBeenCalledTimes(1);
    unobserve();
  });

  it('una clave con huella null observada (hook de diseño deshabilitado) no programa reintento (W9-02)', async () => {
    const qc = makeClient();
    await readyTopo(engine, 'a.stl', 7);
    const b = await engine.loadStl(stlFile('b.stl', 8));
    vi.useFakeTimers();
    // Malla de servidor + topo local: el hook local va deshabilitado y observa la clave `null`.
    renderHook(() => useLocalMeshVertices({ enabled: false }), { wrapper: wrapperFor(qc) });
    renderHook(() => useLocalMeshCachePurgeMount(), { wrapper: wrapperFor(qc) });
    advance(0);
    const sweep = vi.spyOn(qc, 'removeQueries');
    act(() => {
      useLocalTopo.getState().patch({ status: 'ready', sha256: b.sha256, handle: b.handle, info: b });
    });
    advance(0); // barrido de A → B: la clave `null` observada se conserva
    advance(1000); // sin reintento de 50 ms
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(shas(qc)).toEqual([null]);
  });

  it('la clave con huella null sin observadores se sigue purgando en el cambio de huella (W9-02)', async () => {
    const qc = makeClient();
    await readyTopo(engine, 'a.stl', 7);
    const b = await engine.loadStl(stlFile('b.stl', 8));
    vi.useFakeTimers();
    renderHook(() => useLocalMeshCachePurgeMount(), { wrapper: wrapperFor(qc) });
    advance(0);
    qc.setQueryData(['local-mesh-vertices', null, 600_000], { x: [], y: [], z: [] }); // sin observadores
    act(() => {
      useLocalTopo.getState().patch({ status: 'ready', sha256: b.sha256, handle: b.handle, info: b });
    });
    advance(0);
    expect(shas(qc)).toEqual([]);
  });
});
