// @vitest-environment jsdom
/**
 * F4.11 — `useHorizontalDeviationMesh` con topografía local: prepara las estaciones del mapa de
 * calor antes de pedirlo; con ids de servidor no cambia nada.
 */
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import client from '../client';
import { useHorizontalDeviationMesh } from '../hooks';
import { CUTTER_VERSION } from '../../engine/contract';
import { setEngine } from '../../engine';
import { FakeEngine } from '../../engine/fake';
import { decodeTpf1 } from '../../engine/tpf1';
import { initialLocalTopoState, useLocalTopo } from '../../stores/localTopo';
import { useSession } from '../../stores/session';
import { localMeshId } from '../../localTopo/contract';
import { horizontalDeviationError } from '../../utils/horizontalDeviationMessages';

const request = { sector: 'Norte', longitudinal_step: 2, vertical_step: 1 };
const MAP = { vertices: { x: [], y: [], z: [] }, faces: [], cells: [] };

function wrapperFor(qc: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: qc }, children);
  };
}

function newQueryClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
}

/** Como `App.tsx`: reintento 1 por defecto (el hook decide si lo respeta). */
function retryingQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: 1, retryDelay: 0 }, mutations: { retry: false } },
  });
}

function httpError(status: number, detail: unknown): Error {
  return Object.assign(new Error(`HTTP ${status}`), { response: { status, data: { detail } } });
}

