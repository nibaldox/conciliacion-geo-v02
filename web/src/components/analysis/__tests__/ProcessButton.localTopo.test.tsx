// @vitest-environment jsdom
/**
 * F4.7 — `ProcessButton` reconoce `detail.code` del 409 `topo_profiles_missing`
 * y muestra `localTopo.process.blocked`; el resto de motivos no cambia.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { createInstance } from 'i18next';
import { initReactI18next } from 'react-i18next';

vi.mock('../../../api/hooks', () => ({
  useProcess: vi.fn(),
  useProcessStatus: vi.fn(),
  useSettings: vi.fn(),
}));

import { ProcessButton } from '../ProcessButton';
import { useProcess, useProcessStatus, useSettings } from '../../../api/hooks';

const MISMATCH = 'La topografía de este equipo no coincide con la registrada en el servidor.';
const BLOCKED = 'Faltan perfiles de topografía. Cargue la topografía en este equipo para continuar.';

const i18n = createInstance();
void i18n.use(initReactI18next).init({
  lng: 'es',
  fallbackLng: 'es',
  resources: {
    es: {
      translation: {
        step3: {
          running: 'Procesando…',
          start_processing: 'Iniciar',
          error_title: 'Error en el procesamiento',
          error_detail: 'Hubo un error al procesar las secciones.',
          error_reason_label: 'Motivo:',
          retry: 'Reintentar',
        },
        localTopo: {
          process: { blocked: BLOCKED },
          sync: { error: { topo_fingerprint_mismatch: MISMATCH } },
        },
      },
    },
  },
  interpolation: { escapeValue: false },
});

function mockMutation(error: unknown) {
  vi.mocked(useProcess).mockReturnValue({
    mutate: vi.fn(),
    isPending: false,
    isError: true,
    error,
  } as unknown as ReturnType<typeof useProcess>);
}

function renderButton() {
  return render(
    <I18nextProvider i18n={i18n}>
      <ProcessButton />
    </I18nextProvider>,
  );
}

beforeEach(() => {
  vi.mocked(useProcessStatus).mockReturnValue({ data: { status: 'idle' } } as unknown as ReturnType<typeof useProcessStatus>);
  vi.mocked(useSettings).mockReturnValue({ data: undefined } as unknown as ReturnType<typeof useSettings>);
});

describe('ProcessButton con topografía local', () => {
  it('traduce detail.code = topo_profiles_missing a localTopo.process.blocked', () => {
    mockMutation({ response: { status: 409, data: { detail: { code: 'topo_profiles_missing', missing: ['a'] } } } });
    renderButton();
    expect(screen.getByText(new RegExp(BLOCKED))).toBeTruthy();
  });

  it('el código tiene prioridad sobre un detail.message en el mismo objeto', () => {
    mockMutation({
      response: { data: { detail: { code: 'topo_profiles_missing', message: 'texto del servidor' } } },
    });
    renderButton();
    expect(screen.getByText(new RegExp(BLOCKED))).toBeTruthy();
    expect(screen.queryByText(/texto del servidor/)).toBeNull();
  });

  it('un detail.message sin código conocido sigue mostrándose', () => {
    mockMutation({ response: { data: { detail: { code: 'otro', message: 'mensaje X' } } } });
    renderButton();
    expect(screen.getByText(/mensaje X/)).toBeTruthy();
  });

  it('un código de sincronización con clave localTopo.sync.error.<code> muestra su texto (W9-01)', () => {
    mockMutation({
      response: { data: { detail: { code: 'topo_fingerprint_mismatch', message: 'texto en inglés del cliente' } } },
    });
    renderButton();
    expect(screen.getByText(new RegExp(MISMATCH))).toBeTruthy();
    expect(screen.queryByText(/texto en inglés del cliente/)).toBeNull();
  });

  it('un código de sincronización sin clave usa su message (W9-01)', () => {
    mockMutation({ response: { data: { detail: { code: 'sync_failed', message: 'No se pudo sincronizar.' } } } });
    renderButton();
    expect(screen.getByText(/No se pudo sincronizar\./)).toBeTruthy();
  });

  it('un detail de texto sigue mostrándose', () => {
    mockMutation({ response: { data: { detail: 'No hay secciones' } } });
    renderButton();
    expect(screen.getByText(/No hay secciones/)).toBeTruthy();
  });

  it('un código desconocido sin mensaje cae al texto genérico', () => {
    mockMutation({ response: { data: { detail: { code: 'otro' } } } });
    renderButton();
    expect(screen.getByText(/Hubo un error al procesar las secciones\./)).toBeTruthy();
  });
});
