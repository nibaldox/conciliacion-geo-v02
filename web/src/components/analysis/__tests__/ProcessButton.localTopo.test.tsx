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
const GENERIC = 'No se pudo procesar la topografía en este equipo.';
const OUT_OF_MEMORY = 'Memoria insuficiente en este equipo.';
const ENGINE = 'Este navegador no puede ejecutar el motor local.';
const RUNNING = 'Análisis en curso…';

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
        wizard: { hint_step4_running: RUNNING },
        localTopo: {
          process: { blocked: BLOCKED },
          sync: { error: { topo_fingerprint_mismatch: MISMATCH } },
          error: { generic: GENERIC, out_of_memory: OUT_OF_MEMORY, engine_unavailable: ENGINE },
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

  it('sync_failed (código local sin clave propia) muestra localTopo.error.generic y no su detail.message (W9C-01)', () => {
    mockMutation({ response: { data: { detail: { code: 'sync_failed', message: 'No se pudo sincronizar.' } } } });
    renderButton();
    expect(screen.getByText(new RegExp(GENERIC))).toBeTruthy();
    expect(screen.queryByText(/No se pudo sincronizar\./)).toBeNull();
  });

  it('out_of_memory y engine_unavailable muestran sus claves localTopo.error.* (W9C-01)', () => {
    mockMutation({ response: { data: { detail: { code: 'out_of_memory', message: 'texto del cliente' } } } });
    const first = renderButton();
    expect(screen.getByText(new RegExp(OUT_OF_MEMORY))).toBeTruthy();
    expect(screen.queryByText(/texto del cliente/)).toBeNull();
    first.unmount();

    mockMutation({ response: { data: { detail: { code: 'engine_unavailable', message: 'otro texto' } } } });
    renderButton();
    expect(screen.getByText(new RegExp(ENGINE))).toBeTruthy();
    expect(screen.queryByText(/otro texto/)).toBeNull();
  });

  it('un código local sin clave propia (non_finite_coordinates) usa localTopo.error.generic (W9C-01)', () => {
    mockMutation({ response: { data: { detail: { code: 'non_finite_coordinates', message: 'índice fuera de rango' } } } });
    renderButton();
    expect(screen.getByText(new RegExp(GENERIC))).toBeTruthy();
    expect(screen.queryByText(/índice fuera de rango/)).toBeNull();
  });

  it('F68D-05: 409 process_running estructurado se traduce por código y no muestra detail.message', () => {
    mockMutation({
      response: { status: 409, data: { detail: { code: 'process_running', message: 'Analysis is running' } } },
    });
    renderButton();
    expect(screen.getByText(new RegExp(RUNNING))).toBeTruthy();
    expect(screen.queryByText(/Analysis is running/)).toBeNull();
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
