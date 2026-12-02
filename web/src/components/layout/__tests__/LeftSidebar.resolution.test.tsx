import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import es from '../../../locales/es.json';
import { DEFAULT_SETTINGS, DEFAULT_TOLERANCES } from '../../../utils/constants';
import { useSession } from '../../../stores/session';
import { LeftSidebar } from '../LeftSidebar';

const updateSpy = vi.hoisted(() => vi.fn());

vi.mock('../../../api/hooks', () => {
  const mutationStub = () => ({ mutate: vi.fn(), isPending: false });
  return {
    useSettings: () => ({ data: settingsData }),
    useProcessStatus: () => ({ data: undefined }),
    useSections: () => ({ data: [] }),
    useUpdateSettings: () => ({ mutate: updateSpy, isPending: false }),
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

const settingsData = { process: DEFAULT_SETTINGS, tolerances: DEFAULT_TOLERANCES };

const i18n = createInstance();
void i18n.init({ lng: 'es', resources: { es: { translation: es } }, initAsync: false });

function renderSidebar() {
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
});
