import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import es from '../../../locales/es.json';
import { useSession } from '../../../stores/session';

const apiState = vi.hoisted(() => ({
  sections: [] as { id: string }[],
  status: undefined as { status: string } | undefined,
}));

vi.mock('../../../api/hooks', () => ({
  useSections: () => ({ data: apiState.sections }),
  useProcessStatus: () => ({ data: apiState.status }),
}));

import { ViewsToolbar } from '../ViewsToolbar';

const i18n = createInstance();
void i18n.init({ lng: 'es', resources: { es: { translation: es } }, initAsync: false });

// jsdom no calcula layout: la geometría solo del nav se simula con este objeto.
const layout = { scrollWidth: 0, clientWidth: 0, scrollLeft: 0 };
const NAV_LAYOUT_KEYS = ['scrollWidth', 'clientWidth', 'scrollLeft'] as const;

function installNavLayout() {
  for (const key of NAV_LAYOUT_KEYS) {
    Object.defineProperty(HTMLElement.prototype, key, {
      configurable: true,
      get(this: HTMLElement) {
        return this.dataset.slot === 'views-toolbar' ? layout[key] : 0;
      },
    });
  }
}

function setOverflow(scrollWidth: number, clientWidth: number, scrollLeft = 0) {
  Object.assign(layout, { scrollWidth, clientWidth, scrollLeft });
}

function renderToolbar() {
  return render(<I18nextProvider i18n={i18n}><ViewsToolbar /></I18nextProvider>);
}

function getNav(container: HTMLElement): HTMLElement {
  const nav = container.querySelector<HTMLElement>('[data-slot="views-toolbar"]');
  if (!nav) throw new Error('nav [data-slot="views-toolbar"] no encontrado');
  return nav;
}

beforeEach(() => {
  useSession.getState().reset();
  apiState.sections = [];
  apiState.status = undefined;
  setOverflow(0, 0, 0);
  installNavLayout();
});

afterEach(() => {
  for (const key of NAV_LAYOUT_KEYS) Reflect.deleteProperty(HTMLElement.prototype, key);
  vi.unstubAllGlobals();
});

