// @vitest-environment jsdom
/**
 * F4.7 — los hooks de `api/hooks.ts` atienden ids `local:<sha>` con el motor
 * local (sin red), `useProcess` y la exportación sincronizan perfiles/grilla
 * antes de llamar al servidor y `useDeleteMesh` limpia el controlador local.
 * Los ids del servidor siguen igual (cubierto además por `hooks.*.test.tsx`).
 */
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import client from './client';
import type { VerticesResponse } from './types';

const clear = vi.fn(async () => undefined);
const ensureProfiles = vi.fn(
  async (..._args: unknown[]): Promise<TopoSyncResult> => ({ state: 'idle', stored: 0, rejected: [] }),
);
const ensurePlanGrid = vi.fn(async (..._args: unknown[]): Promise<TopoPlanGridResult> => ({ state: 'ready' }));

vi.mock('../localTopo/controller', () => ({
  getLocalTopoController: () => ({ clear }),
}));
vi.mock('../localTopo/sync', () => ({
  ensureProfiles: (...args: unknown[]) => ensureProfiles(...args),
  ensurePlanGrid: (...args: unknown[]) => ensurePlanGrid(...args),
}));

import {
  PROCESS_MUTATION_KEY,
  useDeleteMesh,
  useExportExcel,
  useMeshBreaklines,
  useMeshContours,
  useMeshInfo,
  useMeshVertices,
  useMeshVerticesRoi,
  useProcess,
} from './hooks';
import { setEngine, type LoadedTopo } from '../engine';
import { FakeEngine } from '../engine/fake';
import { initialLocalTopoState, useLocalTopo } from '../stores/localTopo';
import { useSession } from '../stores/session';
import { LOCAL_VIEWER_MAX_FACES } from '../localTopo/hooks';
import { localMeshId } from '../localTopo/contract';
import type { TopoPlanGridResult, TopoSyncResult } from '../localTopo/sync';

function stlFile(name: string, fill: number, faces = 3): File {
  return new File([new Uint8Array(84 + 50 * faces).fill(fill)], name, { type: 'model/stl' });
}

function makeClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
}

function wrapperFor(qc: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: qc }, children);
  };
}

let engine: FakeEngine;
let info: LoadedTopo;
let localId: string;

beforeEach(async () => {
  engine = new FakeEngine();
  setEngine(engine);
  useLocalTopo.setState({ ...initialLocalTopoState });
  info = await engine.loadStl(stlFile('topo.stl', 7));
  localId = localMeshId(info.sha256);
  useLocalTopo.getState().patch({
    status: 'ready',
    sha256: info.sha256,
    filename: 'topo.stl',
    handle: info.handle,
    info,
    expected: null,
  });
  clear.mockClear();
  ensureProfiles.mockClear();
  ensurePlanGrid.mockClear();
});

