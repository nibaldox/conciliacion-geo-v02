import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import client, { getSessionId, setSessionId } from './client';
import { useSession } from '../stores/session';
import {
  INSTABILITY_QUERY_KEYS,
  getInstabilityError,
  useApplyInstabilityFiles,
  useClearInstabilityFiles,
  useInstabilityCrossing,
  useInstabilityFiles,
  useInstabilityOverlay,
  usePreviewInstabilityFiles,
  useRecomputeInstabilities,
  useRemoveInstabilityFile,
  type InstabilityApplyFilesPayload,
  type InstabilityClearFilesPayload,
  type InstabilityPreviewPayload,
  type InstabilityRemoveFilePayload,
} from './instabilities';
import type {
  InstabilityFilesResponse,
  InstabilityOverlayResponse,
  InstabilityPreviewResponse,
  InstabilityStorageResponse,
  InstabilitySummary,
} from './types';

const SID_A = '11111111-1111-4111-8111-111111111111';
const SID_B = '22222222-2222-4222-8222-222222222222';
const REV_A = 'a'.repeat(64);
const REV_B = 'b'.repeat(64);
const GUARD = 'c'.repeat(64);
const FINGERPRINT = 'd'.repeat(64);
const FILE_ID = '33333333-3333-4333-8333-333333333333';

const filesResponse: InstabilityFilesResponse = {
  revision: REV_A,
  files: [{
    id: FILE_ID,
    source_file: 'F12.dxf',
    sha256: 'e'.repeat(64),
    size_bytes: 0,
    importer_version: 'instability-importer.v1',
    import_options: { units: 1, bench_level: null },
    phase: null,
    pattern_ids: [],
    declared_units: 1,
    declared_bench_level: null,
    bench_level_source: null,
    n_polygons: 2,
    plan_area_m2_total: 0,
    warnings: [],
    skipped: [],
    uploaded_at: null,
  }],
};

const overlayResponse: InstabilityOverlayResponse = { revision: REV_A, polygons: [] };

const summary: InstabilitySummary = {
  status: 'AVAILABLE',
  n_files: 0,
  n_instabilities: 0,
  plan_area_m2_total: 0,
  n_sections_crossed: 0,
  n_benches_affected: 0,
  n_benches_evaluated: 0,
  n_unsampled: 0,
  mean_bench_score_affected: null,
  mean_bench_score_unaffected: null,
};

const currentResponse: InstabilityStorageResponse = {
  storage_state: 'CURRENT',
  reasons: [],
  files_revision: REV_A,
  analysis_revision: GUARD,
  fingerprint: FINGERPRINT,
  summary,
  bench_flags: [{
    row_index: 0,
    row_key: 'k0',
    section: 'S1',
    bench_num: 1,
    row_type: 'MATCH',
    level: 'N1',
    affected: false,
    instability_ids: [],
    overlap_m: null,
    declared_level_matches: false,
  }],
  crossings: [{
    section: 'S1',
    instability_id: 'INST-1',
    d_start: 0,
    d_end: 0,
    length_m: 0,
    z_min: 0,
    z_max: 0,
  }],
  row_bindings: [{
    row_index: 0,
    row_key: 'k0',
    identity: { section: 'S1', type: 'MATCH', bench_num: 1, bench_num_topo: null, level: 'N1' },
    evaluation_state: 'EVALUATED',
  }],
  unsampled_instability_ids: [],
  warnings: [],
  versions: { importer: 'i1', crossing: 'c1', storage: 's1' },
};

const staleResponse: InstabilityStorageResponse = {
  storage_state: 'STALE',
  reasons: ['INPUTS_CHANGED'],
  files_revision: REV_B,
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

const previewResponse: InstabilityPreviewResponse = {
  files: [],
  issues: [],
  can_apply: false,
};

function wrapper(queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
})) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  };
}

