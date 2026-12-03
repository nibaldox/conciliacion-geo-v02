// @vitest-environment jsdom
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import client from '../client';
import { invalidateSectionDependents, useConfirmDxf, useDeleteMesh, useUploadMesh } from '../hooks';
import { DEMO_MESH_IDS, useSession, type DemoData } from '../../stores/session';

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

function setSessionInDemoMode(): void {
  useSession.setState({
    demoMode: true,
    demoData: { sections: [] } as unknown as DemoData,
    designMeshId: DEMO_MESH_IDS.design,
    topoMeshId: DEMO_MESH_IDS.topo,
  });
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

  it('F68A-06: uploading a topo mesh invalidates recent-sessions; a design mesh does not', async () => {
    setSessionWithDesignMesh();
    vi.spyOn(client, 'post').mockResolvedValue({ data: { mesh_id: 'm-2', sha256: 'abc' } });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useUploadMesh(), { wrapper: wrapperFor(qc) });

    await act(async () => {
      await result.current.mutateAsync({ file: new File(['solid'], 'design.stl'), type: 'design' });
    });
    expect(invalidatedKeys(spy)).not.toContain('recent-sessions');

    await act(async () => {
      await result.current.mutateAsync({ file: new File(['solid'], 'topo.stl'), type: 'topo' });
    });
    expect(invalidatedKeys(spy)).toContain('recent-sessions');
  });

  it('F68A-06: confirming a DXF invalidates recent-sessions', async () => {
    setSessionWithDesignMesh();
    vi.spyOn(client, 'post').mockResolvedValue({ data: { mesh_id: 'm-3', import_report: {} } });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useConfirmDxf(), { wrapper: wrapperFor(qc) });

    await act(async () => {
      await result.current.mutateAsync({ uploadId: 'up-1', layers: ['SURFACE'], units: 6 });
    });

    expect(invalidatedKeys(spy)).toContain('recent-sessions');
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

// W7C-01: the hook's onSuccess runs before the caller updates designMeshId/topoMeshId,
// so the store still holds demo ids when the real mesh mutation settles.
describe('real mesh mutations from demo mode invalidate process-status (W7C-01)', () => {
  it('demo initial state → upload real mesh → process-status is invalidated', async () => {
    setSessionInDemoMode();
    vi.spyOn(client, 'post').mockResolvedValue({ data: { mesh_id: 'm-2', sha256: 'abc' } });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useUploadMesh(), { wrapper: wrapperFor(qc) });

    await act(async () => {
      await result.current.mutateAsync({ file: new File(['solid'], 'topo.stl'), type: 'topo' });
    });

    expect(invalidatedKeys(spy)).toContain('process-status');
    expectMeshDependentsInvalidated(spy);
  });

  it('demo initial state → confirm DXF → process-status is invalidated', async () => {
    setSessionInDemoMode();
    vi.spyOn(client, 'post').mockResolvedValue({ data: { mesh_id: 'm-3', import_report: {} } });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useConfirmDxf(), { wrapper: wrapperFor(qc) });

    await act(async () => {
      await result.current.mutateAsync({ uploadId: 'up-1', layers: ['SURFACE'], units: 6 });
    });

    expect(invalidatedKeys(spy)).toContain('process-status');
    expectMeshDependentsInvalidated(spy);
  });

  it('demo initial state → delete real mesh → process-status is invalidated', async () => {
    setSessionInDemoMode();
    vi.spyOn(client, 'delete').mockResolvedValue({ data: { deleted: true } });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useDeleteMesh(), { wrapper: wrapperFor(qc) });

    await act(async () => {
      await result.current.mutateAsync('m-1');
    });

    expect(invalidatedKeys(spy)).toContain('process-status');
    expectMeshDependentsInvalidated(spy);
  });

  it('pure demo state keeps omitting process-status for the default helper call', () => {
    setSessionInDemoMode();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const spy = vi.spyOn(qc, 'invalidateQueries');

    invalidateSectionDependents(qc);

    expect(invalidatedKeys(spy)).toContain('sections');
    expect(invalidatedKeys(spy)).not.toContain('process-status');
  });

  it('force: true invalidates process-status even while the store still holds demo ids', () => {
    setSessionInDemoMode();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const spy = vi.spyOn(qc, 'invalidateQueries');

    invalidateSectionDependents(qc, { force: true });

    expect(invalidatedKeys(spy)).toContain('process-status');
  });
});
