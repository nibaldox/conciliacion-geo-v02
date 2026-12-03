/**
 * F68B-08 — aviso no bloqueante (con reintento) cuando la sincronización de perfiles en
 * segundo plano (`useTopoSync`) termina en error.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import i18n from 'i18next';
import es from './locales/es.json';

const syncState = vi.hoisted(() => ({
  error: null as { code: string; message: string } | null,
  retry: vi.fn<() => Promise<unknown>>(),
}));

vi.mock('./components/layout/AppLayout', () => ({
  AppLayout: ({ children, banner }: { children: React.ReactNode; banner?: React.ReactNode }) => <>{banner}{children}</>,
}));
vi.mock('./components/ErrorBoundary', () => ({ ErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('./api/hooks', () => ({
  useSections: () => ({ data: [] }),
  useProcessStatus: () => ({ data: undefined }),
}));
vi.mock('./localTopo/useTopoSync', () => ({
  useTopoSync: () => ({
    sync: { state: syncState.error ? 'error' : 'idle', done: 0, total: 0 },
    error: syncState.error,
    retry: syncState.retry,
  }),
}));
vi.mock('./components/demo/TryDemoButton', () => ({ useStartDemo: () => vi.fn() }));
vi.mock('./components/lazy', () => ({
  LazyMesh3DViewer: () => <div />,
  LazyResultsTable: () => <div />,
  LazyDashboard: () => <div />,
  LazyBlastCorrelation: () => <div />,
  LazyBlastWorkspace: () => <div />,
  LazyAIReporter: () => <div />,
  LazyProfileView: () => <div />,
  LazyProfilesGrid: () => <div />,
}));
vi.mock('./components/results/SectionSelector', () => ({ SectionSelector: () => <div /> }));
vi.mock('./components/export/ExportPanel', () => ({ ExportPanel: () => <div /> }));

import App from './App';
import { initialLocalTopoState, useLocalTopo } from './stores/localTopo';
import { useSession } from './stores/session';

const testI18n = i18n.createInstance();
void testI18n.use(initReactI18next).init({ lng: 'es', resources: { es: { translation: es } }, initAsync: false });

function renderApp() {
  return render(
    <I18nextProvider i18n={testI18n}>
      <QueryClientProvider client={new QueryClient()}><App /></QueryClientProvider>
    </I18nextProvider>,
  );
}

const noticeNode = () => document.querySelector('[data-slot="topo-sync-notice"]');

function setReady() {
  act(() => {
    useLocalTopo.setState({ ...initialLocalTopoState, status: 'ready', sha256: 'a'.repeat(64), handle: 1, persisted: 'stored' });
  });
}

describe('App — aviso de fallo de la sincronización de perfiles', () => {
  beforeEach(() => {
    syncState.error = null;
    syncState.retry.mockReset();
    syncState.retry.mockResolvedValue(null);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    useLocalTopo.getState().reset();
    useSession.getState().reset();
  });

  it('sin error no pinta aviso', () => {
    setReady();
    renderApp();
    expect(noticeNode()).toBeNull();
  });

  it('con la topografía lista y un error de sincronización muestra el texto de la tabla y no bloquea', async () => {
    syncState.error = { code: 'profile_rejected', message: 'texto del cliente' };
    setReady();
    renderApp();

    await waitFor(() => expect(noticeNode()).not.toBeNull());
    expect(noticeNode()).toHaveTextContent(es.localTopo.sync.error.profile_rejected);
    expect(noticeNode()).not.toHaveTextContent('texto del cliente');
    expect(noticeNode()).toHaveAttribute('role', 'status');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('un código sin clave propia usa el texto genérico', async () => {
    syncState.error = { code: 'sync_failed', message: 'x' };
    setReady();
    renderApp();
    await waitFor(() => expect(noticeNode()).toHaveTextContent(es.localTopo.error.generic));
  });

  it('«Reintentar» llama a retry de la sincronización', async () => {
    syncState.error = { code: 'plan_grid_invalid', message: 'x' };
    setReady();
    renderApp();
    await waitFor(() => expect(noticeNode()).not.toBeNull());

    await userEvent.click(screen.getByRole('button', { name: 'Reintentar' }));

    expect(syncState.retry).toHaveBeenCalledTimes(1);
  });

  it('el aviso se retira si la topografía deja de estar lista (la sincronización se desmonta)', async () => {
    syncState.error = { code: 'profile_rejected', message: 'x' };
    setReady();
    renderApp();
    await waitFor(() => expect(noticeNode()).not.toBeNull());

    act(() => useLocalTopo.getState().reset());

    await waitFor(() => expect(noticeNode()).toBeNull());
  });

  it('también aparece en el banner del modo AI-first', async () => {
    vi.stubEnv('VITE_AI_CHAT', 'true');
    vi.stubEnv('VITE_AI_FIRST', 'true');
    syncState.error = { code: 'profile_rejected', message: 'x' };
    setReady();
    renderApp();
    await waitFor(() => expect(noticeNode()).not.toBeNull());
  });
});
