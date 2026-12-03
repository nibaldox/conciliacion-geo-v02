import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
// Initialise i18next so useTranslation() returns real Spanish strings.
import i18n from '../../../i18n';
import { BlastWorkspace } from '../BlastWorkspace';
import {
  useBlastCorrelation,
  useBlastDamageModel,
  useBlastSessionSummary,
} from '../../../api/hooks';
import { useSession } from '../../../stores/session';
import { useBlastView } from '../../../stores/blastView';
import type {
  BlastCorrelationRow,
  BlastDamagePoint,
  BlastDataStatus,
} from '../../../api/types';

// Real BlastWorkspace + real BlastCorrelation + real PowderFactorDamagePanel.
// Only the network hooks, the chart library and the uploader are stubbed, so
// the notice count reflects what the three sources actually render.

vi.mock('../../../api/client', () => ({
  getSessionId: vi.fn(() => 'session-legacy-fallback'),
}));

vi.mock('../../../api/hooks', () => ({
  useBlastSessionSummary: vi.fn(),
  useBlastCorrelation: vi.fn(),
  useBlastDamageModel: vi.fn(),
  useBlastDefinitions: vi.fn(() => ({ data: undefined })),
  useSettings: vi.fn(() => ({ data: undefined })),
  useSections: vi.fn(() => ({ data: [] })),
  useUpdateSettings: vi.fn(() => ({ mutate: vi.fn(), isPending: false })),
  useUploadBlastCsv: vi.fn(() => ({
    mutateAsync: vi.fn(),
    isPending: false,
    isError: false,
    isSuccess: false,
    data: undefined,
    error: null,
  })),
  useCreateBlastSimulation: vi.fn(() => ({
    mutate: vi.fn(),
    mutateAsync: vi.fn(),
    isPending: false,
    isError: false,
    isSuccess: false,
    data: undefined,
    error: null,
    reset: vi.fn(),
  })),
  extractSimulationErrorDiagnostics: vi.fn(() => ({})),
}));

vi.mock('../BlastUploader', () => ({
  BlastUploader: () => <div data-testid="blast-uploader" />,
}));

// react-plotly.js renders a placeholder in jsdom; the notice count does not depend on it.
vi.mock('../../charts/Plot', () => ({
  default: () => <div data-testid="plotly-stub" />,
}));

const LEGACY_NOTICE = /Estos pozos se importaron con una versión anterior/;

function makeRow(name: string): BlastCorrelationRow {
  return {
    section_name: name,
    num_wells: 2,
    total_kg: 400,
    mean_abs_deviation: 0.3,
    avg_over_break: 0.5,
    avg_under_break: 0.2,
    n_over: 1,
    n_under: 1,
    pf_vol_avg_kgm3: 0.9,
    pf_area_avg_kgm2: 2.1,
    pf_g_per_ton_avg: 82.4,
    pf_g_per_ton_net_avg: 88.0,
    energy_total_mj: 9000,
    n_pf_valid: 2,
    sector: 'Principal',
    rock_density_used: 2.7,
  };
}

function summaryOk(dataStatus: BlastDataStatus) {
  vi.mocked(useBlastSessionSummary).mockReturnValue({
    data: { n_holes: 3, data_status: dataStatus },
    isLoading: false,
    error: null,
  } as unknown as ReturnType<typeof useBlastSessionSummary>);
}

function summaryFailed() {
  vi.mocked(useBlastSessionSummary).mockReturnValue({
    data: undefined,
    isLoading: false,
    error: new Error('HTTP 500'),
  } as unknown as ReturnType<typeof useBlastSessionSummary>);
}

function correlation(dataStatus: BlastDataStatus) {
  vi.mocked(useBlastCorrelation).mockReturnValue({
    data: {
      rows: [makeRow('S-01'), makeRow('S-02')],
      tolerance: 2.0,
      n_sections: 2,
      data_status: dataStatus,
    },
    isLoading: false,
    error: null,
  } as unknown as ReturnType<typeof useBlastCorrelation>);
}

function damage(dataStatus: BlastDataStatus) {
  const points: BlastDamagePoint[] = [
    { section_name: 'S-01', pf_g_per_ton: 80, over_break: 0.5 },
    { section_name: 'S-02', pf_g_per_ton: 90, over_break: 0.7 },
  ];
  vi.mocked(useBlastDamageModel).mockReturnValue({
    data: { points, fit: null, x_metric: 'pf_g_per_ton', y_metric: 'over_break', data_status: dataStatus },
    isLoading: false,
    error: null,
  } as unknown as ReturnType<typeof useBlastDamageModel>);
}

function renderAnalysis() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <BlastWorkspace />
    </QueryClientProvider>,
  );
}

function countNotices(): number {
  return screen.queryAllByText(LEGACY_NOTICE).length;
}

beforeAll(async () => {
  await i18n.changeLanguage('es');
});

beforeEach(() => {
  vi.clearAllMocks();
  useSession.setState({ demoMode: false, demoData: null, designMeshId: null, topoMeshId: null });
  useBlastView.setState({ workspaceTab: 'analysis', surveyDate: '' });
});

describe('<BlastWorkspace /> legacy notice in Análisis', () => {
  it('a) shows exactly one notice when the summary fails and correlation and damage are legacy', () => {
    summaryFailed();
    correlation('legacy_reimport_required');
    damage('legacy_reimport_required');
    renderAnalysis();
    expect(countNotices()).toBe(1);
  });

  it('b) shows exactly one notice when only correlation is legacy', () => {
    summaryOk('current');
    correlation('legacy_reimport_required');
    damage('current');
    renderAnalysis();
    expect(countNotices()).toBe(1);
  });

  it('c) shows exactly one notice when only the damage model is legacy and the summary fails', () => {
    summaryFailed();
    correlation('current');
    damage('legacy_reimport_required');
    renderAnalysis();
    expect(countNotices()).toBe(1);
  });

  it('d) keeps exactly one notice when all three sources are legacy', () => {
    summaryOk('legacy_reimport_required');
    correlation('legacy_reimport_required');
    damage('legacy_reimport_required');
    renderAnalysis();
    expect(countNotices()).toBe(1);
  });

  it('e) shows no notice when all three sources are current', () => {
    summaryOk('current');
    correlation('current');
    damage('current');
    renderAnalysis();
    expect(countNotices()).toBe(0);
  });

  it('e) shows no notice when all three sources are no_data', () => {
    summaryOk('no_data');
    correlation('no_data');
    damage('no_data');
    renderAnalysis();
    expect(countNotices()).toBe(0);
  });
});
