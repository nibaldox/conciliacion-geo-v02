import { act, cleanup, render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RecentSessionsList } from './RecentSessionsList';
import { initialLocalTopoState, useLocalTopo } from '../../stores/localTopo';
import '../../i18n';

const state = vi.hoisted(() => ({ result: {} as unknown }));
const catalog = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn() }));
vi.mock('../../api/sessions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../api/sessions')>()),
  useRecentSessions: () => state.result,
}));
vi.mock('../../localTopo/storage/catalog', () => ({
  createTopoCatalog: () => { catalog.create(); return { list: catalog.list }; },
}));
vi.mock('../../api/client', () => ({ getSessionId: () => '0', setSessionId: vi.fn() }));

const sessions = Array.from({ length: 6 }, (_, index) => ({
  session_id: String(index), created_at: '2026-01-01T00:00:00Z', last_used_at: '2026-01-01T00:00:00Z',
  expires_at: '2026-12-01T00:00:00Z', design_filename: `design-${index}.stl`, topo_filename: 'topo.stl',
  n_sections: 1, n_results: 2, process_status: 'completed',
}));
function mount() {
  return render(<QueryClientProvider client={new QueryClient()}><RecentSessionsList /></QueryClientProvider>);
}
afterEach(cleanup);
beforeEach(() => {
  state.result = { isSuccess: true, data: { ttl_days: 30, sessions } };
  catalog.list.mockReset();
  catalog.create.mockClear();
  catalog.list.mockResolvedValue([]);
  useLocalTopo.setState({ ...initialLocalTopoState });
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
});
describe('recent sessions in the rail', () => {
  it('shows five sessions, marks the current one, and opens the full list', () => {
    mount();
    expect(screen.getByText('Recent sessions')).toBeTruthy();
    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(5);
    expect(within(rows[0]).getByText('Current')).toBeTruthy();
    expect(within(rows[1]).getByRole('button', { name: 'Open' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'View all' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
  it('renders nothing when the endpoint fails', () => {
    state.result = { isSuccess: false, isError: true };
    const { container } = mount();
    expect(container.firstChild).toBeNull();
  });
  it('renders nothing when sessions is not an array', () => {
    state.result = { isSuccess: true, data: { sessions: null } };
    const { container } = mount();
    expect(container.firstChild).toBeNull();
  });
  it('renders nothing for an empty list', () => {
    state.result = { isSuccess: true, data: { ttl_days: 30, sessions: [] } };
    const { container } = mount();
    expect(container.firstChild).toBeNull();
  });
  it('sin topo_sha256 el render no cambia y no se consulta el catálogo', async () => {
    mount();
    const rows = screen.getAllByRole('listitem');
    expect(within(rows[0]).getByText('design-0.stl / topo.stl')).toBeTruthy();
    expect(rows[0].querySelector('[data-slot="recent-topo-state"]')).toBeNull();
    await Promise.resolve();
    expect(catalog.create).not.toHaveBeenCalled();
    expect(catalog.list).not.toHaveBeenCalled();
  });
});

describe('recent sessions with local topography', () => {
  const SHA_STORED = 'a'.repeat(64);
  const SHA_META = 'b'.repeat(64);
  const withLocal = [
    { ...sessions[1], topo_filename: 'cantera.stl', topo_sha256: SHA_STORED },
    { ...sessions[2], topo_filename: 'norte.stl', topo_sha256: SHA_META },
    { ...sessions[3], topo_sha256: null },
  ];
  beforeEach(() => {
    state.result = { isSuccess: true, data: { ttl_days: 30, sessions: withLocal } };
  });
  const stateOf = (row: HTMLElement) => row.querySelector('[data-slot="recent-topo-state"]');

  it('distingue el archivo en este navegador de los solo metadatos', async () => {
    catalog.list.mockResolvedValue([{ sha256: SHA_STORED, filename: 'cantera.stl' }]);
    mount();
    const rows = screen.getAllByRole('listitem');
    expect(within(rows[0]).getByText(/cantera\.stl/)).toBeTruthy();
    await waitFor(() => expect(stateOf(rows[0])?.getAttribute('data-topo-state')).toBe('available'));
    expect(within(rows[0]).getByText('In this browser')).toBeTruthy();
    expect(within(rows[1]).getByText(/norte\.stl/)).toBeTruthy();
    expect(stateOf(rows[1])?.getAttribute('data-topo-state')).toBe('metadata_only');
    expect(within(rows[1]).getByText('Metadata only: load the file again')).toBeTruthy();
    expect(stateOf(rows[2])).toBeNull();
    expect(catalog.list).toHaveBeenCalledTimes(1);
  });

  it('muestra un estado de carga mientras consulta el catálogo', async () => {
    let resolve!: (value: unknown[]) => void;
    catalog.list.mockReturnValue(new Promise((r) => { resolve = r; }));
    mount();
    const rows = screen.getAllByRole('listitem');
    expect(stateOf(rows[0])?.getAttribute('data-topo-state')).toBe('loading');
    expect(stateOf(rows[0])?.getAttribute('aria-busy')).toBe('true');
    resolve([{ sha256: SHA_META, filename: 'norte.stl' }]);
    await waitFor(() => expect(stateOf(rows[1])?.getAttribute('data-topo-state')).toBe('available'));
    expect(stateOf(rows[0])?.getAttribute('data-topo-state')).toBe('metadata_only');
  });

  it('si el catálogo falla trata la huella como solo metadatos', async () => {
    catalog.list.mockRejectedValue(new Error('idb bloqueado'));
    mount();
    const rows = screen.getAllByRole('listitem');
    await waitFor(() => expect(stateOf(rows[0])?.getAttribute('data-topo-state')).toBe('metadata_only'));
    expect(stateOf(rows[1])?.getAttribute('data-topo-state')).toBe('metadata_only');
  });

  it('la topografía ya cargada en esta pestaña cuenta como disponible', async () => {
    useLocalTopo.setState({ status: 'ready', sha256: SHA_META, filename: 'norte.stl' });
    mount();
    const rows = screen.getAllByRole('listitem');
    await waitFor(() => expect(stateOf(rows[1])?.getAttribute('data-topo-state')).toBe('available'));
    expect(stateOf(rows[0])?.getAttribute('data-topo-state')).toBe('metadata_only');
  });

  describe('refresco al cambiar la topografía activa', () => {
    const entry = (sha256: string) => ({ sha256, filename: `${sha256[0]}.stl` });
    const rowStates = () => screen.getAllByRole('listitem').map((row) => stateOf(row)?.getAttribute('data-topo-state') ?? null);
    const activate = (sha256: string | null) => act(() => {
      useLocalTopo.setState(sha256 ? { status: 'ready', sha256, filename: 'x.stl' } : { ...initialLocalTopoState });
    });

    it('cargar otra huella vuelve a consultar el catálogo y actualiza el estado', async () => {
      catalog.list.mockResolvedValue([]);
      mount();
      await waitFor(() => expect(rowStates()).toEqual(['metadata_only', 'metadata_only', null]));
      expect(catalog.list).toHaveBeenCalledTimes(1);
      catalog.list.mockResolvedValue([entry(SHA_META)]);
      activate('c'.repeat(64));
      await waitFor(() => expect(catalog.list).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(rowStates()).toEqual(['metadata_only', 'available', null]));
    });

    it('una expulsión del catálogo pasa a metadata_only al cambiar la activa', async () => {
      catalog.list.mockResolvedValue([entry(SHA_STORED), entry(SHA_META)]);
      mount();
      await waitFor(() => expect(rowStates()).toEqual(['available', 'available', null]));
      catalog.list.mockResolvedValue([entry(SHA_META)]);
      activate('d'.repeat(64));
      await waitFor(() => expect(rowStates()).toEqual(['metadata_only', 'available', null]));
    });

    it('limpiar la activa también refresca', async () => {
      catalog.list.mockResolvedValue([]);
      useLocalTopo.setState({ status: 'ready', sha256: SHA_STORED, filename: 'x.stl' });
      mount();
      await waitFor(() => expect(catalog.list).toHaveBeenCalledTimes(1));
      expect(rowStates()).toEqual(['available', 'metadata_only', null]);
      activate(null);
      await waitFor(() => expect(catalog.list).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(rowStates()).toEqual(['metadata_only', 'metadata_only', null]));
    });

    it('no parpadea a loading mientras refresca', async () => {
      catalog.list.mockResolvedValue([entry(SHA_STORED)]);
      mount();
      await waitFor(() => expect(rowStates()).toEqual(['available', 'metadata_only', null]));
      let resolve!: (value: unknown[]) => void;
      catalog.list.mockReturnValue(new Promise((r) => { resolve = r; }));
      const seen: Array<Array<string | null>> = [];
      activate('e'.repeat(64));
      await waitFor(() => expect(catalog.list).toHaveBeenCalledTimes(2));
      seen.push(rowStates());
      resolve([entry(SHA_META)]);
      await waitFor(() => expect(rowStates()).toEqual(['metadata_only', 'available', null]));
      seen.push(rowStates());
      expect(seen[0]).toEqual(['available', 'metadata_only', null]);
      expect(document.querySelector('[data-topo-state="loading"]')).toBeNull();
    });

    it('descarta una respuesta vieja que llega después de una más nueva', async () => {
      let resolveOld!: (value: unknown[]) => void;
      catalog.list.mockReturnValueOnce(new Promise((r) => { resolveOld = r; }));
      mount();
      expect(rowStates()).toEqual(['loading', 'loading', null]);
      catalog.list.mockResolvedValue([entry(SHA_META)]);
      activate('f'.repeat(64));
      await waitFor(() => expect(rowStates()).toEqual(['metadata_only', 'available', null]));
      await act(async () => { resolveOld([entry(SHA_STORED)]); await Promise.resolve(); });
      expect(rowStates()).toEqual(['metadata_only', 'available', null]);
    });

    it('no actualiza tras desmontar', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      let resolve!: (value: unknown[]) => void;
      catalog.list.mockReturnValue(new Promise((r) => { resolve = r; }));
      const view = mount();
      view.unmount();
      await act(async () => { resolve([entry(SHA_STORED)]); await Promise.resolve(); });
      expect(errors).not.toHaveBeenCalled();
      errors.mockRestore();
    });
  });

  it('el diálogo completo muestra el mismo estado', async () => {
    const many = [...withLocal, ...sessions.slice(4, 6), { ...sessions[0], session_id: 'z', topo_filename: 'sexta.stl', topo_sha256: SHA_STORED }];
    state.result = { isSuccess: true, data: { ttl_days: 30, sessions: many } };
    catalog.list.mockResolvedValue([{ sha256: SHA_STORED, filename: 'cantera.stl' }]);
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'View all' }));
    const dialog = screen.getByRole('dialog');
    const last = within(dialog).getAllByRole('listitem').find((li) => /sexta\.stl/.test(li.textContent ?? ''));
    expect(last).toBeTruthy();
    await waitFor(() => expect(stateOf(last as HTMLElement)?.getAttribute('data-topo-state')).toBe('available'));
    expect(within(last as HTMLElement).getByText('In this browser')).toBeTruthy();
  });
});
