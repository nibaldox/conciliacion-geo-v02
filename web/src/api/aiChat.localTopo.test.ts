// @vitest-environment jsdom
/**
 * X9c — `downloadExportFile` con topografía local: sincroniza perfiles y grilla
 * antes de pedir el archivo y traduce el motivo de un bloqueo. Con ids de
 * servidor no cambia nada.
 */
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ensureProfiles = vi.fn(async (..._a: unknown[]): Promise<Record<string, unknown>> => ({
  state: 'idle',
  stored: 0,
  rejected: [],
}));
const ensurePlanGrid = vi.fn(async (..._a: unknown[]): Promise<Record<string, unknown>> => ({
  state: 'ready',
}));

vi.mock('../localTopo/sync', () => ({
  ensureProfiles: (...a: unknown[]) => ensureProfiles(...a),
  ensurePlanGrid: (...a: unknown[]) => ensurePlanGrid(...a),
}));
vi.mock('./client', () => ({
  default: { defaults: { baseURL: '/api/v1' }, get: vi.fn(), delete: vi.fn() },
  getSessionId: () => 'sess-x9c',
}));

import {
  ExportDownloadError,
  downloadExportFile,
  exportDownloadNoticeKey,
  topoExportErrorKey,
  type ExportDownloadInfo,
} from './aiChat';
import { localMeshId } from '../localTopo/contract';
import { useSession } from '../stores/session';
import es from '../locales/es.json';
import en from '../locales/en.json';

