import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import es from '../../locales/es.json';
import { useSession } from '../../stores/session';
import type {
  InstabilityFileSummary,
  InstabilityFilesResponse,
  InstabilityPreviewFile,
  InstabilityPreviewResponse,
  InstabilityStorageResponse,
} from '../../api/types';
import { InstabilityUploader } from './InstabilityUploader';

const REV = 'a'.repeat(64);
const FILE_A = '11111111-1111-4111-8111-111111111111';
const FILE_B = '22222222-2222-4222-8222-222222222222';

const state = vi.hoisted(() => ({
  filesData: null as unknown,
  filesLoading: false,
  filesFetching: false,
  filesError: false,
  crossingData: null as unknown,
  crossingLoading: false,
  previewMutate: vi.fn(),
  applyMutate: vi.fn(),
  removeMutate: vi.fn(),
  clearMutate: vi.fn(),
  recomputeMutate: vi.fn(),
}));

vi.mock('../../api/instabilities', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/instabilities')>();
  return {
    ...actual,
    useInstabilityFiles: () => ({
      data: state.filesData,
      isLoading: state.filesLoading,
      isFetching: state.filesFetching,
      isError: state.filesError,
    }),
    useInstabilityCrossing: () => ({ data: state.crossingData, isLoading: state.crossingLoading }),
    usePreviewInstabilityFiles: () => ({ mutate: state.previewMutate, isPending: false }),
    useApplyInstabilityFiles: () => ({ mutate: state.applyMutate, isPending: false }),
    useRemoveInstabilityFile: () => ({ mutate: state.removeMutate, isPending: false }),
    useClearInstabilityFiles: () => ({ mutate: state.clearMutate, isPending: false }),
    useRecomputeInstabilities: () => ({ mutate: state.recomputeMutate, isPending: false }),
  };
});

const i18n = createInstance();
void i18n.init({ lng: 'es', resources: { es: { translation: es } }, initAsync: false });

function uploaderTree() {
  return (
    <I18nextProvider i18n={i18n}>
      <InstabilityUploader />
    </I18nextProvider>
  );
}

function renderUploader() {
  return render(uploaderTree());
}

async function uploadFiles(names: string[]) {
  const input = screen.getByLabelText('Seleccionar archivos DXF') as HTMLInputElement;
  const files = names.map((name) => new File(['dxf'], name, { type: 'application/dxf' }));
  await userEvent.upload(input, files);
}

function summary(overrides: Partial<InstabilityFileSummary> = {}): InstabilityFileSummary {
  return {
    id: FILE_A,
    source_file: 'F12.dxf',
    sha256: 'b'.repeat(64),
    size_bytes: 10,
    importer_version: 'instability-importer.v1',
    import_options: { units: 6, bench_level: null },
    phase: 'F12',
    pattern_ids: [],
    declared_units: 6,
    declared_bench_level: 1234.5,
    bench_level_source: 'filename',
    n_polygons: 3,
    plan_area_m2_total: 12.5,
    warnings: ['Capa sin nombre'],
    skipped: [],
    uploaded_at: null,
    ...overrides,
  };
}

function previewPart(
  index: number,
  overrides: Partial<InstabilityPreviewFile> = {},
): InstabilityPreviewFile {
  return {
    index,
    file: summary({ source_file: index === 0 ? 'F12.dxf' : 'F9.dxf' }),
    overlay: [],
    issues: [],
    can_apply: true,
    ...overrides,
  };
}

function previewResponse(
  files: InstabilityPreviewFile[],
  canApply: boolean,
): InstabilityPreviewResponse {
  return { files, issues: [], can_apply: canApply };
}

function filesResponse(files: InstabilityFileSummary[]): InstabilityFilesResponse {
  return { revision: REV, files };
}

