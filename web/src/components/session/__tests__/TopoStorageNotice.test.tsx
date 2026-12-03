/**
 * Aviso no bloqueante de que la topografía `ready` solo está en memoria
 * (`localTopo.storage.unavailable` / `localTopo.storage.quota`).
 * Solo pinta con `status === 'ready'` y `persisted === 'memory_only'`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import i18n from '../../../i18n';
import es from '../../../locales/es.json';
import en from '../../../locales/en.json';
import { initialLocalTopoState, useLocalTopo } from '../../../stores/localTopo';
import type { LocalTopoState } from '../../../localTopo/contract';
import { TopoStorageNotice } from '../TopoStorageNotice';

const freeStorage = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock('../../../localTopo/controller', () => ({
  getLocalTopoController: () => ({ freeStorage }),
}));

const patch = (partial: Partial<LocalTopoState>) =>
  act(() => useLocalTopo.getState().patch({ ...initialLocalTopoState, ...partial }));

beforeEach(async () => {
  freeStorage.mockReset();
  freeStorage.mockResolvedValue(undefined);
  useLocalTopo.getState().reset();
  await i18n.changeLanguage('es');
});

afterEach(() => {
  cleanup();
  useLocalTopo.getState().reset();
});

describe('TopoStorageNotice', () => {
  it('ready + memory_only (storage_unavailable): muestra el aviso de recarga, sin bloquear', () => {
    patch({ status: 'ready', persisted: 'memory_only', persistReason: 'storage_unavailable' });
    const { container } = render(<TopoStorageNotice />);

    const notice = screen.getByText(es.localTopo.storage.unavailable);
    expect(notice).toBeInTheDocument();
    expect(container.querySelector('[data-slot="topo-storage-notice"]')).toHaveAttribute(
      'data-reason',
      'storage_unavailable',
    );
    // Informativo: no es una alerta que interrumpa ni un diálogo.
    expect(screen.getByRole('status')).toBe(container.firstElementChild);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('memory_only por cuota: usa el texto de falta de espacio', () => {
    patch({ status: 'ready', persisted: 'memory_only', persistReason: 'storage_quota' });
    render(<TopoStorageNotice />);

    expect(screen.getByText(es.localTopo.storage.quota)).toBeInTheDocument();
    expect(screen.queryByText(es.localTopo.storage.unavailable)).toBeNull();
  });

  it('sin motivo conocido cae en storage.unavailable', () => {
    patch({ status: 'ready', persisted: 'memory_only', persistReason: null });
    render(<TopoStorageNotice />);
    expect(screen.getByText(es.localTopo.storage.unavailable)).toBeInTheDocument();
  });

  it.each([
    ['guardada', { status: 'ready', persisted: 'stored' }],
    ['en escritura', { status: 'ready', persisted: 'pending' }],
    ['sin dato', { status: 'ready', persisted: null }],
    ['cargando', { status: 'loading', persisted: 'memory_only' }],
    ['needs_reload', { status: 'needs_reload', persisted: 'memory_only' }],
    ['error', { status: 'error', persisted: 'memory_only' }],
    ['reposo', { status: 'idle', persisted: null }],
  ] as const)('no pinta nada con la topografía %s', (_name, partial) => {
    patch(partial);
    const { container } = render(<TopoStorageNotice />);
    expect(container).toBeEmptyDOMElement();
  });

  it('reacciona al store: aparece al fallar la escritura y desaparece al limpiar', () => {
    patch({ status: 'ready', persisted: 'pending' });
    const { container } = render(<TopoStorageNotice />);
    expect(container).toBeEmptyDOMElement();

    act(() =>
      useLocalTopo.getState().patch({ persisted: 'memory_only', persistReason: 'storage_unavailable' }),
    );
    expect(screen.getByText(es.localTopo.storage.unavailable)).toBeInTheDocument();

    act(() => useLocalTopo.getState().reset());
    expect(container).toBeEmptyDOMElement();
  });

  it('el texto existe en inglés', async () => {
    await i18n.changeLanguage('en');
    patch({ status: 'ready', persisted: 'memory_only', persistReason: 'storage_unavailable' });
    render(<TopoStorageNotice />);
    expect(screen.getByText(en.localTopo.storage.unavailable)).toBeInTheDocument();
  });

  describe('F68B-08 — Liberar espacio', () => {
    it('con cuota agotada muestra el botón y llama a freeStorage del controlador', async () => {
      patch({ status: 'ready', persisted: 'memory_only', persistReason: 'storage_quota' });
      render(<TopoStorageNotice />);

      await userEvent.click(screen.getByRole('button', { name: es.localTopo.storage.clear }));

      expect(freeStorage).toHaveBeenCalledTimes(1);
    });

    it('al guardarse la vigente (persisted pasa a stored) el aviso desaparece', async () => {
      freeStorage.mockImplementation(async () => {
        act(() => useLocalTopo.getState().patch({ persisted: 'stored', persistReason: null }));
      });
      patch({ status: 'ready', persisted: 'memory_only', persistReason: 'storage_quota' });
      const { container } = render(<TopoStorageNotice />);

      await userEvent.click(screen.getByRole('button', { name: es.localTopo.storage.clear }));

      await waitFor(() => expect(container).toBeEmptyDOMElement());
    });

    it('no admite dos clics a la vez y se habilita al terminar', async () => {
      let finish!: () => void;
      freeStorage.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
      patch({ status: 'ready', persisted: 'memory_only', persistReason: 'storage_quota' });
      render(<TopoStorageNotice />);
      // Con `loading` el nombre accesible cambia: se conserva el nodo.
      const button = screen.getByRole('button', { name: es.localTopo.storage.clear });

      await userEvent.click(button);
      await waitFor(() => expect(button).toBeDisabled());
      await userEvent.click(button);
      expect(freeStorage).toHaveBeenCalledTimes(1);

      await act(async () => finish());
      await waitFor(() => expect(button).not.toBeDisabled());
    });

    it('sin cuota (storage_unavailable o sin motivo) no hay botón: liberar espacio no ayuda', () => {
      patch({ status: 'ready', persisted: 'memory_only', persistReason: 'storage_unavailable' });
      render(<TopoStorageNotice />);
      expect(screen.queryByRole('button')).toBeNull();
    });
  });
});