describe('ViewsToolbar edge fades', () => {
  it('shows the right fade when tabs overflow past the visible area', async () => {
    const { container } = renderToolbar();
    const nav = getNav(container);
    setOverflow(900, 400, 0);
    fireEvent.scroll(nav);
    await waitFor(() => {
      expect(container.querySelector('[data-slot="views-toolbar-fade-end"]')).not.toBeNull();
    });
  });

  it('shows no fades when every tab fits', () => {
    const { container } = renderToolbar();
    setOverflow(400, 400, 0);
    fireEvent.scroll(getNav(container));
    expect(container.querySelector('[data-slot="views-toolbar-fade-end"]')).toBeNull();
    expect(container.querySelector('[data-slot="views-toolbar-fade-start"]')).toBeNull();
  });

  it('shows the left fade and no right fade when scrolled to the end', () => {
    const { container } = renderToolbar();
    setOverflow(900, 400, 500);
    fireEvent.scroll(getNav(container));
    expect(container.querySelector('[data-slot="views-toolbar-fade-start"]')).not.toBeNull();
    expect(container.querySelector('[data-slot="views-toolbar-fade-end"]')).toBeNull();
  });

  it('wraps the nav in a shrink-0 container so the flex parent cannot compress it', () => {
    const { container } = renderToolbar();
    const nav = getNav(container);
    expect(nav.parentElement).toHaveClass('relative', 'shrink-0', 'min-w-0');
    expect(nav.parentElement?.querySelector(':scope > [data-slot="views-toolbar"]')).toBe(nav);
    expect(nav).toHaveClass('overflow-x-auto', 'shrink-0');
  });

  it('marks the fades as decorative, non-focusable and pointer-transparent', () => {
    const { container } = renderToolbar();
    setOverflow(900, 400, 500);
    fireEvent.scroll(getNav(container));
    const start = container.querySelector('[data-slot="views-toolbar-fade-start"]');
    expect(start).toHaveAttribute('aria-hidden', 'true');
    expect(start).not.toHaveAttribute('tabindex');
    expect(start).toHaveClass('pointer-events-none', 'absolute', 'inset-y-0', 'bg-linear-to-r', 'from-surface-raised', 'to-transparent');
    setOverflow(900, 400, 0);
    fireEvent.scroll(getNav(container));
    const end = container.querySelector('[data-slot="views-toolbar-fade-end"]');
    expect(end).toHaveAttribute('aria-hidden', 'true');
    expect(end).not.toHaveAttribute('tabindex');
    expect(end).toHaveClass('pointer-events-none', 'absolute', 'inset-y-0', 'bg-linear-to-l', 'from-surface-raised', 'to-transparent');
  });

  it('computes the fades on mount without waiting for a scroll event', () => {
    setOverflow(900, 400, 0);
    const { container } = renderToolbar();
    expect(container.querySelector('[data-slot="views-toolbar-fade-end"]')).not.toBeNull();
  });

  it('recalculates when the lock state changes', () => {
    setOverflow(400, 400, 0);
    const { container, rerender } = renderToolbar();
    expect(container.querySelector('[data-slot="views-toolbar-fade-end"]')).toBeNull();
    setOverflow(900, 400, 0);
    apiState.sections = [{ id: 'section-1' }];
    apiState.status = { status: 'complete' };
    rerender(<I18nextProvider i18n={i18n}><ViewsToolbar /></I18nextProvider>);
    expect(container.querySelector('[data-slot="views-toolbar-fade-end"]')).not.toBeNull();
  });

  it('recalculates when the language changes', async () => {
    setOverflow(400, 400, 0);
    const { container } = renderToolbar();
    expect(container.querySelector('[data-slot="views-toolbar-fade-end"]')).toBeNull();
    setOverflow(900, 400, 0);
    try {
      await act(async () => { await i18n.changeLanguage('en'); });
      expect(container.querySelector('[data-slot="views-toolbar-fade-end"]')).not.toBeNull();
    } finally {
      await act(async () => { await i18n.changeLanguage('es'); });
    }
  });

  it('observes the nav and tablist, recalculates on resize and disconnects on unmount', () => {
    const created: { targets: Element[]; disconnected: boolean; trigger: () => void }[] = [];
    class FakeResizeObserver {
      readonly targets: Element[] = [];
      disconnected = false;
      readonly callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
        created.push(this);
      }
      observe(target: Element) { this.targets.push(target); }
      unobserve() {}
      disconnect() { this.disconnected = true; }
      trigger() { this.callback([], this as unknown as ResizeObserver); }
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    setOverflow(400, 400, 0);
    const { container, unmount } = renderToolbar();
    const nav = getNav(container);
    const tablist = container.querySelector('[role="tablist"]');
    expect(tablist).not.toBeNull();
    expect(created.some((observer) => observer.targets.includes(nav))).toBe(true);
    expect(created.some((observer) => observer.targets.includes(tablist as Element))).toBe(true);
    setOverflow(900, 400, 0);
    act(() => { for (const observer of created) observer.trigger(); });
    expect(container.querySelector('[data-slot="views-toolbar-fade-end"]')).not.toBeNull();
    unmount();
    expect(created.length).toBeGreaterThan(0);
    expect(created.every((observer) => observer.disconnected)).toBe(true);
  });

  it('oculta el desvanecido derecho al llegar al final real con zoom fraccional (tolerancia de 2 px)', () => {
    const { container } = renderToolbar();
    setOverflow(571, 406, 163.6);
    fireEvent.scroll(getNav(container));
    expect(container.querySelector('[data-slot="views-toolbar-fade-end"]')).toBeNull();
  });

  it('mantiene el desvanecido derecho cuando faltan 3 px o más por desplazar', () => {
    const { container } = renderToolbar();
    setOverflow(571, 406, 162);
    fireEvent.scroll(getNav(container));
    expect(container.querySelector('[data-slot="views-toolbar-fade-end"]')).not.toBeNull();
  });

  it('oculta el desvanecido izquierdo con 1.4 px de desplazamiento', () => {
    const { container } = renderToolbar();
    setOverflow(900, 400, 1.4);
    fireEvent.scroll(getNav(container));
    expect(container.querySelector('[data-slot="views-toolbar-fade-start"]')).toBeNull();
  });

  it('muestra el desvanecido izquierdo con 3 px de desplazamiento', () => {
    const { container } = renderToolbar();
    setOverflow(900, 400, 3);
    fireEvent.scroll(getNav(container));
    expect(container.querySelector('[data-slot="views-toolbar-fade-start"]')).not.toBeNull();
  });
});
