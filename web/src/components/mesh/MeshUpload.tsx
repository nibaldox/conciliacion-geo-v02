import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { invalidateSectionDependents, useUploadMesh, useDeleteMesh, useMeshInfo, useInspectDxf, useConfirmDxf, useCancelDxf } from '../../api/hooks';
import { DEMO_MESH_IDS, useSession } from '../../stores/session';
import { useLocalTopo } from '../../stores/localTopo';
import { getLocalTopoController } from '../../localTopo/controller';
import { isLocalMeshId } from '../../localTopo/contract';
import { TOPO_GENERIC_ERROR_KEY, topoErrorCodeOf, topoErrorKey } from '../../localTopo/errorKeys';
import { getTopoMode } from '../../localTopo/mode';
import { decideTopoRoute, needsManualUploadConfirmation } from '../../localTopo/routing';
import { TryDemoButton } from '../demo/TryDemoButton';
import { ErrorBanner } from '../ui/ErrorBanner';
import type { DxfImportReport, DxfInspectResponse, MeshType } from '../../api/types';
import type { Progress } from '../../engine/contract';
import { DxfImportDialog, DxfImportSummary } from './DxfImportDialog';
import { IconMesh } from '../ui/Icons';
import { Spinner } from '../ui/Spinner';

/** Accepted file extensions */
const ACCEPTED_EXTENSIONS = ['.stl', '.obj', '.ply', '.dxf'];
const ACCEPTED_MIME = '.stl,.obj,.ply,.dxf';

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** Texto `localTopo.progress.*` de la fase vigente del motor (sin dato aún: lectura). */
function localProgressText(t: Translate, progress: Progress | null): string {
  switch (progress?.phase) {
    case 'cut':
      return t('localTopo.progress.cutting', { done: progress.done, total: progress.total });
    case 'grid':
      return t('localTopo.progress.plan_grid');
    case 'hash':
      return t('localTopo.progress.hashing');
    case 'parse':
    case 'decimate':
    case 'contours':
      return t('localTopo.progress.parsing');
    default:
      return t('localTopo.progress.reading');
  }
}

interface DropZoneProps {
  type: MeshType;
  meshId: string | null;
  onSetMeshId: (id: string | null) => void;
  compact?: boolean;
}

/* ─── Individual Drop Zone ───────────────────────────────── */

