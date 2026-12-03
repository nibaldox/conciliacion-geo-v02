import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import es from '../../../locales/es.json';
import en from '../../../locales/en.json';
import { DEFAULT_SETTINGS, DEFAULT_TOLERANCES } from '../../../utils/constants';
import { useSession } from '../../../stores/session';
import { initialLocalTopoState, useLocalTopo } from '../../../stores/localTopo';
import { LeftSidebar } from '../LeftSidebar';
import { useWorkspaceMode } from '../../../stores/workspaceMode';

const sectionsState = vi.hoisted(() => ({ data: [] as Array<{ id: string }> }));
const saveState = vi.hoisted(() => ({ autoComplete: true, onSuccess: undefined as (() => void) | undefined }));
const processState = vi.hoisted(() => ({ data: undefined as { status: string } | undefined }));

const settingsData = { process: DEFAULT_SETTINGS, tolerances: DEFAULT_TOLERANCES };

vi.mock('../../../api/hooks', () => {
  const mutationStub = () => ({ mutate: vi.fn(), isPending: false });
  return {
    useSettings: () => ({ data: settingsData }),
    useProcessStatus: () => ({ data: processState.data }),
    useSections: () => ({ data: sectionsState.data }),
    useUpdateSettings: () => ({ ...mutationStub(), mutate: (_payload: unknown, options?: { onSuccess?: () => void }) => { saveState.onSuccess = options?.onSuccess; if (saveState.autoComplete) options?.onSuccess?.(); } }),
  };
});

vi.mock('../../mesh/MeshUpload', () => ({ DropZone: () => <div data-testid="drop-zone" /> }));
vi.mock('../../demo/TryDemoButton', () => ({ TryDemoButton: () => <div /> }));
vi.mock('../../sections/SectionCurveForm', () => ({ SectionCurveForm: () => <div /> }));
vi.mock('../../sections/SectionFileUpload', () => ({ SectionFileUpload: () => <div /> }));
vi.mock('../../sections/SectionList', () => ({ SectionList: () => <div /> }));
vi.mock('../../analysis/ProcessButton', () => ({ ProcessButton: () => <div data-testid="process-button" /> }));
vi.mock('../../analysis/ProcessProgress', () => ({ ProcessProgress: () => <div /> }));
vi.mock('../LanguageToggle', () => ({ LanguageToggle: () => <div /> }));
vi.mock('../../instability/InstabilityUploader', () => ({ InstabilityUploader: () => <div data-testid="instability-uploader" /> }));
vi.mock('../../session/RecentSessionsList', () => ({ RecentSessionsList: () => <div data-testid="recent-sessions" /> }));

const i18n = createInstance();
void i18n.init({ lng: 'es', resources: { es: { translation: es } }, initAsync: false });

function renderSidebar() {
  return render(
    <I18nextProvider i18n={i18n}>
      <LeftSidebar />
    </I18nextProvider>,
  );
}

function stepButton(key: string): HTMLElement {
  const element = document.getElementById(`workflow-step-${key}`);
  if (!element) throw new Error(`missing step ${key}`);
  return element;
}

