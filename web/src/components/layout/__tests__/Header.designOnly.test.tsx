import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import es from '../../../locales/es.json';
import { useSession } from '../../../stores/session';

const apiState = vi.hoisted(() => ({
  sections: [] as { id: string; name?: string }[],
  results: undefined as { section: string }[] | undefined,
  status: undefined as { status: string } | undefined,
}));

vi.mock('../../../api/hooks', () => ({
  useSections: () => ({ data: apiState.sections }),
  useResults: () => ({ data: apiState.results }),
  useProcessStatus: () => ({ data: apiState.status }),
}));

import { Header } from '../Header';

const i18n = createInstance();
void i18n.init({ lng: 'es', resources: { es: { translation: es } }, initAsync: false });

function renderHeader() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}><Header /></QueryClientProvider>
    </I18nextProvider>,
  );
}

function exportButton() {
  return screen.getByRole('button', { name: 'Exportar' });
}

beforeEach(() => {
  useSession.getState().reset();
  apiState.sections = [];
  apiState.results = undefined;
  apiState.status = undefined;
});

describe('Header with partial surfaces and export availability', () => {
  it('shows the design-only status and disables export', () => {
    useSession.setState({ designMeshId: 'design', topoMeshId: null });
    renderHeader();
    expect(screen.getByRole('status')).toHaveTextContent('Diseño cargado');
    expect(exportButton()).toBeDisabled();
    expect(exportButton()).toHaveAttribute('aria-disabled', 'true');
  });

  it('shows the topography-only status and disables export', () => {
    useSession.setState({ designMeshId: null, topoMeshId: 'topo' });
    renderHeader();
    expect(screen.getByRole('status')).toHaveTextContent('Topografía cargada');
    expect(exportButton()).toBeDisabled();
    expect(exportButton()).toHaveAttribute('aria-disabled', 'true');
  });

  it('keeps the empty status for a new session and disables export', () => {
    renderHeader();
    expect(screen.getByRole('status')).toHaveTextContent('Sin datos');
    expect(exportButton()).toBeDisabled();
  });

  it('enables export without aria-disabled when the analysis is complete', () => {
    useSession.setState({ designMeshId: 'design', topoMeshId: 'topo' });
    apiState.sections = [{ id: 'section-1', name: 'S-01' }];
    apiState.results = [{ section: 'S-01' }];
    apiState.status = { status: 'complete' };
    renderHeader();
    expect(screen.getByRole('status')).toHaveTextContent('Análisis completo');
    expect(exportButton()).toBeEnabled();
    expect(exportButton()).not.toHaveAttribute('aria-disabled');
  });
});
