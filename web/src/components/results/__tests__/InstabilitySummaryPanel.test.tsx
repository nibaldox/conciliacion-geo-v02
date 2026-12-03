import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import i18n from '../../../i18n';
import { useSession } from '../../../stores/session';
import type {
  ComparisonResult,
  InstabilityStorageResponse,
  InstabilitySummaryAvailable,
} from '../../../api/types';

const mocks = vi.hoisted(() => ({
  rows: [] as ComparisonResult[],
  crossing: {
    data: null as InstabilityStorageResponse | null,
    isFetching: false,
    isError: false,
  },
}));

vi.mock('../../../api/instabilities', () => ({
  useInstabilityCrossing: () => mocks.crossing,
}));

vi.mock('../../../api/hooks', () => ({
  useResults: () => ({ data: mocks.rows }),
  useSections: () => ({ data: [{ id: '0', name: 'S-001' }] }),
  useSettings: () => ({ data: undefined }),
  useMeshInfo: () => ({ data: undefined }),
}));

vi.mock('react-chartjs-2', () => ({
  Bar: (props: {
    data: { labels: string[]; datasets: { data: number[] }[] };
    options?: unknown;
  }) => (
    <div
      data-testid="instability-bars"
      data-labels={JSON.stringify(props.data.labels)}
      data-values={JSON.stringify(props.data.datasets[0]?.data ?? [])}
    />
  ),
}));

vi.mock('../CompliancePlanView', () => ({ CompliancePlanView: () => null }));
vi.mock('../DesignAchievementPanel', () => ({ DesignAchievementPanel: () => null }));
vi.mock('../ProposalSummaryCard', () => ({ ProposalSummaryCard: () => null }));
vi.mock('../../charts/Plot', () => ({ default: () => <div data-testid="plot" /> }));

import {
  InstabilitySummaryPanel,
  selectCurrentInstabilitySummary,
} from '../InstabilitySummaryPanel';
import { Dashboard } from '../Dashboard';

const VERSIONS = { importer: 'i1', crossing: 'c1', storage: 's1' };

function availableSummary(
  overrides: Partial<InstabilitySummaryAvailable> = {},
): InstabilitySummaryAvailable {
  return {
    status: 'AVAILABLE',
    n_files: 2,
    n_instabilities: 7,
    plan_area_m2_total: 1234.5,
    n_sections_crossed: 3,
    n_benches_affected: 4,
    n_benches_evaluated: 10,
    n_unsampled: 1,
    mean_bench_score_affected: 87.5,
    mean_bench_score_unaffected: 42.25,
    ...overrides,
  };
}

function currentResponse(
  overrides: Partial<InstabilitySummaryAvailable> = {},
): InstabilityStorageResponse {
  return {
    storage_state: 'CURRENT',
    reasons: [],
    files_revision: 'f1',
    analysis_revision: 'a1',
    fingerprint: 'fp',
    summary: availableSummary(overrides),
    bench_flags: [],
    crossings: [],
    row_bindings: [],
    unsampled_instability_ids: [],
    warnings: [],
    versions: VERSIONS,
  };
}

function unavailableResponse(
  state: 'STALE' | 'NOT_AVAILABLE',
): InstabilityStorageResponse {
  return {
    storage_state: state,
    reasons: state === 'STALE' ? ['INPUTS_CHANGED'] : [],
    files_revision: 'f1',
    analysis_revision: null,
    fingerprint: null,
    summary: null,
    bench_flags: null,
    crossings: null,
    row_bindings: null,
    unsampled_instability_ids: [],
    warnings: [],
    versions: VERSIONS,
  };
}

function metric(field: string): string {
  return document.querySelector(`[data-metric="${field}"] dd`)?.textContent ?? '';
}

function makeRow(): ComparisonResult {
  return {
    sector: 'Norte',
    section: 'S-001',
    bench_num: 1,
    type: 'MATCH',
    level: '3150',
    height_design: 15,
    height_real: 15,
    height_dev: 0,
    height_status: 'CUMPLE',
    angle_design: 65,
    angle_real: 65,
    angle_dev: 0,
    angle_status: 'CUMPLE',
    berm_design: 8,
    berm_real: 8,
    berm_min: 5,
    berm_status: 'CUMPLE',
    delta_crest: 0,
    delta_toe: 0,
  };
}

beforeAll(async () => {
  await i18n.changeLanguage('es');
});

beforeEach(() => {
  useSession.setState({
    demoMode: false,
    filters: { sector: [], section: [], level: [], bench: [] },
  });
  mocks.rows = [];
  mocks.crossing = { data: null, isFetching: false, isError: false };
});

