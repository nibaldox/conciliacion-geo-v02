import type { TFunction } from 'i18next';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import {
  invalidateSectionDependents,
  useCancelDxf,
  useConfirmDxf,
  useInspectDxf,
  useMeshInfo,
  useUploadMesh,
} from '../../api/hooks';
import type {
  DxfInspectResponse,
  MeshType,
  UploadResponse,
} from '../../api/types';
import { getTopoMode } from '../../localTopo/mode';
import { localMeshId, type LoadFileResult } from '../../localTopo/contract';
import { getLocalTopoController } from '../../localTopo/controller';
import { TOPO_GENERIC_ERROR_KEY, topoErrorCodeOf, topoErrorKey } from '../../localTopo/errorKeys';
import { decideTopoRoute, needsManualUploadConfirmation } from '../../localTopo/routing';
import { useAIChat } from '../../stores/aiChat';
import { useLocalTopo } from '../../stores/localTopo';
import { DEMO_MESH_IDS, useSession } from '../../stores/session';
import { DxfImportDialog } from '../mesh/DxfImportDialog';
import { IconMesh } from '../ui/Icons';
import { Spinner } from '../ui/Spinner';

const ACCEPTED_EXTENSIONS = ['.stl', '.obj', '.ply', '.dxf'];
const ACCEPTED_MIME = '.stl,.obj,.ply,.dxf';

function formatBounds(bounds: Record<string, number>): string {
  const span = (min: string, max: string) =>
    `${Number(bounds[min] ?? 0).toFixed(1)}–${Number(bounds[max] ?? 0).toFixed(1)}`;
  return `X ${span('xmin', 'xmax')} · Y ${span('ymin', 'ymax')} · Z ${span('zmin', 'zmax')} m`;
}

/**
 * Errores locales que ofrecen la subida manual (botón `upload_action` + confirmación
 * `localTopo.upload.confirm`); el archivo queda en `fileRef` para la subida.
 */
function manualOfferKey(code: string): string | null {
  switch (code) {
    case 'unsupported_format':
      return 'localTopo.error.unsupported_format';
    case 'out_of_memory':
      return 'localTopo.error.out_of_memory';
    case 'engine_unavailable':
      return 'localTopo.error.engine_unavailable';
    default:
      return null;
  }
}

const PROGRESS_KEYS: Readonly<Record<string, string>> = {
  read: 'localTopo.progress.reading',
  parse: 'localTopo.progress.parsing',
  hash: 'localTopo.progress.hashing',
};

/**
 * Texto de un error de la API de mallas. Un `detail.code` conocido (C13, incluido
 * `process_running`) usa la tabla única `errorKeys.ts` y nunca el `message` crudo del
 * servidor; un `detail` de texto, o el `message` de un objeto de código desconocido,
 * se muestra tal cual; si no hay nada, `null` (el llamador usa su aviso genérico).
 */