function DropZone({ type, meshId, onSetMeshId, compact = false }: DropZoneProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [dxfReport, setDxfReport] = useState<DxfInspectResponse | null>(null);
  const [dxfImportResult, setDxfImportResult] = useState<DxfImportReport | null>(null);
  const [dxfError, setDxfError] = useState<string | null>(null);
  // Topografía local (F5.2): archivo en proceso, oferta de subida manual y su confirmación.
  const [localFile, setLocalFile] = useState<File | null>(null);
  const [manualOffer, setManualOffer] = useState<File | null>(null);
  const [manualConfirm, setManualConfirm] = useState<File | null>(null);
  // `topo_server_mesh_exists` sin id conocido: archivo a la espera de confirmar el reemplazo.
  const [replaceOffer, setReplaceOffer] = useState<File | null>(null);
  const localRunRef = useRef(0);
  const localProgress = useLocalTopo((s) => s.progress);
  const uploadToServer = useLocalTopo((s) => s.uploadToServer);
  const setUploadToServer = useLocalTopo((s) => s.setUploadToServer);
  const switchId = useId();
  const inspectDxf = useInspectDxf();
  const confirmDxf = useConfirmDxf();
  const cancelDxf = useCancelDxf();
  const cancelDxfMutation = cancelDxf.mutate;
  const dxfRequestRef = useRef(0);
  const stagedDxfRef = useRef<string | null>(null);
  const upload = useUploadMesh();
  const removeMesh = useDeleteMesh();
  const { data: meshInfo } = useMeshInfo(meshId);
  const queryClient = useQueryClient();
  const { t } = useTranslation();

  const label = type === 'design' ? t('step1.design') : t('step1.topo');

  const getApiError = useCallback((error: unknown, fallbackKey = 'step1.upload_failed') => {
    // Códigos C13 (`detail.code`, incluido `process_running`): texto localizado de la tabla
    // única, nunca el `message` crudo del servidor.
    const codeKey = topoErrorKey(topoErrorCodeOf(error));
    if (codeKey) return t(codeKey);
    if (typeof error === 'object' && error !== null && 'response' in error) {
      const response = (error as { response?: { data?: { detail?: unknown } } }).response;
      const translateCode = (code: string) => t(`step1.dxf.warning.${code}`, { defaultValue: '' });
      if (typeof response?.data?.detail === 'string') return translateCode(response.data.detail) || response.data.detail;
      if (response?.data?.detail && typeof response.data.detail === 'object' && 'message' in response.data.detail) {
        const message = (response.data.detail as { message?: unknown }).message;
        if (typeof message === 'string' && message.trim() !== '') return message;
      }
    }
    return t(fallbackKey);
  }, [t]);

  const getUploadError = useCallback((error: unknown) => {
    if (typeof error === 'object' && error !== null && 'response' in error) {
      const response = (error as { response?: { status?: number; data?: { detail?: unknown } } }).response;
      if (response?.status === 413) {
        const detail = typeof response.data?.detail === 'string' ? response.data.detail : '';
        const limit = detail.match(/limit of (\d+(?:\.\d+)?)\s*MB/i);
        if (limit) return t('step1.too_large_for_demo', { limit: limit[1] });
        return t('step1.too_large_for_demo_generic');
      }
    }
    return getApiError(error);
  }, [t, getApiError]);

  const discardStagedDxf = useCallback(() => {
    setDxfError(null);
    setDxfReport(null);
    if (stagedDxfRef.current) {
      cancelDxfMutation(stagedDxfRef.current);
      stagedDxfRef.current = null;
    }
  }, [cancelDxfMutation]);

  /** Tras una subida manual al servidor, el registro y el Worker locales ya no valen (M-07.5). */
  const releaseLocalTopo = useCallback(() => {
    if (type === 'topo' && getTopoMode() === 'local') void getLocalTopoController().clear();
  }, [type]);

  /** Camino heredado: el servidor valida y procesa el archivo (DXF por inspección previa). */
  const sendToServer = useCallback(
    (file: File) => {
      const ext = '.' + file.name.split('.').pop()?.toLowerCase();
      const requestId = ++dxfRequestRef.current;
      if (ext === '.dxf') {
        setUploadError(null);
        setDxfError(null);
        setDxfReport(null);
        inspectDxf.mutate({ file, type }, {
          onSuccess: (report) => {
            if (requestId !== dxfRequestRef.current) {
              cancelDxfMutation(report.upload_id);
              return;
            }
            stagedDxfRef.current = report.upload_id;
            setDxfReport(report);
          },
          onError: (error) => {
            if (requestId === dxfRequestRef.current) setDxfError(getApiError(error));
          },
        });
        return;
      }
      discardStagedDxf();
      setUploadError(null);
      upload.mutate(
        { file, type },
        {
          onSuccess: (res) => {
            setUploadError(null);
            setDxfImportResult(null);
            // Primero el id del servidor y luego se libera la topografía local (sin `topoMeshId = null` intermedio).
            onSetMeshId(res.mesh_id);
            releaseLocalTopo();
          },
          onError: (err) => {
            console.error('Upload failed:', err);
            setUploadError(getUploadError(err));
          },
        },
      );
    },
    [upload, type, onSetMeshId, inspectDxf, cancelDxfMutation, getApiError, getUploadError, discardStagedDxf, releaseLocalTopo],
  );

  /** Topografía STL en modo local: motor del navegador con progreso; los errores quedan en el store. */
  const processLocally = useCallback(
    async (file: File, confirmedReplace = false) => {
      const runId = ++localRunRef.current;
      dxfRequestRef.current += 1;
      discardStagedDxf();
      setUploadError(null);
      setLocalFile(file);
      let failure: string | null = null;
      let offer = false;
      let askReplace = false;
      // El id de demostración no es una malla del servidor: nunca se pide reemplazarlo.
      const knownServerMesh = meshId !== null && !isLocalMeshId(meshId) && meshId !== DEMO_MESH_IDS.topo;
      const replaceServerMesh = knownServerMesh || confirmedReplace;
      try {
        // Se decide con el resultado de ESTA corrida: el store puede ser ya de otra topografía.
        const result = await getLocalTopoController().loadFile(file, { replaceServerMesh });
        if (result.status === 'ready') {
          // Como `useUploadMesh`/`LocalTopoGate`: la topografía cambió, lo derivado queda obsoleto.
          invalidateSectionDependents(queryClient, { force: true });
          void queryClient.invalidateQueries({ queryKey: ['meshes'] });
          void queryClient.invalidateQueries({ queryKey: ['recent-sessions'] });
        } else if (result.status === 'error') {
          if (result.error.code === 'topo_server_mesh_exists' && !replaceServerMesh) askReplace = true;
          else if (result.error.code === 'unsupported_format') offer = true;
          else failure = t(topoErrorKey(result.error.code) ?? TOPO_GENERIC_ERROR_KEY);
        }
        // `aborted` / `superseded`: otra operación es dueña del estado; no se invalida ni se ofrece nada.
      } catch (error) {
        console.error('Local topography load failed:', error);
        failure = t(TOPO_GENERIC_ERROR_KEY);
      }
      if (runId !== localRunRef.current) return;
      setLocalFile(null);
      if (offer) setManualOffer(file);
      else if (askReplace) setReplaceOffer(file);
      else if (failure) setUploadError(failure);
    },
    [meshId, t, discardStagedDxf, queryClient],
  );

  const handleFile = useCallback(
    (file: File) => {
      const ext = '.' + file.name.split('.').pop()?.toLowerCase();
      if (!ACCEPTED_EXTENSIONS.includes(ext)) {
        setUploadError(t('step1.unsupported_format', { formats: ACCEPTED_EXTENSIONS.join(', ') }));
        return;
      }
      localRunRef.current += 1;
      setLocalFile(null);
      setManualOffer(null);
      setManualConfirm(null);
      setReplaceOffer(null);
      if (type === 'topo') {
        const options = { mode: getTopoMode(), uploadToServer: useLocalTopo.getState().uploadToServer };
        const route = decideTopoRoute(file, options);
        if (route === 'local') {
          void processLocally(file);
          return;
        }
        if (route === 'unsupported') {
          setUploadError(t('step1.unsupported_format', { formats: ACCEPTED_EXTENSIONS.join(', ') }));
          return;
        }
        if (needsManualUploadConfirmation(file, options)) {
          // Subida manual: el archivo completo sale del equipo solo si el usuario lo confirma.
          discardStagedDxf();
          setUploadError(null);
          setManualConfirm(file);
          return;
        }
      }
      sendToServer(file);
    },
    [type, t, processLocally, sendToServer, discardStagedDxf],
  );

  const handleManualConfirm = useCallback(() => {
    if (!manualConfirm) return;
    const file = manualConfirm;
    setManualConfirm(null);
    sendToServer(file);
  }, [manualConfirm, sendToServer]);

  const handleReplaceConfirm = useCallback(() => {
    if (!replaceOffer) return;
    const file = replaceOffer;
    setReplaceOffer(null);
    void processLocally(file, true);
  }, [replaceOffer, processLocally]);

  const handleManualOffer = useCallback(() => {
    setManualConfirm(manualOffer);
    setManualOffer(null);
  }, [manualOffer]);

  const handleDxfCancel = useCallback(() => {
    dxfRequestRef.current += 1;
    const uploadId = stagedDxfRef.current;
    stagedDxfRef.current = null;
    setDxfReport(null);
    setDxfError(null);
    if (uploadId) cancelDxfMutation(uploadId);
  }, [cancelDxfMutation]);

  const handleDxfConfirm = useCallback((layers: string[], units: number) => {
    if (!dxfReport) return;
    setDxfError(null);
    confirmDxf.mutate({ uploadId: dxfReport.upload_id, layers, units }, {
      onSuccess: (result) => {
        stagedDxfRef.current = null;
        setDxfReport(null);
        setDxfImportResult(result.import_report);
        onSetMeshId(result.mesh_id);
        releaseLocalTopo();
      },
      onError: (error) => setDxfError(getApiError(error)),
    });
  }, [dxfReport, confirmDxf, onSetMeshId, getApiError, releaseLocalTopo]);

  useEffect(() => () => {
    dxfRequestRef.current += 1;
    localRunRef.current += 1;
    if (stagedDxfRef.current) cancelDxfMutation(stagedDxfRef.current);
  }, [cancelDxfMutation]);

  const dxfDialog = dxfReport ? <DxfImportDialog report={dxfReport} type={type} busy={confirmDxf.isPending} error={dxfError} onConfirm={handleDxfConfirm} onCancel={handleDxfCancel} /> : null;
  const topoMode = type === 'topo' ? getTopoMode() : 'server';
  const busy = upload.isPending || localFile !== null;
  const busyName = upload.isPending ? upload.variables?.file.name : localFile?.name;
  const busyMessage = upload.isPending ? t('step1.uploading', { label }) : localProgressText(t, localProgress);
  const topoNotices = <>
    {manualOffer && (
      <div role="alert" className="mb-2 rounded-lg border border-[var(--status-warn-border)] bg-surface px-3 py-2 text-xs">
        <p className="text-text-primary">{t('localTopo.error.unsupported_format')}</p>
        <button type="button" onClick={handleManualOffer} className="mt-2 rounded-md border border-border px-3 py-1 font-medium text-text-primary hover:bg-surface-muted">
          {t('localTopo.error.upload_action')}
        </button>
      </div>
    )}
    {replaceOffer && (
      <div role="alert" className="mb-2 rounded-lg border border-[var(--status-warn-border)] bg-surface px-3 py-2 text-xs">
        <p className="text-text-primary">
          {t('aiChat.upload.replace_warning', { role: t('aiChat.upload.type_topo'), filename: replaceOffer.name })}
        </p>
        <div className="mt-2 flex gap-2">
          <button type="button" onClick={handleReplaceConfirm} className="rounded-md bg-accent px-3 py-1 font-medium text-accent-fg">{t('aiChat.upload.replace_confirm')}</button>
          <button type="button" onClick={() => setReplaceOffer(null)} className="rounded-md border border-border px-3 py-1 text-text-secondary hover:bg-surface-muted">{t('aiChat.upload.replace_cancel')}</button>
        </div>
      </div>
    )}
    {manualConfirm && (
      <div role="group" aria-label={t('localTopo.upload.confirm')} className="mb-2 rounded-lg border border-[var(--status-warn-border)] bg-surface px-3 py-2 text-xs">
        <p className="text-text-primary">{t('localTopo.upload.confirm')}</p>
        <p className="mt-1 truncate font-mono text-text-muted" title={manualConfirm.name}>{manualConfirm.name}</p>
        <div className="mt-2 flex gap-2">
          <button type="button" onClick={handleManualConfirm} className="rounded-md bg-accent px-3 py-1 font-medium text-accent-fg">{t('common.confirm')}</button>
          <button type="button" onClick={() => setManualConfirm(null)} className="rounded-md border border-border px-3 py-1 text-text-secondary hover:bg-surface-muted">{t('common.cancel')}</button>
        </div>
      </div>
    )}
  </>;
  const serverSwitch = type === 'topo' && topoMode === 'local' ? (
    <label className="mt-2 flex cursor-pointer items-start gap-2 text-xs text-text-secondary">
      <input
        type="checkbox"
        role="switch"
        checked={uploadToServer}
        aria-labelledby={`${switchId}-title`}
        aria-describedby={`${switchId}-hint`}
        onChange={(event) => setUploadToServer(event.target.checked)}
        className="mt-0.5 shrink-0"
      />
      <span className="min-w-0">
        <span id={`${switchId}-title`} className="block font-medium text-text-primary">{t('localTopo.upload.title')}</span>
        <span id={`${switchId}-hint`} className="block text-text-muted">{t('localTopo.upload.hint')}</span>
      </span>
    </label>
  ) : null;
  const dxfStatus = <>
    {topoNotices}
    {inspectDxf.isPending && <div role="status" className="mb-2 flex items-center gap-2 text-sm text-text-secondary"><Spinner size="sm" />{t('step1.dxf.inspecting')}</div>}
    {dxfError && !dxfReport && <ErrorBanner message={dxfError} onDismiss={() => setDxfError(null)} autoDismissMs={10000} />}
  </>;

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setIsDragging(false);
      const file = e.dataTransfer.files[0];
      if (file) handleFile(file);
    },
    [handleFile],
  );

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  }, []);

  const handleDragLeave = useCallback(() => {
    setIsDragging(false);
  }, []);

  const handleRemove = useCallback(() => {
    if (!meshId) return;
    setUploadError(null);
    removeMesh.mutate(meshId, {
      onSuccess: () => onSetMeshId(null),
      // El servidor puede rechazar el borrado (409 `process_running`): se informa, no se calla.
      onError: (error) => {
        console.error('Mesh removal failed:', error);
        setUploadError(getApiError(error, 'step1.remove_failed'));
      },
    });
  }, [meshId, removeMesh, onSetMeshId, getApiError]);

  if (compact) {
    return (
      <><div data-slot="mesh-upload-zone" data-compact="true" className="min-w-0">
        <ErrorBanner message={uploadError} onDismiss={() => setUploadError(null)} autoDismissMs={6000} />
        {dxfStatus}
        {busy ? (
          <div role="status" className="flex items-center gap-3 rounded-lg border border-border bg-surface px-3 py-2">
            <Spinner size="sm" />
            <div className="min-w-0"><p className="text-sm font-medium">{busyMessage}</p><p className="truncate text-xs text-text-muted" title={busyName}>{busyName}</p></div>
          </div>
        ) : meshId && meshInfo ? (
          <div className="rounded-lg border border-border bg-surface px-3 py-2">
            <div className="flex min-w-0 items-center gap-2"><span aria-hidden="true" className="inline-block h-2 w-2 shrink-0 rounded-full bg-[var(--status-ok-text)]" /><p className="text-sm font-medium">{label}</p></div>
            <p className="mt-1 truncate text-xs text-text-secondary" title={meshInfo.filename}>{meshInfo.filename}</p>
            {(dxfImportResult ?? meshInfo.import_report) && <DxfImportSummary report={(dxfImportResult ?? meshInfo.import_report)!} />}
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
              <span className="text-text-muted" title={t('step1.mesh_counts', { vertices: meshInfo.n_vertices, faces: meshInfo.n_faces })}>△ {meshInfo.n_vertices.toLocaleString()} · ◻ {meshInfo.n_faces.toLocaleString()}</span>
              <button type="button" className="text-accent-bright hover:underline" onClick={() => fileInputRef.current?.click()}>{t('step1.replace')}</button>
              <button type="button" className="text-text-muted hover:text-[var(--status-nok-text)] hover:underline disabled:opacity-50" onClick={handleRemove} disabled={removeMesh.isPending}>{removeMesh.isPending ? t('step1.removing') : t('common.delete')}</button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            title={t('step1.max_size')}
            onDrop={handleDrop}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            aria-label={t('step1.select_mesh', { label })}
            className={`flex w-full items-center gap-3 rounded-lg border border-dashed px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${isDragging ? 'border-accent bg-accent-bg' : 'border-border-strong bg-surface hover:bg-surface-muted'}`}
          >
            <IconMesh className={`h-5 w-5 shrink-0 ${type === 'design' ? 'text-mine-blue' : 'text-mine-green'}`} />
            <span className="min-w-0"><span className="block text-sm font-medium text-text-primary">{label}</span><span className="block text-xs text-text-muted">{t('step1.compact_drop_hint')}</span></span>
          </button>
        )}
        <input ref={fileInputRef} type="file" accept={ACCEPTED_MIME} className="hidden" onChange={(event) => { const file = event.target.files?.[0]; if (file) handleFile(file); event.target.value = ''; }} />
        {serverSwitch}
      </div>{dxfDialog}</>
    );
  }

  // ── Upload in progress ──
  if (busy) {
    return (
      <><div
        data-slot="mesh-upload-zone"
        role="status"
        className="flex min-h-[160px] flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border-dashed p-4"
      >
        {dxfStatus}
        <Spinner size="md" />
        <p className="text-sm font-medium text-text-primary">{busyMessage}</p>
        <p className="max-w-full truncate font-mono text-xs text-text-muted">
          {busyName ?? ''}
        </p>
        <div className="h-1 w-full max-w-[200px] overflow-hidden rounded-full bg-surface-muted">
          <div className="h-full w-2/3 animate-pulse rounded-full bg-accent" />
        </div>
      </div>{dxfDialog}</>
    );
  }

  // ── Mesh already uploaded — show info ──
  if (meshId && meshInfo) {
    return (
      <><div
        data-slot="mesh-upload-zone"
        className="flex min-h-[160px] flex-col items-center justify-center rounded-lg border border-border p-4"
      >
        {dxfStatus}
        <ErrorBanner message={uploadError} onDismiss={() => setUploadError(null)} />
        <p className="flex items-center gap-2 text-sm font-semibold text-text-primary">
          <span aria-hidden="true" className="inline-block h-2 w-2 rounded-full bg-[var(--status-ok-text)]" />
          {label}
        </p>
        <p className="mt-1 max-w-[180px] truncate font-mono text-xs text-text-muted" title={meshInfo.filename}>
          {meshInfo.filename}
        </p>
        {(dxfImportResult ?? meshInfo.import_report) && <DxfImportSummary report={(dxfImportResult ?? meshInfo.import_report)!} />}

        <div className="mt-3 flex gap-4 text-xs tabular-nums text-text-muted">
          <span title="Vértices">
            △ {meshInfo.n_vertices.toLocaleString()}
          </span>
          <span title="Caras">
            ◻ {meshInfo.n_faces.toLocaleString()}
          </span>
          {meshInfo.bounds && (
            <span title="Extensión">
              {(meshInfo.bounds.xmax - meshInfo.bounds.xmin).toFixed(0)}×
              {(meshInfo.bounds.ymax - meshInfo.bounds.ymin).toFixed(0)}m
            </span>
          )}
        </div>

        <div className="mt-4 flex gap-3">
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="rounded px-2 py-0.5 text-xs text-accent-bright hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            {t('step1.replace')}
          </button>
          <button
            type="button"
            onClick={handleRemove}
            disabled={removeMesh.isPending}
            className="rounded px-2 py-0.5 text-xs text-text-muted hover:text-[var(--status-nok-text)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
          >
            {removeMesh.isPending ? t('step1.removing') : t('common.delete')}
          </button>
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept={ACCEPTED_MIME}
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) handleFile(file);
            e.target.value = '';
          }}
        />
        {serverSwitch}
      </div>{dxfDialog}</>
    );
  }

  // ── Empty drop zone ──
  return (
    <><div className="flex flex-col">
      <ErrorBanner message={uploadError} onDismiss={() => setUploadError(null)} autoDismissMs={6000} />
      {dxfStatus}
      <div
        data-slot="mesh-upload-zone"
        onDrop={handleDrop}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onClick={() => fileInputRef.current?.click()}
        role="button"
        tabIndex={0}
        aria-label={t('step1.drop_zone_aria')}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') fileInputRef.current?.click();
        }}
        className={`flex min-h-[160px] cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border border-dashed p-4 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${isDragging ? 'border-accent bg-accent-bg' : 'border-border-dashed hover:bg-surface-muted'}`}
      >
      <IconMesh aria-hidden="true" className={`mb-2 h-6 w-6 ${type === 'design' ? 'text-mine-blue' : 'text-mine-green'}`} />
      <p className={`text-sm font-medium ${isDragging ? 'text-text-primary' : 'text-text-secondary'}`}>
        {label}
      </p>
      <p className="text-xs text-text-muted">
        {t('step1.drop_hint')}
      </p>
      <p className="font-mono text-[11px] text-text-dim">
        {t('step1.file_types')}
      </p>
      <input
        ref={fileInputRef}
        type="file"
        accept={ACCEPTED_MIME}
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) handleFile(file);
          e.target.value = '';
        }}
      />
      </div>
      {serverSwitch}
    </div>{dxfDialog}</>
  );
}

