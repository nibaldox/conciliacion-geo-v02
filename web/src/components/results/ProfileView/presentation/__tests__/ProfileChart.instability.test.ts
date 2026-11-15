import { describe, expect, it } from 'vitest';
import type { InstabilityCrossing } from '../../../../../api/types';
import { DEFAULT_FILTER_STATE } from '../../domain/filters';
import type { ProfileViewModel } from '../../domain/types';
import type { UseCrossLinkStateApi } from '../../application';
import { DEFAULT_PROFILE_CHART_TRACE_LABELS, buildTraces, computeAxisRanges } from '../ProfileChart';

const crossLink: UseCrossLinkStateApi = {
  hovered: null,
  selected: null,
  setHovered: () => {},
  setSelected: () => {},
  clear: () => {},
};

const viewModel: ProfileViewModel = {
  section: { id: 'sec-1', name: 'S-01', sector: 'Norte', azimuth: 0, length: 100, origin: [0, 0] },
  lines: [{ kind: 'topo', points: [{ distance: 0, elevation: 100 }, { distance: 10, elevation: 80 }] }],
  benches: [],
};

function makeCrossing(overrides: Partial<InstabilityCrossing> = {}): InstabilityCrossing {
  return {
    section: 'S-01',
    instability_id: 'P-01',
    d_start: 2,
    d_end: 5,
    length_m: 3,
    z_min: 85,
    z_max: 95,
    ...overrides,
  };
}

describe('ProfileChart instability bands (B12)', () => {
  it('draws no band traces when the visibility flag is off, even if crossings are supplied', () => {
    const traces = buildTraces(
      viewModel,
      { ...DEFAULT_FILTER_STATE, showInstabilities: false },
      crossLink,
      false,
      undefined,
      undefined,
      undefined,
      DEFAULT_PROFILE_CHART_TRACE_LABELS,
      null,
      [makeCrossing()],
    );

    expect(traces.some((trace) => (trace.meta as { profileViewRole?: string } | undefined)?.profileViewRole === 'instability-band')).toBe(false);
  });

  it('renders the server band as the first (underlay) trace with the translated title', () => {
    const traces = buildTraces(
      viewModel,
      { ...DEFAULT_FILTER_STATE, showInstabilities: true },
      crossLink,
      false,
      undefined,
      undefined,
      undefined,
      { ...DEFAULT_PROFILE_CHART_TRACE_LABELS, instabilityBands: 'DXF instabilities' },
      null,
      [makeCrossing()],
    );

    const band = traces[0] as {
      name?: string;
      meta?: { profileViewRole?: string };
      x?: number[];
      y?: number[];
      hovertemplate?: string;
    };
    expect(band.meta?.profileViewRole).toBe('instability-band');
    expect(band.name).toBe('DXF instabilities');
    expect(band.x).toEqual([2, 5, 5, 2, 2]);
    expect(band.y).toEqual([85, 85, 95, 95, 85]);
    expect(band.hovertemplate).toContain('P-01');
  });

  it('keeps the profile axis range tight instead of expanding it to fit a global Z band', () => {
    const { yRange } = computeAxisRanges(viewModel, 480);

    // The band reaches z=300 but the profile only spans 80–100 m.
    expect(yRange[1]).toBeLessThan(300);
    expect(yRange[1]).toBeGreaterThan(100);
  });

  it('skips non-finite crossings without touching the rest of the traces', () => {
    const traces = buildTraces(
      viewModel,
      { ...DEFAULT_FILTER_STATE, showInstabilities: true },
      crossLink,
      false,
      undefined,
      undefined,
      undefined,
      DEFAULT_PROFILE_CHART_TRACE_LABELS,
      null,
      [makeCrossing({ d_start: Number.NaN }), makeCrossing({ instability_id: 'P-02' })],
    );

    const bands = traces.filter((trace) => (trace.meta as { profileViewRole?: string } | undefined)?.profileViewRole === 'instability-band');
    expect(bands).toHaveLength(1);
    expect(traces.some((trace) => (trace as { name?: string }).name === 'Topografía')).toBe(true);
  });
});
