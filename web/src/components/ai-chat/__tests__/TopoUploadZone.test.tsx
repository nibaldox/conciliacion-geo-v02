import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import userEvent from '@testing-library/user-event';

const { mockGet, mockPost, mockDelete, mockGetSessionId, mockLoadFile, mockClear } = vi.hoisted(() => ({
  mockGet: vi.fn(),
  mockPost: vi.fn(),
  mockDelete: vi.fn(),
  mockGetSessionId: vi.fn(() => 'sess-upload'),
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
  getSessionId: () => mockGetSessionId(),
}));

import { TopoUploadZone } from '../TopoUploadZone';
import { useAIChat } from '../../../stores/aiChat';
import { useSession } from '../../../stores/session';
import { useLocalTopo } from '../../../stores/localTopo';
import { setTopoModeForTests } from '../../../localTopo/mode';
import { UPLOAD_TO_SERVER_STORAGE_KEY, type LoadFileResult } from '../../../localTopo/contract';
import type { LoadedTopo } from '../../../engine/contract';
import { initChatI18n, renderWithProviders } from './chatTestUtils';

const EXISTING_INFO = {
  id: 'mesh-existing',
  type: 'topo',
  n_vertices: 10,
  n_faces: 12,
  bounds: { xmin: 0, xmax: 100, ymin: 0, ymax: 200, zmin: 1000, zmax: 1050 },
  filename: 'topo_anterior.stl',
  uploaded_at: '2026-11-09T00:00:00Z',
};

const UPLOAD_RESULT = {
  mesh_id: 'mesh-new',
  n_vertices: 1000,
  n_faces: 1996,
  bounds: { xmin: 0, xmax: 200, ymin: 0, ymax: 200, zmin: 995, zmax: 1060 },
};

function selectFile(name: string, content = 'mesh-bytes'): File {
  const file = new File([content], name, { type: 'application/octet-stream' });
  const input = document.querySelector(
    '[data-slot="ai-chat-upload-zone"] input[type="file"]',
  ) as HTMLInputElement;
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return file;
}

beforeEach(() => {
  window.localStorage.clear();
  mockGet.mockReset();
  mockPost.mockReset();
  mockDelete.mockReset();
  mockLoadFile.mockReset();
  mockClear.mockReset();
  mockClear.mockResolvedValue(undefined);
  setTopoModeForTests(null);
  useLocalTopo.getState().reset();
  useLocalTopo.getState().setUploadToServer(false);
  initChatI18n();
  useAIChat.getState().reset();
  useSession.getState().reset();
  useSession.setState({ designMeshId: null, topoMeshId: null });
});