function files(...names: string[]): File[] {
  return names.map((name) => new File(['dxf'], name));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

afterEach(() => {
  useSession.getState().reset();
  setSessionId(null);
  vi.restoreAllMocks();
});

describe('instability queries', () => {
  it('uses the documented keys and fetches files, overlay and crossing without recomputing', async () => {
    setSessionId(SID_A);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const get = vi.spyOn(client, 'get').mockImplementation((url: string) => {
      const data = url.endsWith('/overlay') ? overlayResponse : url.endsWith('/crossing') ? currentResponse : filesResponse;
      return Promise.resolve({ data }) as never;
    });
    const post = vi.spyOn(client, 'post');

    const { result } = renderHook(() => ({
      files: useInstabilityFiles(),
      overlay: useInstabilityOverlay(),
      crossing: useInstabilityCrossing(),
    }), { wrapper: wrapper(qc) });

    await waitFor(() => expect(result.current.crossing.data?.storage_state).toBe('CURRENT'));
    expect(get.mock.calls.map(([url]) => url)).toEqual([
      '/instabilities/files',
      '/instabilities/overlay',
      '/instabilities/crossing',
    ]);
    for (const [, config] of get.mock.calls) {
      expect(config).toMatchObject({ headers: { 'X-Session-ID': SID_A } });
      expect(config?.signal).toBeInstanceOf(AbortSignal);
    }
    expect(post).not.toHaveBeenCalled();
    expect(result.current.files.data).toEqual(filesResponse);
    expect(result.current.overlay.data).toEqual(overlayResponse);
    expect(qc.getQueryData([...INSTABILITY_QUERY_KEYS.files, SID_A])).toEqual(filesResponse);
    expect(qc.getQueryData([...INSTABILITY_QUERY_KEYS.crossing, SID_A])).toEqual(currentResponse);
  });

  it('returns null without network in demo mode and keeps sessions isolated by SID', async () => {
    useSession.setState({ demoMode: true });
    setSessionId(SID_A);
    const get = vi.spyOn(client, 'get');
    const demo = renderHook(() => ({ files: useInstabilityFiles(), overlay: useInstabilityOverlay(), crossing: useInstabilityCrossing() }), { wrapper: wrapper() });
    expect(demo.result.current.files.data).toBeNull();
    expect(demo.result.current.overlay.data).toBeNull();
    expect(demo.result.current.crossing.data).toBeNull();
    await Promise.resolve();
    expect(get).not.toHaveBeenCalled();

    useSession.setState({ demoMode: false });
    get.mockImplementation((url: string) => Promise.resolve({ data: url.endsWith('/overlay') ? overlayResponse : url.endsWith('/crossing') ? staleResponse : filesResponse }) as never);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = renderHook(() => useInstabilityFiles(), { wrapper: wrapper(qc) });
    await waitFor(() => expect(view.result.current.data).toEqual(filesResponse));
    setSessionId(SID_B);
    view.rerender();
    await waitFor(() => expect(qc.getQueryData([...INSTABILITY_QUERY_KEYS.files, SID_B])).toEqual(filesResponse));
    expect(qc.getQueryData([...INSTABILITY_QUERY_KEYS.files, SID_A])).toEqual(filesResponse);
  });

  it('does not retry a 503 from the crossing query', async () => {
    setSessionId(SID_A);
    const get = vi.spyOn(client, 'get').mockRejectedValue({ isAxiosError: true, response: { status: 503 } });
    const { result } = renderHook(() => useInstabilityCrossing(), { wrapper: wrapper() });
    await waitFor(() => expect(result.current.isError).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('enables the query when a server bootstrap sets the SID without a parent rerender', async () => {
    setSessionId(null);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const get = vi.spyOn(client, 'get').mockResolvedValue({ data: filesResponse });
    const { result } = renderHook(() => useInstabilityFiles(), { wrapper: wrapper(qc) });

    expect(result.current.data).toBeNull();
    await Promise.resolve();
    expect(get).not.toHaveBeenCalled();

    act(() => setSessionId(SID_A));

    await waitFor(() => expect(result.current.data).toEqual(filesResponse));
    expect(qc.getQueryData([...INSTABILITY_QUERY_KEYS.files, SID_A])).toEqual(filesResponse);
    expect(get).toHaveBeenCalledWith('/instabilities/files', expect.objectContaining({
      headers: { 'X-Session-ID': SID_A },
    }));
  });

  it('rejects a CURRENT payload whose response SID belongs to another session', async () => {
    setSessionId(SID_B);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const get = vi.spyOn(client, 'get').mockResolvedValue({
      data: currentResponse,
      headers: { 'x-session-id': SID_A },
    });
    const { result } = renderHook(() => useInstabilityCrossing(), { wrapper: wrapper(qc) });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect((result.current.error as Error).message).toBe('INSTABILITY_SESSION_MISMATCH');
    expect(qc.getQueryData([...INSTABILITY_QUERY_KEYS.crossing, SID_B])).toBeUndefined();
    expect(getSessionId()).toBe(SID_B);
    expect(get).toHaveBeenCalledWith('/instabilities/crossing', expect.objectContaining({
      headers: { 'X-Session-ID': SID_B },
    }));
  });

  it('accepts a payload whose response SID matches the request SID', async () => {
    setSessionId(SID_A);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.spyOn(client, 'get').mockResolvedValue({
      data: currentResponse,
      headers: { 'x-session-id': SID_A },
    });
    const { result } = renderHook(() => useInstabilityCrossing(), { wrapper: wrapper(qc) });

    await waitFor(() => expect(result.current.data).toEqual(currentResponse));
    expect(qc.getQueryData([...INSTABILITY_QUERY_KEYS.crossing, SID_A])).toEqual(currentResponse);
    expect(getSessionId()).toBe(SID_A);
  });

  it('binds each request to the SID in its key and keeps an old response out of the new session', async () => {
    setSessionId(SID_A);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const responseA = { ...filesResponse, revision: 'f'.repeat(64) };
    const responseB = { ...filesResponse, revision: 'b'.repeat(64) };
    const first = deferred<{ data: InstabilityFilesResponse }>();
    const second = deferred<{ data: InstabilityFilesResponse }>();
    const get = vi.spyOn(client, 'get')
      .mockImplementationOnce(() => first.promise as never)
      .mockImplementationOnce(() => second.promise as never);
    const { result } = renderHook(() => useInstabilityFiles(), { wrapper: wrapper(qc) });

    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    act(() => setSessionId(SID_B));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));

    expect((get.mock.calls[0][1] as { headers: Record<string, string> }).headers['X-Session-ID']).toBe(SID_A);
    expect((get.mock.calls[1][1] as { headers: Record<string, string> }).headers['X-Session-ID']).toBe(SID_B);

    second.resolve({ data: responseB });
    await waitFor(() => expect(result.current.data).toEqual(responseB));
    expect(qc.getQueryData([...INSTABILITY_QUERY_KEYS.files, SID_B])).toEqual(responseB);

    first.resolve({ data: responseA });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(result.current.data).toEqual(responseB);
    expect(qc.getQueryData([...INSTABILITY_QUERY_KEYS.files, SID_B])).toEqual(responseB);
  });
});

describe('instability uploads', () => {
  it('previews multipart files in order with the strict manifest and no invalidation', async () => {
    setSessionId(SID_A);
    const qc = new QueryClient();
    qc.setQueryData([...INSTABILITY_QUERY_KEYS.files, SID_A], filesResponse);
    const post = vi.spyOn(client, 'post').mockResolvedValue({ data: previewResponse });
    const { result } = renderHook(() => usePreviewInstabilityFiles(), { wrapper: wrapper(qc) });
    const payload: InstabilityPreviewPayload = {
      files: files('F12.dxf', 'F9.dxf'),
      manifest: [
        { units: null, bench_level: null },
        { units: 1, bench_level: 1234.5 },
      ],
    };

    await act(async () => {
      await result.current.mutateAsync(payload);
    });

    expect(post.mock.calls[0][0]).toBe('/instabilities/preview');
    const form = post.mock.calls[0][1] as FormData;
    expect((form.getAll('files') as File[]).map((item) => item.name)).toEqual(['F12.dxf', 'F9.dxf']);
    expect(JSON.parse(String(form.get('manifest')))).toEqual(payload.manifest);
    expect(Object.keys(JSON.parse(String(form.get('manifest')))[1])).toEqual(['units', 'bench_level']);
    expect(form.has('expected_revision')).toBe(false);
    expect(qc.getQueryState([...INSTABILITY_QUERY_KEYS.files, SID_A])?.isInvalidated).toBe(false);
  });

  it('applies with expected_revision and invalidates the three queries of the request SID only', async () => {
    setSessionId(SID_A);
    const qc = new QueryClient();
    for (const base of Object.values(INSTABILITY_QUERY_KEYS)) {
      qc.setQueryData([...base, SID_A], filesResponse);
      qc.setQueryData([...base, SID_B], filesResponse);
    }
    const put = vi.spyOn(client, 'put').mockResolvedValue({ data: { ...filesResponse, revision: REV_B } });
    const { result } = renderHook(() => useApplyInstabilityFiles(), { wrapper: wrapper(qc) });
    const payload: InstabilityApplyFilesPayload = {
      files: files('F12.dxf'),
      manifest: [{ units: 1, bench_level: null }],
      expectedRevision: REV_A,
    };

    await act(async () => {
      await result.current.mutateAsync(payload);
    });

    expect(put.mock.calls[0][0]).toBe('/instabilities/files');
    const form = put.mock.calls[0][1] as FormData;
    expect(form.get('expected_revision')).toBe(REV_A);
    expect((form.getAll('files') as File[]).map((item) => item.name)).toEqual(['F12.dxf']);
    for (const base of Object.values(INSTABILITY_QUERY_KEYS)) {
      expect(qc.getQueryState([...base, SID_A])?.isInvalidated).toBe(true);
      expect(qc.getQueryState([...base, SID_B])?.isInvalidated).toBe(false);
    }
  });

  it('invalidates the originating SID even when the session changes before the response', async () => {
    setSessionId(SID_A);
    const qc = new QueryClient();
    qc.setQueryData([...INSTABILITY_QUERY_KEYS.files, SID_A], filesResponse);
    qc.setQueryData([...INSTABILITY_QUERY_KEYS.files, SID_B], filesResponse);
    let resolvePut: (value: unknown) => void = () => undefined;
    const put = vi.spyOn(client, 'put').mockReturnValue(new Promise((resolve) => { resolvePut = resolve; }) as never);
    const { result } = renderHook(() => useApplyInstabilityFiles(), { wrapper: wrapper(qc) });

    act(() => {
      result.current.mutate({ files: files('F12.dxf'), manifest: [{ units: 1, bench_level: null }] });
    });
    await waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    expect((put.mock.calls[0][2] as { headers: Record<string, string> }).headers['X-Session-ID']).toBe(SID_A);
    setSessionId(SID_B);
    await act(async () => {
      resolvePut({ data: filesResponse });
      await Promise.resolve();
    });

    await waitFor(() => expect(qc.getQueryState([...INSTABILITY_QUERY_KEYS.files, SID_A])?.isInvalidated).toBe(true));
    expect(qc.getQueryState([...INSTABILITY_QUERY_KEYS.files, SID_B])?.isInvalidated).toBe(false);
  });

  it('removes one file with a raw If-Match header and clears the collection optionally', async () => {
    setSessionId(SID_A);
    const del = vi.spyOn(client, 'delete').mockResolvedValue({ data: filesResponse });
    const { result } = renderHook(() => ({ remove: useRemoveInstabilityFile(), clear: useClearInstabilityFiles() }), { wrapper: wrapper() });
    const removePayload: InstabilityRemoveFilePayload = { fileId: FILE_ID, expectedRevision: REV_A };
    const clearPayload: InstabilityClearFilesPayload = { expectedRevision: REV_A };

    await act(async () => {
      await result.current.remove.mutateAsync(removePayload);
      await result.current.clear.mutateAsync(clearPayload);
    });

    expect(del.mock.calls[0][0]).toBe(`/instabilities/files/${FILE_ID}`);
    expect((del.mock.calls[0][1] as { headers: Record<string, string> }).headers['If-Match']).toBe(REV_A);
    expect(del.mock.calls[1][0]).toBe('/instabilities/files');
    expect((del.mock.calls[1][1] as { headers?: Record<string, string> }).headers?.['If-Match']).toBe(REV_A);

    await act(async () => {
      await result.current.clear.mutateAsync(undefined);
    });
    expect((del.mock.calls[2][1] as { headers?: Record<string, string> }).headers?.['If-Match']).toBeUndefined();
  });

  it('publishes the recompute response into the crossing cache and refreshes the file revision', async () => {
    setSessionId(SID_A);
    const qc = new QueryClient();
    qc.setQueryData([...INSTABILITY_QUERY_KEYS.crossing, SID_A], staleResponse);
    qc.setQueryData([...INSTABILITY_QUERY_KEYS.files, SID_A], filesResponse);
    qc.setQueryData([...INSTABILITY_QUERY_KEYS.overlay, SID_A], overlayResponse);
    const post = vi.spyOn(client, 'post').mockResolvedValue({ data: currentResponse });
    const { result } = renderHook(() => useRecomputeInstabilities(), { wrapper: wrapper(qc) });

    await act(async () => {
      await result.current.mutateAsync();
    });

    expect(post).toHaveBeenCalledWith(
      '/instabilities/recompute',
      undefined,
      expect.objectContaining({ headers: { 'X-Session-ID': SID_A } }),
    );
    expect(qc.getQueryData([...INSTABILITY_QUERY_KEYS.crossing, SID_A])).toEqual(currentResponse);
    expect(qc.getQueryState([...INSTABILITY_QUERY_KEYS.files, SID_A])?.isInvalidated).toBe(true);
    expect(qc.getQueryState([...INSTABILITY_QUERY_KEYS.overlay, SID_A])?.isInvalidated).toBe(false);
  });

  it('rejects a recompute response from another session before publishing it as CURRENT', async () => {
    setSessionId(SID_B);
    const qc = new QueryClient();
    qc.setQueryData([...INSTABILITY_QUERY_KEYS.crossing, SID_B], staleResponse);
    const post = vi.spyOn(client, 'post').mockResolvedValue({
      data: currentResponse,
      headers: { 'x-session-id': SID_A },
    });
    const { result } = renderHook(() => useRecomputeInstabilities(), { wrapper: wrapper(qc) });

    await act(async () => {
      await expect(result.current.mutateAsync()).rejects.toThrow('INSTABILITY_SESSION_MISMATCH');
    });

    expect(post).toHaveBeenCalledWith(
      '/instabilities/recompute',
      undefined,
      expect.objectContaining({ headers: { 'X-Session-ID': SID_B } }),
    );
    expect(qc.getQueryData([...INSTABILITY_QUERY_KEYS.crossing, SID_B])).toEqual(staleResponse);
    expect(getSessionId()).toBe(SID_B);
  });

  it('rejects an apply response from another session without touching the other session cache', async () => {
    setSessionId(SID_B);
    const qc = new QueryClient();
    qc.setQueryData([...INSTABILITY_QUERY_KEYS.files, SID_A], filesResponse);
    qc.setQueryData([...INSTABILITY_QUERY_KEYS.files, SID_B], filesResponse);
    vi.spyOn(client, 'put').mockResolvedValue({
      data: { ...filesResponse, revision: REV_B },
      headers: { 'x-session-id': SID_A },
    });
    const { result } = renderHook(() => useApplyInstabilityFiles(), { wrapper: wrapper(qc) });

    await act(async () => {
      await expect(result.current.mutateAsync({
        files: files('F12.dxf'),
        manifest: [{ units: 1, bench_level: null }],
        expectedRevision: REV_A,
      })).rejects.toThrow('INSTABILITY_SESSION_MISMATCH');
    });

    expect(qc.getQueryData([...INSTABILITY_QUERY_KEYS.files, SID_A])).toEqual(filesResponse);
    expect(qc.getQueryState([...INSTABILITY_QUERY_KEYS.files, SID_A])?.isInvalidated).toBe(false);
    expect(getSessionId()).toBe(SID_B);
  });

  it('rejects every mutation in demo mode or without a canonical session before any network call', async () => {
    const post = vi.spyOn(client, 'post');
    const put = vi.spyOn(client, 'put');
    const del = vi.spyOn(client, 'delete');
    useSession.setState({ demoMode: true });
    setSessionId(SID_A);
    const { result } = renderHook(() => ({
      preview: usePreviewInstabilityFiles(),
      apply: useApplyInstabilityFiles(),
      remove: useRemoveInstabilityFile(),
      clear: useClearInstabilityFiles(),
      recompute: useRecomputeInstabilities(),
    }), { wrapper: wrapper() });

    await act(async () => {
      await expect(result.current.preview.mutateAsync({ files: files('a.dxf'), manifest: [{ units: 1, bench_level: null }] })).rejects.toThrow(/demo/i);
      await expect(result.current.apply.mutateAsync({ files: files('a.dxf'), manifest: [{ units: 1, bench_level: null }] })).rejects.toThrow(/demo/i);
      await expect(result.current.remove.mutateAsync({ fileId: FILE_ID })).rejects.toThrow(/demo/i);
      await expect(result.current.clear.mutateAsync()).rejects.toThrow(/demo/i);
      await expect(result.current.recompute.mutateAsync()).rejects.toThrow(/demo/i);
    });

    expect(post).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();

    useSession.setState({ demoMode: false });
    setSessionId('not-a-canonical-uuid');
    await act(async () => {
      await expect(result.current.apply.mutateAsync({ files: files('a.dxf'), manifest: [{ units: 1, bench_level: null }] })).rejects.toThrow(/sesi/i);
    });
    expect(put).not.toHaveBeenCalled();
  });
});

describe('getInstabilityError', () => {
  it('reads the typed envelope, issues and Retry-After without losing zero or false', () => {
    const error = {
      isAxiosError: true,
      message: 'Request failed',
      response: {
        status: 503,
        headers: { 'retry-after': '5' },
        data: {
          code: 'INSTABILITY_BUSY',
          message: 'El cálculo de inestabilidades está ocupado.',
          issues: [{ index: 0, source_file: null, code: 'BUSY', message: 'reintente' }],
        },
      },
    };
    expect(getInstabilityError(error)).toEqual({
      code: 'INSTABILITY_BUSY',
      message: 'El cálculo de inestabilidades está ocupado.',
      issues: [{ index: 0, source_file: null, code: 'BUSY', message: 'reintente' }],
      retryAfterSeconds: 5,
    });
  });

  it('falls back to the global 413 detail and never exposes unsafe payload fields', () => {
    const error = {
      isAxiosError: true,
      message: 'Request failed with status code 413',
      response: {
        status: 413,
        headers: {},
        data: { detail: 'Payload too large: 150.0 MB exceeds limit of 100 MB' },
      },
    };
    const parsed = getInstabilityError(error);
    expect(parsed.code).toBe('INSTABILITY_BATCH_TOO_LARGE');
    expect(parsed.message).toContain('Payload too large');
    expect(parsed.issues).toEqual([]);
    expect(parsed.retryAfterSeconds).toBeNull();
  });

  it('returns a stable error for non-Axios values', () => {
    expect(getInstabilityError(new Error('sin conexión'))).toEqual({
      code: 'UNKNOWN',
      message: 'sin conexión',
      issues: [],
      retryAfterSeconds: null,
    });
    expect(getInstabilityError('boom').message).toMatch(/inestabilidad/i);
  });
});