describe('selectCurrentInstabilitySummary', () => {
  it('returns the server summary only for a settled, error-free CURRENT snapshot', () => {
    const data = currentResponse();
    expect(
      selectCurrentInstabilitySummary({ demoMode: false, isFetching: false, isError: false, data }),
    ).toBe(data.summary);
  });

  it.each([
    ['demo', { demoMode: true, data: currentResponse() }],
    ['refetching', { isFetching: true, data: currentResponse() }],
    ['query error', { isError: true, data: currentResponse() }],
    ['stale snapshot', { data: unavailableResponse('STALE') }],
    ['not available', { data: unavailableResponse('NOT_AVAILABLE') }],
    ['no payload', { data: null }],
  ])('never publishes metrics while %s', (_label, patch) => {
    const state = Object.assign(
      {
        demoMode: false,
        isFetching: false,
        isError: false,
        data: null as InstabilityStorageResponse | null,
      },
      patch,
    );
    expect(selectCurrentInstabilitySummary(state)).toBeNull();
  });

  it('rejects a CURRENT envelope whose summary itself is NOT_AVAILABLE', () => {
    const data = currentResponse();
    expect(
      selectCurrentInstabilitySummary({
        demoMode: false,
        isFetching: false,
        isError: false,
        data: { ...data, summary: { ...availableSummary(), status: 'NOT_AVAILABLE' } } as unknown as InstabilityStorageResponse,
      }),
    ).toBeNull();
  });
});

