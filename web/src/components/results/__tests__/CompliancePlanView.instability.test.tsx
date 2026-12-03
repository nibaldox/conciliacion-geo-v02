import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ComparisonResult,
  InstabilityFileSummary,
  InstabilityFilesResponse,
  InstabilityOverlayResponse,
  InstabilityPlanPart,
  InstabilityPolygonOverlay,
} from '../../../api/types';
import { CompliancePlanView } from '../CompliancePlanView';

const REV_A = 'a'.repeat(64);
const REV_B = 'b'.repeat(64);
/** Real DXF imports live ~7e6 m away from the CRS origin. */
const CENTER_X = 7_000_000;
const CENTER_Y = 6_000_000;

const bank = vi.hoisted(() => ({
  overlay: { data: null as unknown, isFetching: false, isError: false },
  files: { data: null as unknown, isFetching: false, isError: false },
  demoMode: false,
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

vi.mock('../../../stores/session', () => ({
  useSession: (selector: (state: { topoMeshId: string; demoMode: boolean; guideCurve: null }) => unknown) =>
    selector({ topoMeshId: 'mesh', demoMode: bank.demoMode, guideCurve: null }),
}));

vi.mock('../../../api/hooks', () => ({
  useMeshVertices: () => ({ data: { x: [CENTER_X - 50, CENTER_X + 50], y: [CENTER_Y - 50, CENTER_Y + 50], z: [0, 1] } }),
  useSections: () => ({
    data: [
      { id: '1', name: 'A', origin: [CENTER_X + 20, CENTER_Y + 20], azimuth: 0 },
      { id: '2', name: 'B', origin: [CENTER_X + 60, CENTER_Y + 20], azimuth: 0 },
    ],
  }),
  useSectionProfiles: (ids: string[]) => ids.map(() => ({ data: { topo: { distances: [0, 50], elevations: [1, 2] } } })),
}));

vi.mock('../../../api/instabilities', () => ({
  useInstabilityOverlay: () => bank.overlay,
  useInstabilityFiles: () => bank.files,
}));

vi.mock('../planGeometry', async (importOriginal) => ({
  ...await importOriginal<typeof import('../planGeometry')>(),
  createSurfaceRaster: () => 'raster',
}));

function ring(x: number, y: number, size: number): [number, number][] {
  return [[x, y], [x + size, y], [x + size, y + size], [x, y + size], [x, y]];
}

const PART: InstabilityPlanPart = {
  exterior: ring(CENTER_X + 20, CENTER_Y + 20, 10),
  holes: [ring(CENTER_X + 22, CENTER_Y + 22, 4)],
};

function polygon(overrides: Partial<InstabilityPolygonOverlay> = {}): InstabilityPolygonOverlay {
  return {
    file_id: '11111111-1111-4111-8111-111111111111',
    instability_id: 'I-001',
    source_file: 'F12.dxf',
    layer: 'INESTABILIDADES',
    index: 1,
    phase: null,
    pattern_ids: [],
    declared_bench_level: 120,
    z_min: 0,
    z_max: 10,
    plan_area_m2: 84,
    vertices: [
      [CENTER_X + 20, CENTER_Y + 20, 0],
      [CENTER_X + 30, CENTER_Y + 20, 0],
      [CENTER_X + 30, CENTER_Y + 30, 0],
    ],
    plan_parts: [PART],
    mesh: null,
    ...overrides,
  };
}

function overlayResponse(
  revision = REV_A,
  polygons: InstabilityPolygonOverlay[] = [polygon()],
): InstabilityOverlayResponse {
  return { revision, polygons };
}

function filesResponse(
  revision = REV_A,
  files: InstabilityFileSummary[] = [{ id: 'file-1' } as InstabilityFileSummary],
): InstabilityFilesResponse {
  return { revision, files };
}

function setBank(revision = REV_A): void {
  bank.overlay = { data: overlayResponse(revision), isFetching: false, isError: false };
  bank.files = { data: filesResponse(revision), isFetching: false, isError: false };
}

const results = [{ section: 'A', height_status: 'CUMPLE', section_score: 50 }] as ComparisonResult[];
const statuses = new Map([['A', 'CUMPLE' as const]]);
const heroProps = { variant: 'hero' as const, results, statuses };

function overlay(container: HTMLElement): Element | null {
  return container.querySelector('[data-instability-plan-overlay]');
}

beforeEach(() => {
  bank.demoMode = false;
  setBank();
});

describe('B11 · plan view instability overlay', () => {
  it('draws the exact server parts with holes under the section contours', () => {
    const { container } = render(<CompliancePlanView {...heroProps} />);

    const group = overlay(container)!;
    expect(group).not.toBeNull();
    const path = group.querySelector('[data-instability-plan-part]')!;
    expect(path.getAttribute('fill')).toBe('#D81B60');
    expect(path.getAttribute('fill-opacity')).toBe('0.15');
    expect(path.getAttribute('fill-rule')).toBe('evenodd');
    expect(path.getAttribute('data-hole-count')).toBe('1');
    expect(path.getAttribute('d')!.match(/M /g)).toHaveLength(2);

    // World 7e6 coordinates are projected into the plan viewport, never emitted raw.
    const coordinates = path.getAttribute('d')!.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
    expect(coordinates.every((value) => Math.abs(value) < 10_000)).toBe(true);

    const planLine = container.querySelector('[data-plan-line]')!;
    expect(planLine).not.toBeNull();
    expect(group.compareDocumentPosition(planLine) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText('instability.title')).toBeInTheDocument();
  });

  it('toggles independently from the evaluated/full selector and section colors', () => {
    const { container, rerender } = render(<CompliancePlanView {...heroProps} />);
    const toggle = screen.getByTestId('instability-plan-toggle') as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    expect(screen.getByLabelText('instability.showPlan')).toBe(toggle);
    const before = container.querySelector('[data-plan-line]')!.getAttribute('points');

    fireEvent.click(toggle);
    expect(toggle.checked).toBe(false);
    expect(overlay(container)).toBeNull();
    expect(screen.queryByText('instability.title')).toBeNull();
    expect(container.querySelector('[data-plan-line]')!.getAttribute('points')).toBe(before);

    fireEvent.click(toggle);
    expect(overlay(container)).not.toBeNull();

    fireEvent.click(screen.getByText('plan_view.full_surface'));
    expect(overlay(container)).not.toBeNull();
    expect(toggle.checked).toBe(true);
    const overlayPath = overlay(container)!.querySelector('[data-instability-plan-part]')!.getAttribute('d');

    rerender(<CompliancePlanView {...heroProps} colorBy="score" />);
    expect(overlay(container)).not.toBeNull();
    expect(overlay(container)!.querySelector('[data-instability-plan-part]')!.getAttribute('d')).toBe(overlayPath);
  });

  it('never draws a bank whose overlay revision differs from the file bank', () => {
    bank.overlay = { data: overlayResponse(REV_B), isFetching: false, isError: false };
    bank.files = { data: filesResponse(REV_A), isFetching: false, isError: false };
    const { container } = render(<CompliancePlanView {...heroProps} />);

    expect(overlay(container)).toBeNull();
    expect(screen.queryByTestId('instability-plan-toggle')).toBeNull();
  });

  it('hides while either instability query refetches and recovers when settled', () => {
    const { container, rerender } = render(<CompliancePlanView {...heroProps} />);
    expect(overlay(container)).not.toBeNull();

    bank.overlay = { ...bank.overlay, isFetching: true };
    rerender(<CompliancePlanView {...heroProps} />);
    expect(overlay(container)).toBeNull();

    bank.overlay = { ...bank.overlay, isFetching: false };
    bank.files = { ...bank.files, isFetching: true };
    rerender(<CompliancePlanView {...heroProps} />);
    expect(overlay(container)).toBeNull();

    bank.files = { ...bank.files, isFetching: false };
    rerender(<CompliancePlanView {...heroProps} />);
    expect(overlay(container)).not.toBeNull();
  });

  it('hides when no files remain in the bank', () => {
    bank.files = { data: filesResponse(REV_A, []), isFetching: false, isError: false };
    const { container, rerender } = render(<CompliancePlanView {...heroProps} />);
    expect(overlay(container)).toBeNull();

    bank.files = { data: filesResponse(REV_A), isFetching: false, isError: false };
    rerender(<CompliancePlanView {...heroProps} />);
    expect(overlay(container)).not.toBeNull();

    bank.files = { data: null, isFetching: false, isError: false };
    rerender(<CompliancePlanView {...heroProps} />);
    expect(overlay(container)).toBeNull();
  });

  it('hides on query errors instead of rendering a previous bank', () => {
    bank.overlay = { ...bank.overlay, isError: true };
    const { container } = render(<CompliancePlanView {...heroProps} />);
    expect(overlay(container)).toBeNull();
  });

  it('never renders cached geometry in demo mode', () => {
    bank.demoMode = true;
    const { container } = render(<CompliancePlanView {...heroProps} />);
    expect(overlay(container)).toBeNull();
    expect(screen.queryByTestId('instability-plan-toggle')).toBeNull();
  });

  it('renders in the panel variant too, with its own toggle', () => {
    const { container } = render(<CompliancePlanView results={results} statuses={statuses} />);
    expect(overlay(container)).not.toBeNull();
    expect(screen.getByTestId('instability-plan-toggle')).toBeInTheDocument();
    expect(screen.getByText('instability.title')).toBeInTheDocument();
  });
});