function storageResponse(overrides: Partial<InstabilityStorageResponse> = {}): InstabilityStorageResponse {
  return {
    storage_state: 'CURRENT',
    reasons: [],
    files_revision: REV,
    analysis_revision: 'c'.repeat(64),
    fingerprint: 'd'.repeat(64),
    summary: {
      status: 'AVAILABLE',
      n_files: 1,
      n_instabilities: 4,
      plan_area_m2_total: 20,
      n_sections_crossed: 2,
      n_benches_affected: 3,
      n_benches_evaluated: 5,
      n_unsampled: 0,
      mean_bench_score_affected: null,
      mean_bench_score_unaffected: null,
    },
    bench_flags: [],
    crossings: [],
    row_bindings: [],
    unsampled_instability_ids: [],
    warnings: [],
    versions: { importer: 'i1', crossing: 'c1', storage: 's1' },
    ...overrides,
  } as InstabilityStorageResponse;
}

function callbacksAt(mock: ReturnType<typeof vi.fn>, index = 0) {
  return mock.mock.calls[index][1] as {
    onSuccess?: (data: InstabilityPreviewResponse) => void;
    onError?: (error: unknown) => void;
  };
}

beforeEach(() => {
  state.filesData = null;
  state.filesLoading = false;
  state.filesFetching = false;
  state.filesError = false;
  state.crossingData = null;
  state.crossingLoading = false;
  state.previewMutate.mockReset();
  state.applyMutate.mockReset();
  state.removeMutate.mockReset();
  state.clearMutate.mockReset();
  state.recomputeMutate.mockReset();
  useSession.getState().reset();
});

