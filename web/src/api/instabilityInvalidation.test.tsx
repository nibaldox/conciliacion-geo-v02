// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import client, { setSessionId } from './client';
import {
  INSTABILITY_QUERY_KEYS,
  invalidateInstabilityInputs,
  maskInstabilityCrossing,
  useApplyInstabilityFiles,
  useInstabilityCrossing,
} from './instabilities';
import {
  invalidateSectionDependents,
  useClickSection,
  useConfirmDxf,
  useDeleteMesh,
  useProcess,
  useUpdateReconciled,
  useUpdateSettings,
  useUploadMesh,
} from './hooks';
import { useSession } from '../stores/session';
import { SECTION_DEPENDENT_QUERY_KEYS } from '../stores/aiChat';
import type { InstabilityStorageResponse } from './types';

const SID_A = '11111111-1111-4111-8111-111111111111';
const SID_B = '22222222-2222-4222-8222-222222222222';
const REV_A = 'a'.repeat(64);
const GUARD = 'c'.repeat(64);
const FINGERPRINT = 'd'.repeat(64);

const currentResponse: InstabilityStorageResponse = {
  storage_state: 'CURRENT',
  reasons: [],
  files_revision: REV_A,
  analysis_revision: GUARD,
  fingerprint: FINGERPRINT,
  summary: {
    status: 'AVAILABLE',
    n_files: 1,
    n_instabilities: 1,
    plan_area_m2_total: 10,
    n_sections_crossed: 1,
    n_benches_affected: 1,
    n_benches_evaluated: 1,
    n_unsampled: 0,
    mean_bench_score_affected: 1,
    mean_bench_score_unaffected: 2,
  },
  bench_flags: [{
    row_index: 0,
    row_key: 'k0',
    section: 'S1',
    bench_num: 1,
    row_type: 'MATCH',
    level: 'N1',
    affected: true,
    instability_ids: ['INST-1'],
    overlap_m: 0.8,
    declared_level_matches: true,
  }],
  crossings: [{
    section: 'S1',
    instability_id: 'INST-1',
    d_start: 0,
    d_end: 1,
    length_m: 1,
    z_min: 0,
    z_max: 1,
  }],
  row_bindings: [{
    row_index: 0,
    row_key: 'k0',
    identity: { section: 'S1', type: 'MATCH', bench_num: 1, bench_num_topo: null, level: 'N1' },
    evaluation_state: 'EVALUATED',
  }],
  unsampled_instability_ids: [],
  warnings: ['vieja'],
  versions: { importer: 'i1', crossing: 'c1', storage: 's1' },
};

const serverStaleResponse: InstabilityStorageResponse = {
  storage_state: 'STALE',
  reasons: ['INPUTS_CHANGED'],
  files_revision: REV_A,
  analysis_revision: GUARD,
  fingerprint: null,
  summary: null,
  bench_flags: null,
  crossings: null,
  row_bindings: null,
  unsampled_instability_ids: [],
  warnings: [],
  versions: { importer: 'i1', crossing: 'c1', storage: 's1' },
};

const crossingKey = (sessionId: string) => [...INSTABILITY_QUERY_KEYS.crossing, sessionId];
const filesKey = (sessionId: string) => [...INSTABILITY_QUERY_KEYS.files, sessionId];

function makeClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
}

function wrapperFor(qc: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  };
}

function seedCrossing(qc: QueryClient) {
  qc.setQueryData(crossingKey(SID_A), currentResponse);
  qc.setQueryData(crossingKey(SID_B), currentResponse);
}

function expectLocallyStale(data: InstabilityStorageResponse | null | undefined) {
  expect(data).not.toBeNull();
  expect(data?.storage_state).toBe('STALE');
  expect(data?.reasons).toEqual(['LOCAL_INPUTS_CHANGED']);
  expect(data?.fingerprint).toBeNull();
  expect(data?.summary).toBeNull();
  expect(data?.bench_flags).toBeNull();
  expect(data?.crossings).toBeNull();
  expect(data?.row_bindings).toBeNull();
  expect(data?.unsampled_instability_ids).toEqual([]);
  expect(data?.warnings).toEqual([]);
  // Real provenance is preserved, never fabricated.
  expect(data?.analysis_revision).toBe(GUARD);
  expect(data?.files_revision).toBe(REV_A);
  expect(data?.versions).toEqual(currentResponse.versions);
}

function invalidatedPrefixes(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls
    .map(([filters]) => (filters as { queryKey?: unknown[] } | undefined)?.queryKey?.[0])
    .filter((key): key is string => typeof key === 'string');
}

