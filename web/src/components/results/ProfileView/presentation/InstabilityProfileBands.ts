/**
 * Instability profile bands (B12).
 *
 * Pure translation of server `InstabilityCrossing` rows into Plotly
 * shapes + traces. The server already sends the XY interval along the
 * section (`d_start`/`d_end`) plus the polygon's **global** Z range
 * (`z_min`/`z_max`); this module never rebuilds a 3D intersection and
 * never invents a physical cut — it only draws that rectangle under the
 * profile and reports whether the visible axis window crops it.
 *
 * No React, no I/O. Tests exercise these helpers directly.
 */

import type { InstabilityCrossing } from '../../../../api/types';

/** Magenta accent shared with the 3D/plan instability layers. */
export const INSTABILITY_BAND_COLOR = '#D81B60';
/** Underlay fill: magenta at 10% so profile lines stay readable. */
export const INSTABILITY_BAND_FILL = 'rgba(216, 27, 96, 0.1)';
/** Same tolerance as the Streamlit profile band (`_BOUND_TOLERANCE_M`). */
export const INSTABILITY_BAND_TOLERANCE_M = 1e-6;

export type InstabilityBandVisibility = 'inside' | 'clipped' | 'outside';

export interface InstabilityBandSummary {
  /** Crossings with finite coordinates (drawn counter after skipping). */
  readonly valid: number;
  /** Crossings that intersect the visible axis window. */
  readonly drawn: number;
  /** At least one drawn crossing extends past an axis bound. */
  readonly clipped: boolean;
  /** At least one crossing lies entirely outside the visible window. */
  readonly outside: boolean;
}

/** A crossing is drawable only when all four server coordinates are finite. */
export function isFiniteInstabilityCrossing(crossing: InstabilityCrossing): boolean {
  return Number.isFinite(crossing.d_start)
    && Number.isFinite(crossing.d_end)
    && Number.isFinite(crossing.z_min)
    && Number.isFinite(crossing.z_max);
}

/**
 * Mirrors `ui/tabs/profiles/figure.py::_band_visibility`:
 *  - `outside`: no overlap with the axis window on X or Z.
 *  - `clipped`: overlaps, but some edge falls outside a bound.
 *  - `inside`: fully contained.
 */
export function classifyInstabilityBandVisibility(
  crossing: InstabilityCrossing,
  xRange: readonly [number, number],
  yRange: readonly [number, number],
  tolerance = INSTABILITY_BAND_TOLERANCE_M,
): InstabilityBandVisibility {
  const [x0, x1] = xRange;
  const [z0, z1] = yRange;
  const overlapD = Math.min(crossing.d_end, x1) - Math.max(crossing.d_start, x0);
  const overlapZ = Math.min(crossing.z_max, z1) - Math.max(crossing.z_min, z0);
  if (overlapD <= 0 || overlapZ <= 0) return 'outside';
  const clipped = crossing.d_start < x0 - tolerance
    || crossing.d_end > x1 + tolerance
    || crossing.z_min < z0 - tolerance
    || crossing.z_max > z1 + tolerance;
  return clipped ? 'clipped' : 'inside';
}

/** Aggregate visibility for the notice block. Invalid rows are ignored. */
export function summarizeInstabilityBands(
  crossings: readonly InstabilityCrossing[],
  xRange: readonly [number, number],
  yRange: readonly [number, number],
  tolerance = INSTABILITY_BAND_TOLERANCE_M,
): InstabilityBandSummary {
  let valid = 0;
  let drawn = 0;
  let clipped = false;
  let outside = false;
  for (const crossing of crossings) {
    if (!isFiniteInstabilityCrossing(crossing)) continue;
    valid += 1;
    const visibility = classifyInstabilityBandVisibility(crossing, xRange, yRange, tolerance);
    if (visibility === 'outside') {
      outside = true;
      continue;
    }
    drawn += 1;
    if (visibility === 'clipped') clipped = true;
  }
  return { valid, drawn, clipped, outside };
}

/**
 * Plotly layout shapes for the band underlay.
 *
 *  - Normal band → `rect` with a 10% magenta fill and no extra stroke
 *    (the companion trace owns the dotted outline + legend).
 *  - Degenerate band (`d_start === d_end`, a vertical cut) → `line`
 *    with the real X position. Same for a flat Z range: a horizontal
 *    line. Never widen a zero-length band into a fake rectangle.
 */
export function buildInstabilityBandShapes(
  crossings: readonly InstabilityCrossing[],
): Partial<Plotly.Shape>[] {
  const shapes: Partial<Plotly.Shape>[] = [];
  for (const crossing of crossings) {
    if (!isFiniteInstabilityCrossing(crossing)) continue;
    const { d_start: x0, d_end: x1, z_min: y0, z_max: y1 } = crossing;
    if (x0 === x1 || y0 === y1) {
      shapes.push({
        type: 'line',
        x0,
        x1,
        y0,
        y1,
        layer: 'below',
        line: { color: INSTABILITY_BAND_COLOR, width: 1, dash: 'dot' },
      });
      continue;
    }
    shapes.push({
      type: 'rect',
      x0,
      x1,
      y0,
      y1,
      layer: 'below',
      fillcolor: INSTABILITY_BAND_FILL,
      line: { width: 0 },
    });
  }
  return shapes;
}

/**
 * Companion traces: one closed path per band, dotted magenta outline,
 * transparent fill (the underlay comes from the shape so the visible
 * opacity stays exactly 10%). The first trace carries the legend entry
 * with the localized band title; the rest share the legend group.
 */
export function buildInstabilityBandTraces(
  crossings: readonly InstabilityCrossing[],
  bandLabel = 'Inestabilidades',
): Partial<Plotly.ScatterData>[] {
  const traces: Partial<Plotly.ScatterData>[] = [];
  for (const crossing of crossings) {
    if (!isFiniteInstabilityCrossing(crossing)) continue;
    const { d_start: start, d_end: end, z_min: zMin, z_max: zMax } = crossing;
    const lengthLabel = Number.isFinite(crossing.length_m)
      ? `${crossing.length_m.toFixed(1)} m`
      : '—';
    traces.push({
      type: 'scatter',
      mode: 'lines',
      name: bandLabel,
      meta: { profileViewRole: 'instability-band' },
      x: [start, end, end, start, start],
      y: [zMin, zMin, zMax, zMax, zMin],
      fill: 'toself',
      fillcolor: 'rgba(0, 0, 0, 0)',
      hoveron: 'fills',
      line: { color: INSTABILITY_BAND_COLOR, width: 1, dash: 'dot' },
      hovertemplate: `<b>${crossing.instability_id}</b><br>${lengthLabel}<br>`
        + `${zMin.toFixed(1)} – ${zMax.toFixed(1)} m<extra>${bandLabel}</extra>`,
      legendgroup: 'instability',
      showlegend: traces.length === 0,
    });
  }
  return traces;
}