describe('InstabilityUploader — carga múltiple y unidades', () => {
  it('muestra el aviso informativo y no asume metros al seleccionar archivos', async () => {
    renderUploader();

    expect(
      screen.getByText('Evidencia externa informativa: no modifica el cumplimiento ni sus exportaciones.'),
    ).toBeInTheDocument();
    const input = screen.getByLabelText('Seleccionar archivos DXF');
    expect(input).toHaveAttribute('multiple');
    expect(input).toHaveAttribute('accept', '.dxf');

    await uploadFiles(['F12.dxf', 'F9.dxf']);

    expect(screen.getByLabelText('Unidades DXF — F12.dxf')).toHaveValue('');
    expect(screen.getByLabelText('Unidades DXF — F9.dxf')).toHaveValue('');
    expect(screen.getByLabelText('Cota de banco — F12.dxf')).toHaveValue(null);
    expect(screen.getByTestId('instability-uploader')).toHaveTextContent('Archivos: 2 / 16');
  });

  it('muestra la opción vacía de unidades con texto traducido y sin clave cruda', async () => {
    renderUploader();
    await uploadFiles(['F12.dxf']);

    const select = screen.getByLabelText('Unidades DXF — F12.dxf') as HTMLSelectElement;
    const placeholder = select.querySelector('option[value=""]');
    expect(placeholder?.textContent).toBe('Seleccione las unidades');
    expect(select.textContent).not.toMatch(/dxf\.choose_units/);
  });

  it('limita el lote a 16 archivos DXF y rechaza los que no son DXF', async () => {
    renderUploader();
    await uploadFiles(Array.from({ length: 17 }, (_, index) => `F${index}.dxf`));

    expect(screen.getAllByTestId('instability-local-file')).toHaveLength(16);
    expect(screen.getByRole('alert')).toHaveTextContent('El lote supera el tamaño permitido.');
  });

  it('previsualiza con unidades nulas, conserva cota 0 y permite confirmar las unidades declaradas', async () => {
    const user = userEvent.setup();
    state.filesData = filesResponse([]);
    renderUploader();
    await uploadFiles(['F12.dxf', 'F9.dxf']);

    await user.selectOptions(screen.getByLabelText('Unidades DXF — F12.dxf'), '6');
    fireEvent.change(screen.getByLabelText('Cota de banco — F9.dxf'), { target: { value: '0' } });

    await user.click(screen.getByRole('button', { name: 'Previsualizar' }));

    const payload = state.previewMutate.mock.calls[0][0] as {
      files: File[];
      manifest: Array<{ units: number | null; bench_level: number | null }>;
    };
    expect(payload.files.map((file) => file.name)).toEqual(['F12.dxf', 'F9.dxf']);
    expect(payload.manifest).toEqual([
      { units: 6, bench_level: null },
      { units: null, bench_level: 0 },
    ]);

    act(() => {
      callbacksAt(state.previewMutate).onSuccess?.(
        previewResponse(
          [
            previewPart(0, { can_apply: true }),
            previewPart(1, {
              file: summary({
                id: FILE_B,
                source_file: 'F9.dxf',
                import_options: { units: null, bench_level: 0 },
                declared_units: 6,
                declared_bench_level: 0,
                bench_level_source: 'user',
                warnings: [],
                skipped: [
                  { entity_type: 'LINE', layer: '0', reason: 'unsupported' },
                  { entity_type: 'TEXT', layer: '0', reason: 'unsupported' },
                ],
              }),
              overlay: null,
              can_apply: false,
              issues: [
                {
                  index: 1,
                  source_file: 'F9.dxf',
                  code: 'INSTABILITY_UNITS_REQUIRED',
                  message: 'Confirme las unidades del archivo; no se asumen metros.',
                },
              ],
            }),
          ],
          false,
        ),
      );
    });

    expect(screen.getByText('Banco detectado: 1234.5 (filename)')).toBeInTheDocument();
    expect(screen.getByText('Omitidos: 2')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Aplicar' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Confirmar unidades' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Confirmar unidades' }));
    expect(screen.getByLabelText('Unidades DXF — F9.dxf')).toHaveValue('6');
    expect(screen.queryByText('Banco detectado: 1234.5 (filename)')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Previsualizar' }));
    const secondPayload = state.previewMutate.mock.calls[1][0] as {
      manifest: Array<{ units: number | null; bench_level: number | null }>;
    };
    expect(secondPayload.manifest).toEqual([
      { units: 6, bench_level: null },
      { units: 6, bench_level: 0 },
    ]);
  });

  it('ignora una respuesta de preview vieja cuando cambian los archivos u opciones', async () => {
    const user = userEvent.setup();
    state.filesData = filesResponse([]);
    renderUploader();
    await uploadFiles(['F12.dxf']);
    await user.click(screen.getByRole('button', { name: 'Previsualizar' }));

    await user.selectOptions(screen.getByLabelText('Unidades DXF — F12.dxf'), '6');
    act(() => {
      callbacksAt(state.previewMutate).onSuccess?.(
        previewResponse([previewPart(0)], true),
      );
    });

    expect(screen.getByRole('button', { name: 'Aplicar' })).toBeDisabled();
    expect(screen.queryByText(/Polígonos: 3/)).not.toBeInTheDocument();
  });

  it('mapea errores técnicos a claves traducidas sin filtrar rutas internas', async () => {
    const user = userEvent.setup();
    state.filesData = filesResponse([]);
    renderUploader();
    await uploadFiles(['F12.dxf']);
    state.previewMutate.mockImplementation((_payload, callbacks: { onError?: (error: unknown) => void }) => {
      callbacks.onError?.({
        isAxiosError: true,
        message: 'ENOENT /secret/server/path',
        response: {
          status: 413,
          headers: {},
          data: { code: 'INSTABILITY_BATCH_TOO_LARGE', message: '/secret/server/path' },
        },
      });
    });

    await user.click(screen.getByRole('button', { name: 'Previsualizar' }));

    expect(screen.getByRole('alert')).toHaveTextContent('El lote supera el tamaño permitido.');
    expect(screen.queryByText(/secret/)).not.toBeInTheDocument();
  });
});

describe('InstabilityUploader — aplicación atómica y banco guardado', () => {
  it('solo aplica el preview vigente, reenvía todos los archivos y la revisión del servidor', async () => {
    const user = userEvent.setup();
    state.filesData = filesResponse([summary({ id: FILE_A, source_file: 'viejo.dxf' })]);
    renderUploader();
    await uploadFiles(['F12.dxf']);

    state.previewMutate.mockImplementation((_payload, callbacks: { onSuccess?: (data: InstabilityPreviewResponse) => void }) => {
      callbacks.onSuccess?.(previewResponse([previewPart(0)], true));
    });
    await user.click(screen.getByRole('button', { name: 'Previsualizar' }));

    const apply = screen.getByRole('button', { name: 'Aplicar' });
    expect(apply).toBeEnabled();
    await user.click(apply);

    const payload = state.applyMutate.mock.calls[0][0] as {
      files: File[];
      manifest: Array<{ units: number | null; bench_level: number | null }>;
      expectedRevision?: string;
    };
    expect(payload.files.map((file) => file.name)).toEqual(['F12.dxf']);
    expect(payload.manifest).toEqual([{ units: null, bench_level: null }]);
    expect(payload.expectedRevision).toBe(REV);

    act(() => {
      (state.applyMutate.mock.calls[0][1] as { onSuccess?: () => void }).onSuccess?.();
    });
    expect(screen.queryByTestId('instability-local-file')).not.toBeInTheDocument();
    expect(screen.getByText('viejo.dxf')).toBeInTheDocument();
  });

  it('deshabilita Aplicar al editar una opción después del preview', async () => {
    const user = userEvent.setup();
    state.filesData = filesResponse([]);
    renderUploader();
    await uploadFiles(['F12.dxf']);
    state.previewMutate.mockImplementation((_payload, callbacks: { onSuccess?: (data: InstabilityPreviewResponse) => void }) => {
      callbacks.onSuccess?.(previewResponse([previewPart(0)], true));
    });
    await user.click(screen.getByRole('button', { name: 'Previsualizar' }));
    expect(screen.getByRole('button', { name: 'Aplicar' })).toBeEnabled();

    await user.selectOptions(screen.getByLabelText('Unidades DXF — F12.dxf'), '6');
    expect(screen.getByRole('button', { name: 'Aplicar' })).toBeDisabled();
  });

  it('mantiene el lote local y el banco guardado visible ante 409, sin fingir un commit', async () => {
    const user = userEvent.setup();
    state.filesData = filesResponse([summary({ id: FILE_A, source_file: 'guardado.dxf' })]);
    renderUploader();
    await uploadFiles(['F12.dxf']);
    state.previewMutate.mockImplementation((_payload, callbacks: { onSuccess?: (data: InstabilityPreviewResponse) => void }) => {
      callbacks.onSuccess?.(previewResponse([previewPart(0)], true));
    });
    await user.click(screen.getByRole('button', { name: 'Previsualizar' }));
    await user.click(screen.getByRole('button', { name: 'Aplicar' }));

    act(() => {
      (state.applyMutate.mock.calls[0][1] as { onError?: (error: unknown) => void }).onError?.({
        isAxiosError: true,
        message: 'conflict',
        response: {
          status: 409,
          headers: {},
          data: { code: 'INPUTS_CHANGED', message: 'Las entradas cambiaron.' },
        },
      });
    });

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Los archivos cambiaron. Recargue antes de aplicar.',
    );
    expect(screen.getByTestId('instability-local-file')).toBeInTheDocument();
    expect(screen.getByText('guardado.dxf')).toBeInTheDocument();
  });

  it('quita un archivo con la revisión vigente y avisa conflicto sin reintentar', async () => {
    const user = userEvent.setup();
    state.filesData = filesResponse([
      summary({ id: FILE_A, source_file: 'A.dxf' }),
      summary({ id: FILE_B, source_file: 'B.dxf' }),
    ]);
    renderUploader();

    await user.click(screen.getByRole('button', { name: 'Quitar A.dxf' }));
    expect(state.removeMutate.mock.calls[0][0]).toEqual({ fileId: FILE_A, expectedRevision: REV });

    act(() => {
      (state.removeMutate.mock.calls[0][1] as { onError?: (error: unknown) => void }).onError?.({
        isAxiosError: true,
        message: 'conflict',
        response: {
          status: 409,
          headers: {},
          data: { code: 'INPUTS_CHANGED', message: 'Las entradas cambiaron.' },
        },
      });
    });
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Los archivos cambiaron. Recargue antes de aplicar.',
    );
    expect(state.removeMutate).toHaveBeenCalledTimes(1);
  });

  it('confirma con window.confirm, limpia la entrada local y envía la revisión', async () => {
    const user = userEvent.setup();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    state.filesData = filesResponse([summary({ id: FILE_A, source_file: 'A.dxf' })]);
    renderUploader();
    await uploadFiles(['local.dxf']);

    await user.click(screen.getByRole('button', { name: 'Quitar todos' }));
    expect(confirm).toHaveBeenCalledWith('¿Quitar todos los archivos de inestabilidades?');
    expect(state.clearMutate.mock.calls[0][0]).toEqual({ expectedRevision: REV });

    act(() => {
      (state.clearMutate.mock.calls[0][1] as { onSuccess?: () => void }).onSuccess?.();
    });
    expect(screen.queryByTestId('instability-local-file')).not.toBeInTheDocument();
    confirm.mockRestore();
  });
});