async function readBlob(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') return new Uint8Array(await blob.arrayBuffer());
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

interface Backend {
  calls: string[];
  stationGets: Array<Record<string, unknown> | undefined>;
  puts: number;
  /** Respuestas sucesivas del mapa: función por llamada (1-based). */
  mapHandler: (call: number) => unknown;
  mapCalls: number;
  missing: Set<string>;
}

async function installBackend(topoSha: string): Promise<Backend> {
  const keys = Array.from({ length: 5 }, (_, i) => (i + 1).toString(16).padStart(32, '0'));
  const backend: Backend = {
    calls: [],
    stationGets: [],
    puts: 0,
    mapHandler: () => MAP,
    mapCalls: 0,
    missing: new Set(keys),
  };
  vi.spyOn(client, 'get').mockImplementation((async (url: string, config?: { params?: Record<string, unknown> }) => {
    backend.calls.push(`GET ${url}`);
    if (url === '/topo/local/stations') {
      backend.stationGets.push(config?.params);
      return {
        data: {
          topo_sha256: topoSha,
          cutter_version: CUTTER_VERSION,
          kind: 'station',
          sector: config?.params?.sector ?? '',
          longitudinal_step: config?.params?.longitudinal_step,
          sections: keys
            .filter((k) => backend.missing.has(k))
            .map((k, i) => ({
              section_key: k, name: `E-${i}`, origin: [i, i], dx: 0, dy: 1, lower: -5, upper: 5,
            })),
        },
      };
    }
    backend.mapCalls += 1;
    const out = backend.mapHandler(backend.mapCalls);
    if (out instanceof Error) throw out;
    return { data: out };
  }) as unknown as typeof client.get);
  vi.spyOn(client, 'put').mockImplementation((async (url: string, body: unknown) => {
    backend.calls.push(`PUT ${url}`);
    const decoded = decodeTpf1(await readBlob(body as Blob));
    backend.puts += 1;
    for (const item of decoded.items) backend.missing.delete(item.sectionKey);
    return { data: { stored: decoded.items.length, rejected: [] } };
  }) as unknown as typeof client.put);
  return backend;
}

async function openLocalTopo(): Promise<string> {
  const engine = new FakeEngine();
  setEngine(engine);
  const info = await engine.loadStl(new File([new Uint8Array(84 + 200).fill(7)], 'topo.stl'));
  useLocalTopo.setState({
    ...initialLocalTopoState,
    status: 'ready',
    sha256: info.sha256,
    filename: 'topo.stl',
    handle: info.handle,
    info,
  });
  return info.sha256;
}

beforeEach(() => {
  useLocalTopo.getState().reset();
  useSession.getState().reset();
});

afterEach(() => {
  useLocalTopo.getState().reset();
  useSession.getState().reset();
  vi.restoreAllMocks();
});

describe('useHorizontalDeviationMesh con topografía local', () => {
  it('sube las estaciones faltantes y luego pide el mapa con el id local', async () => {
    const sha = await openLocalTopo();
    const backend = await installBackend(sha);
    const qc = newQueryClient();
    const { result } = renderHook(
      () => useHorizontalDeviationMesh(localMeshId(sha), 'design-1', request, true),
      { wrapper: wrapperFor(qc) },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(backend.stationGets).toEqual([{ sector: 'Norte', longitudinal_step: 2 }]);
    expect(backend.puts).toBeGreaterThan(0);
    expect(backend.missing.size).toBe(0);
    expect(backend.calls[0]).toBe('GET /topo/local/stations');
    expect(backend.calls.at(-1)).toBe(`GET /meshes/${localMeshId(sha)}/horizontal-deviation`);
    expect(useLocalTopo.getState().heatmapSync).toBe('idle');
  });

  it('reintenta una vez ante 409 topo_profiles_missing y sirve el segundo intento', async () => {
    const sha = await openLocalTopo();
    const backend = await installBackend(sha);
    backend.mapHandler = (call) =>
      call === 1 ? httpError(409, { code: 'topo_profiles_missing', kind: 'station' }) : MAP;
    const { result } = renderHook(
      () => useHorizontalDeviationMesh(localMeshId(sha), 'design-1', request, true),
      { wrapper: wrapperFor(newQueryClient()) },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(backend.mapCalls).toBe(2);
    expect(backend.stationGets).toHaveLength(2);
  });

  it('tras el segundo 409 deja heatmapSync en error y el error se traduce a localTopo.heatmap.missing', async () => {
    const sha = await openLocalTopo();
    const backend = await installBackend(sha);
    backend.mapHandler = () => httpError(409, { code: 'topo_profiles_missing', kind: 'station' });
    const { result } = renderHook(
      () => useHorizontalDeviationMesh(localMeshId(sha), 'design-1', request, true),
      { wrapper: wrapperFor(newQueryClient()) },
    );

    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(backend.mapCalls).toBe(2);
    expect(useLocalTopo.getState().heatmapSync).toBe('error');
    expect(horizontalDeviationError(result.current.error)).toEqual({ key: 'localTopo.heatmap.missing' });
  });

  it('un sector vacío ("") se prepara con sector="" (el hook solo se desactiva con null)', async () => {
    const sha = await openLocalTopo();
    const backend = await installBackend(sha);
    const { result } = renderHook(
      () => useHorizontalDeviationMesh(localMeshId(sha), 'design-1', { ...request, sector: '' }, true),
      { wrapper: wrapperFor(newQueryClient()) },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(backend.stationGets[0]).toEqual({ sector: '', longitudinal_step: 2 });
  });

  it('con ids de servidor no consulta estaciones ni toca heatmapSync', async () => {
    const backend = await installBackend('a'.repeat(64));
    const { seen, stop } = (() => {
      const seen: string[] = [];
      const stop = useLocalTopo.subscribe((s, p) => {
        if (s.heatmapSync !== p.heatmapSync) seen.push(s.heatmapSync);
      });
      return { seen, stop };
    })();
    const { result } = renderHook(
      () => useHorizontalDeviationMesh('topo-1', 'design-1', request, true),
      { wrapper: wrapperFor(newQueryClient()) },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    stop();

    expect(backend.stationGets).toEqual([]);
    expect(backend.calls).toEqual(['GET /meshes/topo-1/horizontal-deviation']);
    expect(seen).toEqual([]);
    expect(client.get).toHaveBeenCalledWith('/meshes/topo-1/horizontal-deviation', {
      params: {
        design_mesh_id: 'design-1',
        sector: 'Norte',
        bench_num: undefined,
        longitudinal_step: 2,
        vertical_step: 1,
      },
    });
  });

  it('un 409 topo_profiles_missing con id de servidor no reintenta', async () => {
    const backend = await installBackend('a'.repeat(64));
    backend.mapHandler = () => httpError(409, { code: 'topo_profiles_missing' });
    const { result } = renderHook(
      () => useHorizontalDeviationMesh('topo-1', 'design-1', request, true),
      { wrapper: wrapperFor(newQueryClient()) },
    );

    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(backend.mapCalls).toBe(1);
    expect(backend.stationGets).toEqual([]);
  });

  it('sin sector (null) no hace nada, también con id local', async () => {
    const sha = await openLocalTopo();
    const backend = await installBackend(sha);
    const { result } = renderHook(
      () => useHorizontalDeviationMesh(localMeshId(sha), 'design-1', { ...request, sector: null }, true),
      { wrapper: wrapperFor(newQueryClient()) },
    );

    await new Promise((r) => setTimeout(r, 30));

    expect(result.current.fetchStatus).toBe('idle');
    expect(backend.calls).toEqual([]);
  });

  it('con topo local no hereda el retry del QueryClient: el segundo 409 hace como máximo 2 GET de estaciones (W10-01)', async () => {
    const sha = await openLocalTopo();
    const backend = await installBackend(sha);
    backend.mapHandler = () => httpError(409, { code: 'topo_profiles_missing', kind: 'station' });
    const { result } = renderHook(
      () => useHorizontalDeviationMesh(localMeshId(sha), 'design-1', request, true),
      { wrapper: wrapperFor(retryingQueryClient()) },
    );

    await waitFor(() => expect(result.current.isError).toBe(true));
    // Margen para que un reintento de React Query (que no debe existir) llegara a disparar.
    await new Promise((r) => setTimeout(r, 50));

    expect(backend.stationGets).toHaveLength(2);
    expect(backend.mapCalls).toBe(2);
    expect(useLocalTopo.getState().heatmapSync).toBe('error');
  });

  it('con id de servidor conserva el retry del QueryClient (W10-01)', async () => {
    const backend = await installBackend('a'.repeat(64));
    backend.mapHandler = (call) => (call === 1 ? httpError(500, 'boom') : MAP);
    const { result } = renderHook(
      () => useHorizontalDeviationMesh('topo-1', 'design-1', request, true),
      { wrapper: wrapperFor(retryingQueryClient()) },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(backend.mapCalls).toBe(2);
    expect(backend.stationGets).toEqual([]);
  });
});