/* ─── Exported internals — used by Step1Content to compose the
   Mission Control "PROTOCOL ALPHA / PROTOCOL OMEGA" cards. ── */

export { DropZone };
export type { DropZoneProps };

/* ─── Main MeshUpload Component ──────────────────────────── */

export function MeshUpload() {
  const designMeshId = useSession((s) => s.designMeshId);
  const topoMeshId = useSession((s) => s.topoMeshId);
  const setDesignMeshId = useSession((s) => s.setDesignMeshId);
  const setTopoMeshId = useSession((s) => s.setTopoMeshId);
  const { t } = useTranslation();
  const bothUploaded = !!designMeshId && !!topoMeshId;

  return (
    <div data-slot="mesh-upload" className="flex flex-col gap-4">
      {/* Drop zones side by side */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <DropZone
          type="design"
          meshId={designMeshId}
          onSetMeshId={setDesignMeshId}
        />
        <DropZone
          type="topo"
          meshId={topoMeshId}
          onSetMeshId={setTopoMeshId}
        />
      </div>

      {/* File size hint */}
      {!bothUploaded && (
        <p className="text-xs text-center" style={{ color: 'var(--color-text-muted)' }}>
          {t('step1.max_size')}
        </p>
      )}

      {/* "Try with sample data" CTA — only visible in the empty state */}
      {!bothUploaded && <TryDemoButton />}
    </div>
  );
}
