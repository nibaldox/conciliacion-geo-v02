/**
 * F68AC-06 — `running` (estado inicial atómico del servidor: otra pestaña o el agente IA
 * ya lanzó el análisis) cuenta como ocupado igual que `processing`: el botón queda
 * deshabilitado (sin un segundo POST /process) y la barra usa el color normal, no el de error.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import i18n from 'i18next';

vi.mock('../../../api/hooks', () => ({
  useProcess: vi.fn(),
  useProcessStatus: vi.fn(),
  useSettings: vi.fn(),
}));

import { ProcessButton } from '../ProcessButton';
import { ProcessProgress } from '../ProcessProgress';
import { useProcess, useProcessStatus, useSettings } from '../../../api/hooks';

const useProcessMock = vi.mocked(useProcess);
const useProcessStatusMock = vi.mocked(useProcessStatus);
const useSettingsMock = vi.mocked(useSettings);

void i18n.use(initReactI18next).init({
  lng: 'es',
  fallbackLng: 'es',
  resources: {
    es: {
      translation: {
        step3: {
          running: 'Procesando…',
          start_processing: '▶ Iniciar Procesamiento',
          processing_section: 'Sección {{current}} de {{total}}',
          n_completed: '{{completed}} de {{total}}',
          error: 'Error',
        },
      },
    },
  },
  interpolation: { escapeValue: false },
});

function statusQuery(status: string) {
  return {
    data: {
      status,
      current_section: 'S1',
      total_sections: 4,
      completed_sections: 1,
      n_results: 0,
    },
  } as unknown as ReturnType<typeof useProcessStatus>;
}

function wrap(ui: React.ReactElement) {
  const qc = new QueryClient();
  return render(
    <QueryClientProvider client={qc}>
      <I18nextProvider i18n={i18n}>{ui}</I18nextProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  useProcessMock.mockReturnValue({
    mutate: vi.fn(),
    isPending: false,
    isError: false,
    error: null,
  } as unknown as ReturnType<typeof useProcess>);
  useSettingsMock.mockReturnValue({ data: undefined } as unknown as ReturnType<typeof useSettings>);
});

describe.each(['running', 'processing'])('estado %s del servidor', (state) => {
  it('ProcessButton queda deshabilitado y muestra «Procesando…»', () => {
    useProcessStatusMock.mockReturnValue(statusQuery(state));
    wrap(<ProcessButton />);
    const button = screen.getByRole('button');
    expect(button).toBeDisabled();
    expect(button).toHaveTextContent('Procesando…');
  });

  it('ProcessProgress muestra la sección en curso y la barra con el color normal', () => {
    useProcessStatusMock.mockReturnValue(statusQuery(state));
    const { container } = wrap(<ProcessProgress />);
    expect(screen.getByText('Sección S1 de 4')).toBeInTheDocument();
    const bar = container.querySelector<HTMLElement>('div.h-full.rounded-full');
    expect(bar?.style.backgroundColor).toBe('var(--color-mine-blue)');
  });
});

describe('estado idle', () => {
  it('ProcessButton queda habilitado', () => {
    useProcessStatusMock.mockReturnValue(statusQuery('idle'));
    wrap(<ProcessButton />);
    expect(screen.getByRole('button')).toBeEnabled();
    expect(screen.getByRole('button')).toHaveTextContent('▶ Iniciar Procesamiento');
  });
});
