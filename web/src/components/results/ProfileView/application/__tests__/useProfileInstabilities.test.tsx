import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import type {
  InstabilityCrossing,
  InstabilityStorageCurrent,
  InstabilityStorageUnavailable,
  InstabilitySummaryAvailable,
} from '../../../../../api/types';
import { useSession } from '../../../../../stores/session';
import { useProfileInstabilities } from '../useProfileInstabilities';

const crossingMock = vi.hoisted(() => ({
  current: { data: null as unknown, isFetching: false, isError: false },
}));

vi.mock('../../../../../api/instabilities', () => ({
  useInstabilityCrossing: () => crossingMock.current,
}));

function makeCrossing(overrides: Partial<InstabilityCrossing> = {}): InstabilityCrossing {
  return {
    section: 'S-01',
    instability_id: 'P-01',
    d_start: 10,
    d_end: 20,
    length_m: 10,
    z_min: 100,
    z_max: 120,
    ...overrides,
  };
}

const SUMMARY: InstabilitySummaryAvailable = {
  status: 'AVAILABLE',
  n_files: 1,
  n_instabilities: 2,
  plan_area_m2_total: 10,
  n_sections_crossed: 1,
  n_benches_affected: 1,
  n_benches_evaluated: 1,
  n_unsampled: 1,
  mean_bench_score_affected: 0.5,
  mean_bench_score_unaffected: 0.5,
};

function makeCurrent(crossings: InstabilityCrossing[] = [makeCrossing()]): InstabilityStorageCurrent {
  return {
    storage_state: 'CURRENT',
    reasons: [],
    files_revision: 'rev-files',
    analysis_revision: 'rev-analysis',
    fingerprint: 'fingerprint',
    summary: SUMMARY,
    bench_flags: [],
    crossings,
    row_bindings: [],
    unsampled_instability_ids: ['P-99'],
    warnings: [],
    versions: { importer: '1', crossing: '1', storage: '1' },
  };
}

function makeStale(): InstabilityStorageUnavailable {
  return {
    storage_state: 'STALE',
    reasons: ['inputs_changed'],
    files_revision: 'rev-files',
    analysis_revision: 'rev-analysis',
    fingerprint: null,
    summary: null,
    bench_flags: null,
    crossings: null,
    row_bindings: null,
    unsampled_instability_ids: [],
    warnings: [],
    versions: { importer: '1', crossing: '1', storage: '1' },
  };
}

beforeEach(() => {
  crossingMock.current = { data: makeCurrent(), isFetching: false, isError: false };
  useSession.getState().reset();
});

describe('useProfileInstabilities', () => {
  it('keeps only crossings whose section matches the selected name exactly', () => {
    crossingMock.current = {
      data: makeCurrent([
        makeCrossing(),
        makeCrossing({ instability_id: 'P-02', section: 'S-02' }),
        makeCrossing({ instability_id: 'P-03', section: 'S-01 ' }),
        makeCrossing({ instability_id: 'P-04', section: 's-01' }),
      ]),
      isFetching: false,
      isError: false,
    };

    const { result } = renderHook(() => useProfileInstabilities('S-01', true));

    expect(result.current.crossings.map((row) => row.instability_id)).toEqual(['P-01']);
    expect(result.current.available).toBe(true);
    expect(result.current.active).toBe(true);
  });

  it('reports availability with the toggle off but keeps the bands inactive', () => {
    const { result } = renderHook(() => useProfileInstabilities('S-01', false));

    expect(result.current.available).toBe(true);
    expect(result.current.active).toBe(false);
    expect(result.current.crossings).toHaveLength(1);
  });

  it('exposes the global unsampled ids instead of implying "No"', () => {
    const { result } = renderHook(() => useProfileInstabilities('S-01', true));

    expect(result.current.unsampledInstabilityIds).toEqual(['P-99']);
  });

  it('suppresses a cached CURRENT payload while it is being refetched', () => {
    crossingMock.current = { data: makeCurrent(), isFetching: true, isError: false };

    const { result } = renderHook(() => useProfileInstabilities('S-01', true));

    expect(result.current.available).toBe(false);
    expect(result.current.crossings).toEqual([]);
  });

  it('suppresses a CURRENT payload when the query is in error', () => {
    crossingMock.current = { data: makeCurrent(), isFetching: false, isError: true };

    const { result } = renderHook(() => useProfileInstabilities('S-01', true));

    expect(result.current.available).toBe(false);
    expect(result.current.crossings).toEqual([]);
  });

  it('never renders a STALE snapshot as current', () => {
    crossingMock.current = { data: makeStale(), isFetching: false, isError: false };

    const { result } = renderHook(() => useProfileInstabilities('S-01', true));

    expect(result.current.available).toBe(false);
    expect(result.current.active).toBe(false);
    expect(result.current.crossings).toEqual([]);
    expect(result.current.unsampledInstabilityIds).toEqual([]);
  });

  it('suppresses the bands in demo mode even if a payload is cached', () => {
    useSession.setState({ demoMode: true });

    const { result } = renderHook(() => useProfileInstabilities('S-01', true));

    expect(result.current.available).toBe(false);
    expect(result.current.crossings).toEqual([]);
  });

  it('returns nothing while no section is selected', () => {
    const { result } = renderHook(() => useProfileInstabilities(null, true));

    expect(result.current.available).toBe(false);
    expect(result.current.active).toBe(false);
    expect(result.current.crossings).toEqual([]);
  });

  it('drops crossings with non-finite server coordinates', () => {
    crossingMock.current = {
      data: makeCurrent([
        makeCrossing(),
        makeCrossing({ instability_id: 'P-02', d_end: Number.NaN }),
      ]),
      isFetching: false,
      isError: false,
    };

    const { result } = renderHook(() => useProfileInstabilities('S-01', true));

    expect(result.current.crossings.map((row) => row.instability_id)).toEqual(['P-01']);
  });

  it('exposes no bands before the payload arrives', () => {
    crossingMock.current = { data: undefined, isFetching: false, isError: false };

    const { result } = renderHook(() => useProfileInstabilities('S-01', true));

    expect(result.current.available).toBe(false);
    expect(result.current.crossings).toEqual([]);
  });
});
