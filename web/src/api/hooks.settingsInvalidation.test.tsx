// @vitest-environment jsdom
/**
 * O12-01 — guardar ajustes de proceso o reprocesar invalida el mapa de calor y los perfiles
 * (dependen de resolución/umbrales). Con topo local, el refetch del mapa pasa una sola vez por
 * el flujo de estaciones (sin bucles ni reintentos extra, W10-01/W10-02).
 */
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import client from './client';
import { useHorizontalDeviationMesh, useProcess, useUpdateSettings } from './hooks';
import { CUTTER_VERSION } from '../engine/contract';
import { setEngine } from '../engine';
import { FakeEngine } from '../engine/fake';
import { initialLocalTopoState, useLocalTopo } from '../stores/localTopo';
import { useSession } from '../stores/session';
import { localMeshId } from '../localTopo/contract';

const request = { sector: 'Norte', longitudinal_step: 2, vertical_step: 1 };
const MAP = { vertices: { x: [], y: [], z: [] }, faces: [], cells: [] };
const PROCESS = { resolution: 0.5, face_threshold: 30, berm_threshold: 10 };

function newQueryClient(): QueryClient {
  // Como App.tsx: reintento 1 por defecto (el hook con id local no debe respetarlo).
  return new QueryClient({
    defaultOptions: { queries: { retry: 1, retryDelay: 0 }, mutations: { retry: false } },
  });
}

function wrapperFor(qc: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: qc }, children);
  };
}

function seed(qc: QueryClient) {
  qc.setQueryData(['profile', 's1', false, 'design-1', 'topo-1'], { stale: true });
  qc.setQueryData(['horizontal-deviation-mesh', 'topo-1', 'design-1', request], MAP);
  qc.setQueryData(['settings'], { process: PROCESS });
}

const invalidated = (qc: QueryClient, key: unknown[]) => qc.getQueryState(key)?.isInvalidated === true;

interface Backend { stationGets: number; mapCalls: number }

function installBackend(topoSha: string): Backend {
  const backend: Backend = { stationGets: 0, mapCalls: 0 };
  vi.spyOn(client, 'get').mockImplementation((async (url: string, config?: { params?: Record<string, unknown> }) => {
    if (url === '/topo/local/stations') {
      backend.stationGets += 1;
      return {
        data: {
          topo_sha256: topoSha, cutter_version: CUTTER_VERSION, kind: 'station',
          sector: config?.params?.sector ?? '', longitudinal_step: config?.params?.longitudinal_step,
          sections: [],
        },
      };
    }
    backend.mapCalls += 1;
    return { data: MAP };
  }) as unknown as typeof client.get);
  vi.spyOn(client, 'put').mockResolvedValue({ data: {} });
  vi.spyOn(client, 'post').mockResolvedValue({ data: {} });
  return backend;
}

async function openLocalTopo(): Promise<string> {
  const engine = new FakeEngine();
  setEngine(engine);
  const info = await engine.loadStl(new File([new Uint8Array(84 + 200).fill(7)], 'topo.stl'));
  useLocalTopo.setState({
    ...initialLocalTopoState, status: 'ready', sha256: info.sha256, filename: 'topo.stl', handle: info.handle, info,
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

describe('useUpdateSettings — invalidación por ajustes de proceso (O12-01)', () => {
  it('con `process` invalida settings, mapa de calor y perfiles', async () => {
    installBackend('a'.repeat(64));
    const qc = newQueryClient();
    seed(qc);
    const { result } = renderHook(() => useUpdateSettings(), { wrapper: wrapperFor(qc) });

    await act(async () => { await result.current.mutateAsync({ process: PROCESS }); });

    expect(invalidated(qc, ['settings'])).toBe(true);
    expect(invalidated(qc, ['horizontal-deviation-mesh', 'topo-1', 'design-1', request])).toBe(true);
    expect(invalidated(qc, ['profile', 's1', false, 'design-1', 'topo-1'])).toBe(true);
  });

  it('sin `process` (solo tolerancias o voladura) no toca mapa ni perfiles', async () => {
    installBackend('a'.repeat(64));
    const qc = newQueryClient();
    seed(qc);
    const { result } = renderHook(() => useUpdateSettings(), { wrapper: wrapperFor(qc) });

    await act(async () => { await result.current.mutateAsync({ tolerances: { bench_height: { neg: 1, pos: 1 } } } as never); });

    expect(invalidated(qc, ['settings'])).toBe(true);
    expect(invalidated(qc, ['horizontal-deviation-mesh', 'topo-1', 'design-1', request])).toBe(false);
    expect(invalidated(qc, ['profile', 's1', false, 'design-1', 'topo-1'])).toBe(false);
  });

  it('con topo local el mapa se recarga una sola vez: una ronda de estaciones, sin reintentos', async () => {
    const sha = await openLocalTopo();
    const backend = installBackend(sha);
    const qc = newQueryClient();
    const wrapper = wrapperFor(qc);
    const map = renderHook(
      () => useHorizontalDeviationMesh(localMeshId(sha), 'design-1', request, true),
      { wrapper },
    );
    await waitFor(() => expect(map.result.current.isSuccess).toBe(true));
    expect(backend.stationGets).toBe(1);
    expect(backend.mapCalls).toBe(1);

    const settings = renderHook(() => useUpdateSettings(), { wrapper });
    await act(async () => { await settings.result.current.mutateAsync({ process: PROCESS }); });
    await waitFor(() => expect(backend.mapCalls).toBe(2));
    // Margen para detectar un bucle o un reintento de React Query que no debe existir.
    await new Promise((r) => setTimeout(r, 60));

    expect(backend.stationGets).toBe(2);
    expect(backend.mapCalls).toBe(2);
    expect(useLocalTopo.getState().heatmapSync).toBe('idle');
  });
});

describe('useProcess — invalidación al reprocesar (O12-01)', () => {
  it('invalida también el mapa de calor, además de perfiles y resultados', async () => {
    installBackend('a'.repeat(64));
    const qc = newQueryClient();
    seed(qc);
    qc.setQueryData(['results'], []);
    const { result } = renderHook(() => useProcess(), { wrapper: wrapperFor(qc) });

    await act(async () => { await result.current.mutateAsync(PROCESS); });

    expect(invalidated(qc, ['horizontal-deviation-mesh', 'topo-1', 'design-1', request])).toBe(true);
    expect(invalidated(qc, ['profile', 's1', false, 'design-1', 'topo-1'])).toBe(true);
    expect(invalidated(qc, ['results'])).toBe(true);
  });
});
