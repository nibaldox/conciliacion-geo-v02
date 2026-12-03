import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render } from '@testing-library/react';

const { mockSummary, mockPanel, mockSessionId } = vi.hoisted(() => ({
  mockSummary: vi.fn(),
  mockPanel: vi.fn(),
  mockSessionId: vi.fn(),
}));

vi.mock('../../../api/hooks', () => ({
  useBlastSessionSummary: (sessionId: string | null) => mockSummary(sessionId),
}));

vi.mock('../../../api/client', () => ({
  getSessionId: () => mockSessionId(),
}));

vi.mock('../ExportPanel', () => ({
  ExportPanel: (props: unknown) => {
    mockPanel(props);
    return <div data-testid="export-panel" />;
  },
}));

import { ExportBlastGate } from '../ExportBlastGate';
import { DEMO_MESH_IDS, useSession } from '../../../stores/session';

function lastPanelProps(): { hasBlastHoles?: boolean } {
  const call = mockPanel.mock.calls.at(-1);
  if (!call) throw new Error('ExportPanel was never rendered');
  return call[0] as { hasBlastHoles?: boolean };
}

describe('ExportBlastGate — prop hasBlastHoles desde el resumen de tronadura (T18)', () => {
  beforeEach(() => {
    mockSummary.mockReset();
    mockPanel.mockReset();
    mockSessionId.mockReset();
    mockSessionId.mockReturnValue('session-1');
    useSession.getState().reset();
  });

  it.each([
    ['no_data', false],
    ['current', true],
    ['legacy_reimport_required', true],
  ])('data_status %s pasa hasBlastHoles=%s', (status, expected) => {
    mockSummary.mockReturnValue({ data: { data_status: status }, isLoading: false, isError: false });

    render(<ExportBlastGate />);

    expect(mockSummary).toHaveBeenLastCalledWith('session-1');
    expect(lastPanelProps().hasBlastHoles).toBe(expected);
  });

  it('pasa undefined mientras carga', () => {
    mockSummary.mockReturnValue({ data: undefined, isLoading: true, isError: false });

    render(<ExportBlastGate />);

    expect(lastPanelProps().hasBlastHoles).toBeUndefined();
  });

  it('pasa undefined si la consulta falla', () => {
    mockSummary.mockReturnValue({ data: undefined, isLoading: false, isError: true });

    render(<ExportBlastGate />);

    expect(lastPanelProps().hasBlastHoles).toBeUndefined();
  });

  it('pasa undefined sin sesión y no consulta con un id vacío', () => {
    mockSessionId.mockReturnValue(null);
    mockSummary.mockReturnValue({ data: undefined, isLoading: false, isError: false });

    render(<ExportBlastGate />);

    expect(mockSummary).toHaveBeenLastCalledWith(null);
    expect(lastPanelProps().hasBlastHoles).toBeUndefined();
  });

  it('en modo demo no consulta el resumen (null) y pasa undefined', () => {
    useSession.setState({
      demoMode: true,
      designMeshId: DEMO_MESH_IDS.design,
      topoMeshId: DEMO_MESH_IDS.topo,
    });
    mockSummary.mockReturnValue({ data: undefined, isLoading: false, isError: false });

    render(<ExportBlastGate />);

    expect(mockSummary).toHaveBeenLastCalledWith(null);
    expect(lastPanelProps().hasBlastHoles).toBeUndefined();
  });

  it('pasa undefined si la consulta está en error aunque React Query conserve el dato anterior (R25-01)', () => {
    mockSummary.mockReturnValue({ data: { data_status: 'current' }, isLoading: false, isError: true });

    render(<ExportBlastGate />);

    expect(lastPanelProps().hasBlastHoles).toBeUndefined();
  });

  it('pasa undefined si la respuesta no trae data_status (R25-02)', () => {
    mockSummary.mockReturnValue({ data: { n_holes: 3 }, isLoading: false, isError: false });

    render(<ExportBlastGate />);

    expect(lastPanelProps().hasBlastHoles).toBeUndefined();
  });

  it('pasa undefined si data_status tiene un valor desconocido (R25-02)', () => {
    mockSummary.mockReturnValue({ data: { data_status: 'valor_nuevo' }, isLoading: false, isError: false });

    render(<ExportBlastGate />);

    expect(lastPanelProps().hasBlastHoles).toBeUndefined();
  });

  it('usa el dato en caché durante una recarga en segundo plano sin error', () => {
    mockSummary.mockReturnValue({
      data: { data_status: 'current' },
      isLoading: false,
      isError: false,
      isFetching: true,
    });

    render(<ExportBlastGate />);

    expect(lastPanelProps().hasBlastHoles).toBe(true);
  });
});