describe('TopoUploadZone — same-role replacement warning', () => {
  it('warns inline and requires an explicit confirmation BEFORE uploading over a same-role mesh', async () => {
    useSession.setState({ topoMeshId: 'mesh-existing' });
    mockGet.mockResolvedValue({ data: EXISTING_INFO });
    renderWithProviders(<TopoUploadZone />);

    selectFile('nueva_topo.stl');

    const warning = await screen.findByTestId('ai-chat-replace-warning');
    expect(warning).toHaveTextContent('reemplazará la malla de Topografía');
    await waitFor(() => expect(warning).toHaveTextContent('topo_anterior.stl'));
    expect(mockPost).not.toHaveBeenCalled();

    mockPost.mockResolvedValueOnce({ data: UPLOAD_RESULT });
    await userEvent.click(screen.getByTestId('ai-chat-replace-confirm'));

    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    const [url] = mockPost.mock.calls[0] as unknown as [string];
    expect(url).toBe('/meshes/upload');

    await waitFor(() =>
      expect(useSession.getState().topoMeshId).toBe('mesh-new'),
    );
    const observation = useAIChat
      .getState()
      .messages.find((m) => m.kind === 'observation');
    expect(observation).toMatchObject({ kind: 'observation' });
    expect(observation?.kind === 'observation' && observation.text).toContain('mesh_id=mesh-new');
    expect(observation?.kind === 'observation' && observation.text).toContain('1.000');
    expect(observation?.kind === 'observation' && observation.text).toContain('1.996');
    expect(observation?.kind === 'observation' && observation.text).toContain('995.0–1060.0 m');
  });

  it('cancel keeps the pending file un-submitted', async () => {
    useSession.setState({ topoMeshId: 'mesh-existing' });
    mockGet.mockResolvedValue({ data: EXISTING_INFO });
    renderWithProviders(<TopoUploadZone />);
    selectFile('nueva_topo.stl');
    await screen.findByTestId('ai-chat-replace-warning');
    await userEvent.click(screen.getByTestId('ai-chat-replace-cancel'));
    expect(mockPost).not.toHaveBeenCalled();
    expect(screen.queryByTestId('ai-chat-replace-warning')).toBeNull();
  });

  it('uploads directly when the role is empty (no warning)', async () => {
    mockPost.mockResolvedValueOnce({ data: UPLOAD_RESULT });
    renderWithProviders(<TopoUploadZone />);
    selectFile('topo_fresca.stl');
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('ai-chat-replace-warning')).toBeNull();
    await waitFor(() =>
      expect(useSession.getState().topoMeshId).toBe('mesh-new'),
    );
  });

  it('rejects unsupported extensions before any request', async () => {
    renderWithProviders(<TopoUploadZone />);
    selectFile('informe.pdf');
    expect(await screen.findByRole('alert')).toHaveTextContent('Formato no soportado');
    expect(mockPost).not.toHaveBeenCalled();
  });
});

describe('TopoUploadZone — DXF flow and data hygiene', () => {
  it('routes DXF through inspect + dialog + confirm and injects the observation', async () => {
    mockPost
      .mockResolvedValueOnce({
        data: {
          upload_id: 'upl_1',
          filename: 'plano.dxf',
          declared_units: 6,
          layers: [
            { name: '3DFACES', n_faces: 5, n_vertices: 20, bounds: { xmin: 0, xmax: 10, ymin: 0, ymax: 10, zmin: 1000, zmax: 1010 } },
          ],
          entity_counts: { LINE: 4 },
          warnings: [],
        },
      })
      .mockResolvedValueOnce({
        data: { ...UPLOAD_RESULT, import_report: { selected_layers: ['3DFACES'], scale_factor: 1, warnings: [] } },
      });
    renderWithProviders(<TopoUploadZone />);
    selectFile('plano.dxf');
    await waitFor(() =>
      expect(mockPost.mock.calls[0]?.[0]).toBe('/meshes/dxf/inspect'),
    );
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('plano.dxf');
    const confirmButton = await waitFor(() => {
      const button = screen.getByText('Confirmar importación') as HTMLButtonElement;
      if (button.disabled) throw new Error('confirm still disabled');
      return button;
    });
    await userEvent.click(confirmButton);
    await waitFor(() =>
      expect(mockPost.mock.calls[1]?.[0]).toBe('/meshes/dxf/confirm'),
    );
    await waitFor(() =>
      expect(useSession.getState().topoMeshId).toBe('mesh-new'),
    );
    const observation = useAIChat
      .getState()
      .messages.find((m) => m.kind === 'observation');
    expect(observation?.kind === 'observation' && observation.text).toContain('mesh_id=mesh-new');
  });

  it('never persists the file blob or its content (localStorage stays empty of payload)', async () => {
    mockPost.mockResolvedValueOnce({ data: UPLOAD_RESULT });
    renderWithProviders(<TopoUploadZone />);
    const payload = 'TOPO-SECRET-BYTES-41MB';
    selectFile('topo_grande.stl', payload);
    await waitFor(() =>
      expect(useSession.getState().topoMeshId).toBe('mesh-new'),
    );
    const stored = JSON.stringify({ ...window.localStorage });
    expect(stored).not.toContain(payload);
    expect(stored).not.toContain('topo_grande');
    const storeJson = JSON.stringify(useAIChat.getState().messages);
    expect(storeJson).not.toContain(payload);
    expect(screen.queryByTestId('ai-chat-replace-warning')).toBeNull();
  });
});

