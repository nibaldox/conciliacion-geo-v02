import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import i18n from 'i18next';
import es from '../../locales/es.json';

import { ErrorBoundary } from '../ErrorBoundary';

const apiState = vi.hoisted(() => ({
  sections: [] as { id: string }[],
  status: undefined as { status: string } | undefined,
  startDemo: vi.fn(),
}));

vi.mock('../layout/AppLayout', () => ({
  AppLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../../api/hooks', () => ({
  useSections: () => ({ data: apiState.sections }),
  useProcessStatus: () => ({ data: apiState.status }),
  useBlastSessionSummary: () => ({ data: undefined }),
}));
vi.mock('../demo/TryDemoButton', () => ({ useStartDemo: () => apiState.startDemo }));
vi.mock('../lazy', () => ({
  LazyMesh3DViewer: () => <div data-testid="mesh-viewer" />,
  LazyResultsTable: () => <div data-testid="results-table" />,
  LazyDashboard: () => {
    throw new Error('boom');
  },
  LazyBlastCorrelation: () => <div data-testid="blast" />,
  LazyBlastWorkspace: () => <div data-testid="blast" />,
  LazyAIReporter: () => <div data-testid="ai-reporter" />,
  LazyProfileView: () => <div data-testid="profile" />,
  LazyProfilesGrid: () => <div data-testid="profiles-grid" />,
}));
vi.mock('../results/SectionSelector', () => ({ SectionSelector: () => <div /> }));
vi.mock('../export/ExportPanel', () => ({ ExportPanel: () => <div data-testid="export-panel" /> }));

import App from '../../App';
import { useSession } from '../../stores/session';

const testI18n = i18n.createInstance();
void testI18n.use(initReactI18next).init({ lng: 'es', resources: { es: { translation: es } } });

function renderApp() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <I18nextProvider i18n={testI18n}>
      <QueryClientProvider client={queryClient}><App /></QueryClientProvider>
    </I18nextProvider>,
  );
}

describe('ErrorBoundary default fallback', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('shows a translated, themed fallback with the error message and a retry button', () => {
    function Boom(): null {
      throw new Error('boom');
    }
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(
      <I18nextProvider i18n={testI18n}>
        <ErrorBoundary><Boom /></ErrorBoundary>
      </I18nextProvider>,
    );
    expect(screen.getByRole('heading', { name: 'No se pudo mostrar esta vista' })).toHaveClass('text-text-primary');
    expect(screen.getByText('Las demás vistas siguen disponibles en la barra superior.')).toHaveClass('text-text-secondary');
    expect(screen.getByText('boom')).toHaveClass('text-text-muted');
    expect(screen.getByRole('button', { name: 'Reintentar' })).toBeInTheDocument();
    expect(screen.queryByText('Error al cargar el componente')).not.toBeInTheDocument();
    errorSpy.mockRestore();
  });
});

describe('App workspace view error isolation', () => {
  beforeEach(() => {
    apiState.sections = [];
    apiState.status = undefined;
    apiState.startDemo.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useSession.getState().reset();
  });

  it('keeps other workspace views usable after the dashboard view fails', async () => {
    apiState.sections = [{ id: 'section-1' }];
    apiState.status = { status: 'complete' };
    useSession.setState({ activeWorkspaceView: 'dashboard', designMeshId: 'design', topoMeshId: 'topo' });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    renderApp();
    expect(await screen.findByRole('button', { name: 'Reintentar' })).toBeInTheDocument();
    act(() => useSession.setState({ activeWorkspaceView: 'export-ai' }));
    expect(await screen.findByTestId('export-panel')).toBeInTheDocument();
    expect(screen.queryByText('No se pudo mostrar esta vista')).not.toBeInTheDocument();
    errorSpy.mockRestore();
  });
});
