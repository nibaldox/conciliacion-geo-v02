import { describe, expect, it } from 'vitest';
import { buildMiniHistogramSpec } from './DeviationHistogramsGrid';

describe('buildMiniHistogramSpec band label placement', () => {
  it('places the delta band label above the bar area (paper y > 1, bottom anchor)', () => {
    const spec = buildMiniHistogramSpec({
      values: [-0.3, 0, 0.2, 0.4],
      title: 'Δ Cresta (m)',
      xLabel: 'Δ Cresta (m)',
      frequencyLabel: 'Frecuencia',
      band: { neg: 0.5, pos: 0.5 },
      bandLabel: 'CUMPLE',
      isDark: false,
    });

    const annotation = spec.layout.annotations?.[0];
    expect(annotation?.y).toBeGreaterThan(1);
    expect(annotation).toMatchObject({
      text: 'CUMPLE',
      yanchor: 'bottom',
      showarrow: false,
    });
    expect(spec.layout.margin?.t).toBe(28);
  });

  it('places the berm band label above the bar area (paper y > 1, bottom anchor)', () => {
    const spec = buildMiniHistogramSpec({
      values: [6, 8, 9, 12],
      title: 'Ancho de berma real (m)',
      xLabel: 'Ancho de berma real (m)',
      frequencyLabel: 'Frecuencia',
      band: { min: 7 },
      bandLabel: 'Mín. 7 m',
      isDark: false,
    });

    const annotation = spec.layout.annotations?.[0];
    expect(annotation?.y).toBeGreaterThan(1);
    expect(annotation).toMatchObject({
      text: 'Mín. 7 m',
      yanchor: 'bottom',
      showarrow: false,
    });
    expect(spec.layout.margin?.t).toBe(28);
  });
});
