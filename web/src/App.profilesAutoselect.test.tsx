import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import i18n from 'i18next';
import es from './locales/es.json';
import { ProfilesWorkspace } from './App';
import { useSession } from './stores/session';

type SectionFixture = { id: string; name: string; azimuth: number; sector: string };
type ResultFixture = { section: string };

const apiState = vi.hoisted(() => ({
  sections: undefined as SectionFixture[] | undefined,
  results: undefined as ResultFixture[] | undefined,
}));

vi.mock('./api/hooks', () => ({
  useSections: () => ({ data: apiState.sections }),
  useResults: () => ({ data: apiState.results }),
}));
vi.mock('./components/layout/AppLayout', () => ({
  AppLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('./components/ErrorBoundary', () => ({ ErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('./components/demo/TryDemoButton', () => ({ useStartDemo: () => () => undefined }));
vi.mock('./components/export/ExportPanel', () => ({ ExportPanel: () => <div /> }));
vi.mock('./components/lazy', async () => {
  const { useSession } = await import('./stores/session');
  return {
    LazyProfilesGrid: ({ onSectionSelect }: { onSectionSelect: (id: string) => void }) => (
      <button type="button" data-testid="grid-pick-sec-3" onClick={() => onSectionSelect('sec-3')}>
        Elegir sec-3
      </button>
    ),
    // Stub: expone la sección que recibe la vista real (ProfileView muestra el estado vacío si no hay id).
    LazyProfileView: () => {
      const id = useSession((s) => s.selectedSection);
      return <div data-testid="profile" data-section-id={id ?? ''} />;
    },
  };
});

const testI18n = i18n.createInstance();
void testI18n.use(initReactI18next).init({ lng: 'es', resources: { es: { translation: es } }, initAsync: false });

// Orden de useSections(): S-1 es la primera sección y no tiene resultados.
const SECTIONS: SectionFixture[] = [
  { id: 'sec-1', name: 'S-1', azimuth: 10, sector: 'N' },
  { id: 'sec-2', name: 'S-2', azimuth: 20, sector: 'N' },
  { id: 'sec-3', name: 'S-3', azimuth: 30, sector: 'S' },
];

function renderWorkspace() {
  return render(
    <I18nextProvider i18n={testI18n}>
      <ProfilesWorkspace />
    </I18nextProvider>,
  );
}

function rerenderWorkspace(view: ReturnType<typeof render>) {
  view.rerender(
    <I18nextProvider i18n={testI18n}>
      <ProfilesWorkspace />
    </I18nextProvider>,
  );
}

function modeButton(name: 'Grilla' | 'Detalle') {
  const toggle = document.querySelector('[data-slot="profiles-mode-toggle"]') as HTMLElement;
  return within(toggle).getByRole('button', { name });
}

function sectionSelect() {
  return screen.getByRole('combobox') as HTMLSelectElement;
}

describe('ProfilesWorkspace: autoselección de la primera sección con resultados', () => {
  beforeEach(() => {
    apiState.sections = SECTIONS;
    apiState.results = [{ section: 'S-2' }];
    useSession.getState().reset();
  });

  afterEach(() => {
    cleanup();
    useSession.getState().reset();
  });

  it('a) al pasar de Grilla a Detalle elige la segunda sección si la primera no tiene resultados', async () => {
    const user = userEvent.setup();
    renderWorkspace();
    expect(useSession.getState().selectedSection).toBeNull();

    await user.click(modeButton('Detalle'));

    expect(useSession.getState().profilesMode).toBe('detail');
    expect(useSession.getState().selectedSection).toBe('sec-2');
  });

  it('b) autoselecciona también al montar directamente en Detalle', () => {
    useSession.setState({ profilesMode: 'detail' });

    renderWorkspace();

    expect(useSession.getState().selectedSection).toBe('sec-2');
    expect(useSession.getState().selectedByUser).toBe(false);
  });

  it('c) espera a que lleguen los resultados y entonces autoselecciona', () => {
    apiState.results = undefined;
    useSession.setState({ profilesMode: 'detail' });
    const view = renderWorkspace();
    expect(useSession.getState().selectedSection).toBeNull();

    apiState.results = [{ section: 'S-3' }];
    rerenderWorkspace(view);

    expect(useSession.getState().selectedSection).toBe('sec-3');
    expect(useSession.getState().selectedByUser).toBe(false);
  });

  it('d) no repone la selección si el usuario la limpia durante esa entrada', async () => {
    const user = userEvent.setup();
    useSession.setState({ profilesMode: 'detail' });
    renderWorkspace();
    expect(useSession.getState().selectedSection).toBe('sec-2');

    await user.selectOptions(sectionSelect(), '');

    expect(useSession.getState().selectedSection).toBeNull();
    expect(screen.getByTestId('profile')).toHaveAttribute('data-section-id', '');
  });

  it('e) conserva una selección previa no nula al entrar a Detalle', async () => {
    const user = userEvent.setup();
    useSession.getState().setSelectedSection('sec-3');
    renderWorkspace();

    await user.click(modeButton('Detalle'));

    expect(useSession.getState().selectedSection).toBe('sec-3');
    expect(useSession.getState().selectedByUser).toBe(true);
  });

  it('f) sin candidata deja la selección en null y la vista recibe sección vacía', async () => {
    const user = userEvent.setup();
    apiState.results = [{ section: 'OTRA' }];
    renderWorkspace();

    await user.click(modeButton('Detalle'));

    expect(useSession.getState().selectedSection).toBeNull();
    expect(useSession.getState().selectedByUser).toBe(false);
    expect(screen.getByTestId('profile')).toHaveAttribute('data-section-id', '');
  });

  it('g) selectedByUser es false tras la autoselección y true tras elegir manualmente', async () => {
    const user = userEvent.setup();
    renderWorkspace();

    await user.click(modeButton('Detalle'));
    expect(useSession.getState().selectedSection).toBe('sec-2');
    expect(useSession.getState().selectedByUser).toBe(false);

    await user.selectOptions(sectionSelect(), 'sec-3');
    expect(useSession.getState().selectedSection).toBe('sec-3');
    expect(useSession.getState().selectedByUser).toBe(true);
  });

  it('g2) elegir desde la grilla fija la sección como elección del usuario y pasa a Detalle', async () => {
    const user = userEvent.setup();
    renderWorkspace();

    await user.click(screen.getByTestId('grid-pick-sec-3'));

    expect(useSession.getState().profilesMode).toBe('detail');
    expect(useSession.getState().selectedSection).toBe('sec-3');
    expect(useSession.getState().selectedByUser).toBe(true);
  });

  it('h) al volver a Grilla y entrar otra vez hay una nueva autoselección', async () => {
    const user = userEvent.setup();
    renderWorkspace();

    await user.click(modeButton('Detalle'));
    expect(useSession.getState().selectedSection).toBe('sec-2');
    await user.selectOptions(sectionSelect(), '');
    expect(useSession.getState().selectedSection).toBeNull();

    await user.click(modeButton('Grilla'));
    await user.click(modeButton('Detalle'));

    expect(useSession.getState().selectedSection).toBe('sec-2');
    expect(useSession.getState().selectedByUser).toBe(false);
  });
});