const LOCAL_SHA = 'a'.repeat(64);

function infoOf(sha256: string, nFaces: number): LoadedTopo {
  return {
    handle: 1,
    sha256,
    hashBackend: 'subtle',
    sizeBytes: 84,
    nVertices: 3000,
    nFaces,
    bounds: { xmin: 0, xmax: 50, ymin: 0, ymax: 60, zmin: 900, zmax: 950 },
  };
}

/** Simula un `loadFile` exitoso: deja el store en `ready` y `topoMeshId` local. */
function loadFileSucceeds(): void {
  mockLoadFile.mockImplementation(async (file: File): Promise<LoadFileResult> => {
    const info = infoOf(LOCAL_SHA, 6000);
    useLocalTopo.getState().patch({
      status: 'ready',
      sha256: LOCAL_SHA,
      filename: file.name,
      handle: 1,
      info,
    });
    useSession.getState().setTopoMeshId(`local:${LOCAL_SHA}`);
    return { status: 'ready', info };
  });
}

/** Simula un `loadFile` que falla con un código del controlador. */
function loadFileFails(code: string): void {
  mockLoadFile.mockImplementation(async (): Promise<LoadFileResult> => {
    useLocalTopo.getState().patch({ status: 'error', error: { code, message: code } });
    return { status: 'error', error: { code, message: code } };
  });
}

