import { Suspense, lazy, type ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import i18n from 'i18next';
import es from '../../locales/es.json';

import { ErrorBoundary } from '../ErrorBoundary';
import { resetFailedLazyImports, retryableLazy } from '../retryableLazy';

const testI18n = i18n.createInstance();
void testI18n.use(initReactI18next).init({ lng: 'es', resources: { es: { translation: es } } });

function Loaded() {
  return <div>vista cargada</div>;
}

interface LabelProps {
  label: string;
}

function LoadedWithLabel({ label }: LabelProps) {
  return (
    <div>
      <p>vista cargada</p>
      <p>{`etiqueta: ${label}`}</p>
    </div>
  );
}

type LoadedModule = { default: typeof Loaded };
type LabelModule = { default: typeof LoadedWithLabel };

function networkError() {
  return new Error('Failed to fetch dynamically imported module');
}

function muteReactErrors() {
  return vi.spyOn(console, 'error').mockImplementation(() => {});
}

// Deja pasar un ciclo para comprobar que no hay reintentos automáticos.
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

function renderBoundary(view: ReactElement) {
  return render(
    <I18nextProvider i18n={testI18n}>
      <ErrorBoundary>
        <Suspense fallback={null}>{view}</Suspense>
      </ErrorBoundary>
    </I18nextProvider>,
  );
}

describe('retryableLazy', () => {
  afterEach(() => {
    cleanup();
    // El registro de entradas es global: no dejar fallos de un test en el siguiente.
    resetFailedLazyImports();
    vi.restoreAllMocks();
  });

  it('a) no reintenta solo; «Reintentar» vuelve a importar y muestra la vista', async () => {
    const importer = vi
      .fn<() => Promise<LoadedModule>>()
      .mockRejectedValueOnce(networkError())
      .mockResolvedValueOnce({ default: Loaded });
    const Vista = retryableLazy(importer);
    muteReactErrors();

    renderBoundary(<Vista />);
    expect(await screen.findByRole('button', { name: 'Reintentar' })).toBeInTheDocument();
    await settle();
    expect(screen.queryByText('vista cargada')).not.toBeInTheDocument();
    expect(importer).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
    expect(await screen.findByText('vista cargada')).toBeInTheDocument();
    expect(importer).toHaveBeenCalledTimes(2);
  });

  it('b) fallo persistente: sin bucle; cada «Reintentar» hace exactamente una llamada más', async () => {
    const importer = vi.fn<() => Promise<LoadedModule>>().mockRejectedValue(networkError());
    const Vista = retryableLazy(importer);
    muteReactErrors();

    renderBoundary(<Vista />);
    expect(await screen.findByRole('button', { name: 'Reintentar' })).toBeInTheDocument();
    await settle();
    expect(importer).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
    expect(await screen.findByRole('button', { name: 'Reintentar' })).toBeInTheDocument();
    await settle();
    expect(importer).toHaveBeenCalledTimes(2);
  });

  it('caracterización: React.lazy directo no vuelve a importar tras «Reintentar»', async () => {
    const importer = vi.fn<() => Promise<LoadedModule>>().mockRejectedValue(networkError());
    const Vista = lazy(importer);
    muteReactErrors();

    renderBoundary(<Vista />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reintentar' }));

    expect(await screen.findByRole('button', { name: 'Reintentar' })).toBeInTheDocument();
    await settle();
    expect(screen.queryByText('vista cargada')).not.toBeInTheDocument();
    expect(importer).toHaveBeenCalledTimes(1);
  });

  it('c) importación correcta a la primera: se ve la vista con sus props y una sola llamada', async () => {
    const importer = vi.fn<() => Promise<LabelModule>>().mockResolvedValue({ default: LoadedWithLabel });
    const Vista = retryableLazy(importer);

    renderBoundary(<Vista label="a-1" />);

    expect(await screen.findByText('vista cargada')).toBeInTheDocument();
    expect(screen.getByText('etiqueta: a-1')).toBeInTheDocument();
    await settle();
    expect(importer).toHaveBeenCalledTimes(1);
  });

  it('d) resetFailedLazyImports() solo reinicia la entrada fallida y devuelve 1', async () => {
    const okImporter = vi.fn<() => Promise<LoadedModule>>().mockResolvedValue({ default: Loaded });
    const failImporter = vi.fn<() => Promise<LoadedModule>>().mockRejectedValue(networkError());
    const OkVista = retryableLazy(okImporter);
    const FailVista = retryableLazy(failImporter);
    muteReactErrors();

    render(
      <I18nextProvider i18n={testI18n}>
        <ErrorBoundary>
          <Suspense fallback={null}>
            <OkVista />
          </Suspense>
        </ErrorBoundary>
        <ErrorBoundary>
          <Suspense fallback={null}>
            <FailVista />
          </Suspense>
        </ErrorBoundary>
      </I18nextProvider>,
    );
    expect(await screen.findByText('vista cargada')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Reintentar' })).toBeInTheDocument();
    await settle();
    expect(okImporter).toHaveBeenCalledTimes(1);
    expect(failImporter).toHaveBeenCalledTimes(1);

    expect(resetFailedLazyImports()).toBe(1);
    await settle();
    expect(okImporter).toHaveBeenCalledTimes(1);
    expect(failImporter).toHaveBeenCalledTimes(1);
  });

  it('e) dos fallos seguidos y un tercer intento correcto', async () => {
    const importer = vi
      .fn<() => Promise<LoadedModule>>()
      .mockRejectedValueOnce(networkError())
      .mockRejectedValueOnce(networkError())
      .mockResolvedValueOnce({ default: Loaded });
    const Vista = retryableLazy(importer);
    muteReactErrors();

    renderBoundary(<Vista />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reintentar' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Reintentar' }));

    expect(await screen.findByText('vista cargada')).toBeInTheDocument();
    expect(importer).toHaveBeenCalledTimes(3);
  });
});