afterEach(() => {
  setEngine(null);
  useLocalTopo.setState({ ...initialLocalTopoState });
  useSession.setState({ topoMeshId: null });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('hooks de malla con id local', () => {
  it('useMeshInfo atiende `local:<sha>` desde el motor y no toca la red', async () => {
    const get = vi.spyOn(client, 'get');
    const { result } = renderHook(() => useMeshInfo(localId), { wrapper: wrapperFor(makeClient()) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toMatchObject({ id: localId, type: 'topo', n_faces: info.nFaces });
    expect(get).not.toHaveBeenCalled();
  });

  it('useMeshVertices sin `step` usa LOCAL_VIEWER_MAX_FACES (visor) y no toca la red', async () => {
    const get = vi.spyOn(client, 'get');
    const decimate = vi.spyOn(engine, 'decimate');
    const { result } = renderHook(() => useMeshVertices(localId), { wrapper: wrapperFor(makeClient()) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(decimate).toHaveBeenCalledWith(info.handle, { maxFaces: LOCAL_VIEWER_MAX_FACES });
    expect((result.current.data as VerticesResponse | undefined)?.flatFaces).toBeDefined();
    expect(get).not.toHaveBeenCalled();
  });

  it('useMeshVertices con `step` explícito lo usa como presupuesto local (vista en planta) con otra clave que el visor', async () => {
    const get = vi.spyOn(client, 'get');
    const decimate = vi.spyOn(engine, 'decimate');
    const qc = makeClient();
    const { result } = renderHook(
      () => ({ plan: useMeshVertices(localId, 150000), viewer: useMeshVertices(localId) }),
      { wrapper: wrapperFor(qc) },
    );
    await waitFor(() => expect(result.current.plan.isSuccess && result.current.viewer.isSuccess).toBe(true));
    expect(decimate).toHaveBeenCalledWith(info.handle, { maxFaces: 150000 });
    expect(decimate).toHaveBeenCalledWith(info.handle, { maxFaces: LOCAL_VIEWER_MAX_FACES });
    expect(result.current.plan.data).not.toBe(result.current.viewer.data);
    const keys = qc.getQueryCache().getAll().map((q) => q.queryKey);
    expect(keys).toContainEqual(['local-mesh-vertices', info.sha256, 150000]);
    expect(keys).toContainEqual(['local-mesh-vertices', info.sha256, LOCAL_VIEWER_MAX_FACES]);
    expect(get).not.toHaveBeenCalled();
  });

  it('useMeshVerticesRoi conserva su step y no toca la red', async () => {
    const get = vi.spyOn(client, 'get');
    const decimate = vi.spyOn(engine, 'decimate');
    const b = info.bounds;
    const { result } = renderHook(
      () => useMeshVerticesRoi(localId, [b.xmin, b.ymin, b.xmax + 1, b.ymax + 1], 60000),
      { wrapper: wrapperFor(makeClient()) },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(decimate).toHaveBeenCalledWith(info.handle, expect.objectContaining({ maxFaces: 60000 }));
    expect(get).not.toHaveBeenCalled();
  });

  it('useMeshContours atiende el id local con el motor y no toca la red', async () => {
    const get = vi.spyOn(client, 'get');
    const contours = vi.spyOn(engine, 'contours');
    const { result } = renderHook(() => useMeshContours(localId, 2, 2), { wrapper: wrapperFor(makeClient()) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(contours).toHaveBeenCalledWith(info.handle, { interval: 2 });
    expect(get).not.toHaveBeenCalled();
  });

  it('un id local de otra huella no consulta ni la red ni el motor', async () => {
    const get = vi.spyOn(client, 'get');
    const decimate = vi.spyOn(engine, 'decimate');
    const foreign = localMeshId('cd'.repeat(32));
    const { result } = renderHook(
      () => ({ info: useMeshInfo(foreign), vertices: useMeshVertices(foreign) }),
      { wrapper: wrapperFor(makeClient()) },
    );
    await act(async () => { await Promise.resolve(); });
    expect(result.current.info.data).toBeUndefined();
    expect(result.current.vertices.data).toBeUndefined();
    expect(result.current.info.fetchStatus).toBe('idle');
    expect(get).not.toHaveBeenCalled();
    expect(decimate).not.toHaveBeenCalled();
  });

  it('con id del servidor sigue pidiendo a la red (step 150000) y no usa el motor', async () => {
    const get = vi.spyOn(client, 'get').mockResolvedValue({ data: { x: [], y: [], z: [], faces: [] } });
    const decimate = vi.spyOn(engine, 'decimate');
    const { result } = renderHook(() => useMeshVertices('srv-1'), { wrapper: wrapperFor(makeClient()) });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(get).toHaveBeenCalledWith('/meshes/srv-1/vertices', { params: { step: 150000 } });
    expect(decimate).not.toHaveBeenCalled();
  });

  it('con id del servidor useMeshInfo y useMeshContours piden a la red', async () => {
    const get = vi.spyOn(client, 'get').mockResolvedValue({ data: { id: 'srv-1', lines: [] } });
    const { result } = renderHook(
      () => ({ info: useMeshInfo('srv-1'), contours: useMeshContours('srv-1', 5) }),
      { wrapper: wrapperFor(makeClient()) },
    );
    await waitFor(() => expect(result.current.info.isSuccess && result.current.contours.isSuccess).toBe(true));
    expect(get).toHaveBeenCalledWith('/meshes/srv-1/info');
    expect(get).toHaveBeenCalledWith('/meshes/srv-1/contours', { params: { interval: 5 } });
  });
});

describe('useMeshBreaklines', () => {
  it('con id local no pide a la red; con id del servidor sí (W9-05)', async () => {
    const get = vi.spyOn(client, 'get').mockResolvedValue({ data: { lines: [] } });
    const { result: local } = renderHook(() => useMeshBreaklines(localId), { wrapper: wrapperFor(makeClient()) });
    await act(async () => { await Promise.resolve(); });
    expect(local.current.fetchStatus).toBe('idle');
    expect(get).not.toHaveBeenCalled();
    const { result: remote } = renderHook(() => useMeshBreaklines('srv-1'), { wrapper: wrapperFor(makeClient()) });
    await waitFor(() => expect(remote.current.isSuccess).toBe(true));
    expect(get).toHaveBeenCalledWith('/meshes/srv-1/breaklines');
  });
});

describe('useProcess', () => {
  it('con topo local sincroniza perfiles (fromProcess) antes de POST /process', async () => {
    useSession.setState({ topoMeshId: localId });
    const order: string[] = [];
    ensureProfiles.mockImplementationOnce(async () => {
      order.push('ensure');
      return { state: 'done', stored: 2, rejected: [] };
    });
    const post = vi.spyOn(client, 'post').mockImplementation(async () => {
      order.push('post');
      return { data: { status: 'processing' } };
    });
    const qc = makeClient();
    const { result } = renderHook(() => useProcess(), { wrapper: wrapperFor(qc) });
    await act(async () => { await result.current.mutateAsync({} as never); });
    expect(order).toEqual(['ensure', 'post']);
    expect(ensureProfiles).toHaveBeenCalledWith(qc, { fromProcess: true });
    expect(post).toHaveBeenCalledWith('/process', {});
  });

  it('con id del servidor no sincroniza nada', async () => {
    useSession.setState({ topoMeshId: 'srv-topo' });
    vi.spyOn(client, 'post').mockResolvedValue({ data: { status: 'processing' } });
    const { result } = renderHook(() => useProcess(), { wrapper: wrapperFor(makeClient()) });
    await act(async () => { await result.current.mutateAsync({} as never); });
    expect(ensureProfiles).not.toHaveBeenCalled();
    expect(PROCESS_MUTATION_KEY).toEqual(['process']);
  });

  it('si ensureProfiles devuelve error lanza un error con forma axios y no llama al servidor (W9-01)', async () => {
    useSession.setState({ topoMeshId: localId });
    const error = { code: 'topo_fingerprint_mismatch', message: 'La huella es distinta.' };
    ensureProfiles.mockResolvedValueOnce({ state: 'error', stored: 0, rejected: [], error });
    const post = vi.spyOn(client, 'post').mockResolvedValue({ data: {} });
    const { result } = renderHook(() => useProcess(), { wrapper: wrapperFor(makeClient()) });
    await act(async () => { await result.current.mutateAsync({} as never).catch(() => undefined); });
    await waitFor(() => expect(result.current.isError).toBe(true));
    const thrown = result.current.error as unknown as { response: { data: { detail: unknown } } };
    expect(thrown.response.data.detail).toEqual(error);
    expect(result.current.error).toBeInstanceOf(Error);
    expect(post).not.toHaveBeenCalled();
  });

  it('si ensureProfiles devuelve skipped sigue al servidor (W9-01)', async () => {
    useSession.setState({ topoMeshId: localId });
    ensureProfiles.mockResolvedValueOnce({ state: 'skipped', reason: 'not_ready', stored: 0, rejected: [] });
    const post = vi.spyOn(client, 'post').mockResolvedValue({ data: { status: 'processing' } });
    const { result } = renderHook(() => useProcess(), { wrapper: wrapperFor(makeClient()) });
    await act(async () => { await result.current.mutateAsync({} as never); });
    expect(post).toHaveBeenCalledWith('/process', {});
  });

  it('propaga el 409 topo_profiles_missing sin alterarlo (ProcessButton lo traduce)', async () => {
    useSession.setState({ topoMeshId: localId });
    const conflict = Object.assign(new Error('409'), {
      response: { status: 409, data: { detail: { code: 'topo_profiles_missing' } } },
    });
    vi.spyOn(client, 'post').mockRejectedValue(conflict);
    const { result } = renderHook(() => useProcess(), { wrapper: wrapperFor(makeClient()) });
    await act(async () => { await result.current.mutateAsync({} as never).catch(() => undefined); });
    await waitFor(() => expect(result.current.error).toBe(conflict));
  });
});

describe('exportación', () => {
  function stubDownload() {
    vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:test'), revokeObjectURL: vi.fn() });
    return vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  }

  it('con topo local sincroniza perfiles y grilla antes de pedir el archivo', async () => {
    useSession.setState({ topoMeshId: localId });
    stubDownload();
    const order: string[] = [];
    ensureProfiles.mockImplementationOnce(async () => {
      order.push('profiles');
      return { state: 'done', stored: 1, rejected: [] };
    });
    ensurePlanGrid.mockImplementationOnce(async () => {
      order.push('grid');
      return { state: 'uploaded' };
    });
    vi.spyOn(client, 'get').mockImplementation(async () => {
      order.push('get');
      return { data: new Blob(['x']), headers: {} };
    });
    const qc = makeClient();
    const { result } = renderHook(() => useExportExcel(), { wrapper: wrapperFor(qc) });
    await act(async () => { await result.current.mutateAsync(); });
    expect(order).toEqual(['profiles', 'grid', 'get']);
    expect(ensureProfiles).toHaveBeenCalledWith(qc);
    expect(ensurePlanGrid).toHaveBeenCalledWith(qc);
  });

  it('con id del servidor no sincroniza', async () => {
    useSession.setState({ topoMeshId: 'srv-topo' });
    stubDownload();
    vi.spyOn(client, 'get').mockResolvedValue({ data: new Blob(['x']), headers: {} });
    const { result } = renderHook(() => useExportExcel(), { wrapper: wrapperFor(makeClient()) });
    await act(async () => { await result.current.mutateAsync(); });
    expect(ensureProfiles).not.toHaveBeenCalled();
    expect(ensurePlanGrid).not.toHaveBeenCalled();
  });

  it('si ensureProfiles devuelve error aborta: ni grilla ni descarga (W9-01)', async () => {
    useSession.setState({ topoMeshId: localId });
    const click = stubDownload();
    const error = { code: 'cutter_version_mismatch', message: 'versiones' };
    ensureProfiles.mockResolvedValueOnce({ state: 'error', stored: 0, rejected: [], error });
    const get = vi.spyOn(client, 'get').mockResolvedValue({ data: new Blob(['x']), headers: {} });
    const { result } = renderHook(() => useExportExcel(), { wrapper: wrapperFor(makeClient()) });
    await act(async () => { await result.current.mutateAsync().catch(() => undefined); });
    await waitFor(() => expect(result.current.isError).toBe(true));
    const thrown = result.current.error as unknown as { response: { data: { detail: unknown } } };
    expect(thrown.response.data.detail).toEqual(error);
    expect(ensurePlanGrid).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
  });

  it('si la grilla devuelve topo_fingerprint_mismatch aborta sin descargar (W9-01)', async () => {
    useSession.setState({ topoMeshId: localId });
    stubDownload();
    const error = { code: 'topo_fingerprint_mismatch', message: 'huella' };
    ensurePlanGrid.mockResolvedValueOnce({ state: 'error', error });
    const get = vi.spyOn(client, 'get').mockResolvedValue({ data: new Blob(['x']), headers: {} });
    const { result } = renderHook(() => useExportExcel(), { wrapper: wrapperFor(makeClient()) });
    await act(async () => { await result.current.mutateAsync().catch(() => undefined); });
    await waitFor(() => expect(result.current.isError).toBe(true));
    const thrown = result.current.error as unknown as { response: { data: { detail: unknown } } };
    expect(thrown.response.data.detail).toEqual(error);
    expect(get).not.toHaveBeenCalled();
  });

  it.each([
    ['otro error de grilla (C8: sin relieve)', { state: 'error', error: { code: 'plan_grid_invalid', message: 'x' } }],
    ['grilla skipped', { state: 'skipped', reason: 'not_ready' }],
  ])('%s sigue exportando', async (_name, grid) => {
    useSession.setState({ topoMeshId: localId });
    stubDownload();
    ensurePlanGrid.mockResolvedValueOnce(grid as never);
    const get = vi.spyOn(client, 'get').mockResolvedValue({ data: new Blob(['x']), headers: {} });
    const { result } = renderHook(() => useExportExcel(), { wrapper: wrapperFor(makeClient()) });
    await act(async () => { await result.current.mutateAsync(); });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('perfiles skipped sigue su camino (grilla y descarga) (W9-01)', async () => {
    useSession.setState({ topoMeshId: localId });
    stubDownload();
    ensureProfiles.mockResolvedValueOnce({ state: 'skipped', reason: 'pipeline_running', stored: 0, rejected: [] });
    const get = vi.spyOn(client, 'get').mockResolvedValue({ data: new Blob(['x']), headers: {} });
    const { result } = renderHook(() => useExportExcel(), { wrapper: wrapperFor(makeClient()) });
    await act(async () => { await result.current.mutateAsync(); });
    expect(ensurePlanGrid).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('decodifica el Blob de error, expone detail.code y no descarga nada', async () => {
    useSession.setState({ topoMeshId: localId });
    const click = stubDownload();
    const body = JSON.stringify({ detail: { code: 'topo_profiles_missing', missing: ['a'] } });
    const failure = Object.assign(new Error('409'), {
      response: { status: 409, data: new Blob([body], { type: 'application/json' }) },
    });
    vi.spyOn(client, 'get').mockRejectedValue(failure);
    const { result } = renderHook(() => useExportExcel(), { wrapper: wrapperFor(makeClient()) });
    await act(async () => { await result.current.mutateAsync().catch(() => undefined); });
    await waitFor(() => expect(result.current.isError).toBe(true));
    const error = result.current.error as unknown as { response: { data: { detail: { code: string } } } };
    expect(error.response.data.detail.code).toBe('topo_profiles_missing');
    expect(click).not.toHaveBeenCalled();
  });

  it('un Blob de error que no es JSON se propaga tal cual', async () => {
    useSession.setState({ topoMeshId: 'srv-topo' });
    const blob = new Blob(['no es json']);
    const failure = Object.assign(new Error('500'), { response: { status: 500, data: blob } });
    vi.spyOn(client, 'get').mockRejectedValue(failure);
    const { result } = renderHook(() => useExportExcel(), { wrapper: wrapperFor(makeClient()) });
    await act(async () => { await result.current.mutateAsync().catch(() => undefined); });
    await waitFor(() => expect(result.current.error).toBe(failure));
    expect((result.current.error as unknown as { response: { data: unknown } }).response.data).toBe(blob);
  });
});

describe('useDeleteMesh', () => {
  it('con id local limpia el controlador, borra /topo/local e invalida lo del plan', async () => {
    const del = vi.spyOn(client, 'delete').mockResolvedValue({ data: { deleted: true } });
    const qc = makeClient();
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useDeleteMesh(), { wrapper: wrapperFor(qc) });
    await act(async () => { await result.current.mutateAsync(localId); });
    expect(clear).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith('/topo/local');
    expect(del).not.toHaveBeenCalledWith(expect.stringContaining('/meshes/'));
    const keys = invalidate.mock.calls.map((c) => JSON.stringify((c[0] as { queryKey: unknown }).queryKey));
    // W9-05: `horizontal-deviation-mesh` lo cubre `invalidateSectionDependents`; sin duplicado.
    expect(keys.filter((k) => k === JSON.stringify(['horizontal-deviation-mesh']))).toHaveLength(1);
    for (const key of [
      ['meshes'],
      ['process-status'],
      ['results'],
      ['profile'],
      ['export-levels'],
      ['horizontal-deviation-mesh'],
      ['recent-sessions'],
    ]) {
      expect(keys).toContain(JSON.stringify(key));
    }
  });

  it('con id local, un 404 del servidor (sin registro) igual limpia y no falla', async () => {
    vi.spyOn(client, 'delete').mockRejectedValue(Object.assign(new Error('404'), { response: { status: 404 } }));
    const { result } = renderHook(() => useDeleteMesh(), { wrapper: wrapperFor(makeClient()) });
    await act(async () => { await result.current.mutateAsync(localId); });
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it('con id local, otro error del servidor falla y deja el controlador intacto', async () => {
    vi.spyOn(client, 'delete').mockRejectedValue(Object.assign(new Error('500'), { response: { status: 500 } }));
    const { result } = renderHook(() => useDeleteMesh(), { wrapper: wrapperFor(makeClient()) });
    await act(async () => { await result.current.mutateAsync(localId).catch(() => undefined); });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(clear).not.toHaveBeenCalled();
  });

  it('con id del servidor mantiene DELETE /meshes/:id y no toca el controlador', async () => {
    const del = vi.spyOn(client, 'delete').mockResolvedValue({ data: {} });
    const qc = makeClient();
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useDeleteMesh(), { wrapper: wrapperFor(qc) });
    await act(async () => { await result.current.mutateAsync('srv-1'); });
    expect(del).toHaveBeenCalledWith('/meshes/srv-1');
    expect(clear).not.toHaveBeenCalled();
    const keys = invalidate.mock.calls.map((c) => JSON.stringify((c[0] as { queryKey: unknown }).queryKey));
    expect(keys).toContain(JSON.stringify(['meshes']));
    expect(keys).not.toContain(JSON.stringify(['recent-sessions']));
  });
});
