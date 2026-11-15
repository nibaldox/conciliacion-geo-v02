import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { InstabilityPlanPart, InstabilityPolygonOverlay } from '../../../api/types';
import {
  INSTABILITY_PLAN_COLOR,
  INSTABILITY_PLAN_OPACITY,
  InstabilityPlanOverlay,
  buildInstabilityPlanPartPath,
  formatPlanCoordinate,
  instabilityPlanPolygonTitle,
} from '../InstabilityPlanOverlay';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

/** Geographic offsets used by real DXF imports (≈7e6 m from the CRS origin). */
const CENTER_X = 7_000_000;
const CENTER_Y = 6_000_000;

function square(x: number, y: number, size: number): [number, number][] {
  return [[x, y], [x + size, y], [x + size, y + size], [x, y + size], [x, y]];
}

function polygon(overrides: Partial<InstabilityPolygonOverlay> = {}): InstabilityPolygonOverlay {
  return {
    file_id: '11111111-1111-4111-8111-111111111111',
    instability_id: 'I-001',
    source_file: 'F12.dxf',
    layer: 'INESTABILIDADES',
    index: 1,
    phase: null,
    pattern_ids: [],
    declared_bench_level: null,
    z_min: 0,
    z_max: 1,
    plan_area_m2: 100,
    vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]],
    plan_parts: [{ exterior: square(0, 0, 10), holes: [] }],
    mesh: null,
    ...overrides,
  };
}

const identity = (x: number, y: number): [number, number] => [x, y];

describe('B11 · plan path builder', () => {
  it('keeps double precision at 7e6 coordinates before projecting to SVG', () => {
    const part: InstabilityPlanPart = {
      exterior: [
        [CENTER_X + 0.01, CENTER_Y + 0.02],
        [CENTER_X + 10.01, CENTER_Y + 0.02],
        [CENTER_X + 10.01, CENTER_Y + 10.02],
        [CENTER_X + 0.01, CENTER_Y + 10.02],
        [CENTER_X + 0.01, CENTER_Y + 0.02],
      ],
      holes: [],
    };
    const transform = vi.fn((x: number, y: number): [number, number] => [x - CENTER_X, y - CENTER_Y]);
    expect(buildInstabilityPlanPartPath(part, transform)).toBe(
      'M 0.01,0.02 L 10.01,0.02 L 10.01,10.02 L 0.01,10.02 L 0.01,0.02 Z',
    );
    // The helper receives the raw geographic doubles, never a Float32-rounded copy:
    // Math.fround(7_000_000.01) === 7_000_000, which would collapse 0.01 m to zero.
    expect(transform.mock.calls[0]).toEqual([CENTER_X + 0.01, CENTER_Y + 0.02]);
    expect(formatPlanCoordinate(Math.fround(CENTER_X + 0.01) - CENTER_X)).toBe('0');
  });

  it('emits the exterior and every hole as separate closed subpaths (evenodd)', () => {
    const part: InstabilityPlanPart = {
      exterior: square(0, 0, 10),
      holes: [square(2, 2, 4), square(6, 6, 2)],
    };
    const path = buildInstabilityPlanPartPath(part, identity);
    expect(path.match(/M /g)).toHaveLength(3);
    expect(path.match(/Z/g)).toHaveLength(3);
    expect(path).toContain('M 2,2');
    expect(path).toContain('M 6,6');
  });

  it('preserves every original vertex of a closed ring (no simplification)', () => {
    const closed = square(0, 0, 10);
    const path = buildInstabilityPlanPartPath({ exterior: closed, holes: [] }, identity);
    expect(path.split(' L ')).toHaveLength(closed.length);
  });

  it('drops only a ring with non-finite coordinates instead of moving its edges', () => {
    const part: InstabilityPlanPart = {
      exterior: [[0, 0], [10, 0], [Number.NaN, 10]],
      holes: [square(2, 2, 4)],
    };
    // No exterior means no part: a lone hole must never become a filled shape.
    expect(buildInstabilityPlanPartPath(part, identity)).toBe('');

    const validExterior: InstabilityPlanPart = {
      exterior: square(0, 0, 10),
      holes: [[[2, 2], [Number.POSITIVE_INFINITY, 2], [2, 4]]],
    };
    const path = buildInstabilityPlanPartPath(validExterior, identity);
    expect(path.match(/M /g)).toHaveLength(1);
    expect(path).not.toContain('Infinity');
  });
});