describe('InstabilityUploader — estado del cálculo', () => {
  it('no recalcula automáticamente y solo habilita el botón con archivos guardados', async () => {
    const user = userEvent.setup();
    state.filesData = filesResponse([summary({ id: FILE_A, source_file: 'A.dxf' })]);
    state.crossingData = storageResponse();
    renderUploader();

    expect(state.recomputeMutate).not.toHaveBeenCalled();
    expect(screen.getByText('Vigente')).toBeInTheDocument();
    expect(screen.getByText('Polígonos totales: 4')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Recalcular' }));
    expect(state.recomputeMutate).toHaveBeenCalledTimes(1);
  });

  it('muestra STALE con requiere recalcular y no publica un resumen viejo', () => {
    state.filesData = filesResponse([summary({ id: FILE_A, source_file: 'A.dxf' })]);
    state.crossingData = storageResponse({
      storage_state: 'STALE',
      analysis_revision: null,
      fingerprint: null,
      summary: null,
      bench_flags: null,
      crossings: null,
      row_bindings: null,
      reasons: ['INPUTS_CHANGED'],
    });
    renderUploader();

    expect(screen.getByText('Desactualizado')).toBeInTheDocument();
    expect(screen.getByText('Requiere recalcular')).toBeInTheDocument();
    expect(screen.queryByText(/Polígonos totales/)).not.toBeInTheDocument();
  });

  it('deshabilita todas las mutaciones en demo y explica la indisponibilidad', () => {
    useSession.setState({ demoMode: true });
    state.filesData = filesResponse([summary({ id: FILE_A, source_file: 'A.dxf' })]);
    renderUploader();

    expect(screen.getByText('Inestabilidades no disponibles en la demo.')).toBeInTheDocument();
    expect(screen.getByLabelText('Seleccionar archivos DXF')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Previsualizar' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Aplicar' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Recalcular' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Quitar todos' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Quitar A.dxf' })).toBeDisabled();
  });
});


describe('InstabilityUploader — revisión del banco antes de previsualizar', () => {
  const REV_NEXT = 'c'.repeat(64);
  const previewButton = () => screen.getByRole('button', { name: 'Previsualizar' });
  const revisionState = () => screen.getByTestId('instability-revision-state');

  it('deshabilita Previsualizar mientras la revisión del banco está pendiente', async () => {
    const user = userEvent.setup();
    state.filesLoading = true;
    renderUploader();
    await uploadFiles(['F12.dxf']);

    expect(previewButton()).toBeDisabled();
    expect(revisionState()).toHaveAttribute('data-state', 'loading');
    expect(revisionState()).toHaveTextContent(es.instability.loading);
    await user.click(previewButton());
    expect(state.previewMutate).not.toHaveBeenCalled();
  });

  it('recupera Previsualizar al llegar la revisión y aplica con esa revisión exacta', async () => {
    const user = userEvent.setup();
    state.filesLoading = true;
    const view = renderUploader();
    await uploadFiles(['F12.dxf']);
    await user.click(previewButton());
    expect(state.previewMutate).not.toHaveBeenCalled();

    state.filesLoading = false;
    state.filesData = filesResponse([summary({ id: FILE_A, source_file: 'guardado.dxf' })]);
    view.rerender(uploaderTree());
    expect(screen.queryByTestId('instability-revision-state')).not.toBeInTheDocument();
    expect(previewButton()).toBeEnabled();

    state.previewMutate.mockImplementation((_payload, callbacks: { onSuccess?: (data: InstabilityPreviewResponse) => void }) => {
      callbacks.onSuccess?.(previewResponse([previewPart(0)], true));
    });
    await user.click(previewButton());
    await user.click(screen.getByRole('button', { name: 'Aplicar' }));

    expect(state.applyMutate).toHaveBeenCalledTimes(1);
    expect((state.applyMutate.mock.calls[0][0] as { expectedRevision?: string }).expectedRevision).toBe(REV);
  });

  it('no habilita Aplicar si la revisión cambia durante el preview, aunque la respuesta llegue', async () => {
    const user = userEvent.setup();
    state.filesData = filesResponse([]);
    const view = renderUploader();
    await uploadFiles(['F12.dxf']);
    await user.click(previewButton());
    expect(state.previewMutate).toHaveBeenCalledTimes(1);

    state.filesData = { revision: REV_NEXT, files: [] };
    view.rerender(uploaderTree());
    act(() => {
      callbacksAt(state.previewMutate).onSuccess?.(previewResponse([previewPart(0)], true));
    });

    expect(screen.getByText('Previsualice antes de aplicar.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Aplicar' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Aplicar' }));
    expect(state.applyMutate).not.toHaveBeenCalled();
  });

  it('descarta una respuesta de una generación anterior aunque la revisión siga igual', async () => {
    const user = userEvent.setup();
    state.filesData = filesResponse([]);
    renderUploader();
    await uploadFiles(['F12.dxf']);
    await user.click(previewButton());
    await user.selectOptions(screen.getByLabelText('Unidades DXF — F12.dxf'), '6');

    act(() => {
      callbacksAt(state.previewMutate, 0).onSuccess?.(previewResponse([previewPart(0)], true));
    });
    expect(screen.getByRole('button', { name: 'Aplicar' })).toBeDisabled();
    expect(screen.queryByText('Previsualice antes de aplicar.')).not.toBeInTheDocument();

    await user.click(previewButton());
    act(() => {
      callbacksAt(state.previewMutate, 1).onSuccess?.(previewResponse([previewPart(0)], true));
    });
    expect(screen.getByRole('button', { name: 'Aplicar' })).toBeEnabled();
  });

  it('no previsualiza contra una revisión que no es un digest sha256', async () => {
    const user = userEvent.setup();
    state.filesData = { revision: 'pendiente', files: [] };
    renderUploader();
    await uploadFiles(['F12.dxf']);

    expect(previewButton()).toBeDisabled();
    await user.click(previewButton());
    expect(state.previewMutate).not.toHaveBeenCalled();
  });

  it('mantiene Previsualizar deshabilitado y explica el fallo al consultar la revisión', async () => {
    state.filesData = filesResponse([]);
    state.filesError = true;
    renderUploader();
    await uploadFiles(['F12.dxf']);

    expect(previewButton()).toBeDisabled();
    expect(revisionState()).toHaveAttribute('data-state', 'error');
    expect(revisionState()).toHaveTextContent(es.instability.requestFailed);
  });

  it('desactiva Previsualizar durante una consulta en curso y lo reactiva al terminar', async () => {
    state.filesData = filesResponse([]);
    state.filesFetching = true;
    const view = renderUploader();
    await uploadFiles(['F12.dxf']);

    expect(previewButton()).toBeDisabled();
    expect(revisionState()).toHaveAttribute('data-state', 'loading');

    state.filesFetching = false;
    view.rerender(uploaderTree());
    expect(previewButton()).toBeEnabled();
    expect(screen.queryByTestId('instability-revision-state')).not.toBeInTheDocument();
  });
});
