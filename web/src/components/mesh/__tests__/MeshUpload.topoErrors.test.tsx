/**
 * F68AC-01 / F68BC-02 — los códigos C13 del servidor (en especial el 409
 * `process_running`) llegan traducidos en TODAS las rutas de MeshUpload: registro
 * local, subida al servidor, confirmación DXF y borrado de malla (servidor y local).
 * Nunca se muestra el texto crudo en inglés del servidor cuando hay código conocido.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import i18n from '../../../i18n';
import es from '../../../locales/es.json';
import type { LoadFileResult } from '../../../localTopo/contract';
import { setTopoModeForTests } from '../../../localTopo/mode';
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
  return { ...actual, getSessionId: () => 'topo-errors' };
});

const { default: client } = await import('../../../api/client');
const { DropZone } = await import('../MeshUpload');

const RAW_ENGLISH = 'Analysis is running; wait for it to finish before changing the topography';
const RUNNING_TEXT = es.wizard.hint_step4_running;

function conflict(code: string, message = RAW_ENGLISH) {
  return { response: { status: 409, data: { detail: { code, message } } } };
}

function renderZone({
  type = 'topo',
  meshId = null,
}: { type?: 'design' | 'topo'; meshId?: string | null } = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const onSetMeshId = vi.fn();
  render(
    <QueryClientProvider client={queryClient}>
      <DropZone type={type} meshId={meshId} onSetMeshId={onSetMeshId} />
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

function noRawText() {
  expect(screen.queryByText(new RegExp(RAW_ENGLISH.slice(0, 20)))).not.toBeInTheDocument();
}

const INSPECTED = {
  upload_id: 'staged-dxf-pr',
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

const SERVER_MESH_INFO = {
  id: 'srv',
  type: 'topo',
  n_vertices: 9,
  n_faces: 3,
  bounds: { xmin: 0, xmax: 3, ymin: 0, ymax: 3 },
  filename: 'old.stl',
  uploaded_at: 'now',
};

describe('códigos C13 traducidos en MeshUpload (F68AC-01 / F68BC-02)', () => {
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

  it('registro local: el error process_running del controlador se muestra traducido', async () => {
    const user = userEvent.setup();
    controller.loadFile.mockResolvedValue({
      status: 'error',
      error: { code: 'process_running', message: 'x' },
    } satisfies LoadFileResult);
    renderZone();
    await user.upload(fileInput(), stl());
    expect(await screen.findByRole('alert')).toHaveTextContent(RUNNING_TEXT);
    expect(screen.queryByRole('alert')).not.toHaveTextContent(es.localTopo.error.generic);
  });

  it('registro local: un código C13 con clave propia usa su texto y no el genérico', async () => {
    const user = userEvent.setup();
    controller.loadFile.mockResolvedValue({
      status: 'error',
      error: { code: 'topo_fingerprint_mismatch', message: 'x' },
    } satisfies LoadFileResult);
    renderZone();
    await user.upload(fileInput(), stl());
    expect(await screen.findByRole('alert')).toHaveTextContent(
      es.localTopo.sync.error.topo_fingerprint_mismatch,
    );
  });

  it('subida al servidor: el 409 process_running muestra el texto traducido, no el inglés del servidor', async () => {
    const user = userEvent.setup();
    useLocalTopo.getState().setUploadToServer(true);
    vi.spyOn(client, 'post').mockRejectedValue(conflict('process_running'));
    const { onSetMeshId } = renderZone();
    await user.upload(fileInput(), stl());
    expect(await screen.findByRole('alert')).toHaveTextContent(RUNNING_TEXT);
    noRawText();
    expect(onSetMeshId).not.toHaveBeenCalled();
    expect(controller.clear).not.toHaveBeenCalled();
  });

  it('subida al servidor de DISEÑO: el 409 process_running también se traduce', async () => {
    const user = userEvent.setup();
    vi.spyOn(client, 'post').mockRejectedValue(conflict('process_running'));
    renderZone({ type: 'design' });
    await user.upload(fileInput(), stl('diseno.stl'));
    expect(await screen.findByRole('alert')).toHaveTextContent(RUNNING_TEXT);
    noRawText();
  });

  it('subida al servidor: un código desconocido conserva el message del servidor', async () => {
    const user = userEvent.setup();
    useLocalTopo.getState().setUploadToServer(true);
    vi.spyOn(client, 'post').mockRejectedValue(conflict('otro_codigo', 'mensaje X'));
    renderZone();
    await user.upload(fileInput(), stl());
    expect(await screen.findByRole('alert')).toHaveTextContent('mensaje X');
  });

  it('confirmación DXF: el 409 process_running se muestra traducido en el diálogo', async () => {
    const user = userEvent.setup();
    vi.spyOn(client, 'post').mockImplementation(async (url: string) => {
      if (url === '/meshes/dxf/inspect') return { data: INSPECTED };
      throw conflict('process_running');
    });
    const { onSetMeshId } = renderZone();
    await user.upload(fileInput(), new File(['0'], 'topo.dxf'));
    await user.click(await screen.findByRole('button', { name: es.common.confirm }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getAllByRole('checkbox')[0]);
    await user.selectOptions(within(dialog).getByLabelText('Unidades del archivo'), '6');
    await user.click(within(dialog).getByRole('button', { name: 'Confirmar importación' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(RUNNING_TEXT);
    noRawText();
    expect(onSetMeshId).not.toHaveBeenCalled();
    expect(controller.clear).not.toHaveBeenCalled();
  });

  it('inspección DXF: el 409 process_running se muestra traducido', async () => {
    const user = userEvent.setup();
    vi.spyOn(client, 'post').mockRejectedValue(conflict('process_running'));
    renderZone({ type: 'design' });
    await user.upload(fileInput(), new File(['0'], 'diseno.dxf'));
    expect(await screen.findByRole('alert')).toHaveTextContent(RUNNING_TEXT);
    noRawText();
  });

  it('borrado de una malla del servidor: el 409 process_running no falla en silencio', async () => {
    const user = userEvent.setup();
    vi.spyOn(client, 'get').mockResolvedValue({ data: SERVER_MESH_INFO });
    const del = vi.spyOn(client, 'delete').mockRejectedValue(conflict('process_running'));
    const { onSetMeshId } = renderZone({ meshId: 'srv' });
    await screen.findByText('old.stl');
    await user.click(screen.getByRole('button', { name: es.common.delete }));
    expect(await screen.findByRole('alert')).toHaveTextContent(RUNNING_TEXT);
    noRawText();
    expect(del).toHaveBeenCalledWith('/meshes/srv');
    expect(onSetMeshId).not.toHaveBeenCalled();
  });

  it('borrado de la malla de DISEÑO: el 409 process_running también se muestra', async () => {
    const user = userEvent.setup();
    vi.spyOn(client, 'get').mockResolvedValue({ data: { ...SERVER_MESH_INFO, type: 'design' } });
    vi.spyOn(client, 'delete').mockRejectedValue(conflict('process_running'));
    const { onSetMeshId } = renderZone({ type: 'design', meshId: 'srv' });
    await screen.findByText('old.stl');
    await user.click(screen.getByRole('button', { name: es.common.delete }));
    expect(await screen.findByRole('alert')).toHaveTextContent(RUNNING_TEXT);
    expect(onSetMeshId).not.toHaveBeenCalled();
  });

  it('borrado de una malla sin código conocido muestra el aviso genérico en vez de callar', async () => {
    const user = userEvent.setup();
    vi.spyOn(client, 'get').mockResolvedValue({ data: SERVER_MESH_INFO });
    vi.spyOn(client, 'delete').mockRejectedValue({ response: { status: 500, data: {} } });
    renderZone({ meshId: 'srv' });
    await screen.findByText('old.stl');
    await user.click(screen.getByRole('button', { name: es.common.delete }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
  });

  it('borrado de la topografía local (DELETE /topo/local): el 409 process_running se muestra y el motor no se limpia', async () => {
    const user = userEvent.setup();
    const sha = 'a'.repeat(64);
    useLocalTopo.setState({
      ...initialLocalTopoState,
      status: 'needs_reload',
      expected: {
        sha256: sha,
        filename: 'local.stl',
        nVertices: 3,
        nFaces: 1,
        sizeBytes: 84,
        bounds: { xmin: 0, xmax: 1, ymin: 0, ymax: 1, zmin: 0, zmax: 1 },
      },
    });
    const del = vi.spyOn(client, 'delete').mockRejectedValue(conflict('process_running'));
    const { onSetMeshId } = renderZone({ meshId: `local:${sha}` });
    await screen.findByText('local.stl');
    await user.click(screen.getByRole('button', { name: es.common.delete }));
    expect(await screen.findByRole('alert')).toHaveTextContent(RUNNING_TEXT);
    noRawText();
    await waitFor(() => expect(del).toHaveBeenCalledWith('/topo/local'));
    expect(controller.clear).not.toHaveBeenCalled();
    expect(onSetMeshId).not.toHaveBeenCalled();
  });
});
