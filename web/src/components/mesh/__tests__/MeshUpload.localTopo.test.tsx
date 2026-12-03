/**
 * F5.2 — zona de carga del paso 1 (MeshUpload) con topografía local.
 *
 * El controlador se sustituye por un doble: aquí solo se comprueba el ruteo
 * (`decideTopoRoute`), el progreso, los errores, la oferta de subida manual
 * con confirmación, `clear()` tras la subida manual y el interruptor.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../../i18n';
import es from '../../../locales/es.json';
import { UPLOAD_TO_SERVER_STORAGE_KEY, type LoadFileResult } from '../../../localTopo/contract';
import type { LoadedTopo } from '../../../engine/contract';
import { setTopoModeForTests } from '../../../localTopo/mode';
import { DEMO_MESH_IDS } from '../../../stores/session';
import { initialLocalTopoState, useLocalTopo } from '../../../stores/localTopo';

const controller = vi.hoisted(() => ({
  loadFile: vi.fn(),
  clear: vi.fn(),
}));

vi.mock('../../../localTopo/controller', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../localTopo/controller')>();
  return { ...actual, getLocalTopoController: () => controller };
});

vi.mock('../../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../api/client')>();
  return { ...actual, getSessionId: () => 'topo-local-upload' };
});

const { default: client } = await import('../../../api/client');
const { DropZone } = await import('../MeshUpload');

const TEXT = es.localTopo;

interface RenderOptions {
  type?: 'design' | 'topo';
  meshId?: string | null;
  compact?: boolean;
}

function renderZone({ type = 'topo', meshId = null, compact = false }: RenderOptions = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const onSetMeshId = vi.fn();
  render(
    <QueryClientProvider client={queryClient}>
      <DropZone type={type} meshId={meshId} onSetMeshId={onSetMeshId} compact={compact} />
    </QueryClientProvider>,
  );
  return { onSetMeshId, queryClient };
}

function fileInput(): HTMLInputElement {
  return document.querySelector<HTMLInputElement>('input[type="file"]')!;
}

function stl(name = 'topo.stl'): File {
  return new File([new Uint8Array(84)], name);
}

/** `loadFile` que deja un error de motor en el store, como hace el controlador real. */
function loadFileFailsWith(code: string) {
  controller.loadFile.mockImplementation(async () => {
    useLocalTopo.getState().patch({
      ...initialLocalTopoState,
      status: 'error',
      error: { code, message: code },
    });
    return { status: 'error', error: { code, message: code } } satisfies LoadFileResult;
  });
}

function infoOf(sha256: string): LoadedTopo {
  return {
    handle: 1,
    sha256,
    hashBackend: 'subtle',
    sizeBytes: 84,
    nVertices: 3,
    nFaces: 1,
    bounds: { xmin: 0, xmax: 1, ymin: 0, ymax: 1, zmin: 0, zmax: 1 },
  };
}

function loadFileSucceeds() {
  controller.loadFile.mockImplementation(async (file: File) => {
    useLocalTopo.getState().patch({ ...initialLocalTopoState, status: 'ready', filename: file.name });
    return { status: 'ready', info: infoOf('a'.repeat(64)) } satisfies LoadFileResult;
  });
}

