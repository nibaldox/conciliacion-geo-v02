import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import i18n from '../../../i18n';
import { ResultsTable } from '../ResultsTable';
import { useSession } from '../../../stores/session';
import type {
  ComparisonResult,
  InstabilityBenchFlag,
  InstabilityRowBinding,
  InstabilityStorageCurrent,
  InstabilityStorageUnavailable,
  InstabilitySummaryAvailable,
} from '../../../api/types';

const KEY_S01 = '["S01","MATCH",1,10,"2960"]';
const KEY_S02 = '["S02","EXTRA",999,1,"2950"]';

const crossingMock = vi.hoisted(() => ({
  current: { data: null as unknown, isFetching: false, isError: false, isSuccess: true },
}));
const resultsMock = vi.hoisted(() => ({ current: [] as ComparisonResult[] }));

vi.mock('../../../api/hooks', () => ({
  useResults: () => ({ data: resultsMock.current, isLoading: false, error: null }),
  useSections: () => ({ data: [], isLoading: false, error: null }),
}));

vi.mock('../../../api/instabilities', () => ({
  useInstabilityCrossing: () => crossingMock.current,
}));

function makeRow(overrides: Partial<ComparisonResult>): ComparisonResult {
  return {
    sector: 'Norte',
    section: 'S01',
    bench_num: 1,
    bench_num_topo: 10,
    type: 'MATCH',
    level: '2960',
    height_design: null,
    height_real: null,
    height_dev: null,
    height_status: '',
    angle_design: null,
    angle_real: null,
    angle_dev: null,
    angle_status: '',
    berm_design: null,
    berm_real: null,
    berm_min: null,
    berm_status: '',
    delta_crest: null,
    delta_toe: null,
    ...overrides,
  };
}

const SUMMARY: InstabilitySummaryAvailable = {
  status: 'AVAILABLE',
  n_files: 1,
  n_instabilities: 2,
  plan_area_m2_total: 10,
  n_sections_crossed: 2,
  n_benches_affected: 1,
  n_benches_evaluated: 2,
  n_unsampled: 0,
  mean_bench_score_affected: 80,
  mean_bench_score_unaffected: 90,
};

function currentResponse(): InstabilityStorageCurrent {
  const bindings: InstabilityRowBinding[] = [
    {
      row_index: 0,
      row_key: KEY_S01,
      identity: { section: 'S01', type: 'MATCH', bench_num: 1, bench_num_topo: 10, level: '2960' },
      evaluation_state: 'EVALUATED',
    },
    {
      row_index: 1,
      row_key: KEY_S02,
      identity: { section: 'S02', type: 'EXTRA', bench_num: 999, bench_num_topo: 1, level: '2950' },
      evaluation_state: 'EVALUATED',
    },
    {
      row_index: 2,
      row_key: '["S03","MISSING",4,null,"2900"]',
      identity: { section: 'S03', type: 'MISSING', bench_num: 4, bench_num_topo: null, level: '2900' },
      evaluation_state: 'UNEVALUABLE',
    },
  ];
  const flags: InstabilityBenchFlag[] = [
    {
      row_index: 0,
      row_key: KEY_S01,
      section: 'S01',
      bench_num: 1,
      row_type: 'MATCH',
      level: '2960',
      affected: true,
      instability_ids: ['P1#0', 'P1#4'],
      overlap_m: 1.25,
      declared_level_matches: true,
    },
    {
      row_index: 1,
      row_key: KEY_S02,
      section: 'S02',
      bench_num: 999,
      row_type: 'EXTRA',
      level: '2950',
      affected: false,
      instability_ids: [],
      overlap_m: 0,
      declared_level_matches: false,
    },
  ];
  return {
    storage_state: 'CURRENT',
    reasons: [],
    files_revision: 'files-rev',
    analysis_revision: 'analysis-rev',
    fingerprint: 'fingerprint',
    summary: SUMMARY,
    bench_flags: flags,
    crossings: [],
    row_bindings: bindings,
    unsampled_instability_ids: [],
    warnings: [],
    versions: { importer: '1', crossing: '1', storage: '1' },
  };
}

