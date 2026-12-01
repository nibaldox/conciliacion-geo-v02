// @vitest-environment jsdom
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import client from '../client';
import { useConfirmDxf, useDeleteMesh, useUploadMesh } from '../hooks';
import { useSession } from '../../stores/session';

// Replacing or deleting a mesh drops the server-side results, extraction cache,
// heatmaps and process status (O3). The client must refetch the same queries
// that a section change invalidates, plus the mesh list itself.
const MESH_DEPENDENT_KEYS = [
  'meshes',
  'sections',
  'results',
  'process-status',
  'profile',
  'design-achievement',
  'proposed-compliance',
  'blast-correlation',
  'blast-damage-model',
  'horizontal-deviation-mesh',
  'export-levels',
];

function wrapperFor(qc: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client: qc }, children);
  };
}

function invalidatedKeys(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map(([filters]) => (filters as { queryKey: string[] }).queryKey[0]);
}

function expectMeshDependentsInvalidated(spy: { mock: { calls: unknown[][] } }): void {
  const keys = invalidatedKeys(spy);
  for (const key of MESH_DEPENDENT_KEYS) {
    expect(keys, `missing invalidation of ${key}`).toContain(key);
  }
}

function setSessionWithDesignMesh(): void {
  useSession.setState({ demoMode: false, demoData: null, designMeshId: 'design-1' });
}

afterEach(() => {
  useSession.getState().reset();
  vi.restoreAllMocks();
});

describe('mesh mutations invalidate the analysis derived from the surfaces (O3)', () => {
  it('useUploadMesh invalidates the mesh-dependent queries after an upload', async () => {
    setSessionWithDesignMesh();
    vi.spyOn(client, 'post').mockResolvedValue({ data: { mesh_id: 'm-2', sha256: 'abc' } });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useUploadMesh(), { wrapper: wrapperFor(qc) });

    await act(async () => {
      await result.current.mutateAsync({ file: new File(['solid'], 'topo.stl'), type: 'topo' });
    });

    expectMeshDependentsInvalidated(spy);
  });

  it('useConfirmDxf invalidates the mesh-dependent queries after a DXF is confirmed', async () => {
    setSessionWithDesignMesh();
    vi.spyOn(client, 'post').mockResolvedValue({ data: { mesh_id: 'm-3', import_report: {} } });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useConfirmDxf(), { wrapper: wrapperFor(qc) });

    await act(async () => {
      await result.current.mutateAsync({ uploadId: 'up-1', layers: ['SURFACE'], units: 6 });
    });

    expectMeshDependentsInvalidated(spy);
  });

  it('useDeleteMesh invalidates the mesh-dependent queries after a delete', async () => {
    setSessionWithDesignMesh();
    vi.spyOn(client, 'delete').mockResolvedValue({ data: { deleted: true } });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useDeleteMesh(), { wrapper: wrapperFor(qc) });

    await act(async () => {
      await result.current.mutateAsync('m-1');
    });

    expectMeshDependentsInvalidated(spy);
  });
});