describe('DropZone con topografía local (F5.2)', () => {
  beforeAll(async () => i18n.changeLanguage('es'));

  beforeEach(() => {
    vi.restoreAllMocks();
    controller.loadFile.mockReset();
    controller.clear.mockReset();
    controller.clear.mockResolvedValue(undefined);
    localStorage.clear();
    useLocalTopo.setState({ ...initialLocalTopoState, uploadToServer: false });
    setTopoModeForTests('local');
  });

  afterEach(() => {
    setTopoModeForTests(null);
    localStorage.clear();
  });

  it('en modo local, un STL de topografía se procesa en el navegador y no llama a POST /meshes/upload', async () => {
    const user = userEvent.setup();
    loadFileSucceeds();
    const post = vi.spyOn(client, 'post');
    renderZone();
    const file = stl();
    await user.upload(fileInput(), file);
    await waitFor(() => expect(controller.loadFile).toHaveBeenCalledTimes(1));
    expect(controller.loadFile.mock.calls[0][0]).toBe(file);
    expect(post).not.toHaveBeenCalled();
    expect(controller.clear).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('muestra el progreso localTopo.progress.* mientras el motor procesa el archivo', async () => {
    const user = userEvent.setup();
    let finish!: () => void;
    controller.loadFile.mockImplementation(
      () => new Promise<LoadFileResult>((resolve) => { finish = () => resolve({ status: 'aborted' }); }),
    );
    renderZone();
    await user.upload(fileInput(), stl('grande.stl'));
    expect(await screen.findByText(TEXT.progress.reading)).toBeInTheDocument();
    expect(screen.getByText('grande.stl')).toBeInTheDocument();

    act(() => {
      useLocalTopo.getState().patch({ status: 'loading', progress: { phase: 'parse', done: 1, total: 2 } });
    });
    expect(await screen.findByText(TEXT.progress.parsing)).toBeInTheDocument();
    act(() => {
      useLocalTopo.getState().patch({ progress: { phase: 'hash', done: 1, total: 2 } });
    });
    expect(await screen.findByText(TEXT.progress.hashing)).toBeInTheDocument();

    await act(async () => {
      useLocalTopo.getState().patch({ ...initialLocalTopoState, status: 'ready' });
      finish();
    });
    await waitFor(() => expect(screen.queryByText(TEXT.progress.hashing)).not.toBeInTheDocument());
  });

  it('con el interruptor de subida activo, el STL se sube al servidor sin pasar por el motor y se limpia el controlador', async () => {
    const user = userEvent.setup();
    useLocalTopo.getState().setUploadToServer(true);
    const post = vi.spyOn(client, 'post').mockResolvedValue({ data: { mesh_id: 'server-topo', n_vertices: 3, n_faces: 1, bounds: {} } });
    const { onSetMeshId } = renderZone();
    await user.upload(fileInput(), stl());
    await waitFor(() => expect(onSetMeshId).toHaveBeenCalledWith('server-topo'));
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toBe('/meshes/upload');
    expect(controller.loadFile).not.toHaveBeenCalled();
    expect(screen.queryByText(TEXT.upload.confirm)).not.toBeInTheDocument();
    expect(controller.clear).toHaveBeenCalledTimes(1);
  });

  it('un STL ASCII ofrece la subida manual y solo sube tras confirmar; luego limpia el controlador', async () => {
    const user = userEvent.setup();
    loadFileFailsWith('unsupported_format');
    const post = vi.spyOn(client, 'post').mockResolvedValue({ data: { mesh_id: 'server-topo', n_vertices: 3, n_faces: 1, bounds: {} } });
    const { onSetMeshId } = renderZone();
    const file = stl('ascii.stl');
    await user.upload(fileInput(), file);

    expect(await screen.findByText(TEXT.error.unsupported_format)).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: TEXT.error.upload_action }));
    // La confirmación va antes de enviar el archivo completo.
    expect(await screen.findByText(TEXT.upload.confirm)).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: es.common.confirm }));
    await waitFor(() => expect(onSetMeshId).toHaveBeenCalledWith('server-topo'));
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toBe('/meshes/upload');
    expect((post.mock.calls[0][1] as FormData).get('file')).toBe(file);
    expect((post.mock.calls[0][1] as FormData).get('type')).toBe('topo');
    expect(controller.clear).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(TEXT.upload.confirm)).not.toBeInTheDocument();
  });

  it('cancelar la confirmación no sube nada ni limpia el controlador', async () => {
    const user = userEvent.setup();
    loadFileFailsWith('unsupported_format');
    const post = vi.spyOn(client, 'post');
    renderZone();
    await user.upload(fileInput(), stl('ascii.stl'));
    await user.click(await screen.findByRole('button', { name: TEXT.error.upload_action }));
    await user.click(await screen.findByRole('button', { name: es.common.cancel }));
    expect(screen.queryByText(TEXT.upload.confirm)).not.toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
    expect(controller.clear).not.toHaveBeenCalled();
  });

  it('una subida manual fallida no limpia el controlador', async () => {
    const user = userEvent.setup();
    loadFileFailsWith('unsupported_format');
    vi.spyOn(client, 'post').mockRejectedValue({ response: { status: 500, data: {} } });
    const { onSetMeshId } = renderZone();
    await user.upload(fileInput(), stl('ascii.stl'));
    await user.click(await screen.findByRole('button', { name: TEXT.error.upload_action }));
    await user.click(await screen.findByRole('button', { name: es.common.confirm }));
    expect(await screen.findByRole('alert')).toHaveTextContent(es.step1.upload_failed);
    expect(onSetMeshId).not.toHaveBeenCalled();
    expect(controller.clear).not.toHaveBeenCalled();
  });

  it('un OBJ en modo local pide confirmación y no pasa por el motor', async () => {
    const user = userEvent.setup();
    const post = vi.spyOn(client, 'post').mockResolvedValue({ data: { mesh_id: 'server-topo', n_vertices: 3, n_faces: 1, bounds: {} } });
    const { onSetMeshId } = renderZone();
    await user.upload(fileInput(), new File(['v 0 0 0'], 'topo.obj'));
    expect(await screen.findByText(TEXT.upload.confirm)).toBeInTheDocument();
    expect(controller.loadFile).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: es.common.confirm }));
    await waitFor(() => expect(onSetMeshId).toHaveBeenCalledWith('server-topo'));
    expect(post).toHaveBeenCalledTimes(1);
    expect(controller.clear).toHaveBeenCalledTimes(1);
  });

  it('un DXF en modo local pide confirmación, se inspecciona en el servidor y limpia el controlador al importarlo', async () => {
    const user = userEvent.setup();
    const inspected = {
      upload_id: 'staged-dxf-1',
      filename: 'topo.dxf',
      type: 'topo' as const,
      expires_at: 1791028800,
      declared_units: 0,
      layers: [
        { name: 'bench-a', n_faces: 2, n_vertices: 4, bounds: { xmin: 0, xmax: 1000, ymin: 0, ymax: 400, zmin: 100, zmax: 200 }, entity_counts: { '3DFACE': 2 } },
        { name: 'bench-b', n_faces: 3, n_vertices: 5, bounds: { xmin: 1000, xmax: 1800, ymin: 0, ymax: 400, zmin: 100, zmax: 200 }, entity_counts: { MESH: 1 } },
      ],
      entity_counts: { '3DFACE': 2, MESH: 1 },
      warnings: ['UNITS_UNKNOWN'],
      importer_version: '1.0',
    };
    const post = vi.spyOn(client, 'post').mockImplementation(async (url: string) => {
      if (url === '/meshes/dxf/inspect') return { data: inspected };
      return { data: { mesh_id: 'server-topo', n_vertices: 9, n_faces: 5, bounds: {}, import_report: { selected_layers: ['bench-a'], declared_units: 0, confirmed_units: 6, scale_factor: 1, importer_version: '1.0', entity_counts: {}, warnings: [], discarded_faces: 0 } } };
    });
    const { onSetMeshId } = renderZone();
    await user.upload(fileInput(), new File(['0'], 'topo.dxf'));
    expect(await screen.findByText(TEXT.upload.confirm)).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: es.common.confirm }));
    const dialog = await screen.findByRole('dialog');
    expect(controller.loadFile).not.toHaveBeenCalled();
    // El registro local se conserva hasta que el servidor confirma la importación.
    expect(controller.clear).not.toHaveBeenCalled();
    await user.click(within(dialog).getAllByRole('checkbox')[0]);
    await user.selectOptions(within(dialog).getByLabelText('Unidades del archivo'), '6');
    await user.click(within(dialog).getByRole('button', { name: 'Confirmar importación' }));
    await waitFor(() => expect(onSetMeshId).toHaveBeenCalledWith('server-topo'));
    expect(controller.clear).toHaveBeenCalledTimes(1);
  });

  it('el diseño siempre se sube al servidor, sin confirmación ni limpieza del controlador', async () => {
    const user = userEvent.setup();
    const post = vi.spyOn(client, 'post').mockResolvedValue({ data: { mesh_id: 'server-design', n_vertices: 3, n_faces: 1, bounds: {} } });
    const { onSetMeshId } = renderZone({ type: 'design' });
    await user.upload(fileInput(), stl('diseno.stl'));
    await waitFor(() => expect(onSetMeshId).toHaveBeenCalledWith('server-design'));
    expect(post).toHaveBeenCalledTimes(1);
    expect(controller.loadFile).not.toHaveBeenCalled();
    expect(controller.clear).not.toHaveBeenCalled();
    expect(screen.queryByText(TEXT.upload.confirm)).not.toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  });

  it.each([
    ['invalid_stl', TEXT.error.invalid_stl],
    ['out_of_memory', TEXT.error.out_of_memory],
    ['engine_unavailable', TEXT.error.engine_unavailable],
    ['internal', TEXT.error.generic],
  ])('el error de motor %s se muestra con su texto y sin oferta de subida', async (code, message) => {
    const user = userEvent.setup();
    loadFileFailsWith(code);
    renderZone();
    await user.upload(fileInput(), stl());
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(screen.queryByRole('button', { name: TEXT.error.upload_action })).not.toBeInTheDocument();
  });

  it('una carga cancelada (sin error en el store) no muestra ningún aviso', async () => {
    const user = userEvent.setup();
    controller.loadFile.mockResolvedValue({ status: 'aborted' });
    renderZone();
    await user.upload(fileInput(), stl());
    await waitFor(() => expect(controller.loadFile).toHaveBeenCalled());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('reemplazar una topografía del servidor con un STL local pasa replaceServerMesh', async () => {
    const user = userEvent.setup();
    loadFileSucceeds();
    vi.spyOn(client, 'get').mockResolvedValue({ data: { id: 'srv', type: 'topo', n_vertices: 9, n_faces: 3, bounds: { xmin: 0, xmax: 3, ymin: 0, ymax: 3 }, filename: 'old.stl', uploaded_at: 'now' } });
    renderZone({ meshId: 'srv' });
    await screen.findByText('old.stl');
    await user.upload(fileInput(), stl());
    await waitFor(() => expect(controller.loadFile).toHaveBeenCalledTimes(1));
    expect(controller.loadFile.mock.calls[0][1]).toEqual({ replaceServerMesh: true });
  });

  it('sin topografía previa en el servidor no pide reemplazo', async () => {
    const user = userEvent.setup();
    loadFileSucceeds();
    renderZone({ meshId: null });
    await user.upload(fileInput(), stl());
    await waitFor(() => expect(controller.loadFile).toHaveBeenCalledTimes(1));
    expect(controller.loadFile.mock.calls[0][1]).toEqual({ replaceServerMesh: false });
  });

  it('la variante compacta también procesa el STL en el navegador y ofrece la subida manual', async () => {
    const user = userEvent.setup();
    loadFileFailsWith('unsupported_format');
    const post = vi.spyOn(client, 'post');
    renderZone({ compact: true });
    await user.upload(fileInput(), stl('ascii.stl'));
    expect(controller.loadFile).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(TEXT.error.unsupported_format)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: TEXT.error.upload_action }));
    expect(await screen.findByText(TEXT.upload.confirm)).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });

  describe('invalidación de consultas tras cargar una topografía local (W10-03)', () => {
    const invalidatedKeys = (spy: { mock: { calls: unknown[][] } }) =>
      spy.mock.calls.map((call) => (call[0] as { queryKey?: unknown[] }).queryKey);

    it('reemplazar una topografía por un STL local invalida las dependientes, meshes y recent-sessions', async () => {
      const user = userEvent.setup();
      loadFileSucceeds();
      vi.spyOn(client, 'get').mockResolvedValue({ data: { id: 'srv', type: 'topo', n_vertices: 9, n_faces: 3, bounds: { xmin: 0, xmax: 3, ymin: 0, ymax: 3 }, filename: 'old.stl', uploaded_at: 'now' } });
      const { queryClient } = renderZone({ meshId: 'srv' });
      await screen.findByText('old.stl');
      const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
      await user.upload(fileInput(), stl());
      await waitFor(() => expect(invalidate).toHaveBeenCalled());
      const keys = invalidatedKeys(invalidate);
      expect(keys).toContainEqual(['meshes']);
      expect(keys).toContainEqual(['recent-sessions']);
      // `force: true`: invalida también `process-status` aunque el store siga en demostración.
      expect(keys).toContainEqual(['process-status']);
    });

    it('un loadFile fallido no invalida nada', async () => {
      const user = userEvent.setup();
      loadFileFailsWith('invalid_stl');
      const { queryClient } = renderZone();
      const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
      await user.upload(fileInput(), stl());
      expect(await screen.findByRole('alert')).toHaveTextContent(TEXT.error.invalid_stl);
      expect(invalidate).not.toHaveBeenCalled();
    });

    it('un loadFile cancelado (sin error ni ready) no invalida nada', async () => {
      const user = userEvent.setup();
      controller.loadFile.mockResolvedValue({ status: 'aborted' });
      const { queryClient } = renderZone();
      const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
      await user.upload(fileInput(), stl());
      await waitFor(() => expect(controller.loadFile).toHaveBeenCalled());
      expect(invalidate).not.toHaveBeenCalled();
    });
  });

  describe('decide con el resultado de la corrida, no con el store (W10C-01)', () => {
    /** El store ya pertenece a OTRA topografía (lista) cuando esta corrida termina. */
    function loadFileDisplaced(result: LoadFileResult) {
      controller.loadFile.mockImplementation(async () => {
        useLocalTopo.getState().patch({
          ...initialLocalTopoState,
          status: 'ready',
          filename: 'otra.stl',
          info: infoOf('b'.repeat(64)),
        });
        return result;
      });
    }

    it.each([['superseded'], ['aborted']] as const)(
      'una corrida %s con el store en ready de otra topografía no invalida ni ofrece nada',
      async (status) => {
        const user = userEvent.setup();
        loadFileDisplaced({ status });
        const { queryClient, onSetMeshId } = renderZone();
        const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
        await user.upload(fileInput(), stl());
        await waitFor(() => expect(controller.loadFile).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(screen.queryByText('topo.stl')).not.toBeInTheDocument());
        expect(invalidate).not.toHaveBeenCalled();
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: TEXT.error.upload_action })).not.toBeInTheDocument();
        expect(screen.queryByText(TEXT.upload.confirm)).not.toBeInTheDocument();
        expect(onSetMeshId).not.toHaveBeenCalled();
      },
    );

    it('una corrida desplazada con un error AJENO en el store no ofrece la subida manual', async () => {
      const user = userEvent.setup();
      controller.loadFile.mockImplementation(async () => {
        useLocalTopo.getState().patch({
          ...initialLocalTopoState,
          status: 'error',
          error: { code: 'unsupported_format', message: 'x' },
        });
        return { status: 'superseded' } satisfies LoadFileResult;
      });
      renderZone();
      await user.upload(fileInput(), stl());
      await waitFor(() => expect(controller.loadFile).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(screen.queryByText('topo.stl')).not.toBeInTheDocument());
      expect(screen.queryByText(TEXT.error.unsupported_format)).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: TEXT.error.upload_action })).not.toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('ready invalida aunque el store ya no esté en ready (decide el resultado)', async () => {
      const user = userEvent.setup();
      controller.loadFile.mockImplementation(async () => {
        useLocalTopo.getState().patch({ ...initialLocalTopoState, status: 'loading', filename: 'otra.stl' });
        return { status: 'ready', info: infoOf('a'.repeat(64)) } satisfies LoadFileResult;
      });
      const { queryClient } = renderZone();
      const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
      await user.upload(fileInput(), stl());
      await waitFor(() => expect(invalidate).toHaveBeenCalled());
    });

    it('topo_server_mesh_exists del resultado de esta corrida pide el reemplazo aunque el store sea de otra', async () => {
      const user = userEvent.setup();
      controller.loadFile.mockImplementation(async () => {
        useLocalTopo.getState().patch({ ...initialLocalTopoState, status: 'ready', info: infoOf('b'.repeat(64)) });
        return { status: 'error', error: { code: 'topo_server_mesh_exists', message: 'x' } } satisfies LoadFileResult;
      });
      renderZone({ meshId: null });
      await user.upload(fileInput(), stl());
      expect(
        await screen.findByText(es.aiChat.upload.replace_warning.replace('{{role}}', es.aiChat.upload.type_topo).replace('{{filename}}', 'topo.stl')),
      ).toBeInTheDocument();
    });
  });

  describe('orden id-servidor/liberación y reemplazo (W10-04)', () => {
    it('la subida manual fija el id del servidor antes de liberar la topografía local', async () => {
      const user = userEvent.setup();
      useLocalTopo.getState().setUploadToServer(true);
      vi.spyOn(client, 'post').mockResolvedValue({ data: { mesh_id: 'server-topo', n_vertices: 3, n_faces: 1, bounds: {} } });
      const { onSetMeshId } = renderZone();
      await user.upload(fileInput(), stl());
      await waitFor(() => expect(controller.clear).toHaveBeenCalledTimes(1));
      expect(onSetMeshId).toHaveBeenCalledWith('server-topo');
      expect(onSetMeshId.mock.invocationCallOrder[0]).toBeLessThan(controller.clear.mock.invocationCallOrder[0]);
      expect(onSetMeshId).not.toHaveBeenCalledWith(null);
    });

    it('el DXF confirmado fija el id del servidor antes de liberar la topografía local', async () => {
      const user = userEvent.setup();
      const inspected = {
        upload_id: 'staged-dxf-2', filename: 'topo.dxf', type: 'topo' as const, expires_at: 1791028800, declared_units: 0,
        layers: [
          { name: 'bench-a', n_faces: 2, n_vertices: 4, bounds: { xmin: 0, xmax: 1000, ymin: 0, ymax: 400, zmin: 100, zmax: 200 }, entity_counts: { '3DFACE': 2 } },
          { name: 'bench-b', n_faces: 3, n_vertices: 5, bounds: { xmin: 1000, xmax: 1800, ymin: 0, ymax: 400, zmin: 100, zmax: 200 }, entity_counts: { MESH: 1 } },
        ],
        entity_counts: { '3DFACE': 2, MESH: 1 }, warnings: ['UNITS_UNKNOWN'], importer_version: '1.0',
      };
      vi.spyOn(client, 'post').mockImplementation(async (url: string) => {
        if (url === '/meshes/dxf/inspect') return { data: inspected };
        return { data: { mesh_id: 'server-topo', n_vertices: 9, n_faces: 5, bounds: {}, import_report: { selected_layers: ['bench-a'], declared_units: 0, confirmed_units: 6, scale_factor: 1, importer_version: '1.0', entity_counts: {}, warnings: [], discarded_faces: 0 } } };
      });
      const { onSetMeshId } = renderZone();
      await user.upload(fileInput(), new File(['0'], 'topo.dxf'));
      await user.click(await screen.findByRole('button', { name: es.common.confirm }));
      const dialog = await screen.findByRole('dialog');
      await user.click(within(dialog).getAllByRole('checkbox')[0]);
      await user.selectOptions(within(dialog).getByLabelText('Unidades del archivo'), '6');
      await user.click(within(dialog).getByRole('button', { name: 'Confirmar importación' }));
      await waitFor(() => expect(controller.clear).toHaveBeenCalledTimes(1));
      expect(onSetMeshId).toHaveBeenCalledWith('server-topo');
      expect(onSetMeshId.mock.invocationCallOrder[0]).toBeLessThan(controller.clear.mock.invocationCallOrder[0]);
      expect(onSetMeshId).not.toHaveBeenCalledWith(null);
    });

    it('con el id de demostración de la topografía, replaceServerMesh nunca es true', async () => {
      const user = userEvent.setup();
      loadFileSucceeds();
      vi.spyOn(client, 'get').mockRejectedValue(new Error('sin servidor'));
      renderZone({ meshId: DEMO_MESH_IDS.topo });
      await user.upload(fileInput(), stl());
      await waitFor(() => expect(controller.loadFile).toHaveBeenCalledTimes(1));
      expect(controller.loadFile.mock.calls[0][1]).toEqual({ replaceServerMesh: false });
    });

    describe('topo_server_mesh_exists sin id conocido', () => {
      const warning = () => es.aiChat.upload.replace_warning.replace('{{role}}', es.aiChat.upload.type_topo).replace('{{filename}}', 'topo.stl');

      it('pide confirmar el reemplazo y, al aceptar, reintenta con replaceServerMesh: true', async () => {
        const user = userEvent.setup();
        controller.loadFile.mockImplementationOnce(async () => {
          useLocalTopo.getState().patch({ ...initialLocalTopoState, status: 'error', error: { code: 'topo_server_mesh_exists', message: 'x' } });
          return { status: 'error', error: { code: 'topo_server_mesh_exists', message: 'x' } };
        });
        loadFileSucceeds();
        const { queryClient } = renderZone({ meshId: null });
        const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
        const file = stl();
        await user.upload(fileInput(), file);
        expect(await screen.findByText(warning())).toBeInTheDocument();
        expect(controller.loadFile).toHaveBeenCalledTimes(1);
        expect(controller.loadFile.mock.calls[0][1]).toEqual({ replaceServerMesh: false });
        expect(invalidate).not.toHaveBeenCalled();
        expect(screen.getByRole('alert')).toHaveTextContent(warning());

        await user.click(screen.getByRole('button', { name: es.aiChat.upload.replace_confirm }));
        await waitFor(() => expect(controller.loadFile).toHaveBeenCalledTimes(2));
        expect(controller.loadFile.mock.calls[1][0]).toBe(file);
        expect(controller.loadFile.mock.calls[1][1]).toEqual({ replaceServerMesh: true });
        await waitFor(() => expect(screen.queryByText(warning())).not.toBeInTheDocument());
        expect(invalidate).toHaveBeenCalled();
        expect(controller.clear).not.toHaveBeenCalled();
      });

      it('al cancelar no reintenta, no borra nada y no invalida', async () => {
        const user = userEvent.setup();
        controller.loadFile.mockImplementation(async () => {
          useLocalTopo.getState().patch({ ...initialLocalTopoState, status: 'error', error: { code: 'topo_server_mesh_exists', message: 'x' } });
          return { status: 'error', error: { code: 'topo_server_mesh_exists', message: 'x' } };
        });
        const post = vi.spyOn(client, 'post');
        const del = vi.spyOn(client, 'delete');
        const { queryClient, onSetMeshId } = renderZone({ meshId: null });
        const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
        await user.upload(fileInput(), stl());
        await screen.findByText(warning());
        await user.click(screen.getByRole('button', { name: es.aiChat.upload.replace_cancel }));
        expect(screen.queryByText(warning())).not.toBeInTheDocument();
        expect(controller.loadFile).toHaveBeenCalledTimes(1);
        expect(controller.clear).not.toHaveBeenCalled();
        expect(post).not.toHaveBeenCalled();
        expect(del).not.toHaveBeenCalled();
        expect(onSetMeshId).not.toHaveBeenCalled();
        expect(invalidate).not.toHaveBeenCalled();
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      });
    });
  });

  describe('interruptor «Subir la topografía al servidor (opcional)»', () => {
    it('aparece apagado en la zona de topografía en modo local', () => {
      renderZone();
      const toggle = screen.getByRole('switch', { name: new RegExp(TEXT.upload.title.replace(/[()]/g, '\\$&')) });
      expect(toggle).not.toBeChecked();
      expect(screen.getByText(TEXT.upload.hint)).toBeInTheDocument();
    });

    it('al activarlo se persiste en conciliacion.uploadTopoToServer y se desactiva al volver a pulsarlo', async () => {
      const user = userEvent.setup();
      renderZone();
      const toggle = screen.getByRole('switch');
      await user.click(toggle);
      expect(toggle).toBeChecked();
      expect(useLocalTopo.getState().uploadToServer).toBe(true);
      expect(localStorage.getItem(UPLOAD_TO_SERVER_STORAGE_KEY)).toBe('true');
      await user.click(toggle);
      expect(useLocalTopo.getState().uploadToServer).toBe(false);
      expect(localStorage.getItem(UPLOAD_TO_SERVER_STORAGE_KEY)).toBeNull();
    });

    it('no se muestra en modo servidor', () => {
      setTopoModeForTests('server');
      renderZone();
      expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    });

    it('se muestra también en la variante compacta', () => {
      renderZone({ compact: true });
      expect(screen.getByRole('switch')).not.toBeChecked();
    });
  });

  describe('modo servidor (sin cambios)', () => {
    it('un STL de topografía se sube al servidor sin motor, sin confirmación y sin limpiar el controlador', async () => {
      const user = userEvent.setup();
      setTopoModeForTests('server');
      const post = vi.spyOn(client, 'post').mockResolvedValue({ data: { mesh_id: 'server-topo', n_vertices: 3, n_faces: 1, bounds: {} } });
      const { onSetMeshId } = renderZone();
      await user.upload(fileInput(), stl());
      await waitFor(() => expect(onSetMeshId).toHaveBeenCalledWith('server-topo'));
      expect(post).toHaveBeenCalledTimes(1);
      expect(controller.loadFile).not.toHaveBeenCalled();
      expect(controller.clear).not.toHaveBeenCalled();
      expect(screen.queryByText(TEXT.upload.confirm)).not.toBeInTheDocument();
    });

    it('un OBJ de topografía se sube directamente', async () => {
      const user = userEvent.setup();
      setTopoModeForTests('server');
      const post = vi.spyOn(client, 'post').mockResolvedValue({ data: { mesh_id: 'server-topo', n_vertices: 3, n_faces: 1, bounds: {} } });
      renderZone();
      await user.upload(fileInput(), new File(['v 0 0 0'], 'topo.obj'));
      await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
      expect(screen.queryByText(TEXT.upload.confirm)).not.toBeInTheDocument();
      expect(controller.clear).not.toHaveBeenCalled();
    });
  });
});