describe('TopoUploadZone — modo local (F5.3)', () => {
  beforeEach(() => setTopoModeForTests('local'));

  it('loads a binary STL in the browser without calling POST /meshes/upload', async () => {
    loadFileSucceeds();
    renderWithProviders(<TopoUploadZone />);
    const file = selectFile('topo_local.stl');
    await waitFor(() => expect(mockLoadFile).toHaveBeenCalledTimes(1));
    expect(mockLoadFile.mock.calls[0]?.[0]).toBe(file);
    expect(mockLoadFile.mock.calls[0]?.[1]).toMatchObject({ replaceServerMesh: false });
    await waitFor(() =>
      expect(useAIChat.getState().messages.some((m) => m.kind === 'observation')).toBe(true),
    );
    const observation = useAIChat.getState().messages.find((m) => m.kind === 'observation');
    expect(observation?.kind === 'observation' && observation.text).toContain(`mesh_id=local:${LOCAL_SHA}`);
    expect(observation?.kind === 'observation' && observation.text).toContain('6.000');
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockClear).not.toHaveBeenCalled();
    expect(useSession.getState().topoMeshId).toBe(`local:${LOCAL_SHA}`);
  });

  it('uploads the STL to the server when the manual-upload switch is on, then clears the controller', async () => {
    useLocalTopo.getState().setUploadToServer(true);
    expect(window.localStorage.getItem(UPLOAD_TO_SERVER_STORAGE_KEY)).toBe('true');
    mockPost.mockResolvedValueOnce({ data: UPLOAD_RESULT });
    renderWithProviders(<TopoUploadZone />);
    selectFile('topo_servidor.stl');
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(mockPost.mock.calls[0]?.[0]).toBe('/meshes/upload');
    expect(mockLoadFile).not.toHaveBeenCalled();
    await waitFor(() => expect(useSession.getState().topoMeshId).toBe('mesh-new'));
    expect(mockClear).toHaveBeenCalledTimes(1);
  });

  it('offers a manual upload for an ASCII STL and uploads only after confirming', async () => {
    loadFileFails('unsupported_format');
    renderWithProviders(<TopoUploadZone />);
    selectFile('ascii.stl');
    const offer = await screen.findByTestId('ai-chat-local-unsupported');
    expect(offer).toHaveTextContent('Este formato no se procesa en el navegador');
    expect(mockPost).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'Subir al servidor' }));
    const confirm = await screen.findByTestId('ai-chat-manual-upload-confirm');
    expect(confirm).toHaveTextContent('¿Enviar la topografía completa al servidor?');
    expect(mockPost).not.toHaveBeenCalled();

    mockPost.mockResolvedValueOnce({ data: UPLOAD_RESULT });
    await userEvent.click(screen.getByTestId('ai-chat-manual-upload-accept'));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(mockPost.mock.calls[0]?.[0]).toBe('/meshes/upload');
    await waitFor(() => expect(useSession.getState().topoMeshId).toBe('mesh-new'));
    expect(mockClear).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('ai-chat-manual-upload-confirm')).toBeNull();
  });

  it('cancelling the manual-upload offer sends nothing and keeps the controller untouched', async () => {
    loadFileFails('unsupported_format');
    renderWithProviders(<TopoUploadZone />);
    selectFile('ascii.stl');
    await screen.findByTestId('ai-chat-local-unsupported');
    await userEvent.click(screen.getByTestId('ai-chat-manual-upload-cancel'));
    expect(screen.queryByTestId('ai-chat-local-unsupported')).toBeNull();
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockClear).not.toHaveBeenCalled();
  });

  it('asks for confirmation before sending an .obj and never loads it locally', async () => {
    renderWithProviders(<TopoUploadZone />);
    selectFile('malla.obj');
    await screen.findByTestId('ai-chat-manual-upload-confirm');
    expect(mockLoadFile).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId('ai-chat-manual-upload-cancel'));
    expect(screen.queryByTestId('ai-chat-manual-upload-confirm')).toBeNull();
    expect(mockPost).not.toHaveBeenCalled();

    selectFile('malla.obj');
    mockPost.mockResolvedValueOnce({ data: UPLOAD_RESULT });
    await userEvent.click(await screen.findByTestId('ai-chat-manual-upload-accept'));
    await waitFor(() => expect(mockPost.mock.calls[0]?.[0]).toBe('/meshes/upload'));
    await waitFor(() => expect(mockClear).toHaveBeenCalledTimes(1));
  });

  it('asks for confirmation before inspecting a .dxf and clears the controller after the import', async () => {
    mockPost
      .mockResolvedValueOnce({
        data: {
          upload_id: 'upl_2',
          filename: 'plano.dxf',
          declared_units: 6,
          layers: [
            { name: '3DFACES', n_faces: 5, n_vertices: 20, bounds: { xmin: 0, xmax: 10, ymin: 0, ymax: 10, zmin: 1000, zmax: 1010 } },
          ],
          entity_counts: { LINE: 4 },
          warnings: [],
        },
      })
      .mockResolvedValueOnce({
        data: { ...UPLOAD_RESULT, import_report: { selected_layers: ['3DFACES'], scale_factor: 1, warnings: [] } },
      });
    renderWithProviders(<TopoUploadZone />);
    selectFile('plano.dxf');
    await screen.findByTestId('ai-chat-manual-upload-confirm');
    expect(mockPost).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId('ai-chat-manual-upload-accept'));
    await waitFor(() => expect(mockPost.mock.calls[0]?.[0]).toBe('/meshes/dxf/inspect'));
    await screen.findByRole('dialog');
    expect(mockClear).not.toHaveBeenCalled();
    const confirmButton = await waitFor(() => {
      const button = screen.getByText('Confirmar importación') as HTMLButtonElement;
      if (button.disabled) throw new Error('confirm still disabled');
      return button;
    });
    await userEvent.click(confirmButton);
    await waitFor(() => expect(mockPost.mock.calls[1]?.[0]).toBe('/meshes/dxf/confirm'));
    await waitFor(() => expect(useSession.getState().topoMeshId).toBe('mesh-new'));
    expect(mockClear).toHaveBeenCalledTimes(1);
  });

  it('keeps the replacement confirmation before the local load and then replaces the server mesh', async () => {
    useSession.setState({ topoMeshId: 'mesh-existing' });
    mockGet.mockResolvedValue({ data: EXISTING_INFO });
    loadFileSucceeds();
    renderWithProviders(<TopoUploadZone />);
    selectFile('nueva_topo.stl');
    await screen.findByTestId('ai-chat-replace-warning');
    expect(mockLoadFile).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId('ai-chat-replace-confirm'));
    await waitFor(() => expect(mockLoadFile).toHaveBeenCalledTimes(1));
    expect(mockLoadFile.mock.calls[0]?.[1]).toMatchObject({ replaceServerMesh: true });
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('asks to replace when the server reports an existing mesh the client did not know about', async () => {
    loadFileFails('topo_server_mesh_exists');
    renderWithProviders(<TopoUploadZone />);
    selectFile('topo.stl');
    await screen.findByTestId('ai-chat-replace-warning');
    expect(mockLoadFile).toHaveBeenCalledTimes(1);
    loadFileSucceeds();
    await userEvent.click(screen.getByTestId('ai-chat-replace-confirm'));
    await waitFor(() => expect(mockLoadFile).toHaveBeenCalledTimes(2));
    expect(mockLoadFile.mock.calls[1]?.[1]).toMatchObject({ replaceServerMesh: true });
  });

  it('shows the translated error for an invalid STL without offering the manual upload', async () => {
    loadFileFails('invalid_stl');
    renderWithProviders(<TopoUploadZone />);
    selectFile('roto.stl');
    expect(await screen.findByRole('alert')).toHaveTextContent('El archivo no es un STL binario válido.');
    expect(screen.queryByTestId('ai-chat-local-unsupported')).toBeNull();
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockClear).not.toHaveBeenCalled();
  });

  it('out_of_memory ofrece la subida manual con confirmación y limpia el controlador tras subir (F5.3)', async () => {
    loadFileFails('out_of_memory');
    renderWithProviders(<TopoUploadZone />);
    selectFile('grande.stl');
    const offer = await screen.findByTestId('ai-chat-local-unsupported');
    expect(offer).toHaveTextContent('Memoria insuficiente en este equipo');
    expect(mockPost).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'Subir al servidor' }));
    const confirm = await screen.findByTestId('ai-chat-manual-upload-confirm');
    expect(confirm).toHaveTextContent('¿Enviar la topografía completa al servidor?');
    expect(mockPost).not.toHaveBeenCalled();

    mockPost.mockResolvedValueOnce({ data: UPLOAD_RESULT });
    await userEvent.click(screen.getByTestId('ai-chat-manual-upload-accept'));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(mockPost.mock.calls[0]?.[0]).toBe('/meshes/upload');
    await waitFor(() => expect(useSession.getState().topoMeshId).toBe('mesh-new'));
    expect(mockClear).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('ai-chat-manual-upload-confirm')).toBeNull();
  });

  it('engine_unavailable ofrece la misma subida manual y cancelarla no envía nada (F5.3)', async () => {
    loadFileFails('engine_unavailable');
    renderWithProviders(<TopoUploadZone />);
    selectFile('motor.stl');
    const offer = await screen.findByTestId('ai-chat-local-unsupported');
    expect(offer).toHaveTextContent('Este navegador no puede ejecutar el motor local');
    await userEvent.click(screen.getByRole('button', { name: 'Subir al servidor' }));
    await screen.findByTestId('ai-chat-manual-upload-confirm');
    await userEvent.click(screen.getByTestId('ai-chat-manual-upload-cancel'));
    expect(screen.queryByTestId('ai-chat-manual-upload-confirm')).toBeNull();
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockClear).not.toHaveBeenCalled();
  });

  it('out_of_memory sin subir no ofrece el botón de subida en el mensaje de formato no soportado', async () => {
    loadFileFails('out_of_memory');
    renderWithProviders(<TopoUploadZone />);
    selectFile('grande.stl');
    await screen.findByTestId('ai-chat-local-unsupported');
    expect(screen.queryByText('Este formato no se procesa en el navegador. Use un STL binario o suba el archivo al servidor.')).toBeNull();
  });

  describe('invalidación tras la carga local (W10-03)', () => {
    function invalidatedKeys(spy: { mock: { calls: unknown[][] } }): string[] {
      return spy.mock.calls.map((call) =>
        JSON.stringify((call[0] as { queryKey?: unknown } | undefined)?.queryKey),
      );
    }

    it('invalida dependientes de sección (force), meshes y recent-sessions tras una carga local lista', async () => {
      const spy = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
      try {
        loadFileSucceeds();
        renderWithProviders(<TopoUploadZone />);
        selectFile('topo_local.stl');
        await waitFor(() =>
          expect(useAIChat.getState().messages.some((m) => m.kind === 'observation')).toBe(true),
        );
        const keys = invalidatedKeys(spy);
        expect(keys).toContain(JSON.stringify(['meshes']));
        expect(keys).toContain(JSON.stringify(['recent-sessions']));
        // `force: true` también invalida el estado del proceso aunque haya demo activa.
        expect(keys).toContain(JSON.stringify(['process-status']));
      } finally {
        spy.mockRestore();
      }
    });

    it('un loadFile fallido no invalida nada', async () => {
      const spy = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
      try {
        loadFileFails('invalid_stl');
        renderWithProviders(<TopoUploadZone />);
        selectFile('roto.stl');
        await screen.findByRole('alert');
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it('un loadFile cancelado (store en idle) no invalida nada', async () => {
      const spy = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
      try {
        mockLoadFile.mockImplementation(async (): Promise<LoadFileResult> => {
          useLocalTopo.getState().patch({ status: 'idle', error: null });
          return { status: 'aborted' };
        });
        renderWithProviders(<TopoUploadZone />);
        selectFile('cancelado.stl');
        await waitFor(() => expect(mockLoadFile).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
        expect(spy).not.toHaveBeenCalled();
        expect(useAIChat.getState().messages.some((m) => m.kind === 'observation')).toBe(false);
      } finally {
        spy.mockRestore();
      }
    });
  });

  it('una excepción inesperada de loadFile limpia el archivo, muestra el error genérico y no inyecta datos de una topo previa (W10-05a)', async () => {
    // Topografía previa lista en el store: no debe reutilizarse.
    useLocalTopo.getState().patch({
      status: 'ready',
      sha256: LOCAL_SHA,
      filename: 'previa.stl',
      handle: 1,
      info: {
        handle: 1,
        sha256: LOCAL_SHA,
        hashBackend: 'subtle',
        sizeBytes: 84,
        nVertices: 3000,
        nFaces: 6000,
        bounds: { xmin: 0, xmax: 50, ymin: 0, ymax: 60, zmin: 900, zmax: 950 },
      } as never,
    });
    const spy = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
    try {
      mockLoadFile.mockRejectedValue(new Error('boom'));
      renderWithProviders(<TopoUploadZone />);
      selectFile('nueva.stl');
      expect(await screen.findByRole('alert')).toHaveTextContent('No se pudo procesar la topografía en este equipo.');
      expect(useAIChat.getState().messages.some((m) => m.kind === 'observation')).toBe(false);
      expect(spy).not.toHaveBeenCalled();
      expect(screen.queryByTestId('ai-chat-local-unsupported')).toBeNull();
      expect(screen.queryByTestId('ai-chat-replace-warning')).toBeNull();
      // Archivo pendiente limpio: el nombre ya no aparece en la zona.
      expect(screen.getByTestId('ai-chat-upload-dropzone')).not.toHaveTextContent('nueva.stl');
      expect(mockPost).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('cambiar a Diseño cierra la confirmación manual y el archivo de topografía no se sube como diseño (W10-05b)', async () => {
    renderWithProviders(<TopoUploadZone />);
    selectFile('malla.obj');
    await screen.findByTestId('ai-chat-manual-upload-confirm');
    await userEvent.click(screen.getByTestId('ai-chat-upload-type-design'));
    expect(screen.queryByTestId('ai-chat-manual-upload-confirm')).toBeNull();
    expect(screen.getByTestId('ai-chat-upload-dropzone')).not.toHaveTextContent('malla.obj');
    expect(mockPost).not.toHaveBeenCalled();
    expect(useSession.getState().designMeshId).toBeNull();
  });

  it('cambiar a Topografía cierra la oferta manual de un diseño pendiente (W10-05b)', async () => {
    useSession.setState({ designMeshId: 'mesh-existing' });
    mockGet.mockResolvedValue({ data: { ...EXISTING_INFO, type: 'design' } });
    renderWithProviders(<TopoUploadZone />);
    await userEvent.click(screen.getByTestId('ai-chat-upload-type-design'));
    selectFile('diseno.stl');
    await screen.findByTestId('ai-chat-replace-warning');
    await userEvent.click(screen.getByTestId('ai-chat-upload-type-topo'));
    expect(screen.queryByTestId('ai-chat-replace-warning')).toBeNull();
    expect(screen.getByTestId('ai-chat-upload-dropzone')).not.toHaveTextContent('diseno.stl');
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockLoadFile).not.toHaveBeenCalled();
  });

  it('design meshes always upload to the server and never touch the local controller', async () => {
    mockPost.mockResolvedValueOnce({ data: UPLOAD_RESULT });
    renderWithProviders(<TopoUploadZone />);
    await userEvent.click(screen.getByTestId('ai-chat-upload-type-design'));
    selectFile('diseno.stl');
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(mockLoadFile).not.toHaveBeenCalled();
    await waitFor(() => expect(useSession.getState().designMeshId).toBe('mesh-new'));
    expect(mockClear).not.toHaveBeenCalled();
  });
});

describe('TopoUploadZone — resultado de la corrida y bloqueo de rol (W10C)', () => {
  beforeEach(() => {
    setTopoModeForTests('local');
    useLocalTopo.getState().reset();
  });

  /** Otra corrida dejó el store en `ready` con OTRA topografía mientras esta esperaba. */
  function loadFileDisplaced(status: 'superseded' | 'aborted'): void {
    mockLoadFile.mockImplementation(async (): Promise<LoadFileResult> => {
      useLocalTopo.getState().patch({
        status: 'ready',
        sha256: 'b'.repeat(64),
        filename: 'otra.stl',
        handle: 2,
        info: infoOf('b'.repeat(64), 777),
      });
      return { status };
    });
  }

  it.each(['superseded', 'aborted'] as const)(
    'una corrida %s con otra topografía lista en el store no invalida, no inyecta observación y no ofrece nada',
    async (status) => {
      const spy = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
      try {
        loadFileDisplaced(status);
        renderWithProviders(<TopoUploadZone />);
        selectFile('mia.stl');
        await waitFor(() => expect(mockLoadFile).toHaveBeenCalledTimes(1));
        await waitFor(() =>
          expect(screen.getByTestId('ai-chat-upload-dropzone')).not.toHaveTextContent('mia.stl'),
        );
        expect(spy).not.toHaveBeenCalled();
        expect(useAIChat.getState().messages.some((m) => m.kind === 'observation')).toBe(false);
        expect(screen.queryByRole('alert')).toBeNull();
        expect(screen.queryByTestId('ai-chat-local-unsupported')).toBeNull();
        expect(screen.queryByTestId('ai-chat-replace-warning')).toBeNull();
        expect(mockPost).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    },
  );

  it('una corrida desplazada con un error AJENO en el store no ofrece subida manual ni reemplazo', async () => {
    mockLoadFile.mockImplementation(async (): Promise<LoadFileResult> => {
      useLocalTopo.getState().patch({
        status: 'error',
        error: { code: 'unsupported_format', message: 'x' },
      });
      return { status: 'superseded' };
    });
    renderWithProviders(<TopoUploadZone />);
    selectFile('mia.stl');
    await waitFor(() => expect(mockLoadFile).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByTestId('ai-chat-upload-dropzone')).not.toHaveTextContent('mia.stl'),
    );
    expect(screen.queryByTestId('ai-chat-local-unsupported')).toBeNull();
    expect(screen.queryByTestId('ai-chat-replace-warning')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('la observación usa la info del resultado, no la del store', async () => {
    mockLoadFile.mockImplementation(async (): Promise<LoadFileResult> => {
      // El store ya es de otra topografía; el resultado es de esta corrida.
      useLocalTopo.getState().patch({
        status: 'ready',
        sha256: 'b'.repeat(64),
        filename: 'otra.stl',
        handle: 2,
        info: infoOf('b'.repeat(64), 777),
      });
      return { status: 'ready', info: infoOf(LOCAL_SHA, 6000) };
    });
    renderWithProviders(<TopoUploadZone />);
    selectFile('mia.stl');
    await waitFor(() =>
      expect(useAIChat.getState().messages.some((m) => m.kind === 'observation')).toBe(true),
    );
    const observation = useAIChat.getState().messages.find((m) => m.kind === 'observation');
    const text = observation?.kind === 'observation' ? observation.text : '';
    expect(text).toContain(`mesh_id=local:${LOCAL_SHA}`);
    expect(text).toContain('6.000');
    expect(text).not.toContain('777');
  });

  describe('cambio Diseño/Topografía bloqueado (W10C-02)', () => {
    it('deshabilita ambos botones mientras la carga local está en curso y los rehabilita al terminar', async () => {
      let finish!: () => void;
      mockLoadFile.mockImplementation(
        () => new Promise<LoadFileResult>((resolve) => { finish = () => resolve({ status: 'aborted' }); }),
      );
      renderWithProviders(<TopoUploadZone />);
      selectFile('lenta.stl');
      await waitFor(() => expect(screen.getByTestId('ai-chat-upload-type-design')).toBeDisabled());
      expect(screen.getByTestId('ai-chat-upload-type-topo')).toBeDisabled();
      // El clic no cambia el rol mientras dura la carga.
      await userEvent.click(screen.getByTestId('ai-chat-upload-type-design'));
      expect(screen.getByTestId('ai-chat-upload-type-topo')).toHaveAttribute('aria-pressed', 'true');
      expect(mockLoadFile).toHaveBeenCalledTimes(1);

      finish();
      await waitFor(() => expect(screen.getByTestId('ai-chat-upload-type-design')).toBeEnabled());
      expect(screen.getByTestId('ai-chat-upload-type-topo')).toBeEnabled();
    });

    it('deshabilita ambos botones mientras hay un DXF abierto y los rehabilita al cancelarlo', async () => {
      mockPost.mockResolvedValueOnce({
        data: {
          upload_id: 'upl_1',
          filename: 'plano.dxf',
          declared_units: 6,
          layers: [
            { name: '3DFACES', n_faces: 5, n_vertices: 20, bounds: { xmin: 0, xmax: 10, ymin: 0, ymax: 10, zmin: 1000, zmax: 1010 } },
          ],
          entity_counts: { LINE: 4 },
          warnings: [],
        },
      });
      renderWithProviders(<TopoUploadZone />);
      selectFile('plano.dxf');
      await screen.findByTestId('ai-chat-manual-upload-confirm');
      await userEvent.click(screen.getByTestId('ai-chat-manual-upload-accept'));
      const dialog = await screen.findByRole('dialog');
      expect(screen.getByTestId('ai-chat-upload-type-design')).toBeDisabled();
      expect(screen.getByTestId('ai-chat-upload-type-topo')).toBeDisabled();
      expect(dialog).toHaveTextContent('plano.dxf');

      await userEvent.click(within(dialog).getAllByRole('button', { name: /cancelar/i })[0]);
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(screen.getByTestId('ai-chat-upload-type-design')).toBeEnabled();
      expect(screen.getByTestId('ai-chat-upload-type-topo')).toBeEnabled();
    });
  });
});

describe('TopoUploadZone — modo servidor (F5.3)', () => {
  it('keeps the legacy route: STL and OBJ upload straight away with no controller calls', async () => {
    setTopoModeForTests('server');
    mockPost.mockResolvedValue({ data: UPLOAD_RESULT });
    renderWithProviders(<TopoUploadZone />);
    selectFile('topo.obj');
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('ai-chat-manual-upload-confirm')).toBeNull();
    await waitFor(() => expect(useSession.getState().topoMeshId).toBe('mesh-new'));
    expect(mockLoadFile).not.toHaveBeenCalled();
    expect(mockClear).not.toHaveBeenCalled();
  });
});
