import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import es from '../../../locales/es.json';
import en from '../../../locales/en.json';
import { DEFAULT_SETTINGS, DEFAULT_TOLERANCES } from '../../../utils/constants';
import { useSession } from '../../../stores/session';
import { LeftSidebar } from '../LeftSidebar';

const updateSpy = vi.hoisted(() => vi.fn());
const updateState = vi.hoisted(() => ({ isError: false, error: null as unknown }));

vi.mock('../../../api/hooks', () => {
  const mutationStub = () => ({ mutate: vi.fn(), isPending: false });
  return {
    useSettings: () => ({ data: settingsData }),
    useProcessStatus: () => ({ data: undefined }),
    useSections: () => ({ data: [] }),
    useUpdateSettings: () => ({ mutate: updateSpy, isPending: false, ...updateState }),
    useUploadMesh: mutationStub,
    useDeleteMesh: mutationStub,
    useMeshInfo: () => ({ data: undefined }),
    useInspectDxf: mutationStub,
    useConfirmDxf: mutationStub,
    useCancelDxf: mutationStub,
  };
});

vi.mock('../../mesh/MeshUpload', () => ({ DropZone: () => <div /> }));
vi.mock('../../demo/TryDemoButton', () => ({ TryDemoButton: () => <div /> }));
vi.mock('../../sections/SectionCurveForm', () => ({ SectionCurveForm: () => <div /> }));
vi.mock('../../sections/SectionFileUpload', () => ({ SectionFileUpload: () => <div /> }));
vi.mock('../../sections/SectionList', () => ({ SectionList: () => <div /> }));
vi.mock('../../analysis/ProcessButton', () => ({ ProcessButton: () => <div /> }));
vi.mock('../../analysis/ProcessProgress', () => ({ ProcessProgress: () => <div /> }));
vi.mock('../LanguageToggle', () => ({ LanguageToggle: () => <div /> }));
vi.mock('../../instability/InstabilityUploader', () => ({ InstabilityUploader: () => <div data-testid="instability-uploader" /> }));

const settingsData = { process: DEFAULT_SETTINGS, tolerances: DEFAULT_TOLERANCES };

const i18n = createInstance();
void i18n.init({
  lng: 'es',
  resources: { es: { translation: es }, en: { translation: en } },
  initAsync: false,
});

function renderSidebar(lng: 'es' | 'en' = 'es') {
  void i18n.changeLanguage(lng);
  return render(
    <I18nextProvider i18n={i18n}>
      <LeftSidebar />
    </I18nextProvider>,
  );
}

function resolutionInput(): HTMLInputElement {
  const input = document.getElementById('process-resolution');
  if (!(input instanceof HTMLInputElement)) throw new Error('missing process-resolution');
  return input;
}

describe('LeftSidebar — campo de resolución (cotas del servidor 0,05–10 m)', () => {
  beforeAll(() => {
    vi.stubGlobal(
      'matchMedia',
      (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: () => false,
      }),
    );
  });

  beforeEach(() => {
    updateSpy.mockClear();
    updateState.isError = false;
    updateState.error = null;
    useSession.getState().reset();
    useSession.setState({ designMeshId: 'design-1', topoMeshId: 'topo-1', openWorkflowStep: 'parameters' });
  });

  it('fija min 0,05, max 10 y paso 0,05 (el paso se cuenta desde min)', () => {
    renderSidebar();
    const input = resolutionInput();
    expect(input).toHaveAttribute('min', '0.05');
    expect(input).toHaveAttribute('max', '10');
    expect(input).toHaveAttribute('step', '0.05');
  });

  it('acepta 0,1 (valor por defecto) y los extremos 0,05 y 10 como válidos', () => {
    renderSidebar();
    const input = resolutionInput();
    expect(input).toHaveValue(0.1);
    expect(input.checkValidity()).toBe(true);
    for (const value of ['0.05', '0.1', '10']) {
      fireEvent.change(input, { target: { value } });
      expect(input.checkValidity()).toBe(true);
    }
  });

  it('guarda 0,1 por defecto sin cambios', async () => {
    const user = userEvent.setup();
    renderSidebar();
    await user.click(screen.getByRole('button', { name: 'Guardar Parámetros' }));
    expect(updateSpy).toHaveBeenCalled();
    const payload = updateSpy.mock.calls.at(-1)?.[0] as { process: { resolution: number } };
    expect(payload.process.resolution).toBe(0.1);
  });

  it('guardar parámetros de proceso envía solo el bloque process (O12C-04)', async () => {
    const user = userEvent.setup();
    renderSidebar();
    fireEvent.change(resolutionInput(), { target: { value: '0.5' } });
    await user.click(screen.getByRole('button', { name: 'Guardar Parámetros' }));
    expect(updateSpy).toHaveBeenCalledTimes(1);
    const payload = updateSpy.mock.calls[0][0] as { process?: { resolution: number } };
    expect(Object.keys(payload)).toEqual(['process']);
    expect(payload.process?.resolution).toBe(0.5);
  });

  it('confirmar parámetros envía solo los bloques que cambiaron', async () => {
    const user = userEvent.setup();
    renderSidebar();
    await user.click(screen.getByRole('button', { name: 'Usar estos parámetros' }));
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy.mock.calls[0][0]).toEqual({});
    updateSpy.mockClear();
    fireEvent.change(resolutionInput(), { target: { value: '0.5' } });
    await user.click(screen.getByRole('button', { name: 'Usar estos parámetros' }));
    expect(updateSpy).toHaveBeenCalledTimes(1);
    const payload = updateSpy.mock.calls[0][0] as { process?: { resolution: number } };
    expect(Object.keys(payload)).toEqual(['process']);
    expect(payload.process?.resolution).toBe(0.5);
  });
});

describe('LeftSidebar — error al guardar ajustes (O12-05.3)', () => {
  const httpError = (status: number) =>
    Object.assign(new Error(`HTTP ${status}`), { response: { status, data: { detail: 'x' } } });

  beforeEach(() => {
    updateSpy.mockClear();
    updateState.isError = false;
    updateState.error = null;
    useSession.getState().reset();
    useSession.setState({ designMeshId: 'design-1', topoMeshId: 'topo-1', openWorkflowStep: 'parameters' });
  });

  it('sin error no hay aviso', () => {
    renderSidebar();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('un 422 muestra un aviso accesible con el rango válido (es)', () => {
    updateState.isError = true;
    updateState.error = httpError(422);
    renderSidebar();
    expect(screen.getByRole('alert')).toHaveTextContent(es.sidebar.settings_save_invalid);
  });

  it('un 422 se traduce al inglés', () => {
    updateState.isError = true;
    updateState.error = httpError(422);
    renderSidebar('en');
    expect(screen.getByRole('alert')).toHaveTextContent(en.sidebar.settings_save_invalid);
    expect(en.sidebar.settings_save_invalid).not.toBe(es.sidebar.settings_save_invalid);
  });

  it('otro fallo (red/500) muestra el aviso genérico', () => {
    updateState.isError = true;
    updateState.error = httpError(500);
    renderSidebar();
    expect(screen.getByRole('alert')).toHaveTextContent(es.sidebar.settings_save_error);
  });
});