function staleResponse(): InstabilityStorageUnavailable {
  return {
    storage_state: 'STALE',
    reasons: ['INPUTS_CHANGED'],
    files_revision: 'files-rev',
    analysis_revision: null,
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

function bodyRows(): string[] {
  return [...document.querySelectorAll('tbody tr')].map((row) => row.textContent ?? '');
}

beforeAll(async () => {
  await i18n.changeLanguage('es');
});

beforeEach(() => {
  useSession.setState({
    demoMode: false,
    filters: { sector: [], section: [], level: [], bench: [] },
  });
  resultsMock.current = [
    makeRow({ section: 'S01' }),
    makeRow({
      section: 'S02', sector: 'Sur', type: 'EXTRA', bench_num: 999, bench_num_topo: 1, level: '2950',
    }),
    makeRow({
      section: 'S03', sector: 'Sur', type: 'MISSING', bench_num: 4, bench_num_topo: null, level: '2900',
    }),
  ];
  crossingMock.current = { data: currentResponse(), isFetching: false, isError: false, isSuccess: true };
});

describe('ResultsTable columnas y filtro informativo de inestabilidades', () => {
  it('muestra Afectado Sí/No/—, IDs, traslape y cota declarada sin tocar las columnas oficiales', () => {
    render(<ResultsTable />);

    expect(screen.getByRole('columnheader', { name: 'Afectado' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'IDs' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Traslape en el perfil' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Cota declarada coincide' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Δ Cresta' })).toBeInTheDocument();

    const rows = bodyRows();
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatch(/S01/);
    expect(rows[0]).toMatch(/Sí/);
    expect(rows[0]).toMatch(/P1#0, P1#4/);
    expect(rows[0]).toMatch(/1\.25m/);
    expect(rows[1]).toMatch(/S02/);
    expect(rows[1]).toMatch(/No/);
    expect(rows[1]).toMatch(/0\.00m/);
    expect(rows[2]).toMatch(/S03/);
    expect(rows[2]).toMatch(/—/);
  });

  it('Solo afectados conserva únicamente affected === true y no altera las filas oficiales', async () => {
    const user = userEvent.setup();
    render(<ResultsTable />);

    const checkbox = screen.getByRole('checkbox', { name: 'Solo afectados' });
    expect(checkbox).toBeEnabled();
    await user.click(checkbox);

    const rows = bodyRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatch(/S01/);
    expect(rows.join(' ')).not.toMatch(/S02/);
    expect(rows.join(' ')).not.toMatch(/S03/);

    await user.click(checkbox);
    expect(bodyRows()).toHaveLength(3);
  });

  it('STALE deja todas las columnas advisory en —, deshabilita el filtro y muestra el aviso', () => {
    crossingMock.current = { data: staleResponse(), isFetching: false, isError: false, isSuccess: true };
    render(<ResultsTable />);

    expect(screen.getByRole('checkbox', { name: 'Solo afectados' })).toBeDisabled();
    const notice = document.getElementById('results-instability-notice');
    expect(notice).toHaveTextContent(
      'Evidencia externa informativa: no modifica el cumplimiento ni sus exportaciones.',
    );
    expect(notice).toHaveTextContent('Desactualizado');

    const rows = bodyRows();
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row).toMatch(/—/);
    expect(rows.join(' ')).not.toMatch(/No afectado/);
  });

  it('un refetch con CURRENT cacheado no reutiliza los flags: todo — y filtro deshabilitado', () => {
    crossingMock.current = { data: currentResponse(), isFetching: true, isError: false, isSuccess: true };
    render(<ResultsTable />);

    expect(screen.getByRole('checkbox', { name: 'Solo afectados' })).toBeDisabled();
    const rows = bodyRows();
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row).not.toMatch(/P1#0/);
    expect(rows.join(' ')).not.toMatch(/Sí/);
  });

  it('un error de consulta no cae en "No": todo — y aviso no disponible', () => {
    crossingMock.current = { data: currentResponse(), isFetching: false, isError: true, isSuccess: false };
    render(<ResultsTable />);

    expect(screen.getByRole('checkbox', { name: 'Solo afectados' })).toBeDisabled();
    expect(document.getElementById('results-instability-notice')).toHaveTextContent('No disponible');
    const rows = bodyRows();
    expect(rows).toHaveLength(3);
    expect(rows.join(' ')).not.toMatch(/No afectado/);
  });

  it('en demo no hay red, no reutiliza un snapshot cacheado y todo queda en —', () => {
    useSession.setState({ demoMode: true });
    crossingMock.current = {
      data: currentResponse(), isFetching: false, isError: false, isSuccess: true,
    };
    render(<ResultsTable />);

    expect(screen.queryByText(/Evidencia externa informativa/)).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Solo afectados' })).toBeDisabled();
    const rows = bodyRows();
    expect(rows).toHaveLength(3);
    expect(rows.join(' ')).not.toMatch(/P1#0/);
    expect(rows.join(' ')).not.toMatch(/Sí/);
  });

  it('si el snapshot deja de ser CURRENT, Solo afectados se resetea y no deja la tabla vacía', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<ResultsTable />);

    await user.click(screen.getByRole('checkbox', { name: 'Solo afectados' }));
    expect(bodyRows()).toHaveLength(1);

    crossingMock.current = { data: staleResponse(), isFetching: false, isError: false, isSuccess: true };
    rerender(<ResultsTable />);

    await waitFor(() => {
      expect(screen.getByRole('checkbox', { name: 'Solo afectados' })).not.toBeChecked();
    });
    expect(screen.getByRole('checkbox', { name: 'Solo afectados' })).toBeDisabled();
    expect(bodyRows()).toHaveLength(3);
  });
});