describe('B11 · InstabilityPlanOverlay', () => {
  it('renders one magenta evenodd path per MultiPolygon part with holes unfilled', () => {
    const parts: InstabilityPlanPart[] = [
      { exterior: square(0, 0, 10), holes: [square(2, 2, 4)] },
      { exterior: square(20, 0, 5), holes: [] },
    ];
    const { container } = render(
      <svg><InstabilityPlanOverlay polygons={[polygon({ plan_parts: parts })]} transform={identity} /></svg>,
    );
    const overlay = container.querySelector('[data-instability-plan-overlay]')!;
    expect(overlay).not.toBeNull();
    expect(overlay.querySelectorAll('[data-instability-id="I-001"]')).toHaveLength(1);
    const paths = overlay.querySelectorAll('[data-instability-plan-part]');
    expect(paths).toHaveLength(2);
    expect(paths[0]!.getAttribute('data-part-index')).toBe('0');
    expect(paths[0]!.getAttribute('data-hole-count')).toBe('1');
    expect(paths[1]!.getAttribute('data-part-index')).toBe('1');
    expect(paths[1]!.getAttribute('data-hole-count')).toBe('0');

    const holePath = paths[0]!;
    expect(holePath.getAttribute('fill')).toBe(INSTABILITY_PLAN_COLOR);
    expect(holePath.getAttribute('fill-opacity')).toBe(String(INSTABILITY_PLAN_OPACITY));
    expect(holePath.getAttribute('fill-rule')).toBe('evenodd');
    expect(holePath.getAttribute('stroke')).toBe(INSTABILITY_PLAN_COLOR);
    expect(holePath.getAttribute('vector-effect')).toBe('non-scaling-stroke');
    // A filled path would hide the interior ring: the evenodd rule + two
    // subpaths is what keeps the hole visually empty.
    expect(holePath.getAttribute('d')!.match(/M /g)).toHaveLength(2);
  });

  it('exposes source file, id, layer and optional bank level in the hover title', () => {
    const { container, rerender } = render(
      <svg><InstabilityPlanOverlay polygons={[polygon({ declared_bench_level: 120 })]} transform={identity} /></svg>,
    );
    const title = container.querySelector('title')!.textContent!;
    expect(title).toContain('instability.sourceFile: F12.dxf');
    expect(title).toContain('ID: I-001');
    expect(title).toContain('Layer: INESTABILIDADES');
    expect(title).toContain('instability.benchLevel: 120');

    rerender(<svg><InstabilityPlanOverlay polygons={[polygon()]} transform={identity} /></svg>);
    expect(container.querySelector('title')!.textContent).not.toContain('instability.benchLevel');
  });

  it('hides with an explicit visible=false but keeps the polygons prop untouched', () => {
    const polygons = [polygon()];
    const { container, rerender } = render(
      <svg><InstabilityPlanOverlay polygons={polygons} transform={identity} visible={false} /></svg>,
    );
    expect(container.querySelector('[data-instability-plan-overlay]')).toBeNull();
    rerender(<svg><InstabilityPlanOverlay polygons={polygons} transform={identity} /></svg>);
    expect(container.querySelector('[data-instability-plan-overlay]')).not.toBeNull();
  });

  it('skips polygons whose plan parts cannot be projected', () => {
    const { container } = render(
      <svg><InstabilityPlanOverlay polygons={[polygon({ plan_parts: [] })]} transform={identity} /></svg>,
    );
    expect(container.querySelector('[data-instability-plan-overlay]')).toBeNull();
  });

  it('composes the title only from existing instability locale keys', () => {
    expect(instabilityPlanPolygonTitle(polygon(), (key) => key)).toBe(
      'instability.sourceFile: F12.dxf · ID: I-001 · Layer: INESTABILIDADES',
    );
  });
});