const INFO: ExportDownloadInfo = {
  format: 'word',
  filename: 'Informe_Conciliacion.docx',
  endpoint: '/api/v1/export/word',
  contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

let qc: QueryClient;
let fetchMock: ReturnType<typeof vi.fn>;
const order: string[] = [];

beforeEach(() => {
  qc = new QueryClient();
  order.length = 0;
  ensureProfiles.mockReset();
  ensurePlanGrid.mockReset();
  ensureProfiles.mockImplementation(async () => {
    order.push('profiles');
    return { state: 'done', stored: 2, rejected: [] };
  });
  ensurePlanGrid.mockImplementation(async () => {
    order.push('grid');
    return { state: 'uploaded' };
  });
  fetchMock = vi.fn(async () => {
    order.push('fetch');
    return new Response('binary', { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  useSession.getState().reset();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useSession.getState().reset();
});

describe('downloadExportFile — topografía local', () => {
  it('sincroniza perfiles y grilla (con el QueryClient recibido) antes de descargar', async () => {
    useSession.getState().setTopoMeshId(localMeshId('a'.repeat(64)));
    await downloadExportFile(INFO, { queryClient: qc });
    expect(ensureProfiles.mock.calls[0]?.[0]).toBe(qc);
    expect(ensurePlanGrid.mock.calls[0]?.[0]).toBe(qc);
    expect(order).toEqual(['profiles', 'grid', 'fetch']);
  });

  it('reenvía la señal del llamador a ensureProfiles y ensurePlanGrid (W9C-02 b)', async () => {
    useSession.getState().setTopoMeshId(localMeshId('a'.repeat(64)));
    const controller = new AbortController();
    await downloadExportFile(INFO, { queryClient: qc, signal: controller.signal });
    const profileOptions = ensureProfiles.mock.calls[0]?.[1] as { signal?: AbortSignal } | undefined;
    const gridOptions = ensurePlanGrid.mock.calls[0]?.[1] as { signal?: AbortSignal } | undefined;
    expect(profileOptions?.signal).toBe(controller.signal);
    expect(gridOptions?.signal).toBe(controller.signal);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ signal: controller.signal });
  });

  it('con id de servidor no lee el código de un 409 (W9C-02 a)', async () => {
    useSession.getState().setTopoMeshId('server-mesh');
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ detail: { code: 'topo_profiles_missing' } }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const err = await downloadExportFile(INFO, { queryClient: qc }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExportDownloadError);
    expect((err as ExportDownloadError).code).toBeUndefined();
    expect(exportDownloadNoticeKey(err)).toBe('aiChat.notice.download_failed');
  });

  it('con id de servidor no sincroniza nada y descarga igual', async () => {
    useSession.getState().setTopoMeshId('server-mesh');
    await downloadExportFile(INFO, { queryClient: qc });
    expect(ensureProfiles).not.toHaveBeenCalled();
    expect(ensurePlanGrid).not.toHaveBeenCalled();
    expect(order).toEqual(['fetch']);
  });

  it('perfiles en error: no descarga y expone el código', async () => {
    useSession.getState().setTopoMeshId(localMeshId('a'.repeat(64)));
    ensureProfiles.mockResolvedValue({
      state: 'error',
      stored: 0,
      rejected: [],
      error: { code: 'cutter_version_mismatch', message: 'x' },
    });
    const err = await downloadExportFile(INFO, { queryClient: qc }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExportDownloadError);
    expect((err as ExportDownloadError).code).toBe('cutter_version_mismatch');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(ensurePlanGrid).not.toHaveBeenCalled();
    expect(exportDownloadNoticeKey(err)).toBe('localTopo.sync.error.cutter_version_mismatch');
  });

  it('grilla con topo_fingerprint_mismatch: no descarga', async () => {
    useSession.getState().setTopoMeshId(localMeshId('a'.repeat(64)));
    ensurePlanGrid.mockResolvedValue({
      state: 'error',
      error: { code: 'topo_fingerprint_mismatch', message: 'x' },
    });
    const err = await downloadExportFile(INFO, { queryClient: qc }).catch((e: unknown) => e);
    expect((err as ExportDownloadError).code).toBe('topo_fingerprint_mismatch');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(exportDownloadNoticeKey(err)).toBe('localTopo.sync.error.topo_fingerprint_mismatch');
  });

  it('409 topo_profiles_missing del servidor: expone el código y el aviso localTopo.process.blocked', async () => {
    useSession.getState().setTopoMeshId(localMeshId('a'.repeat(64)));
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ detail: { code: 'topo_profiles_missing', missing: ['S1'] } }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const err = await downloadExportFile(INFO, { queryClient: qc }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExportDownloadError);
    expect((err as ExportDownloadError).code).toBe('topo_profiles_missing');
    expect((err as Error).message).toBe('export_download_failed_409');
    expect(exportDownloadNoticeKey(err)).toBe('localTopo.process.blocked');
  });

  it('sin QueryClient y con topografía local falla sin descargar ni crear otro cliente', async () => {
    useSession.getState().setTopoMeshId(localMeshId('a'.repeat(64)));
    await expect(downloadExportFile(INFO)).rejects.toThrow('export_download_missing_query_client');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('exportDownloadNoticeKey', () => {
  it('usa la clave genérica para errores sin código o con código sin traducción', () => {
    expect(exportDownloadNoticeKey(new Error('export_download_failed_500'))).toBe(
      'aiChat.notice.download_failed',
    );
    expect(exportDownloadNoticeKey(new ExportDownloadError('x', 'unlisted_server_code'))).toBe(
      'aiChat.notice.download_failed',
    );
  });

  it('topo_server_mesh_exists usa su clave propia (no el aviso genérico)', () => {
    expect(exportDownloadNoticeKey(new ExportDownloadError('x', 'topo_server_mesh_exists'))).toBe(
      'localTopo.sync.error.topo_server_mesh_exists',
    );
  });

  it('toda clave devuelta existe en es.json', () => {
    const sync = (es as { localTopo: { sync: { error: Record<string, string> } } }).localTopo.sync.error;
    for (const code of Object.keys(sync)) {
      expect(exportDownloadNoticeKey(new ExportDownloadError('x', code))).toBe(`localTopo.sync.error.${code}`);
    }
  });

  it('out_of_memory y engine_unavailable usan sus claves localTopo.error.* (W9C-01)', () => {
    expect(exportDownloadNoticeKey(new ExportDownloadError('x', 'out_of_memory'))).toBe(
      'localTopo.error.out_of_memory',
    );
    expect(exportDownloadNoticeKey(new ExportDownloadError('x', 'engine_unavailable'))).toBe(
      'localTopo.error.engine_unavailable',
    );
  });

  it('sync_failed y otros códigos locales sin clave propia usan localTopo.error.generic (W9C-01)', () => {
    for (const code of ['sync_failed', 'non_finite_coordinates', 'internal']) {
      expect(exportDownloadNoticeKey(new ExportDownloadError('x', code))).toBe('localTopo.error.generic');
    }
  });
});

describe('topoExportErrorKey', () => {
  it('mapea los códigos locales a sus claves y deja sin clave los códigos de servidor ajenos', () => {
    expect(topoExportErrorKey('topo_profiles_missing')).toBe('localTopo.process.blocked');
    expect(topoExportErrorKey('topo_fingerprint_mismatch')).toBe(
      'localTopo.sync.error.topo_fingerprint_mismatch',
    );
    expect(topoExportErrorKey('out_of_memory')).toBe('localTopo.error.out_of_memory');
    expect(topoExportErrorKey('engine_unavailable')).toBe('localTopo.error.engine_unavailable');
    expect(topoExportErrorKey('sync_failed')).toBe('localTopo.error.generic');
    expect(topoExportErrorKey('topo_server_mesh_exists')).toBe(
      'localTopo.sync.error.topo_server_mesh_exists',
    );
    expect(topoExportErrorKey('unlisted_server_code')).toBeNull();
    expect(topoExportErrorKey('constructor')).toBeNull();
    expect(topoExportErrorKey(undefined)).toBeNull();
  });

  it('toda clave devuelta existe en es.json y en.json', () => {
    const codes = [
      'topo_profiles_missing',
      'topo_fingerprint_mismatch',
      'cutter_version_mismatch',
      'topo_local_not_registered',
      'profile_body_too_large',
      'profile_batch_invalid',
      'profile_rejected',
      'plan_grid_spec_mismatch',
      'plan_grid_invalid',
      'topo_server_mesh_exists',
      'out_of_memory',
      'engine_unavailable',
      'sync_failed',
      'invalid_stl',
      'internal',
    ];
    const lookup = (dict: unknown, dotted: string): unknown =>
      dotted.split('.').reduce<unknown>(
        (node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined),
        dict,
      );
    for (const code of codes) {
      const key = topoExportErrorKey(code);
      expect(key, code).not.toBeNull();
      expect(typeof lookup(es, key as string), `es ${key}`).toBe('string');
      expect(typeof lookup(en, key as string), `en ${key}`).toBe('string');
    }
  });
});
