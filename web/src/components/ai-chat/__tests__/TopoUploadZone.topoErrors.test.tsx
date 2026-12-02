/**
 * F68AC-01 / F68BC-02 — TopoUploadZone (chat) traduce los códigos C13 del servidor
 * (`process_running` incluido) en el registro local, la subida, la confirmación DXF
 * y la inspección DXF; nunca muestra el texto crudo en inglés si el código es conocido.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const { mockGet, mockPost, mockDelete, mockLoadFile, mockClear } = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockPost: vi.fn(),
  mockDelete: vi.fn(),
  mockLoadFile: vi.fn(),
  mockClear: vi.fn(),
}));

vi.mock('../../../localTopo/controller', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../localTopo/controller')>()),
  getLocalTopoController: () => ({
    loadFile: (...args: unknown[]) => mockLoadFile(...args),
    clear: (...args: unknown[]) => mockClear(...args),
  }),
}));

vi.mock('../../../api/client', () => ({
  default: {
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
    delete: (...args: unknown[]) => mockDelete(...args),
    defaults: { baseURL: '/api/v1' },
  },
  getSessionId: () => 'sess-topo-errors',
}));

import { TopoUploadZone } from '../TopoUploadZone';
import { useAIChat } from '../../../stores/aiChat';
import { useSession } from '../../../stores/session';
import { useLocalTopo } from '../../../stores/localTopo';
import { setTopoModeForTests } from '../../../localTopo/mode';
import type { LoadFileResult } from '../../../localTopo/contract';
import es from '../../../locales/es.json';
import { initChatI18n, renderWithProviders } from './chatTestUtils';

const RAW_ENGLISH = 'Analysis is running; wait for it to finish before changing the topography';
const RUNNING_TEXT = es.wizard.hint_step4_running;

function conflict(code: string, message = RAW_ENGLISH) {
  return { response: { status: 409, data: { detail: { code, message } } } };
}

function selectFile(name: string, content = 'mesh-bytes'): File {
  const file = new File([content], name, { type: 'application/octet-stream' });
  const input = document.querySelector(
    '[data-slot="ai-chat-upload-zone"] input[type="file"]',
  ) as HTMLInputElement;
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return file;
}

function noRawText() {
  expect(screen.queryByText(new RegExp(RAW_ENGLISH.slice(0, 20)))).not.toBeInTheDocument();
  expect(screen.queryByText(es.aiChat.upload.failed)).not.toBeInTheDocument();
}

const INSPECTED = {
  upload_id: 'upl_pr',
  filename: 'plano.dxf',
  declared_units: 6,
  layers: [
    { name: '3DFACES', n_faces: 5, n_vertices: 20, bounds: { xmin: 0, xmax: 10, ymin: 0, ymax: 10, zmin: 1000, zmax: 1010 } },
  ],
  entity_counts: { LINE: 4 },
  warnings: [],
};

beforeEach(() => {
  window.localStorage.clear();
  mockGet.mockReset();
  mockPost.mockReset();
  mockDelete.mockReset();
  mockLoadFile.mockReset();
  mockClear.mockReset();
  mockClear.mockResolvedValue(undefined);
  setTopoModeForTests('server');
  useLocalTopo.getState().reset();
  useLocalTopo.getState().setUploadToServer(false);
  initChatI18n();
  useAIChat.getState().reset();
  useSession.getState().reset();
  useSession.setState({ designMeshId: null, topoMeshId: null });
});

describe('TopoUploadZone — códigos C13 traducidos (F68AC-01 / F68BC-02)', () => {
  it('registro local: process_running del controlador se muestra traducido', async () => {
    setTopoModeForTests('local');
    mockLoadFile.mockResolvedValue({
      status: 'error',
      error: { code: 'process_running', message: 'x' },
    } satisfies LoadFileResult);
    renderWithProviders(<TopoUploadZone />);
    selectFile('topo.stl');
    expect(await screen.findByRole('alert')).toHaveTextContent(RUNNING_TEXT);
    expect(screen.queryByTestId('ai-chat-local-unsupported')).toBeNull();
    expect(screen.queryByTestId('ai-chat-replace-warning')).toBeNull();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('registro local: un código C13 con clave propia usa su texto y no el genérico', async () => {
    setTopoModeForTests('local');
    mockLoadFile.mockResolvedValue({
      status: 'error',
      error: { code: 'topo_fingerprint_mismatch', message: 'x' },
    } satisfies LoadFileResult);
    renderWithProviders(<TopoUploadZone />);
    selectFile('topo.stl');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      es.localTopo.sync.error.topo_fingerprint_mismatch,
    );
  });

  it('subida al servidor: el 409 {code, message} process_running se muestra traducido', async () => {
    mockPost.mockRejectedValue(conflict('process_running'));
    renderWithProviders(<TopoUploadZone />);
    selectFile('topo.stl');
    expect(await screen.findByRole('alert')).toHaveTextContent(RUNNING_TEXT);
    noRawText();
    expect(useSession.getState().topoMeshId).toBeNull();
    expect(mockClear).not.toHaveBeenCalled();
  });

  it('subida de DISEÑO: el 409 process_running también se traduce', async () => {
    mockPost.mockRejectedValue(conflict('process_running'));
    renderWithProviders(<TopoUploadZone />);
    await userEvent.click(screen.getByTestId('ai-chat-upload-type-design'));
    selectFile('diseno.stl');
    expect(await screen.findByRole('alert')).toHaveTextContent(RUNNING_TEXT);
    noRawText();
  });

  it('un detail de texto del servidor sigue mostrándose tal cual', async () => {
    mockPost.mockRejectedValue({ response: { status: 400, data: { detail: 'Archivo corrupto' } } });
    renderWithProviders(<TopoUploadZone />);
    selectFile('topo.stl');
    expect(await screen.findByRole('alert')).toHaveTextContent('Archivo corrupto');
  });

  it('un objeto con código desconocido conserva su message; sin message cae en el aviso genérico', async () => {
    mockPost.mockRejectedValueOnce(conflict('otro_codigo', 'mensaje X'));
    renderWithProviders(<TopoUploadZone />);
    selectFile('topo.stl');
    expect(await screen.findByRole('alert')).toHaveTextContent('mensaje X');

    mockPost.mockRejectedValueOnce({ response: { status: 500, data: { detail: { code: 'raro' } } } });
    selectFile('topo2.stl');
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(es.aiChat.upload.failed));
  });

  it('inspección DXF: el 409 process_running se muestra traducido', async () => {
    mockPost.mockRejectedValue(conflict('process_running'));
    renderWithProviders(<TopoUploadZone />);
    selectFile('plano.dxf');
    expect(await screen.findByRole('alert')).toHaveTextContent(RUNNING_TEXT);
    noRawText();
  });

  it('confirmación DXF: el 409 process_running se muestra traducido y no se fija la malla', async () => {
    mockPost.mockImplementation(async (url: string) => {
      if (url === '/meshes/dxf/inspect') return { data: INSPECTED };
      throw conflict('process_running');
    });
    renderWithProviders(<TopoUploadZone />);
    selectFile('plano.dxf');
    await screen.findByRole('dialog');
    const confirmButton = await waitFor(() => {
      const button = screen.getByText('Confirmar importación') as HTMLButtonElement;
      if (button.disabled) throw new Error('confirm still disabled');
      return button;
    });
    await userEvent.click(confirmButton);
    await waitFor(() => expect(mockPost.mock.calls[1]?.[0]).toBe('/meshes/dxf/confirm'));
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some((a) => a.textContent?.includes(RUNNING_TEXT))).toBe(true);
    noRawText();
    expect(useSession.getState().topoMeshId).toBeNull();
    expect(mockClear).not.toHaveBeenCalled();
  });
});
