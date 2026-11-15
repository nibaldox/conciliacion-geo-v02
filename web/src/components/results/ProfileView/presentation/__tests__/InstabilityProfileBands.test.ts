import { describe, expect, it } from 'vitest';
import type { InstabilityCrossing } from '../../../../../api/types';
import {
  INSTABILITY_BAND_COLOR,
  INSTABILITY_BAND_FILL,
  buildInstabilityBandShapes,
  buildInstabilityBandTraces,
  classifyInstabilityBandVisibility,
  isFiniteInstabilityCrossing,
  summarizeInstabilityBands,
} from '../InstabilityProfileBands';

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

describe('buildInstabilityBandShapes', () => {
  it('draws a rect with the server XY interval and global Z range at 10% magenta', () => {
    const shapes = buildInstabilityBandShapes([makeCrossing()]);

    expect(shapes).toHaveLength(1);
    expect(shapes[0]).toMatchObject({
      type: 'rect',
      x0: 10,
      x1: 20,
      y0: 100,
      y1: 120,
      layer: 'below',
      fillcolor: INSTABILITY_BAND_FILL,
    });
    expect(INSTABILITY_BAND_FILL).toBe('rgba(216, 27, 96, 0.1)');
  });

  it('draws a vertical line (no fake width) when d_start === d_end', () => {
    const shapes = buildInstabilityBandShapes([makeCrossing({ d_start: 12.5, d_end: 12.5 })]);

    expect(shapes).toHaveLength(1);
    expect(shapes[0]).toMatchObject({
      type: 'line',
      x0: 12.5,
      x1: 12.5,
      y0: 100,
      y1: 120,
      line: { color: INSTABILITY_BAND_COLOR, width: 1, dash: 'dot' },
    });
    expect(shapes[0]?.type).not.toBe('rect');
  });

  it('draws a horizontal line when z_min === z_max', () => {
    const shapes = buildInstabilityBandShapes([makeCrossing({ z_min: 110, z_max: 110 })]);

    expect(shapes[0]).toMatchObject({ type: 'line', x0: 10, x1: 20, y0: 110, y1: 110 });
  });

  it('skips crossings with non-finite coordinates', () => {
    const shapes = buildInstabilityBandShapes([
      makeCrossing({ d_end: Number.NaN }),
      makeCrossing({ z_max: Number.POSITIVE_INFINITY }),
      makeCrossing(),
    ]);

    expect(shapes).toHaveLength(1);
  });
});

describe('buildInstabilityBandTraces', () => {
  it('closes the band path and shows the legend title exactly once', () => {
    const traces = buildInstabilityBandTraces(
      [makeCrossing(), makeCrossing({ instability_id: 'P-02', d_start: 30, d_end: 40 })],
      'Inestabilidades',
    );

    expect(traces).toHaveLength(2);
    expect(traces[0]).toMatchObject({
      type: 'scatter',
      mode: 'lines',
      name: 'Inestabilidades',
      meta: { profileViewRole: 'instability-band' },
      x: [10, 20, 20, 10, 10],
      y: [100, 100, 120, 120, 100],
      fill: 'toself',
      line: { color: INSTABILITY_BAND_COLOR, width: 1, dash: 'dot' },
      legendgroup: 'instability',
      showlegend: true,
    });
    expect(traces[1]?.showlegend).toBe(false);
    expect(traces[1]?.name).toBe('Inestabilidades');
  });

  it('describes the id, projected length and global Z range in the hover', () => {
    const [trace] = buildInstabilityBandTraces([makeCrossing({ length_m: 7.25 })]);

    expect(trace?.hovertemplate).toContain('P-01');
    expect(trace?.hovertemplate).toContain('7.3 m');
    expect(trace?.hovertemplate).toContain('100.0 – 120.0 m');
    expect(trace?.hovertemplate).toContain('<extra>Inestabilidades</extra>');
  });

  it('emits no traces for empty or non-finite input', () => {
    expect(buildInstabilityBandTraces([])).toEqual([]);
    expect(buildInstabilityBandTraces([makeCrossing({ d_start: Number.NaN })])).toEqual([]);
  });
});

describe('isFiniteInstabilityCrossing', () => {
  it('accepts server coordinates that are all finite', () => {
    expect(isFiniteInstabilityCrossing(makeCrossing())).toBe(true);
  });

  it('rejects NaN / Infinity in any coordinate', () => {
    expect(isFiniteInstabilityCrossing(makeCrossing({ d_start: Number.NaN }))).toBe(false);
    expect(isFiniteInstabilityCrossing(makeCrossing({ d_end: Number.NaN }))).toBe(false);
    expect(isFiniteInstabilityCrossing(makeCrossing({ z_min: Number.NaN }))).toBe(false);
    expect(isFiniteInstabilityCrossing(makeCrossing({ z_max: Number.POSITIVE_INFINITY }))).toBe(false);
  });
});

describe('classifyInstabilityBandVisibility (parity with Streamlit)', () => {
  const xRange: readonly [number, number] = [0, 100];
  const yRange: readonly [number, number] = [80, 130];

  it('returns inside when the band is fully contained', () => {
    expect(classifyInstabilityBandVisibility(makeCrossing(), xRange, yRange)).toBe('inside');
  });

  it('returns outside when there is no X or Z overlap', () => {
    expect(classifyInstabilityBandVisibility(makeCrossing({ d_start: 200, d_end: 220 }), xRange, yRange)).toBe('outside');
    expect(classifyInstabilityBandVisibility(makeCrossing({ z_min: 200, z_max: 220 }), xRange, yRange)).toBe('outside');
    expect(classifyInstabilityBandVisibility(
      makeCrossing({ d_start: 100, d_end: 110 }), xRange, yRange,
    )).toBe('outside');
  });

  it('returns clipped when a drawn band extends past any axis bound', () => {
    expect(classifyInstabilityBandVisibility(makeCrossing({ z_max: 300 }), xRange, yRange)).toBe('clipped');
    expect(classifyInstabilityBandVisibility(makeCrossing({ z_min: 40 }), xRange, yRange)).toBe('clipped');
    expect(classifyInstabilityBandVisibility(makeCrossing({ d_start: -5 }), xRange, yRange)).toBe('clipped');
    expect(classifyInstabilityBandVisibility(makeCrossing({ d_end: 120 }), xRange, yRange)).toBe('clipped');
  });

  it('tolerates sub-micrometre rounding at the bounds', () => {
    expect(classifyInstabilityBandVisibility(
      makeCrossing({ d_start: 0 - 1e-9, d_end: 100 + 1e-9 }), xRange, yRange,
    )).toBe('inside');
  });
});

describe('summarizeInstabilityBands', () => {
  it('counts valid/drawn bands and flags clipping without expanding ranges', () => {
    const summary = summarizeInstabilityBands(
      [
        makeCrossing(),
        makeCrossing({ instability_id: 'P-02', z_max: 300 }),
        makeCrossing({ instability_id: 'P-03', d_start: 400, d_end: 410 }),
        makeCrossing({ instability_id: 'P-04', d_end: Number.NaN }),
      ],
      [0, 100],
      [80, 130],
    );

    expect(summary).toEqual({ valid: 3, drawn: 2, clipped: true, outside: true });
  });

  it('reports no drawn bands when everything is outside', () => {
    const summary = summarizeInstabilityBands(
      [makeCrossing({ d_start: 400, d_end: 410 })],
      [0, 100],
      [80, 130],
    );

    expect(summary.drawn).toBe(0);
    expect(summary.clipped).toBe(false);
    expect(summary.outside).toBe(true);
  });
});
