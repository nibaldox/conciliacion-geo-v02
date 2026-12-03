import { act } from 'react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import es from '../../../locales/es.json';
import type { ProcessSettings, SettingsUpdate, Tolerances } from '../../../api/types';
import { useSession } from '../../../stores/session';
import { LeftSidebar } from '../LeftSidebar';

const updateSpy = vi.hoisted(() => vi.fn());
// Estado mutable del "servidor": cada refetch devuelve un objeto NUEVO (como react-query).
const server = vi.hoisted(() => ({ current: null as unknown }));

vi.mock('../../../api/hooks', () => {
  const mutationStub = () => ({ mutate: vi.fn(), isPending: false });
  return {
    useSettings: () => ({ data: server.current }),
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
vi.mock('../../instability/InstabilityUploader', () => ({ InstabilityUploader: () => <div data-testid="instability-uploader" /> }));

type Settings = { process: ProcessSettings; tolerances: Tolerances };

const BASE: Settings = {
  process: { resolution: 0.1, face_threshold: 40, berm_threshold: 20 },
  tolerances: {
    bench_height: { neg: 1, pos: 1.5 },
    face_angle: { neg: 5, pos: 5 },
    berm_width: { min: 6 },
    inter_ramp_angle: { neg: 3, pos: 2 },
    overall_angle: { neg: 2, pos: 2 },
    crest_toe_deviation: { neg: 1, pos: 1 },
  },
};

const BENCH_NEG = 'Tolerancia negativa: Altura de banco (m)';

const i18n = createInstance();
void i18n.init({ lng: 'es', resources: { es: { translation: es } }, initAsync: false });

function tree() {
  return (
    <I18nextProvider i18n={i18n}>
      <LeftSidebar />
    </I18nextProvider>
  );
}

/** Simula un refetch de GET /settings: contenido dado, referencia nueva. */
function refetch(view: { rerender: (ui: React.ReactElement) => void }, next: Settings) {
  server.current = structuredClone(next);
  act(() => view.rerender(tree()));
}

function calls(): SettingsUpdate[] {
  return updateSpy.mock.calls.map((c) => c[0] as SettingsUpdate);
}

function resolutionInput() {
  return document.getElementById('process-resolution') as HTMLInputElement;
}

async function openParameters(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: /^[0-9]?Parámetros/ }));
}

async function waitForDebounce() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 560));
  });
}

describe('LeftSidebar — refetch de ajustes vs borradores (O12D-01 / O12D-04)', () => {
  beforeAll(() => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false, media: query, onchange: null,
      addListener: vi.fn(), removeListener: vi.fn(),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
      dispatchEvent: () => false,
    }));
  });

  beforeEach(() => {
    updateSpy.mockClear();
    server.current = structuredClone(BASE);
    useSession.getState().reset();
    useSession.setState({ designMeshId: 'design-1', topoMeshId: 'topo-1' });
  });

  it('O12D-01: resolución en borrador + autoguardado de tolerancia + refetch conserva la resolución y se envía', async () => {
    const user = userEvent.setup();
    const view = render(tree());
    await openParameters(user);
    fireEvent.change(resolutionInput(), { target: { value: '0.25' } });
    await user.clear(screen.getByLabelText(BENCH_NEG));
    await user.type(screen.getByLabelText(BENCH_NEG), '2.5');
    await waitForDebounce();
    expect(Object.keys(calls().at(-1) ?? {})).toEqual(['tolerances']);

    // El servidor guardó solo tolerancias; process sigue en 0.1 con objeto nuevo.
    refetch(view, { process: BASE.process, tolerances: calls().at(-1)!.tolerances! });
    expect(resolutionInput().value).toBe('0.25');

    updateSpy.mockClear();
    await user.click(screen.getByRole('button', { name: 'Usar estos parámetros' }));
    expect(calls()).toHaveLength(1);
    expect(calls()[0].process).toEqual({ resolution: 0.25, face_threshold: 40, berm_threshold: 20 });
  });

  it('O12D-01: un cambio real del servidor en process sí actualiza el formulario', async () => {
    const user = userEvent.setup();
    const view = render(tree());
    await openParameters(user);
    expect(resolutionInput().value).toBe('0.1');
    refetch(view, { ...BASE, process: { ...BASE.process, resolution: 0.5 } });
    expect(resolutionInput().value).toBe('0.5');
  });

  it('O12D-01: un refetch tras guardar process no pisa una tolerancia en borrador', async () => {
    const user = userEvent.setup();
    const view = render(tree());
    await openParameters(user);
    await user.clear(screen.getByLabelText(BENCH_NEG));
    await user.type(screen.getByLabelText(BENCH_NEG), '3');
    fireEvent.change(resolutionInput(), { target: { value: '0.25' } });
    refetch(view, { ...BASE, process: { ...BASE.process, resolution: 0.25 } });
    expect(resolutionInput().value).toBe('0.25');
    expect((screen.getByLabelText(BENCH_NEG) as HTMLInputElement).value).toBe('3');
  });

  it('O12D-04: revertir la tolerancia antes del refetch y confirmar dentro del debounce envía tolerances', async () => {
    const user = userEvent.setup();
    render(tree());
    await openParameters(user);
    const neg = screen.getByLabelText(BENCH_NEG) as HTMLInputElement;
    await user.clear(neg);
    await user.type(neg, '2.5');
    await waitForDebounce(); // PUT con 2.5 enviado; el GET sigue con 1 (obsoleto)
    expect(calls().at(-1)?.tolerances?.bench_height.neg).toBe(2.5);

    updateSpy.mockClear();
    await user.clear(neg);
    await user.type(neg, '1');
    await user.click(screen.getByRole('button', { name: 'Usar estos parámetros' }));
    expect(calls()).toHaveLength(1);
    expect(calls()[0].tolerances?.bench_height.neg).toBe(1);
  });
});
