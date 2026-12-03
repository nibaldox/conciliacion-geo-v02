import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { type ReactElement } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { mockGet } = vi.hoisted(() => ({
  mockGet: vi.fn(),
}));

vi.mock('../../../api/client', () => ({
  default: {
    get: (...args: unknown[]) => mockGet(...args),
    post: vi.fn(async () => ({ data: {} })),
    put: vi.fn(async () => ({ data: {} })),
    delete: vi.fn(async () => ({ data: {} })),
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'es' } }),
}));

import { ExportPanel } from '../ExportPanel';
import { useSession } from '../../../stores/session';

const CHIP = 'export-filter-blast-tolerance';
const EXCEL_WITH_BLAST = 'export.format_excel_desc';
const EXCEL_NO_BLAST = 'export.format_excel_desc_no_blast';

function renderWith(ui: ReactElement, qc: QueryClient) {
  return render(
    <QueryClientProvider client={qc}>{ui}</QueryClientProvider>,
  );
}

function exportCalls(): unknown[][] {
  return mockGet.mock.calls.filter((call) => call[0] !== '/export/levels');
}

describe('ExportPanel — estado de tronadura (T18)', () => {
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mockGet.mockReset();
    mockGet.mockResolvedValue({ data: new Blob(['x']) });
    window.localStorage.clear();
    useSession.getState().reset();
  });

  afterEach(() => {
    useSession.getState().reset();
    window.localStorage.clear();
  });

  it('oculta el chip de tolerancia y usa el texto de Excel sin pozos cuando hasBlastHoles es false', () => {
    renderWith(<ExportPanel hasBlastHoles={false} />, qc);

    expect(screen.queryByTestId(CHIP)).toBeNull();
    expect(screen.queryByText('export.blast_tolerance_label')).toBeNull();
    expect(screen.getByText(EXCEL_NO_BLAST)).toBeInTheDocument();
    expect(screen.queryByText(EXCEL_WITH_BLAST)).toBeNull();
  });

  it('trata la prop ausente como desconocida: oculta el chip y usa el texto sin pozos', () => {
    renderWith(<ExportPanel />, qc);

    expect(screen.queryByTestId(CHIP)).toBeNull();
    expect(screen.getByText(EXCEL_NO_BLAST)).toBeInTheDocument();
    expect(screen.queryByText(EXCEL_WITH_BLAST)).toBeNull();
  });

  it('muestra el chip y el texto con «Tronadura y Pozos» cuando hasBlastHoles es true', () => {
    renderWith(<ExportPanel hasBlastHoles />, qc);

    expect(screen.getByTestId(CHIP)).toBeInTheDocument();
    expect(screen.getByText(EXCEL_WITH_BLAST)).toBeInTheDocument();
    expect(screen.queryByText(EXCEL_NO_BLAST)).toBeNull();
  });

  it('exporta sin consultar tronadura y con tolerancia 2 cuando hasBlastHoles es false', async () => {
    const user = userEvent.setup();
    renderWith(<ExportPanel hasBlastHoles={false} />, qc);

    await user.click(screen.getByRole('button', { name: 'export.excel' }));

    await waitFor(() => expect(exportCalls()).toHaveLength(1));
    const [url, config] = exportCalls()[0] as [string, { params: Record<string, string> }];
    expect(url).toBe('/export/excel');
    const filters = JSON.parse(config.params.filters);
    expect(filters.blastTolerance).toBe(2);
    expect(mockGet.mock.calls.filter((call) => String(call[0]).startsWith('/blast'))).toHaveLength(0);
  });

  it('oculta el chip y usa el texto sin pozos si el filtro de perfil excluye los pozos aunque la sesión tenga pozos (R25-03)', () => {
    window.localStorage.setItem('profileView.filters', JSON.stringify({ showBlastHoles: false, blastTolerance: 5 }));

    renderWith(<ExportPanel hasBlastHoles />, qc);

    expect(screen.queryByTestId(CHIP)).toBeNull();
    expect(screen.queryByText('export.blast_tolerance_label')).toBeNull();
    expect(screen.getByText(EXCEL_NO_BLAST)).toBeInTheDocument();
    expect(screen.queryByText(EXCEL_WITH_BLAST)).toBeNull();
  });

  it('mantiene el chip con la tolerancia del perfil y el texto con pozos si el perfil incluye los pozos', () => {
    window.localStorage.setItem('profileView.filters', JSON.stringify({ showBlastHoles: true, blastTolerance: 5 }));

    renderWith(<ExportPanel hasBlastHoles />, qc);

    expect(screen.getByTestId(CHIP)).toHaveTextContent('5m');
    expect(screen.getByText(EXCEL_WITH_BLAST)).toBeInTheDocument();
    expect(screen.queryByText(EXCEL_NO_BLAST)).toBeNull();
  });

  it('envía la misma petición de exportación con hasBlastHoles true y false', async () => {
    window.localStorage.setItem('profileView.filters', JSON.stringify({ showBlastHoles: false, blastTolerance: 5 }));
    const user = userEvent.setup();
    const sent: string[] = [];

    for (const hasBlastHoles of [true, false]) {
      mockGet.mockClear();
      const view = renderWith(<ExportPanel hasBlastHoles={hasBlastHoles} />, qc);
      await user.click(screen.getByRole('button', { name: 'export.excel' }));
      await waitFor(() => expect(exportCalls()).toHaveLength(1));
      const [url, config] = exportCalls()[0] as [string, { params: Record<string, string> }];
      expect(url).toBe('/export/excel');
      sent.push(config.params.filters);
      view.unmount();
    }

    expect(sent[0]).toBe(sent[1]);
    expect(JSON.parse(sent[0])).toMatchObject({ showBlastHoles: false, blastTolerance: 5 });
  });
});
