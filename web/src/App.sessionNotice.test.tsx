import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import i18n from 'i18next';
import es from './locales/es.json';

const apiState = vi.hoisted(() => ({
  sections: [] as { id: string }[],
  status: undefined as { status: string } | undefined,
  startDemo: vi.fn(),
}));

vi.mock('./components/layout/AppLayout', () => ({
  AppLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('./components/ErrorBoundary', () => ({ ErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('./api/hooks', () => ({
  useSections: () => ({ data: apiState.sections }),
  useProcessStatus: () => ({ data: apiState.status }),
}));
vi.mock('./components/demo/TryDemoButton', () => ({ useStartDemo: () => apiState.startDemo }));
vi.mock('./components/lazy', () => ({
  LazyMesh3DViewer: () => <div data-testid="mesh-viewer" />,
  LazyResultsTable: () => <div data-testid="results-table" />,
  LazyDashboard: () => <div data-testid="dashboard" />,
  LazyBlastCorrelation: () => <div data-testid="blast" />,
  LazyBlastWorkspace: () => <div data-testid="blast" />,
  LazyAIReporter: () => <div data-testid="ai-reporter" />,
  LazyProfileView: () => <div data-testid="profile" />,
  LazyProfilesGrid: () => <div data-testid="profiles-grid" />,
}));
vi.mock('./components/results/SectionSelector', () => ({ SectionSelector: () => <div /> }));
vi.mock('./components/export/ExportPanel', () => ({ ExportPanel: () => <div data-testid="export-panel" /> }));

import App from './App';
import { useSession } from './stores/session';

const testI18n = i18n.createInstance();
void testI18n.use(initReactI18next).init({ lng: 'es', resources: { es: { translation: es } }, initAsync: false });

const NOTICE_TEXT = 'No se pudo restaurar la sesión indicada';
const CLOSE_NAME = 'Cerrar aviso';

function renderApp(sessionRestoreFailed: boolean) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <I18nextProvider i18n={testI18n}>
      <QueryClientProvider client={queryClient}><App sessionRestoreFailed={sessionRestoreFailed} /></QueryClientProvider>
    </I18nextProvider>,
  );
}

describe('App session restore notice', () => {
  beforeEach(() => {
    apiState.sections = [];
    apiState.status = undefined;
    apiState.startDemo.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    useSession.getState().reset();
  });

  it('closes the AI-first notice from its close button', async () => {
    vi.stubEnv('VITE_AI_CHAT', 'true');
    vi.stubEnv('VITE_AI_FIRST', 'true');
    const user = userEvent.setup();
    renderApp(true);
    const notice = await screen.findByRole('alert');
    expect(notice).toHaveTextContent(NOTICE_TEXT);
    await user.click(screen.getByRole('button', { name: CLOSE_NAME }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the AI-first notice below the 4rem header', async () => {
    vi.stubEnv('VITE_AI_CHAT', 'true');
    vi.stubEnv('VITE_AI_FIRST', 'true');
    renderApp(true);
    const notice = await screen.findByRole('alert');
    expect(notice.className).toContain('top-[4.5rem]');
    expect(notice.className).not.toMatch(/(^|\s)top-2(\s|$)/);
  });

  it('closes the classic-mode notice from its close button', async () => {
    const user = userEvent.setup();
    renderApp(true);
    const notice = await screen.findByRole('alert');
    expect(notice).toHaveTextContent(NOTICE_TEXT);
    await user.click(screen.getByRole('button', { name: CLOSE_NAME }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows no notice when the session restored correctly', () => {
    renderApp(false);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: CLOSE_NAME })).not.toBeInTheDocument();
  });
});
