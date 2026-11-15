import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_FILTER_STATE } from '../../domain/filters';
import {
  readFiltersFromStorage,
  readFiltersFromUrl,
  writeFiltersToStorage,
  writeFiltersToUrl,
} from '../persistenceAdapter';

const FILTER_LS_KEY = 'profileView.filters';

beforeEach(() => {
  window.localStorage.clear();
});

describe('URL filter persistence (B12 showInstabilities)', () => {
  it('omits the default hidden flag and writes it only when enabled', () => {
    expect(writeFiltersToUrl(DEFAULT_FILTER_STATE)).toBe('');
    expect(writeFiltersToUrl({ ...DEFAULT_FILTER_STATE, showInstabilities: true })).toBe('f.inst=true');
  });

  it('reads the flag from the URL as a strict boolean', () => {
    expect(readFiltersFromUrl('?f.inst=true').showInstabilities).toBe(true);
    expect(readFiltersFromUrl('?f.inst=1').showInstabilities).toBe(true);
    expect(readFiltersFromUrl('?f.inst=false').showInstabilities).toBe(false);
    expect(readFiltersFromUrl('?f.inst=0').showInstabilities).toBe(false);
    expect(readFiltersFromUrl('?f.inst=yes').showInstabilities).toBe(false);
    expect(readFiltersFromUrl('').showInstabilities).toBe(false);
  });

  it('roundtrips without disturbing the other flags', () => {
    const state = { ...DEFAULT_FILTER_STATE, showInstabilities: true, showAreas: true, blastTolerance: 7 };
    const decoded = readFiltersFromUrl(`?${writeFiltersToUrl(state)}`);

    expect(decoded.showInstabilities).toBe(true);
    expect(decoded.showAreas).toBe(true);
    expect(decoded.blastTolerance).toBe(7);
    expect(decoded.showSpillAreas).toBe(DEFAULT_FILTER_STATE.showSpillAreas);
    expect(decoded.showSemaphore).toBe(DEFAULT_FILTER_STATE.showSemaphore);
    expect(decoded.showProposalLayer).toBe(DEFAULT_FILTER_STATE.showProposalLayer);
  });
});

describe('localStorage filter migration (B12)', () => {
  it('defaults a legacy snapshot without showInstabilities to false', () => {
    const legacy: Record<string, unknown> = { ...DEFAULT_FILTER_STATE, showAreas: true };
    delete legacy.showInstabilities;
    window.localStorage.setItem(FILTER_LS_KEY, JSON.stringify(legacy));

    const restored = readFiltersFromStorage();

    expect(restored?.showInstabilities).toBe(false);
    expect(restored?.showAreas).toBe(true);
    expect(restored?.showSpillAreas).toBe(DEFAULT_FILTER_STATE.showSpillAreas);
    expect(restored?.blastTolerance).toBe(DEFAULT_FILTER_STATE.blastTolerance);
  });

  it('never coerces a non-boolean stored value to enabled', () => {
    for (const value of ['true', 1, null, {}, []]) {
      window.localStorage.setItem(
        FILTER_LS_KEY,
        JSON.stringify({ ...DEFAULT_FILTER_STATE, showInstabilities: value }),
      );
      expect(readFiltersFromStorage()?.showInstabilities).toBe(false);
    }
  });

  it('restores an explicitly enabled flag', () => {
    window.localStorage.setItem(
      FILTER_LS_KEY,
      JSON.stringify({ ...DEFAULT_FILTER_STATE, showInstabilities: true }),
    );

    expect(readFiltersFromStorage()?.showInstabilities).toBe(true);
  });

  it('roundtrips the complete state through localStorage', () => {
    writeFiltersToStorage({ ...DEFAULT_FILTER_STATE, showInstabilities: true, showSemaphore: true });

    const restored = readFiltersFromStorage();

    expect(restored).toEqual({ ...DEFAULT_FILTER_STATE, showInstabilities: true, showSemaphore: true });
  });

  it('returns null for missing, corrupt or non-object snapshots', () => {
    expect(readFiltersFromStorage()).toBeNull();

    window.localStorage.setItem(FILTER_LS_KEY, '{not-json');
    expect(readFiltersFromStorage()).toBeNull();

    window.localStorage.setItem(FILTER_LS_KEY, JSON.stringify([1, 2, 3]));
    expect(readFiltersFromStorage()).toBeNull();
  });
});
