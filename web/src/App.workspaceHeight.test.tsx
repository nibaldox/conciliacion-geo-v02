import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import i18n from 'i18next';
import es from './locales/es.json';

const apiState = vi.hoisted(() => ({
  sections: [] as { id: string }[],
  status: undefined as { status: string } | undefined,
}));

vi.mock('./components/layout/AppLayout', () => ({
  AppLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('./components/ErrorBoundary', () => ({ ErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('./api/hooks', () => ({
  useSections: () => ({ data: apiState.sections }),
  useResults: () => ({ data: undefined }),
  useProcessStatus: () => ({ data: apiState.status }),
}));
vi.mock('./components/demo/TryDemoButton', () => ({ useStartDemo: () => () => undefined }));
vi.mock('./components/lazy', () => ({
  LazyMesh3DViewer: () => <div data-testid="mesh-viewer" />,
  LazyResultsTable: () => <div data-testid="results-table" />,
  LazyDashboard: () => <div data-testid="dashboard" />,
  LazyBlastCorrelation: () => <div data-testid="blast-correlation" />,
  LazyBlastWorkspace: () => <div data-testid="blast-workspace" />,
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

function renderApp() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <I18nextProvider i18n={testI18n}>
      <QueryClientProvider client={queryClient}><App /></QueryClientProvider>
    </I18nextProvider>,
  );
}

describe('App workspace height chain', () => {
  beforeEach(() => {
    apiState.sections = [{ id: 'section-1' }];
    apiState.status = { status: 'complete' };
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    useSession.getState().reset();
  });

  it.each([
    ['clásico', 'false'],
    ['AI-first', 'true'],
  ])('sizes the blast view from the block workspace-view (%s)', async (_, aiFirst) => {
    vi.stubEnv('VITE_AI_CHAT', aiFirst);
    vi.stubEnv('VITE_AI_FIRST', aiFirst);
    useSession.setState({ activeWorkspaceView: 'blast', designMeshId: 'design', topoMeshId: 'topo' });
    renderApp();

    const blastWorkspace = await screen.findByTestId('blast-workspace');
    const workspaceView = blastWorkspace.closest('.workspace-view');
    const viewRoot = blastWorkspace.parentElement;

    expect(workspaceView).toHaveClass('h-full', 'min-h-0');
    expect(viewRoot?.parentElement).toBe(workspaceView);
    expect(viewRoot).toHaveClass('h-full', 'min-h-0', 'flex', 'flex-col');
    expect(viewRoot).not.toHaveClass('flex-1');
  });
});