describe('InstabilitySummaryPanel', () => {
  it('renders the session-global server summary with three independent count bars', () => {
    mocks.crossing = { data: currentResponse(), isFetching: false, isError: false };
    render(<InstabilitySummaryPanel />);

    expect(screen.getByText('Resumen de inestabilidades')).toBeInTheDocument();
    expect(screen.getByText('Resumen global de la sesión')).toBeInTheDocument();
    expect(
      screen.getByText('Evidencia externa informativa: no modifica el cumplimiento ni sus exportaciones.'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Los promedios de cumplimiento incluyen solo filas MATCH evaluables.'),
    ).toBeInTheDocument();
    expect(screen.getByTestId('instability-summary-state')).toHaveTextContent('Vigente');

    expect(metric('n_files')).toBe('2');
    expect(metric('n_instabilities')).toBe('7');
    expect(metric('n_benches_evaluated')).toBe('10');
    expect(metric('n_benches_affected')).toBe('4');
    expect(metric('n_unsampled')).toBe('1');
    expect(metric('mean_bench_score_affected')).toBe('87.5 / 100');
    expect(metric('mean_bench_score_unaffected')).toBe('42.3 / 100');

    const chart = screen.getByTestId('instability-bars');
    expect(JSON.parse(chart.dataset.values ?? '[]')).toEqual([10, 4, 6]);
    expect(chart.parentElement?.getAttribute('aria-label')).toContain('Filas evaluables 10');
    expect(chart.parentElement?.getAttribute('aria-label')).toContain('Filas afectadas 4');
    // The section keeps the explicit recompute in the uploader, never here.
    expect(screen.queryByRole('button', { name: /recalcular/i })).toBeNull();
  });

  it('shows dashes while refetching even if a CURRENT payload is cached', () => {
    mocks.crossing = { data: currentResponse(), isFetching: true, isError: false };
    render(<InstabilitySummaryPanel />);

    expect(screen.getByTestId('instability-summary-state')).toHaveTextContent('Cargando inestabilidades…');
    expect(metric('n_benches_evaluated')).toBe('—');
    expect(metric('n_benches_affected')).toBe('—');
    expect(screen.queryByTestId('instability-bars')).toBeNull();
  });

  it('shows dashes on query error with a cached payload', () => {
    mocks.crossing = { data: currentResponse(), isFetching: false, isError: true };
    render(<InstabilitySummaryPanel />);

    expect(screen.getByTestId('instability-summary-state')).toHaveTextContent('La solicitud falló.');
    expect(metric('n_instabilities')).toBe('—');
    expect(screen.queryByTestId('instability-bars')).toBeNull();
  });

  it('never renders previous metrics for a STALE snapshot', () => {
    mocks.crossing = { data: unavailableResponse('STALE'), isFetching: false, isError: false };
    render(<InstabilitySummaryPanel />);

    expect(screen.getByTestId('instability-summary-state')).toHaveTextContent('Desactualizado');
    expect(metric('n_benches_evaluated')).toBe('—');
    expect(screen.queryByTestId('instability-bars')).toBeNull();
  });

  it('reports NOT_AVAILABLE with the empty message and dashes', () => {
    mocks.crossing = { data: unavailableResponse('NOT_AVAILABLE'), isFetching: false, isError: false };
    render(<InstabilitySummaryPanel />);

    expect(screen.getByTestId('instability-summary-state')).toHaveTextContent('No disponible');
    expect(screen.getByText('Sin resultados para los filtros actuales.')).toBeInTheDocument();
    expect(metric('n_files')).toBe('—');
    expect(screen.queryByTestId('instability-bars')).toBeNull();
  });

  it('never shows a fake current summary in demo mode', () => {
    useSession.setState({ demoMode: true });
    mocks.crossing = { data: currentResponse(), isFetching: false, isError: false };
    render(<InstabilitySummaryPanel />);

    expect(screen.getByTestId('instability-summary-state')).toHaveTextContent(
      'Inestabilidades no disponibles en la demo.',
    );
    expect(metric('n_benches_affected')).toBe('—');
    expect(screen.queryByTestId('instability-bars')).toBeNull();
  });

  it('keeps real zeros and dashes nullable means', () => {
    mocks.crossing = {
      data: currentResponse({
        mean_bench_score_affected: 0,
        mean_bench_score_unaffected: null,
      }),
      isFetching: false,
      isError: false,
    };
    render(<InstabilitySummaryPanel />);

    expect(metric('mean_bench_score_affected')).toBe('0.0 / 100');
    expect(metric('mean_bench_score_unaffected')).toBe('—');
  });

  it('omits a count bar instead of inventing a zero when a server count is null', () => {
    mocks.crossing = {
      data: currentResponse({ n_benches_affected: null }),
      isFetching: false,
      isError: false,
    };
    render(<InstabilitySummaryPanel />);

    expect(metric('n_benches_affected')).toBe('—');
    const values = JSON.parse(screen.getByTestId('instability-bars').dataset.values ?? '[]');
    expect(values).toEqual([10]);
    expect(values).not.toContain(0);
  });

  it('sizes the layout from its own container, not viewport breakpoints (class contract)', () => {
    // jsdom has no layout engine: this pins the class contract only. Real widths are
    // checked in a browser (800px/480px content stacks; 650px+ puts the chart beside).
    mocks.crossing = { data: currentResponse(), isFetching: false, isError: false };
    render(<InstabilitySummaryPanel />);

    const tokens = (el: Element) => (el.getAttribute('class') ?? '').split(/\s+/);
    const viewportVariant = /^(sm|md|lg|xl|2xl):/;

    const section = document.querySelector('[data-slot="instability-summary"]');
    expect(section).toHaveClass('@container');

    const layout = screen.getByTestId('instability-summary-layout');
    expect(tokens(layout)).toContain('@min-[650px]:grid-cols-[minmax(0,1fr)_minmax(240px,340px)]');
    expect(tokens(layout).some((t) => viewportVariant.test(t))).toBe(false);

    const counts = screen.getByTestId('instability-summary-counts');
    expect(counts.parentElement).toHaveClass('@container');
    expect(tokens(counts)).toEqual(expect.arrayContaining(['grid-cols-2', '@min-[420px]:grid-cols-3']));
    expect(tokens(counts).some((t) => viewportVariant.test(t))).toBe(false);
  });
});

describe('Dashboard global instability summary', () => {
  it('is visible on an empty initial dashboard with the no-results state', () => {
    mocks.rows = [];
    mocks.crossing = { data: unavailableResponse('NOT_AVAILABLE'), isFetching: false, isError: false };
    render(<Dashboard />);

    expect(screen.getByText('Resumen global de la sesión')).toBeInTheDocument();
    expect(screen.getByTestId('instability-summary-state')).toHaveTextContent('No disponible');
    expect(screen.getByText('Sin resultados para los filtros actuales.')).toBeInTheDocument();
  });

  it('is visible on the initial dashboard and ignores local filter changes', () => {
    mocks.rows = [makeRow()];
    mocks.crossing = { data: currentResponse(), isFetching: false, isError: false };
    const { rerender } = render(<Dashboard />);

    expect(screen.getByText('Resumen global de la sesión')).toBeInTheDocument();
    expect(metric('n_benches_affected')).toBe('4');

    act(() => {
      useSession.setState({ filters: { sector: [], section: [], level: [], bench: [999] } });
    });
    rerender(<Dashboard />);

    expect(screen.getByText('Resumen global de la sesión')).toBeInTheDocument();
    expect(metric('n_benches_affected')).toBe('4');
    expect(metric('n_benches_evaluated')).toBe('10');
  });
});