function expectInstabilityInvalidated(spy: { mock: { calls: unknown[][] } }) {
  expect(invalidatedPrefixes(spy)).toEqual(expect.arrayContaining([
    'instability-files',
    'instability-overlay',
    'instability-crossing',
  ]));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  useSession.getState().reset();
  setSessionId(null);
  vi.restoreAllMocks();
});

describe('conservative crossing invalidation', () => {
  it('keeps the shared section-dependent constant wired to the three instability reads', () => {
    expect(SECTION_DEPENDENT_QUERY_KEYS).toEqual(expect.arrayContaining([
      ['instability-files'],
      ['instability-overlay'],
      ['instability-crossing'],
    ]));
  });

  it('masks every cached CURRENT crossing and refetches the server state without recomputing', async () => {
    setSessionId(SID_A);
    const qc = makeClient();
    seedCrossing(qc);
    const get = vi.spyOn(client, 'get').mockResolvedValue({ data: serverStaleResponse });
    const post = vi.spyOn(client, 'post');
    const view = renderHook(() => useInstabilityCrossing(), { wrapper: wrapperFor(qc) });

    act(() => {
      maskInstabilityCrossing(qc);
    });
    expectLocallyStale(qc.getQueryData<InstabilityStorageResponse>(crossingKey(SID_A)));
    expectLocallyStale(qc.getQueryData<InstabilityStorageResponse>(crossingKey(SID_B)));

    act(() => {
      invalidateInstabilityInputs(qc);
    });

    await waitFor(() => expect(view.result.current.data?.storage_state).toBe('STALE'));
    expect(view.result.current.data?.reasons).toEqual(['INPUTS_CHANGED']);
    expect(get).toHaveBeenCalledWith('/instabilities/crossing', expect.objectContaining({
      headers: { 'X-Session-ID': SID_A },
    }));
    expect(post).not.toHaveBeenCalled();
  });

  it('keeps non-CURRENT caches untouched and invalidation is prefix-only', () => {
    setSessionId(SID_A);
    const qc = makeClient();
    qc.setQueryData(crossingKey(SID_A), serverStaleResponse);
    const spy = vi.spyOn(qc, 'invalidateQueries');

    maskInstabilityCrossing(qc);
    invalidateInstabilityInputs(qc);

    expect(qc.getQueryData(crossingKey(SID_A))).toBe(serverStaleResponse);
    expect(spy).toHaveBeenCalledWith({ queryKey: [...INSTABILITY_QUERY_KEYS.files] });
    expect(spy).toHaveBeenCalledWith({ queryKey: [...INSTABILITY_QUERY_KEYS.overlay] });
    expect(spy).toHaveBeenCalledWith({ queryKey: [...INSTABILITY_QUERY_KEYS.crossing] });
  });

  it('section invalidation covers the three instability reads and masks on mutation start', async () => {
    setSessionId(SID_A);
    const qc = makeClient();
    seedCrossing(qc);
    const spy = vi.spyOn(qc, 'invalidateQueries');
    invalidateSectionDependents(qc);
    expectInstabilityInvalidated(spy);

    const pending = deferred<{ data: unknown }>();
    vi.spyOn(client, 'post').mockReturnValue(pending.promise as never);
    const { result } = renderHook(() => useClickSection(), { wrapper: wrapperFor(qc) });
    act(() => {
      result.current.mutate({
        origin: [0, 0],
        az_mode: 'manual',
        azimuth: 0,
        length: 100,
        sector: 'Norte',
      });
    });
    await waitFor(() => expect(client.post).toHaveBeenCalled());
    expectLocallyStale(qc.getQueryData<InstabilityStorageResponse>(crossingKey(SID_A)));

    pending.resolve({
      data: { section: { id: '1', name: 'S-01', origin: [0, 0], azimuth: 0, length: 100, sector: 'Norte' }, total: 1 },
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expectInstabilityInvalidated(spy);
  });
});

describe('source mutations that already invalidate analysis dependents', () => {
  it('process masks while pending and invalidates the instability reads', async () => {
    setSessionId(SID_A);
    const qc = makeClient();
    seedCrossing(qc);
    const pending = deferred<{ data: unknown }>();
    const post = vi.spyOn(client, 'post').mockReturnValue(pending.promise as never);
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useProcess(), { wrapper: wrapperFor(qc) });

    act(() => {
      result.current.mutate({ resolution: 1, face_threshold: 0.5, berm_threshold: 0.5 });
    });
    await waitFor(() => expect(post).toHaveBeenCalledWith('/process', expect.anything()));
    expectLocallyStale(qc.getQueryData<InstabilityStorageResponse>(crossingKey(SID_A)));

    pending.resolve({ data: { ok: true } });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expectInstabilityInvalidated(spy);
  });

  it('reconciled benches mask while pending and invalidate the instability reads', async () => {
    setSessionId(SID_A);
    const qc = makeClient();
    seedCrossing(qc);
    const pending = deferred<{ data: unknown }>();
    const put = vi.spyOn(client, 'put').mockReturnValue(pending.promise as never);
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useUpdateReconciled(), { wrapper: wrapperFor(qc) });

    act(() => {
      result.current.mutate({
        sectionId: 'S1',
        benches: [{
          bench_number: 1,
          crest_elevation: 100,
          crest_distance: 1,
          toe_elevation: 90,
          toe_distance: 2,
          bench_height: 10,
          face_angle: 60,
          berm_width: 3,
          is_ramp: false,
        }],
      });
    });
    await waitFor(() => expect(put).toHaveBeenCalledWith('/process/results/S1/reconciled', expect.anything()));
    expectLocallyStale(qc.getQueryData<InstabilityStorageResponse>(crossingKey(SID_A)));

    pending.resolve({ data: { ok: true } });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expectInstabilityInvalidated(spy);
  });

  it('mesh upload, dxf confirmation and deletion invalidate the instability reads', async () => {
    setSessionId(SID_A);
    const qc = makeClient();
    seedCrossing(qc);
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const post = vi.spyOn(client, 'post').mockResolvedValue({ data: { ok: true } });
    const del = vi.spyOn(client, 'delete').mockResolvedValue({ data: { ok: true } });
    const { result } = renderHook(() => ({
      upload: useUploadMesh(),
      confirm: useConfirmDxf(),
      remove: useDeleteMesh(),
    }), { wrapper: wrapperFor(qc) });

    await act(async () => {
      await result.current.upload.mutateAsync({ file: new File(['stl'], 'design.stl'), type: 'design' });
    });
    expectInstabilityInvalidated(spy);

    await act(async () => {
      await result.current.confirm.mutateAsync({ uploadId: 'u1', layers: ['L1'], units: 1 });
    });
    expectInstabilityInvalidated(spy);

    spy.mockClear();
    await act(async () => {
      await result.current.remove.mutateAsync('m1');
    });
    expect(post).toHaveBeenCalled();
    expect(del).toHaveBeenCalledWith('/meshes/m1');
    expectInstabilityInvalidated(spy);
  });

  it('settings changes invalidate the instability reads and still refresh settings', async () => {
    setSessionId(SID_A);
    const qc = makeClient();
    seedCrossing(qc);
    vi.spyOn(client, 'put').mockResolvedValue({ data: { ok: true } });
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useUpdateSettings(), { wrapper: wrapperFor(qc) });

    await act(async () => {
      await result.current.mutateAsync({ blast: { rock_density_tm3: 2.5, height_fallback_m: 10 } });
    });

    expect(spy).toHaveBeenCalledWith({ queryKey: ['settings'] });
    expectInstabilityInvalidated(spy);
  });

  it('a failed source mutation still refreshes the authoritative instability GET', async () => {
    setSessionId(SID_A);
    const qc = makeClient();
    seedCrossing(qc);
    vi.spyOn(client, 'post').mockRejectedValue(new Error('boom'));
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const { result } = renderHook(() => useProcess(), { wrapper: wrapperFor(qc) });

    await act(async () => {
      await expect(result.current.mutateAsync({ resolution: 1, face_threshold: 0.5, berm_threshold: 0.5 })).rejects.toThrow('boom');
    });

    expectInstabilityInvalidated(spy);
  });
});

describe('instability file mutations', () => {
  it('masks only the captured session while the file mutation is pending', async () => {
    setSessionId(SID_A);
    const qc = makeClient();
    seedCrossing(qc);
    qc.setQueryData(filesKey(SID_A), { revision: REV_A, files: [] });
    const pending = deferred<{ data: unknown }>();
    vi.spyOn(client, 'put').mockReturnValue(pending.promise as never);
    const { result } = renderHook(() => useApplyInstabilityFiles(), { wrapper: wrapperFor(qc) });

    act(() => {
      result.current.mutate({ files: [new File(['dxf'], 'F12.dxf')], manifest: [{ units: 1, bench_level: null }] });
    });
    await waitFor(() => expect(client.put).toHaveBeenCalled());
    expectLocallyStale(qc.getQueryData<InstabilityStorageResponse>(crossingKey(SID_A)));
    expect(qc.getQueryData(crossingKey(SID_B))).toBe(currentResponse);

    pending.resolve({ data: currentResponse });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    await waitFor(() => expect(qc.getQueryState(filesKey(SID_A))?.isInvalidated).toBe(true));
  });
});
