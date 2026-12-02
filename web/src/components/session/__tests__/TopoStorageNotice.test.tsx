/**
 * Aviso no bloqueante de que la topografía `ready` solo está en memoria
 * (`localTopo.storage.unavailable` / `localTopo.storage.quota`).
 * Solo pinta con `status === 'ready'` y `persisted === 'memory_only'`.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import i18n from '../../../i18n';
import es from '../../../locales/es.json';
import en from '../../../locales/en.json';
import { initialLocalTopoState, useLocalTopo } from '../../../stores/localTopo';
import type { LocalTopoState } from '../../../localTopo/contract';
import { TopoStorageNotice } from '../TopoStorageNotice';

const patch = (partial: Partial<LocalTopoState>) =>
  act(() => useLocalTopo.getState().patch({ ...initialLocalTopoState, ...partial }));

beforeEach(async () => {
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
});