describe('LeftSidebar — flujo de trabajo vertical', () => {
  it('muestra sesiones y vistas en protagonista y navega a copiloto', () => {
    vi.stubEnv('VITE_AI_FIRST', 'true');
    vi.stubEnv('VITE_AI_CHAT', 'true');
    useWorkspaceMode.getState().resetForSession('protagonist', 'initial');
    useSession.getState().reset();
    renderSidebar();
    expect(screen.getByTestId('recent-sessions')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: i18n.t('workspace.summary') }));
    expect(useSession.getState().activeWorkspaceView).toBe('dashboard');
    expect(useWorkspaceMode.getState().mode).toBe('copilot');
    expect(screen.queryByTestId('recent-sessions')).toBeNull();
    vi.unstubAllEnvs();
  });
  beforeAll(() => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: () => false,
    }));
  });

  beforeEach(() => {
    sectionsState.data = [];
    processState.data = undefined;
    saveState.autoComplete = true;
    saveState.onSuccess = undefined;
    useSession.getState().reset();
    useLocalTopo.setState({ ...initialLocalTopoState });
  });

  it('incluye la confirmación traducida en ambos idiomas', () => {
    expect(es.ux.confirm_parameters).toBe('Usar estos parámetros');
    expect(en.ux.confirm_parameters).toBe('Use these parameters');
  });

  it('renderiza los cuatro pasos en orden con el título del flujo', () => {
    renderSidebar();
    expect(screen.getByRole('heading', { name: 'Flujo de trabajo' })).toBeInTheDocument();
    const controls = document.querySelector('[data-slot="project-controls"]');
    const buttons = Array.from(controls?.querySelectorAll('button[aria-controls]') ?? []);
    expect(buttons.map((button) => button.id)).toEqual([
      'workflow-step-surfaces',
      'workflow-step-sections',
      'workflow-step-parameters',
      'workflow-step-process',
    ]);
    expect(buttons[0]).toHaveTextContent('Superficies');
    expect(buttons[1]).toHaveTextContent('Secciones');
    expect(buttons[2]).toHaveTextContent('Parámetros');
    expect(buttons[3]).toHaveTextContent('Procesar');
  });

  it('bloquea los pasos dependientes cuando no hay mallas', () => {
    renderSidebar();
    expect(stepButton('surfaces')).toBeEnabled();
    expect(stepButton('surfaces')).toHaveAttribute('data-state', 'current');
    for (const key of ['sections', 'parameters', 'process']) {
      expect(stepButton(key)).toBeDisabled();
      expect(stepButton(key)).toHaveAttribute('data-state', 'locked');
      expect(stepButton(key).closest('[title]')).toHaveAttribute('title', 'Disponible al completar el paso anterior');
    }
    expect(stepButton('surfaces')).toHaveTextContent('Cargue diseño y topografía');
    expect(stepButton('process')).toHaveTextContent('Complete los pasos anteriores');
  });

  it('muestra el cargador de inestabilidades sin abrir un paso nuevo ni alterar el flujo', () => {
    renderSidebar();
    expect(screen.getByTestId('instability-uploader')).toBeInTheDocument();
    expect(document.querySelector('[data-slot="instability-panel"]')).toBeInTheDocument();
    expect(stepButton('surfaces')).toHaveAttribute('data-state', 'current');
    expect(stepButton('process')).toHaveAttribute('data-state', 'locked');
  });

  it('expande un paso al hacer clic y colapsa el anterior', async () => {
    const user = userEvent.setup();
    useSession.setState({ designMeshId: 'design-1', topoMeshId: 'topo-1' });
    sectionsState.data = [{ id: 's-1' }, { id: 's-2' }];
    renderSidebar();

    expect(stepButton('surfaces')).toHaveAttribute('aria-expanded', 'true');
    expect(stepButton('sections')).toHaveTextContent('2 secciones definidas');
    expect(stepButton('process')).toHaveTextContent('Listo para procesar');

    await user.click(stepButton('process'));
    expect(stepButton('process')).toHaveAttribute('aria-expanded', 'true');
    expect(stepButton('surfaces')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId('process-button')).toBeInTheDocument();
    expect(useSession.getState().openWorkflowStep).toBe('process');

    await user.click(stepButton('process'));
    expect(useSession.getState().openWorkflowStep).toBeNull();
  });

  it('avanza al siguiente paso cuando uno se completa, pero no al montar', () => {
    renderSidebar();
    expect(useSession.getState().openWorkflowStep).toBe('surfaces');

    act(() => {
      useSession.setState({ designMeshId: 'design-1', topoMeshId: 'topo-1' });
    });
    expect(useSession.getState().openWorkflowStep).toBe('sections');
    expect(useSession.getState().activeWorkspaceView).toBe('3d');
  });

  it('abre parámetros al definir secciones y confirma antes de avanzar', async () => {
    const user = userEvent.setup();
    useSession.setState({ designMeshId: 'design-1', topoMeshId: 'topo-1', openWorkflowStep: 'sections' });
    const { rerender } = renderSidebar();
    sectionsState.data = [{ id: 's-1' }];
    rerender(<I18nextProvider i18n={i18n}><LeftSidebar /></I18nextProvider>);
    expect(stepButton('parameters')).toHaveAttribute('data-state', 'current');
    expect(stepButton('parameters')).toHaveAttribute('aria-expanded', 'true');
    expect(stepButton('process')).toHaveAttribute('aria-expanded', 'false');
    await user.click(screen.getByRole('button', { name: 'Usar estos parámetros' }));
    expect(stepButton('parameters')).toHaveAttribute('data-state', 'done');
    expect(stepButton('process')).toHaveAttribute('aria-expanded', 'true');
    expect(useSession.getState().parametersConfirmed).toBe(true);
    await user.click(stepButton('parameters'));
    const resolution = document.getElementById('process-resolution') as HTMLInputElement;
    await user.clear(resolution);
    await user.type(resolution, '0.5');
    expect(useSession.getState().parametersConfirmed).toBe(true);
    expect(stepButton('parameters')).toHaveAttribute('data-state', 'done');
    act(() => useSession.getState().reset());
    expect(useSession.getState().parametersConfirmed).toBe(false);
  });

  it('restaura los valores de detección por defecto al vaciar los campos', () => {
    useSession.setState({ designMeshId: 'design-1', topoMeshId: 'topo-1', openWorkflowStep: 'parameters' });
    renderSidebar();
    for (const [key, expected] of [['face_threshold', 30], ['berm_threshold', 10]] as const) {
      const input = document.getElementById(`process-${key}`) as HTMLInputElement;
      fireEvent.change(input, { target: { value: '45' } });
      expect(input).toHaveValue(45);
      fireEvent.change(input, { target: { value: '' } });
      expect(input).toHaveValue(expected);
    }
  });

  it('espera el guardado antes de confirmar y abrir procesar', async () => {
    const user = userEvent.setup();
    useSession.setState({ designMeshId: 'design-1', topoMeshId: 'topo-1', openWorkflowStep: 'parameters' });
    sectionsState.data = [{ id: 's-1' }];
    saveState.autoComplete = false;
    renderSidebar();
    await user.click(screen.getByRole('button', { name: 'Usar estos parámetros' }));
    expect(stepButton('parameters')).toHaveAttribute('aria-expanded', 'true');
    expect(useSession.getState().parametersConfirmed).toBe(false);
    act(() => saveState.onSuccess?.());
    expect(useSession.getState().parametersConfirmed).toBe(true);
    expect(stepButton('process')).toHaveAttribute('aria-expanded', 'true');
  });

  it('contrae el paso abierto cuando el último paso se completa', () => {
    useSession.setState({ designMeshId: 'design-1', topoMeshId: 'topo-1' });
    sectionsState.data = [{ id: 's-1' }];
    const { rerender } = renderSidebar();
    act(() => {
      useSession.setState({ openWorkflowStep: 'process' });
    });
    expect(stepButton('process')).toHaveAttribute('aria-expanded', 'true');

    processState.data = { status: 'complete' };
    rerender(
      <I18nextProvider i18n={i18n}>
        <LeftSidebar />
      </I18nextProvider>,
    );
    expect(useSession.getState().openWorkflowStep).toBeNull();
    for (const key of ['surfaces', 'sections', 'parameters', 'process']) {
      expect(stepButton(key)).toHaveAttribute('data-state', 'done');
      expect(stepButton(key)).toHaveAttribute('aria-expanded', 'false');
    }
  });

  it('contrae todos los pasos cuando la demo los completa a la vez', () => {
    const { rerender } = renderSidebar();
    expect(useSession.getState().openWorkflowStep).toBe('surfaces');

    sectionsState.data = [{ id: 's-1' }];
    processState.data = { status: 'complete' };
    act(() => {
      useSession.setState({ designMeshId: 'design-1', topoMeshId: 'topo-1' });
    });
    rerender(
      <I18nextProvider i18n={i18n}>
        <LeftSidebar />
      </I18nextProvider>,
    );
    expect(useSession.getState().openWorkflowStep).toBeNull();
    expect(stepButton('sections')).toHaveAttribute('aria-expanded', 'false');
  });

  it('no contrae al montar un proyecto ya completo', () => {
    useSession.setState({ designMeshId: 'design-1', topoMeshId: 'topo-1', openWorkflowStep: 'parameters' });
    sectionsState.data = [{ id: 's-1' }];
    processState.data = { status: 'complete' };
    renderSidebar();
    expect(useSession.getState().openWorkflowStep).toBe('parameters');
  });

  it('no incluye la barra de vistas en el panel lateral', () => {
    const { unmount } = renderSidebar();
    expect(document.querySelector('[data-slot="views-toolbar"]')).toBeNull();
    unmount();

    useSession.setState({ sidebarCollapsed: true });
    renderSidebar();
    expect(document.querySelector('[data-slot="left-sidebar-collapsed"]')).toBeInTheDocument();
    expect(document.querySelector('[data-slot="views-toolbar"]')).toBeNull();
  });

  it('en modo contraído muestra los pasos y abre el elegido al expandir', async () => {
    const user = userEvent.setup();
    useSession.setState({ sidebarCollapsed: true, designMeshId: 'design-1', topoMeshId: 'topo-1' });
    renderSidebar();

    const surfaces = screen.getByRole('button', { name: 'Superficies' });
    expect(surfaces).toHaveAttribute('data-state', 'done');
    expect(screen.getByRole('button', { name: 'Procesar' })).toHaveAttribute('data-state', 'locked');

    await user.click(screen.getByRole('button', { name: 'Parámetros' }));
    expect(useSession.getState().sidebarCollapsed).toBe(false);
    expect(stepButton('parameters')).toHaveAttribute('aria-expanded', 'true');
  });

  describe('topografía local en el paso 1', () => {
    const SHA = 'ab12cd34ef56'.padEnd(64, '0');
    const localChip = () => document.querySelector('[data-slot="topo-local-chip"]');

    it('cuenta como topografía cargada: paso 1 hecho y secciones habilitadas', () => {
      useSession.setState({ designMeshId: 'design-1', topoMeshId: `local:${SHA}`, openWorkflowStep: 'surfaces' });
      useLocalTopo.setState({ status: 'ready', sha256: SHA, filename: 'topo.stl' });
      sectionsState.data = [{ id: 's-1' }];
      renderSidebar();
      expect(stepButton('surfaces')).toHaveAttribute('data-state', 'done');
      expect(stepButton('surfaces')).toHaveTextContent('Diseño y topografía cargados');
      expect(stepButton('sections')).toBeEnabled();
      expect(stepButton('sections')).toHaveAttribute('data-state', 'done');
      expect(stepButton('process')).toBeEnabled();
    });

    it('muestra el chip de topografía procesada en este equipo con la huella corta', () => {
      useSession.setState({ designMeshId: 'design-1', topoMeshId: `local:${SHA}`, openWorkflowStep: 'surfaces' });
      useLocalTopo.setState({ status: 'ready', sha256: SHA, filename: 'topo.stl' });
      renderSidebar();
      const chip = localChip();
      expect(chip).not.toBeNull();
      expect(chip).toHaveAttribute('data-state', 'local');
      expect(chip).toHaveTextContent('Topografía procesada en este equipo');
      expect(chip).toHaveTextContent('Huella ab12cd34ef56');
    });

    it('con needs_reload sigue contando como cargada pero avisa que falta cargarla', () => {
      useSession.setState({ designMeshId: 'design-1', topoMeshId: `local:${SHA}`, openWorkflowStep: 'surfaces' });
      useLocalTopo.setState({ status: 'needs_reload', sha256: SHA, filename: 'topo.stl' });
      renderSidebar();
      expect(stepButton('surfaces')).toHaveAttribute('data-state', 'done');
      expect(stepButton('sections')).toBeEnabled();
      const chip = localChip();
      expect(chip).toHaveAttribute('data-state', 'needs_reload');
      expect(chip).toHaveTextContent('Topografía pendiente de cargar en este equipo');
    });

    it('un archivo cargado con otra huella no se presenta como el de la sesión', () => {
      useSession.setState({ designMeshId: 'design-1', topoMeshId: `local:${SHA}`, openWorkflowStep: 'surfaces' });
      useLocalTopo.setState({ status: 'ready', sha256: 'f'.repeat(64), filename: 'otro.stl' });
      renderSidebar();
      expect(localChip()).toHaveAttribute('data-state', 'needs_reload');
    });

    it('sin topografía local (malla del servidor o vacío) no cambia el render heredado', () => {
      useSession.setState({ designMeshId: 'design-1', topoMeshId: 'topo-1', openWorkflowStep: 'surfaces' });
      useLocalTopo.setState({ status: 'ready', sha256: SHA, filename: 'topo.stl' });
      const { unmount } = renderSidebar();
      expect(localChip()).toBeNull();
      unmount();
      useSession.setState({ designMeshId: null, topoMeshId: null });
      renderSidebar();
      expect(localChip()).toBeNull();
      expect(stepButton('sections')).toBeDisabled();
    });
  });
});