function extractDetail(error: unknown, t: TFunction): string | null {
  const codeKey = topoErrorKey(topoErrorCodeOf(error));
  if (codeKey) return t(codeKey);
  if (typeof error !== 'object' || error === null || !('response' in error)) {
    return null;
  }
  const detail = (error as { response?: { data?: { detail?: unknown } } })
    .response?.data?.detail;
  if (typeof detail === 'string') return detail.trim() ? detail : null;
  if (detail && typeof detail === 'object') {
    const message = (detail as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message;
  }
  return null;
}

/**
 * Mesh upload zone for the chat panel (plan §4.5 route a).
 *
 * The upload is ALWAYS user-initiated: the model never sends files.
 * Before anything touches the network, an upload that would replace the
 * session's same-role mesh warns inline and requires an explicit
 * confirmation click. The File object lives in a ref for the duration
 * of the in-flight request only — never in React state and never in
 * localStorage — and the file content is never sent to the model.
 *
 * F5.3: a topography file follows the same routing as step 1
 * (`decideTopoRoute`). A binary STL is read in the browser through the local
 * controller; ASCII STL and .obj/.ply/.dxf are manual uploads that need an
 * explicit confirmation, after which the controller is cleared. A local
 * out-of-memory or engine failure offers the same manual upload. Design meshes
 * and server mode keep the legacy upload.
 */
export function TopoUploadZone({ roleRequest = null }: { roleRequest?: Readonly<{ role: MeshType }> | null }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const designMeshId = useSession((s) => s.designMeshId);
  const topoMeshId = useSession((s) => s.topoMeshId);
  const setDesignMeshId = useSession((s) => s.setDesignMeshId);
  const setTopoMeshId = useSession((s) => s.setTopoMeshId);
  const addObservation = useAIChat((s) => s.addObservation);

  const [meshType, setMeshType] = useState<MeshType>('topo');
  const [pendingFileName, setPendingFileName] = useState<string | null>(null);
  const [replaceWarn, setReplaceWarn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** `offer`: el STL local falló y ofrece la subida manual; `confirm`: falta confirmar el envío manual. */
  const [manualStage, setManualStage] = useState<'offer' | 'confirm' | null>(null);
  /** Mensaje (clave i18n) de la oferta de subida manual. */
  const [offerKey, setOfferKey] = useState('localTopo.error.unsupported_format');
  const [localLoading, setLocalLoading] = useState(false);
  const localProgress = useLocalTopo((s) => s.progress);
  const [dxfReport, setDxfReport] = useState<DxfInspectResponse | null>(null);
  const [dxfError, setDxfError] = useState<string | null>(null);
  const fileRef = useRef<File | null>(null);
  const dxfUploadIdRef = useRef<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const requestedRoleRef = useRef<Readonly<{ role: MeshType }> | null>(null);
  const blockedRoleRequestRef = useRef<Readonly<{ role: MeshType }> | null>(null);
  const upload = useUploadMesh();
  const inspectDxf = useInspectDxf();
  const confirmDxf = useConfirmDxf();
  const cancelDxf = useCancelDxf();

  useEffect(() => {
    if (!roleRequest || requestedRoleRef.current === roleRequest) return;
    requestedRoleRef.current = roleRequest;
    const blocked = upload.isPending || inspectDxf.isPending || confirmDxf.isPending || localLoading || fileRef.current !== null || dxfReport !== null || replaceWarn || manualStage !== null;
    if (blockedRoleRequestRef.current === roleRequest && !blocked) {
      blockedRoleRequestRef.current = null;
      return;
    }
    if (blocked) {
      blockedRoleRequestRef.current = roleRequest;
      return;
    }
    blockedRoleRequestRef.current = null;
    setMeshType(roleRequest.role);
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(`[data-testid="ai-chat-upload-type-${roleRequest.role}"]`)?.focus());
  }, [roleRequest, upload.isPending, inspectDxf.isPending, confirmDxf.isPending, localLoading, dxfReport, replaceWarn, manualStage]);

  const currentMeshId = meshType === 'design' ? designMeshId : topoMeshId;
  const hasRealMesh =
    !!currentMeshId &&
    currentMeshId !== DEMO_MESH_IDS.design &&
    currentMeshId !== DEMO_MESH_IDS.topo;
  const { data: existingMeshInfo } = useMeshInfo(
    hasRealMesh ? currentMeshId : null,
  );

  const roleLabel =
    meshType === 'design'
      ? t('aiChat.upload.type_design')
      : t('aiChat.upload.type_topo');

  const clearPendingFile = useCallback(() => {
    fileRef.current = null;
    setPendingFileName(null);
    setReplaceWarn(false);
    setManualStage(null);
  }, []);

  /**
   * Tras subir una topografía al servidor (subida manual o DXF confirmado) se
   * libera el controlador local: sin Worker vivo ni insignia errónea (M-07.5).
   * Se llama DESPUÉS de fijar el id del servidor para que `clear()` no lo toque.
   */
  const releaseLocalTopo = useCallback(() => {
    if (meshType !== 'topo') return;
    if (getTopoMode() !== 'local' && useLocalTopo.getState().status === 'idle') return;
    void getLocalTopoController().clear().catch(() => undefined);
  }, [meshType]);

  const injectObservation = useCallback(
    (result: UploadResponse) => {
      addObservation(
        t('aiChat.observation.mesh_loaded', {
          role: roleLabel,
          meshId: result.mesh_id,
          vertices: result.n_vertices.toLocaleString('es-CL'),
          faces: result.n_faces.toLocaleString('es-CL'),
          bounds: formatBounds(result.bounds),
        }),
      );
    },
    [addObservation, roleLabel, t],
  );

  const proceedUpload = useCallback(
    (file: File) => {
      if (file.name.toLowerCase().endsWith('.dxf')) {
        inspectDxf.mutate(
          { file, type: meshType },
          {
            onSuccess: (report) => {
              dxfUploadIdRef.current = report.upload_id;
              setDxfReport(report);
            },
            onError: (err) => {
              clearPendingFile();
              setError(
                extractDetail(err, t) ?? t('aiChat.upload.failed'),
              );
            },
          },
        );
        return;
      }
      upload.mutate(
        { file, type: meshType },
        {
          onSuccess: (result) => {
            clearPendingFile();
            if (meshType === 'design') setDesignMeshId(result.mesh_id);
            else {
              setTopoMeshId(result.mesh_id);
              releaseLocalTopo();
            }
            injectObservation(result);
          },
          onError: (err) => {
            clearPendingFile();
            setError(extractDetail(err, t) ?? t('aiChat.upload.failed'));
          },
        },
      );
    },
    [
      clearPendingFile,
      injectObservation,
      inspectDxf,
      meshType,
      releaseLocalTopo,
      setDesignMeshId,
      setTopoMeshId,
      t,
      upload,
    ],
  );

  const loadLocally = useCallback(
    async (file: File, replaceServerMesh: boolean) => {
      setLocalLoading(true);
      let result: LoadFileResult;
      try {
        result = await getLocalTopoController().loadFile(file, { replaceServerMesh });
      } catch {
        // `loadFile` informa los fallos por el store; una excepción es inesperada y
        // el store puede conservar una topografía previa: no se reutiliza (W10-05a).
        setLocalLoading(false);
        clearPendingFile();
        setError(t(TOPO_GENERIC_ERROR_KEY));
        return;
      }
      setLocalLoading(false);
      // Se decide con el resultado de ESTA corrida: el store puede ser ya de otra topografía.
      if (result.status === 'ready') {
        const { info } = result;
        clearPendingFile();
        // La malla local pasó a ser la vigente: refresca lo que depende de ella (W10-03).
        invalidateSectionDependents(queryClient, { force: true });
        void queryClient.invalidateQueries({ queryKey: ['meshes'] });
        void queryClient.invalidateQueries({ queryKey: ['recent-sessions'] });
        injectObservation({
          mesh_id: localMeshId(info.sha256),
          n_vertices: info.nVertices,
          n_faces: info.nFaces,
          bounds: info.bounds,
        });
        return;
      }
      // `aborted` / `superseded`: otra operación es dueña del estado; no se muestra ni invalida nada.
      if (result.status !== 'error') {
        // Solo se suelta el archivo propio: el usuario pudo elegir otro mientras tanto.
        if (fileRef.current === file) clearPendingFile();
        return;
      }
      const code = result.error.code;
      const offer = manualOfferKey(code);
      if (offer) {
        // Se conserva el archivo en `fileRef`: la subida manual lo reutiliza.
        setOfferKey(offer);
        setManualStage('offer');
        return;
      }
      if (code === 'topo_server_mesh_exists') {
        // El servidor ya tiene una malla que la zona no conocía: pide el reemplazo.
        setReplaceWarn(true);
        return;
      }
      clearPendingFile();
      setError(t(topoErrorKey(code) ?? TOPO_GENERIC_ERROR_KEY));
    },
    [clearPendingFile, injectObservation, queryClient, t],
  );

  /** Ruteo de la topografía (mismo `decideTopoRoute` que el paso 1); el diseño siempre va al servidor. */
  const routeFile = useCallback(
    (file: File, replaceConfirmed: boolean) => {
      if (meshType === 'topo') {
        const options = { mode: getTopoMode(), uploadToServer: useLocalTopo.getState().uploadToServer };
        const route = decideTopoRoute(file, options);
        if (route === 'local') {
          void loadLocally(file, replaceConfirmed);
          return;
        }
        if (route === 'unsupported') {
          clearPendingFile();
          setError(t('aiChat.upload.unsupported', { formats: ACCEPTED_EXTENSIONS.join(', ') }));
          return;
        }
        if (needsManualUploadConfirmation(file, options)) {
          setManualStage('confirm');
          return;
        }
      }
      proceedUpload(file);
    },
    [clearPendingFile, loadLocally, meshType, proceedUpload, t],
  );

  const handleFileSelected = useCallback(
    (file: File) => {
      const ext = `.${file.name.split('.').pop()?.toLowerCase() ?? ''}`;
      if (!ACCEPTED_EXTENSIONS.includes(ext)) {
        setError(
          t('aiChat.upload.unsupported', {
            formats: ACCEPTED_EXTENSIONS.join(', '),
          }),
        );
        return;
      }
      setError(null);
      setDxfError(null);
      fileRef.current = file;
      setPendingFileName(file.name);
      if (hasRealMesh) {
        setReplaceWarn(true);
        return;
      }
      routeFile(file, false);
    },
    [hasRealMesh, routeFile, t],
  );

  const handleReplaceConfirmed = useCallback(() => {
    const file = fileRef.current;
    if (!file) {
      clearPendingFile();
      return;
    }
    setReplaceWarn(false);
    routeFile(file, true);
  }, [clearPendingFile, routeFile]);

  const handleManualConfirmed = useCallback(() => {
    const file = fileRef.current;
    setManualStage(null);
    if (!file) {
      clearPendingFile();
      return;
    }
    proceedUpload(file);
  }, [clearPendingFile, proceedUpload]);

  const busy =
    upload.isPending || inspectDxf.isPending || confirmDxf.isPending || localLoading;

  /** Cambiar de rol descarta el archivo pendiente y cualquier confirmación abierta (W10-05b). */
  const selectMeshType = useCallback(
    (next: MeshType) => {
      if (next === meshType || busy || dxfReport) return;
      clearPendingFile();
      setMeshType(next);
    },
    [busy, clearPendingFile, dxfReport, meshType],
  );

  const handleReplaceCancelled = useCallback(() => {
    clearPendingFile();
  }, [clearPendingFile]);

  const handleDxfConfirm = useCallback(
    (layers: string[], units: number) => {
      if (!dxfReport) return;
      setDxfError(null);
      confirmDxf.mutate(
        { uploadId: dxfReport.upload_id, layers, units },
        {
          onSuccess: (result) => {
            dxfUploadIdRef.current = null;
            setDxfReport(null);
            clearPendingFile();
            if (meshType === 'design') setDesignMeshId(result.mesh_id);
            else {
              setTopoMeshId(result.mesh_id);
              releaseLocalTopo();
            }
            injectObservation(result);
          },
          onError: (err) => {
            setDxfError(extractDetail(err, t) ?? t('aiChat.upload.failed'));
          },
        },
      );
    },
    [
      clearPendingFile,
      confirmDxf,
      dxfReport,
      injectObservation,
      meshType,
      releaseLocalTopo,
      setDesignMeshId,
      setTopoMeshId,
      t,
    ],
  );

  const handleDxfCancel = useCallback(() => {
    const uploadId = dxfUploadIdRef.current;
    dxfUploadIdRef.current = null;
    setDxfReport(null);
    setDxfError(null);
    if (uploadId) cancelDxf.mutate(uploadId);
    clearPendingFile();
  }, [cancelDxf, clearPendingFile]);

  const progressText = (() => {
    if (!localProgress) return null;
    if (localProgress.phase === 'cut') {
      return t('localTopo.progress.cutting', { done: localProgress.done, total: localProgress.total });
    }
    const key = PROGRESS_KEYS[localProgress.phase];
    return key ? t(key) : null;
  })();

  return (
    <div data-slot="ai-chat-upload-zone" className="shrink-0 border-t border-border pt-2">
      <div className="flex items-center gap-2">
        <button
          type="button"
          data-testid="ai-chat-upload-type-design"
          aria-pressed={meshType === 'design'}
          disabled={busy || dxfReport !== null}
          onClick={() => selectMeshType('design')}
          className="rounded px-2 py-0.5 text-xs text-text-secondary aria-[pressed=true]:bg-surface-raised aria-[pressed=true]:text-text-primary"
        >
          {t('aiChat.upload.type_design')}
        </button>
        <button
          type="button"
          data-testid="ai-chat-upload-type-topo"
          aria-pressed={meshType === 'topo'}
          disabled={busy || dxfReport !== null}
          onClick={() => selectMeshType('topo')}
          className="rounded px-2 py-0.5 text-xs text-text-secondary aria-[pressed=true]:bg-surface-raised aria-[pressed=true]:text-text-primary"
        >
          {t('aiChat.upload.type_topo')}
        </button>
        <span className="ml-auto text-[11px] text-text-muted">
          {t('aiChat.upload.drop_hint')}
        </span>
      </div>

      {busy ? (
        <div
          role="status"
          className="mt-2 flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-sm"
        >
          <Spinner size="sm" />
          <span className="truncate text-text-secondary">
            {inspectDxf.isPending
              ? t('aiChat.upload.inspecting')
              : localLoading
                ? (progressText ?? t('localTopo.progress.reading'))
                : t('aiChat.upload.uploading', { role: roleLabel })}
          </span>
        </div>
      ) : manualStage === 'offer' ? (
        <div
          role="alert"
          data-testid="ai-chat-local-unsupported"
          className="mt-2 rounded-lg border border-[var(--status-warn-border)] bg-surface px-3 py-2 text-xs"
        >
          <p className="text-text-primary">{t(offerKey)}</p>
          <div className="mt-2 flex gap-2">
            <button
              type="button"
              data-testid="ai-chat-local-upload-action"
              onClick={() => setManualStage('confirm')}
              className="rounded-md bg-accent px-3 py-1 font-medium text-accent-fg"
            >
              {t('localTopo.error.upload_action')}
            </button>
            <button
              type="button"
              data-testid="ai-chat-manual-upload-cancel"
              onClick={clearPendingFile}
              className="rounded-md border border-border px-3 py-1 text-text-secondary hover:bg-surface-muted"
            >
              {t('aiChat.upload.replace_cancel')}
            </button>
          </div>
        </div>
      ) : manualStage === 'confirm' ? (
        <div
          role="alert"
          data-testid="ai-chat-manual-upload-confirm"
          className="mt-2 rounded-lg border border-[var(--status-warn-border)] bg-surface px-3 py-2 text-xs"
        >
          <p className="text-text-primary">{t('localTopo.upload.confirm')}</p>
          {pendingFileName && <p className="mt-1 truncate text-text-secondary">{pendingFileName}</p>}
          <div className="mt-2 flex gap-2">
            <button
              type="button"
              data-testid="ai-chat-manual-upload-accept"
              onClick={handleManualConfirmed}
              className="rounded-md bg-accent px-3 py-1 font-medium text-accent-fg"
            >
              {t('localTopo.error.upload_action')}
            </button>
            <button
              type="button"
              data-testid="ai-chat-manual-upload-cancel"
              onClick={clearPendingFile}
              className="rounded-md border border-border px-3 py-1 text-text-secondary hover:bg-surface-muted"
            >
              {t('aiChat.upload.replace_cancel')}
            </button>
          </div>
        </div>
      ) : replaceWarn ? (
        <div
          role="alert"
          data-testid="ai-chat-replace-warning"
          className="mt-2 rounded-lg border border-[var(--status-warn-border)] bg-surface px-3 py-2 text-xs"
        >
          <p className="text-text-primary">
            {t('aiChat.upload.replace_warning', {
              role: roleLabel,
              filename: existingMeshInfo?.filename ?? pendingFileName ?? '',
            })}
          </p>
          <div className="mt-2 flex gap-2">
            <button
              type="button"
              data-testid="ai-chat-replace-confirm"
              onClick={handleReplaceConfirmed}
              className="rounded-md bg-accent px-3 py-1 font-medium text-accent-fg"
            >
              {t('aiChat.upload.replace_confirm')}
            </button>
            <button
              type="button"
              data-testid="ai-chat-replace-cancel"
              onClick={handleReplaceCancelled}
              className="rounded-md border border-border px-3 py-1 text-text-secondary hover:bg-surface-muted"
            >
              {t('aiChat.upload.replace_cancel')}
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          data-testid="ai-chat-upload-dropzone"
          aria-label={t('aiChat.upload.select_file', { role: roleLabel })}
          onClick={() => fileInputRef.current?.click()}
          onDrop={(e) => {
            e.preventDefault();
            setIsDragging(false);
            const file = e.dataTransfer.files[0];
            if (file) handleFileSelected(file);
          }}
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          className={`mt-2 flex w-full items-center gap-2 rounded-lg border border-dashed px-3 py-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
            isDragging
              ? 'border-accent bg-accent-bg'
              : 'border-border-strong bg-surface hover:bg-surface-muted'
          }`}
        >
          <IconMesh aria-hidden="true" className="h-4 w-4 shrink-0 text-text-secondary" />
          <span className="text-text-secondary">
            {pendingFileName ?? t('aiChat.upload.select_file', { role: roleLabel })}
          </span>
        </button>
      )}

      {error && (
        <p role="alert" className="mt-2 text-xs text-[var(--status-nok-text)]">
          {error}
        </p>
      )}
      {dxfError && (
        <p role="alert" className="mt-2 text-xs text-[var(--status-nok-text)]">
          {dxfError}
        </p>
      )}

      <input
        ref={fileInputRef}
        type="file"
        accept={ACCEPTED_MIME}
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) handleFileSelected(file);
          event.target.value = '';
        }}
      />

      {dxfReport && (
        <DxfImportDialog
          report={dxfReport}
          type={meshType}
          busy={confirmDxf.isPending}
          error={dxfError}
          onConfirm={handleDxfConfirm}
          onCancel={handleDxfCancel}
        />
      )}
    </div>
  );
}
