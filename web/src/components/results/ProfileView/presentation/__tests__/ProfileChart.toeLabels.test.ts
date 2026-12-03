/**
 * Tests for the T23 toe-label presentation: bench toe annotations (`B1'`,
 * `B2'`, ...) sit off the profile curve, offset in screen pixels, with a
 * thin leader line that reaches the real toe point.
 *
 * Anchors (`x`, `y`) stay on the real toe (`toeDistance`, `toeElevation`).
 * Only the presentation changes: text, font, count and order are unchanged.
 *
 * `buildAnnotations` is a pure helper, so it is tested without React / Plotly.
 */

import { describe, it, expect } from 'vitest';
import { buildAnnotations } from '../ProfileChart';
import type { Bench, ProfileViewModel } from '../../domain/types';

// ─── Test fixtures ──────────────────────────────────────────

function makeBench(overrides: Partial<Bench> = {}): Bench {
  return {
    benchNumber: 1,
    crestElevation: 3150,
    crestDistance: 5,
    toeElevation: 3125,
    toeDistance: 12,
    height: 25,
    faceAngle: 65,
    bermWidth: 8,
    designHeight: 25,
    designAngle: 65,
    designBerm: 8,
    isRamp: false,
    status: 'CUMPLE',
    heightStatus: 'UNKNOWN',
    angleStatus: 'UNKNOWN',
    bermStatus: 'UNKNOWN',
    matched: true,
    deltaCrest: null,
    deltaToe: null,
    ...overrides,
  };
}

function makeViewModel(benches: readonly Bench[]): ProfileViewModel {
  return {
    section: {
      id: 'sec-1',
      name: 'S-001',
      sector: 'Norte',
      azimuth: 45,
      length: 200,
      origin: [0, 0],
    },
    lines: [],
    benches,
  };
}

// Two consecutive benches whose toes are close together: the case that
// produced overlapping labels on S-37.
const twoBenches = makeViewModel([
  makeBench({ benchNumber: 1, crestDistance: 5, crestElevation: 3150, toeDistance: 12, toeElevation: 3125 }),
  makeBench({ benchNumber: 2, crestDistance: 22, crestElevation: 3125, toeDistance: 30, toeElevation: 3100 }),
]);

// ─── Controls ───────────────────────────────────────────────

describe('buildAnnotations · toe labels off the curve', () => {
  it('returns no annotations when showAnnotations=false (control)', () => {
    expect(buildAnnotations(twoBenches, false)).toEqual([]);
  });

  it('keeps one annotation per bench, in bench order (control)', () => {
    const annotations = buildAnnotations(twoBenches, true);

    expect(annotations).toHaveLength(2);
    expect(annotations[0]?.text).toContain("B1'");
    expect(annotations[1]?.text).toContain("B2'");
  });

  // ─── Anchor and text preservation ─────────────────────────

  it('keeps each anchor on the real toe point', () => {
    const [first, second] = buildAnnotations(twoBenches, true);

    expect(first?.x).toBe(12);
    expect(first?.y).toBe(3125);
    expect(second?.x).toBe(30);
    expect(second?.y).toBe(3100);
  });

  it('keeps the B{n}\' label and the toe elevation in the two-line text', () => {
    const [first, second] = buildAnnotations(twoBenches, true);

    expect(first?.text).toBe("B1'<br><b>3125m</b>");
    expect(second?.text).toBe("B2'<br><b>3100m</b>");
  });

  // ─── Leader line and pixel offset ─────────────────────────

  it('draws a leader line from the label to the toe (showarrow true, width > 0)', () => {
    for (const annotation of buildAnnotations(twoBenches, true)) {
      expect(annotation.showarrow).toBe(true);
      expect(annotation.arrowwidth).toBeGreaterThan(0);
      expect(annotation.arrowcolor).toBe('#888');
    }
  });

  it('offsets each label in screen pixels, left and above the toe', () => {
    for (const annotation of buildAnnotations(twoBenches, true)) {
      expect(annotation.axref).toBe('pixel');
      expect(annotation.ayref).toBe('pixel');
      expect(annotation.ax).toBeLessThan(0);
      expect(annotation.ay).toBeLessThan(0);
    }
  });

  it('anchors the label text by its right edge', () => {
    for (const annotation of buildAnnotations(twoBenches, true)) {
      expect(annotation.xanchor).toBe('right');
    }
  });

  it('keeps the font unchanged', () => {
    for (const annotation of buildAnnotations(twoBenches, true)) {
      expect(annotation.font).toEqual({ size: 10, color: '#888' });
    }
  });
});
