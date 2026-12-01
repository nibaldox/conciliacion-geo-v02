// @vitest-environment jsdom
/**
 * X9c — la descarga de un exportable desde el chat con topografía local
 * sincroniza perfiles y grilla (con el QueryClient de la app) y muestra el
 * motivo correcto en el aviso del chat.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const ensureProfiles = vi.fn(async (..._a: unknown[]): Promise<Record<string, unknown>> => ({
  state: 'done',
  stored: 1,
  rejected: [],
}));
const ensurePlanGrid = vi.fn(async (..._a: unknown[]): Promise<Record<string, unknown>> => ({
  state: 'uploaded',
}));

vi.mock('../../../localTopo/sync', () => ({
  ensureProfiles: (...a: unknown[]) => ensureProfiles(...a),
  ensurePlanGrid: (...a: unknown[]) => ensurePlanGrid(...a),
}));
vi.mock('../../../api/client', () => ({
  default: { get: vi.fn(), defaults: { baseURL: '/api/v1' } },
  getSessionId: () => 'sess-x9c',
}));

import { QueryClient } from '@tanstack/react-query';
import { useAIChat } from '../../../stores/aiChat';
import { localMeshId } from '../../../localTopo/contract';
import { useSession } from '../../../stores/session';
import { ToolCallCard, type ToolCardMessage } from '../ToolCallCard';
import { initChatI18n, renderWithProviders } from './chatTestUtils';
import { render } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { I18nextProvider } from 'react-i18next';

const MESSAGE: ToolCardMessage = {
  kind: 'tool',
  id: 't_x9c',
  invocationId: 'inv_x9c',
  name: 'export_report',
  status: 'ok',
  summary: JSON.stringify({ ok: true, format: 'word', filename: 'Informe_Conciliacion.docx' }),
  error: null,
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  initChatI18n();
  ensureProfiles.mockReset();
  ensurePlanGrid.mockReset();
  ensureProfiles.mockResolvedValue({ state: 'done', stored: 1, rejected: [] });
  ensurePlanGrid.mockResolvedValue({ state: 'uploaded' });
  fetchMock = vi.fn(async () => new Response('bin', { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  useAIChat.getState().reset();
  useSession.getState().reset();
});

async function clickDownload() {
  await userEvent.click(screen.getByTestId('ai-chat-tool-toggle'));
  await userEvent.click(screen.getByTestId('ai-chat-tool-download'));
}

describe('ToolCallCard — descarga con topografía local', () => {
  it('pasa el QueryClient del proveedor a la sincronización y luego descarga', async () => {
    useSession.getState().setTopoMeshId(localMeshId('a'.repeat(64)));
    const qc = new QueryClient();
    render(
      <QueryClientProvider client={qc}>
        <I18nextProvider i18n={initChatI18n()}>
          <ToolCallCard message={MESSAGE} />
        </I18nextProvider>
      </QueryClientProvider>,
    );
    await clickDownload();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(ensureProfiles.mock.calls[0]?.[0]).toBe(qc);
    expect(ensurePlanGrid.mock.calls[0]?.[0]).toBe(qc);
    expect(useAIChat.getState().notice).toBeNull();
  });

  it('out_of_memory al sincronizar: aviso localTopo.error.out_of_memory y no descarga (W9C-01)', async () => {
    useSession.getState().setTopoMeshId(localMeshId('a'.repeat(64)));
    ensureProfiles.mockResolvedValue({
      state: 'error',
      stored: 0,
      rejected: [],
      error: { code: 'out_of_memory', message: 'El navegador se quedó sin memoria.' },
    });
    renderWithProviders(<ToolCallCard message={MESSAGE} />);
    await clickDownload();
    await waitFor(() => expect(useAIChat.getState().notice?.key).toBe('localTopo.error.out_of_memory'));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sync_failed al sincronizar: aviso localTopo.error.generic (W9C-01)', async () => {
    useSession.getState().setTopoMeshId(localMeshId('a'.repeat(64)));
    ensureProfiles.mockResolvedValue({
      state: 'error',
      stored: 0,
      rejected: [],
      error: { code: 'sync_failed', message: 'No se pudieron sincronizar.' },
    });
    renderWithProviders(<ToolCallCard message={MESSAGE} />);
    await clickDownload();
    await waitFor(() => expect(useAIChat.getState().notice?.key).toBe('localTopo.error.generic'));
    expect(fetchMock).not.toHaveBeenCalled();
  });


  it('perfiles en error: no descarga y el aviso es el texto del código', async () => {
    useSession.getState().setTopoMeshId(localMeshId('a'.repeat(64)));
    ensureProfiles.mockResolvedValue({
      state: 'error',
      stored: 0,
      rejected: [],
      error: { code: 'topo_local_not_registered', message: 'x' },
    });
    renderWithProviders(<ToolCallCard message={MESSAGE} />);
    await clickDownload();
    await waitFor(() =>
      expect(useAIChat.getState().notice?.key).toBe('localTopo.sync.error.topo_local_not_registered'),
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('409 topo_profiles_missing: aviso localTopo.process.blocked', async () => {
    useSession.getState().setTopoMeshId(localMeshId('a'.repeat(64)));
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ detail: { code: 'topo_profiles_missing', missing: ['S1'] } }), {
        status: 409,
      }),
    );
    renderWithProviders(<ToolCallCard message={MESSAGE} />);
    await clickDownload();
    await waitFor(() => expect(useAIChat.getState().notice?.key).toBe('localTopo.process.blocked'));
    expect(useAIChat.getState().notice?.severity).toBe('error');
  });

  it('con ids de servidor no sincroniza y un 500 sigue dando el aviso genérico', async () => {
    useSession.getState().setTopoMeshId('server-mesh');
    fetchMock.mockResolvedValue(new Response(null, { status: 500 }));
    renderWithProviders(<ToolCallCard message={MESSAGE} />);
    await clickDownload();
    await waitFor(() => expect(useAIChat.getState().notice?.key).toBe('aiChat.notice.download_failed'));
    expect(ensureProfiles).not.toHaveBeenCalled();
    expect(ensurePlanGrid).not.toHaveBeenCalled();
  });
});
