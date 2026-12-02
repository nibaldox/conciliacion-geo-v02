// @vitest-environment jsdom
/**
 * X9c — ExportPanel traduce el código del error decodificado
 * (`response.data.detail.code`): `topo_profiles_missing` y los códigos de
 * sincronización con texto en es.json. Sin código, el aviso genérico de siempre.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { mockGet } = vi.hoisted(() => ({ mockGet: vi.fn() }));

vi.mock('../../../api/client', () => ({
  default: {
    get: (...args: unknown[]) => mockGet(...args),
    post: vi.fn(async () => ({ data: {} })),
    put: vi.fn(async () => ({ data: {} })),
    delete: vi.fn(async () => ({ data: {} })),
  },
  getSessionId: () => 'sess',
}));
vi.mock('../../../localTopo/sync', () => ({
  ensureProfiles: vi.fn(async () => ({ state: 'idle', stored: 0, rejected: [] })),
  ensurePlanGrid: vi.fn(async () => ({ state: 'ready' })),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'es' } }),
}));

import { ExportPanel } from '../ExportPanel';
import { localMeshId } from '../../../localTopo/contract';
import { useSession } from '../../../stores/session';
import es from '../../../locales/es.json';

function codeError(code: string | null, message?: string) {
  return Object.assign(new Error('Request failed'), {
    response: {
      status: 409,
      data: code ? { detail: message === undefined ? { code } : { code, message } } : new Blob(['x']),
    },
  });
}

async function failWord(error: unknown, topoMeshId: string) {
  useSession.getState().setTopoMeshId(topoMeshId);
  mockGet.mockImplementation(async (url: string) => {
    if (url === '/export/word') throw error;
    return { data: { sectors: [] }, headers: {} };
  });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
      <ExportPanel />
    </QueryClientProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'export.word' }));
  return waitFor(() => screen.getByRole('alert'));
}

describe('ExportPanel — errores de topografía local', () => {
  beforeEach(() => {
    mockGet.mockReset();
    useSession.getState().reset();
  });
  afterEach(() => {
    useSession.getState().reset();
  });

  it('topo_profiles_missing muestra localTopo.process.blocked', async () => {
    const alert = await failWord(codeError('topo_profiles_missing'), localMeshId('a'.repeat(64)));
    expect(alert).toHaveTextContent('localTopo.process.blocked');
    expect(alert).not.toHaveTextContent('export.error_word');
  });

  it('un código de sincronización muestra localTopo.sync.error.<code>', async () => {
    const alert = await failWord(codeError('topo_fingerprint_mismatch'), localMeshId('a'.repeat(64)));
    expect(alert).toHaveTextContent('localTopo.sync.error.topo_fingerprint_mismatch');
  });

  it('un código sin texto en es.json conserva el aviso genérico', async () => {
    const sync = (es as { localTopo: { sync: { error: Record<string, string> } } }).localTopo.sync.error;
    expect(sync.unlisted_server_code).toBeUndefined();
    const alert = await failWord(codeError('unlisted_server_code'), localMeshId('a'.repeat(64)));
    expect(alert).toHaveTextContent('export.error_word');
  });

  it('con ids de servidor el aviso sigue siendo el genérico aunque el error traiga código', async () => {
    const alert = await failWord(codeError('topo_profiles_missing'), 'server-mesh');
    expect(alert).toHaveTextContent('export.error_word');
  });

  it('un error sin código decodificado (Blob) conserva el aviso genérico', async () => {
    const alert = await failWord(codeError(null), localMeshId('a'.repeat(64)));
    expect(alert).toHaveTextContent('export.error_word');
  });

  it('out_of_memory muestra localTopo.error.out_of_memory y no el genérico (W9C-01)', async () => {
    const alert = await failWord(codeError('out_of_memory'), localMeshId('a'.repeat(64)));
    expect(alert).toHaveTextContent('localTopo.error.out_of_memory');
    expect(alert).not.toHaveTextContent('export.error_word');
  });

  it('engine_unavailable muestra localTopo.error.engine_unavailable (W9C-01)', async () => {
    const alert = await failWord(codeError('engine_unavailable'), localMeshId('a'.repeat(64)));
    expect(alert).toHaveTextContent('localTopo.error.engine_unavailable');
  });

  it('sync_failed muestra localTopo.error.generic y no el detail.message en español (W9C-01)', async () => {
    const alert = await failWord(
      codeError('sync_failed', 'No se pudieron sincronizar los perfiles con el servidor.'),
      localMeshId('a'.repeat(64)),
    );
    expect(alert).toHaveTextContent('localTopo.error.generic');
    expect(alert).not.toHaveTextContent('No se pudieron sincronizar');
  });

  it('un código local sin clave propia usa localTopo.error.generic (W9C-01)', async () => {
    const alert = await failWord(codeError('non_finite_coordinates', 'índice fuera de rango'), localMeshId('a'.repeat(64)));
    expect(alert).toHaveTextContent('localTopo.error.generic');
    expect(alert).not.toHaveTextContent('índice fuera de rango');
  });

  it('con ids de servidor out_of_memory conserva el aviso genérico (W9C-01)', async () => {
    const alert = await failWord(codeError('out_of_memory'), 'server-mesh');
    expect(alert).toHaveTextContent('export.error_word');
  });
});

