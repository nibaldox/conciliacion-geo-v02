import { useMemo, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { useTranslation } from 'react-i18next';
import {
  getInstabilityError,
  useApplyInstabilityFiles,
  useClearInstabilityFiles,
  useInstabilityCrossing,
  useInstabilityFiles,
  usePreviewInstabilityFiles,
  useRecomputeInstabilities,
  useRemoveInstabilityFile,
  type InstabilityErrorDetails,
} from '../../api/instabilities';
import type {
  InstabilityIssue,
  InstabilityManifestEntry,
  InstabilityPreviewFile,
  InstabilityPreviewResponse,
} from '../../api/types';
import { useSession } from '../../stores/session';
import { Button } from '../ui/Button';
import { ProjectField, PROJECT_INPUT_CLASS } from '../ui/ProjectControls';

const MAX_FILES = 16;
const MIN_UNITS = 1;
const MAX_UNITS = 24;

const UNIT_OPTIONS = [
  { value: '1', labelKey: 'step1.dxf.unit_1' },
  { value: '2', labelKey: 'step1.dxf.unit_2' },
  { value: '4', labelKey: 'step1.dxf.unit_4' },
  { value: '5', labelKey: 'step1.dxf.unit_5' },
  { value: '6', labelKey: 'step1.dxf.unit_6' },
  { value: '21', labelKey: 'step1.dxf.unit_21' },
] as const;

const UNIT_VALUES = new Set(UNIT_OPTIONS.map((option) => Number(option.value)));

// sha256 hex digest, the format of the server's files revision (api/instability_db.py).
const REVISION_DIGEST = /^[0-9a-f]{64}$/;

interface LocalFile {
  id: string;
  file: File;
  units: string;
  benchLevel: string;
}

function parseUnits(raw: string): number | null {
  if (raw.trim() === '') return null;
  const value = Number(raw);
  return Number.isInteger(value) && value >= MIN_UNITS && value <= MAX_UNITS ? value : null;
}

function parseBenchLevel(raw: string): number | null {
  if (raw.trim() === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

function manifestOf(files: readonly LocalFile[]): InstabilityManifestEntry[] {
  return files.map((entry) => ({
    units: parseUnits(entry.units),
    bench_level: parseBenchLevel(entry.benchLevel),
  }));
}

function signatureOf(files: readonly LocalFile[]): string {
  return JSON.stringify(
    files.map((entry) => [
      entry.file.name,
      entry.file.size,
      entry.file.lastModified,
      parseUnits(entry.units),
      parseBenchLevel(entry.benchLevel),
    ]),
  );
}

/**
 * Map every server failure to an existing translated key. Unknown technical
 * messages (paths, stack traces, provider detail) never reach the DOM.
 */
function errorKeyForCode(code: string): string | null {
  const value = code.toUpperCase();
  if (value.includes('SESSION')) return null;
  if (value.endsWith('TOO_LARGE') || value.includes('TOO_MANY') || value.includes('PAYLOAD')) {
    return 'instability.tooLarge';
  }
  if (value.includes('UNIT')) return 'instability.unitsRequired';
  if (value.includes('BUSY')) return 'instability.busy';
  if (value.includes('TIMEOUT')) return 'instability.timeout';
  if (
    value === 'INPUTS_CHANGED' ||
    value.includes('CONFLICT') ||
    value.includes('REVISION')
  ) {
    return 'instability.revisionConflict';
  }
  if (
    value.includes('INVALID') ||
    value.startsWith('DXF_') ||
    value.includes('UNREADABLE') ||
    value.includes('NO_POLYGONS') ||
    value.endsWith('_EMPTY')
  ) {
    return 'instability.invalidFile';
  }
  return null;
}

function errorKeyFor(details: InstabilityErrorDetails | null, fallback: string): string {
  if (details === null) return fallback;
  const mapped = errorKeyForCode(details.code);
  if (mapped !== null) return mapped;
  for (const issue of details.issues) {
    const issueKey = errorKeyForCode(issue.code);
    if (issueKey !== null) return issueKey;
  }
  return fallback;
}

function issueKeyFor(issue: InstabilityIssue): string {
  return errorKeyForCode(issue.code) ?? 'instability.previewRejected';
}

export function InstabilityUploader() {
  const { t } = useTranslation();
  const demoMode = useSession((state) => state.demoMode);

  const filesQuery = useInstabilityFiles();
  const crossingQuery = useInstabilityCrossing();
  const previewMutation = usePreviewInstabilityFiles();
  const applyMutation = useApplyInstabilityFiles();
  const removeMutation = useRemoveInstabilityFile();
  const clearMutation = useClearInstabilityFiles();
  const recomputeMutation = useRecomputeInstabilities();

  const inputRef = useRef<HTMLInputElement>(null);
  const nextFileId = useRef(0);
  const generationRef = useRef(0);

  const [localFiles, setLocalFiles] = useState<LocalFile[]>([]);
  const [preview, setPreview] = useState<InstabilityPreviewResponse | null>(null);
  const [previewSignature, setPreviewSignature] = useState<string | null>(null);
  const [previewRevision, setPreviewRevision] = useState<string | null>(null);
  const [fileError, setFileError] = useState<'invalidFile' | 'tooLarge' | null>(null);
  const [previewError, setPreviewError] = useState<InstabilityErrorDetails | null>(null);
  const [applyError, setApplyError] = useState<InstabilityErrorDetails | null>(null);
  const [removeError, setRemoveError] = useState<InstabilityErrorDetails | null>(null);
  const [recomputeError, setRecomputeError] = useState<InstabilityErrorDetails | null>(null);

  const currentSignature = useMemo(() => signatureOf(localFiles), [localFiles]);
  const savedFiles = filesQuery.data?.files ?? [];
  const hasSavedFiles = savedFiles.length > 0;
  // The bank revision is usable only when it is a known digest from a settled, non-failed
  // query. Otherwise preview and apply stay disabled; no revision is invented.
  const filesRevision = filesQuery.data?.revision;
  const bankRevision =
    !filesQuery.isFetching &&
    !filesQuery.isError &&
    typeof filesRevision === 'string' &&
    REVISION_DIGEST.test(filesRevision)
      ? filesRevision
      : null;
  const revisionState: 'ready' | 'loading' | 'error' =
    bankRevision !== null ? 'ready' : filesQuery.isError && !filesQuery.isFetching ? 'error' : 'loading';

  const invalidatePreview = () => {
    generationRef.current += 1;
    setPreview(null);
    setPreviewSignature(null);
    setPreviewRevision(null);
    setPreviewError(null);
  };

  const clearSelection = () => {
    generationRef.current += 1;
    setLocalFiles([]);
    setPreview(null);
    setPreviewSignature(null);
    setPreviewRevision(null);
    setPreviewError(null);
    setFileError(null);
    if (inputRef.current) inputRef.current.value = '';
  };

  const makeLocalFile = (file: File): LocalFile => {
    nextFileId.current += 1;
    return { id: `local-${nextFileId.current}`, file, units: '', benchLevel: '' };
  };

  const handleFilesSelected = (event: ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(event.target.files ?? []);
    if (inputRef.current) inputRef.current.value = '';
    if (picked.length === 0) return;

    const dxfFiles = picked.filter((file) => file.name.toLowerCase().endsWith('.dxf'));
    const remaining = Math.max(0, MAX_FILES - localFiles.length);
    const accepted = dxfFiles.slice(0, remaining);
    if (accepted.length > 0) {
      const additions = accepted.map(makeLocalFile);
      setLocalFiles((previous) => [...previous, ...additions]);
      invalidatePreview();
      setApplyError(null);
    }
    setFileError(
      accepted.length < dxfFiles.length
        ? 'tooLarge'
        : accepted.length < picked.length
          ? 'invalidFile'
          : null,
    );
  };

  const removeLocalFile = (id: string) => {
    setLocalFiles((previous) => previous.filter((entry) => entry.id !== id));
    invalidatePreview();
    setApplyError(null);
    if (inputRef.current) inputRef.current.value = '';
  };

  const updateLocalFile = (id: string, patch: Partial<Pick<LocalFile, 'units' | 'benchLevel'>>) => {
    setLocalFiles((previous) =>
      previous.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)),
    );
    invalidatePreview();
    setApplyError(null);
  };

  // Files whose DXF declared a usable unit code but whose manifest is still
  // null. They are offered for explicit confirmation, never auto-selected.
  const confirmableUnits = useMemo(() => {
    const values = new Map<string, number>();
    if (preview === null) return values;
    for (const part of preview.files) {
      const file = part.file;
      if (file === null) continue;
      const local = localFiles[part.index];
      if (!local || local.units !== '') continue;
      const declared = file.declared_units;
      if (UNIT_VALUES.has(declared) && declared >= MIN_UNITS && declared <= MAX_UNITS) {
        values.set(local.id, declared);
      }
    }
    return values;
  }, [preview, localFiles]);

  const confirmDetectedUnits = () => {
    if (confirmableUnits.size === 0) return;
    setLocalFiles((previous) =>
      previous.map((entry) => {
        const units = confirmableUnits.get(entry.id);
        return units === undefined ? entry : { ...entry, units: String(units) };
      }),
    );
    invalidatePreview();
    setApplyError(null);
  };

  const handlePreview = () => {
    const revision = bankRevision;
    if (demoMode || localFiles.length === 0 || revision === null) return;
    invalidatePreview();
    setApplyError(null);
    setFileError(null);
    const token = generationRef.current;
    const signature = currentSignature;
    const files = localFiles.map((entry) => entry.file);
    const manifest = manifestOf(localFiles);
    previewMutation.mutate(
      { files, manifest },
      {
        onSuccess: (data) => {
          if (generationRef.current !== token) return;
          setPreview(data);
          setPreviewSignature(signature);
          setPreviewRevision(revision);
        },
        onError: (error) => {
          if (generationRef.current !== token) return;
          setPreviewError(getInstabilityError(error));
        },
      },
    );
  };

  const previewIsCurrent =
    preview !== null && previewSignature !== null && previewSignature === currentSignature;
  const canApply =
    !demoMode &&
    preview !== null &&
    previewIsCurrent &&
    preview.can_apply &&
    localFiles.length > 0 &&
    previewRevision !== null &&
    bankRevision !== null &&
    bankRevision === previewRevision;

  const handleApply = () => {
    if (!canApply || previewRevision === null || bankRevision !== previewRevision) return;
    setApplyError(null);
    setFileError(null);
    applyMutation.mutate(
      {
        files: localFiles.map((entry) => entry.file),
        manifest: manifestOf(localFiles),
        expectedRevision: previewRevision,
      },
      {
        onSuccess: () => {
          clearSelection();
          setApplyError(null);
        },
        onError: (error) => {
          // The server bank is unchanged on 422/409. Keep the local batch so
          // the user can correct it; never claim it was committed.
          setApplyError(getInstabilityError(error));
        },
      },
    );
  };

  const handleRemove = (fileId: string) => {
    setRemoveError(null);
    removeMutation.mutate(
      { fileId, expectedRevision: filesQuery.data?.revision },
      {
        onError: (error) => setRemoveError(getInstabilityError(error)),
      },
    );
  };

  const handleClear = () => {
    if (!window.confirm(t('instability.confirmRemoveAll'))) return;
    setRemoveError(null);
    clearMutation.mutate(
      { expectedRevision: filesQuery.data?.revision },
      {
        onSuccess: () => {
          clearSelection();
          setRemoveError(null);
        },
        onError: (error) => setRemoveError(getInstabilityError(error)),
      },
    );
  };

  const handleRecompute = () => {
    setRecomputeError(null);
    recomputeMutation.mutate(undefined, {
      onError: (error) => setRecomputeError(getInstabilityError(error)),
    });
  };

  const mutationBusy =
    previewMutation.isPending ||
    applyMutation.isPending ||
    removeMutation.isPending ||
    clearMutation.isPending ||
    recomputeMutation.isPending;

  const controlsDisabled = demoMode || applyMutation.isPending;
  const previewDisabled = demoMode || localFiles.length === 0 || mutationBusy || bankRevision === null;
  const applyDisabled = demoMode || !canApply || mutationBusy;
  const recomputeDisabled = demoMode || !hasSavedFiles || mutationBusy;

  const previewParts = preview?.files ?? [];
  const partFor = (index: number): InstabilityPreviewFile | undefined =>
    previewParts.find((part) => part.index === index);

  const crossing = crossingQuery.data;
  const storageState = crossing?.storage_state;
  const currentSummary = crossing?.storage_state === 'CURRENT' ? crossing.summary : null;
  const statusLabel = crossingQuery.isLoading
    ? t('instability.loading')
    : storageState === 'CURRENT'
      ? t('instability.statusCurrent')
      : storageState === 'STALE'
        ? t('instability.statusStale')
        : t('instability.statusUnavailable');

  return (
    <section className="min-w-0 space-y-2" data-slot="instability-uploader" data-testid="instability-uploader">
      <p className="text-xs font-semibold text-text-secondary">{t('instability.title')}</p>
      <p className="text-xs text-text-muted">{t('instability.description')}</p>
      <p
        role="note"
        className="rounded-md border border-border bg-surface-raised px-2 py-1.5 text-xs text-text-secondary"
      >
        {t('instability.informationalNotice')}
      </p>

      {demoMode && (
        <p role="status" className="text-xs text-text-muted">
          {t('instability.demoUnavailable')}
        </p>
      )}

      <div className="space-y-1">
        <input
          ref={inputRef}
          type="file"
          multiple
          accept=".dxf"
          onChange={handleFilesSelected}
          disabled={controlsDisabled}
          aria-label={t('instability.selectFiles')}
          className="block w-full min-w-0 text-xs text-text-secondary file:mr-2 file:rounded-md file:border-0 file:bg-surface-muted file:px-2 file:py-1 file:text-xs file:text-text-primary disabled:opacity-50"
          data-slot="instability-file-input"
        />
        <p className="text-[11px] text-text-muted">
          {t('instability.files')}: {localFiles.length} / {MAX_FILES}
        </p>
        {fileError !== null && (
          <p role="alert" className="text-xs text-mine-red">
            {t(`instability.${fileError}`)}
          </p>
        )}
      </div>

      {localFiles.length > 0 && (
        <ul className="space-y-2" aria-label={`${t('instability.selectFiles')} (${localFiles.length})`}>
          {localFiles.map((entry, index) => {
            const part = partFor(index);
            const unitsLabel = `${t('instability.units')} — ${entry.file.name}`;
            const benchLabel = `${t('instability.benchLevel')} — ${entry.file.name}`;
            return (
              <li
                key={entry.id}
                data-testid="instability-local-file"
                className="space-y-1.5 rounded-md border border-border bg-surface-raised p-2"
              >
                <div className="flex min-w-0 items-start justify-between gap-1">
                  <span className="min-w-0 truncate text-xs font-medium text-text-primary" title={entry.file.name}>
                    {entry.file.name}
                  </span>
                  <button
                    type="button"
                    onClick={() => removeLocalFile(entry.id)}
                    disabled={controlsDisabled}
                    aria-label={`${t('instability.remove')} ${entry.file.name}`}
                    title={t('instability.remove')}
                    className="h-6 w-6 shrink-0 rounded-md text-xs text-mine-red hover:bg-surface-muted disabled:opacity-50"
                  >
                    ×
                  </button>
                </div>

                <div className="grid grid-cols-2 gap-1.5">
                  <ProjectField id={`instability-units-${entry.id}`} label={unitsLabel}>
                    <select
                      id={`instability-units-${entry.id}`}
                      value={entry.units}
                      onChange={(event) => updateLocalFile(entry.id, { units: event.target.value })}
                      disabled={controlsDisabled}
                      className={PROJECT_INPUT_CLASS}
                    >
                      <option value="">{t('step1.dxf.choose_units')}</option>
                      {UNIT_OPTIONS.map((option) => (
                        <option key={option.value} value={option.value}>
                          {t(option.labelKey)}
                        </option>
                      ))}
                    </select>
                  </ProjectField>
                  <ProjectField id={`instability-bench-${entry.id}`} label={benchLabel}>
                    <input
                      id={`instability-bench-${entry.id}`}
                      type="number"
                      step="any"
                      value={entry.benchLevel}
                      placeholder={t('instability.noBenchLevel')}
                      onChange={(event) => {
                        const next = event.target.value;
                        if (next.trim() !== '' && !Number.isFinite(Number(next))) return;
                        updateLocalFile(entry.id, { benchLevel: next });
                      }}
                      disabled={controlsDisabled}
                      className={PROJECT_INPUT_CLASS}
                    />
                  </ProjectField>
                </div>

                {part?.file && (
                  <div className="space-y-0.5 border-t border-border pt-1 text-[11px] text-text-secondary">
                    <p>
                      {t('instability.units')}: {part.file.declared_units}
                    </p>
                    <p>
                      {part.file.declared_bench_level === null
                        ? t('instability.noBenchLevel')
                        : `${t('instability.detectedBank')}: ${part.file.declared_bench_level}`}
                      {part.file.bench_level_source !== null
                        ? ` (${part.file.bench_level_source})`
                        : ''}
                    </p>
                    {part.file.phase !== null && (
                      <p>
                        {t('export.phase')}: {part.file.phase}
                      </p>
                    )}
                    <p>
                      {t('instability.polygons')}: {part.file.n_polygons} ·{' '}
                      {t('instability.area')}: {part.file.plan_area_m2_total.toLocaleString()} m²
                    </p>
                    {part.file.skipped.length > 0 && (
                      <p>
                        {t('instability.skipped')}: {part.file.skipped.length}
                      </p>
                    )}
                    {part.file.warnings.length > 0 && (
                      <details>
                        <summary className="cursor-pointer text-text-secondary">
                          {t('instability.warnings')} ({part.file.warnings.length})
                        </summary>
                        <ul className="mt-1 list-disc space-y-0.5 pl-4 text-text-muted">
                          {part.file.warnings.map((warning, warningIndex) => (
                            <li key={warningIndex}>{warning}</li>
                          ))}
                        </ul>
                      </details>
                    )}
                    {part.issues.map((issue, issueIndex) => (
                      <p key={issueIndex} role="alert" className="text-mine-red">
                        {t(issueKeyFor(issue))}
                      </p>
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {preview !== null && preview.issues.length > 0 && (
        <ul className="space-y-0.5" aria-label={t('instability.warnings')}>
          {preview.issues.map((issue, index) => (
            <li key={index} role="alert" className="text-xs text-mine-red">
              {t(issueKeyFor(issue))}
            </li>
          ))}
        </ul>
      )}

      {confirmableUnits.size > 0 && (
        <Button
          variant="secondary"
          size="sm"
          fullWidth
          className="min-h-8"
          onClick={confirmDetectedUnits}
          disabled={controlsDisabled}
        >
          {t('instability.confirmUnits')}
        </Button>
      )}

      {previewError !== null && (
        <p role="alert" className="text-xs text-mine-red">
          {t(errorKeyFor(previewError, 'instability.previewRejected'))}
        </p>
      )}

      <div className="space-y-1">
        {localFiles.length > 0 && revisionState !== 'ready' && (
          <p
            role="status"
            data-testid="instability-revision-state"
            data-state={revisionState}
            className="text-[11px] text-text-muted"
          >
            {revisionState === 'error' ? t('instability.requestFailed') : t('instability.loading')}
          </p>
        )}
        <Button
          variant="secondary"
          size="sm"
          fullWidth
          className="min-h-8"
          onClick={handlePreview}
          disabled={previewDisabled}
          loading={previewMutation.isPending}
        >
          {previewMutation.isPending ? t('instability.working') : t('instability.preview')}
        </Button>
        <Button
          variant="primary"
          size="sm"
          fullWidth
          className="min-h-8"
          onClick={handleApply}
          disabled={applyDisabled}
          loading={applyMutation.isPending}
          title={`${t('instability.apply')} — ${t('step1.replace')}`}
          aria-describedby="instability-apply-caption"
        >
          {applyMutation.isPending ? t('instability.working') : t('instability.apply')}
        </Button>
        <p id="instability-apply-caption" role="note" className="text-[11px] text-text-muted">
          {t('instability.apply')} → {t('step1.replace')} · {t('instability.files')}: {savedFiles.length}
        </p>
        {preview !== null && preview.can_apply && !canApply && !demoMode && !mutationBusy && (
          <p role="status" className="text-[11px] text-text-muted">
            {t('instability.previewFirst')}
          </p>
        )}
        {applyError !== null && (
          <p role="alert" className="text-xs text-mine-red">
            {t(errorKeyFor(applyError, 'instability.applyFailed'))}
          </p>
        )}
      </div>

      <div className="space-y-1 border-t border-border pt-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-text-secondary">{t('instability.title')}</span>
          <span data-state={storageState ?? 'loading'} className="text-xs text-text-muted">
            {statusLabel}
          </span>
        </div>
        {storageState === 'STALE' && (
          <p role="status" className="text-xs text-mine-red">
            {t('instability.refreshRequired')}
          </p>
        )}
        {currentSummary !== null && (
          <div className="flex flex-wrap gap-x-2 gap-y-0.5 text-[11px] text-text-muted">
            {currentSummary.n_instabilities !== null && (
              <span>
                {t('instability.totalPolygons')}: {currentSummary.n_instabilities}
              </span>
            )}
            {currentSummary.n_benches_affected !== null && (
              <span>
                {t('instability.affectedRows')}: {currentSummary.n_benches_affected}
              </span>
            )}
            {currentSummary.n_benches_evaluated !== null && (
              <span>
                {t('instability.evaluableRows')}: {currentSummary.n_benches_evaluated}
              </span>
            )}
          </div>
        )}
        <Button
          variant="secondary"
          size="sm"
          fullWidth
          className="min-h-8"
          onClick={handleRecompute}
          disabled={recomputeDisabled}
          loading={recomputeMutation.isPending}
        >
          {recomputeMutation.isPending ? t('instability.working') : t('instability.recompute')}
        </Button>
        {recomputeError !== null && (
          <p role="alert" className="text-xs text-mine-red">
            {t(errorKeyFor(recomputeError, 'instability.requestFailed'))}
          </p>
        )}
      </div>

      <div className="space-y-1 border-t border-border pt-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-text-secondary">{t('instability.files')}</span>
          <span className="text-[11px] text-text-muted">{savedFiles.length}</span>
        </div>
        {filesQuery.isLoading && <p className="text-xs text-text-muted">{t('instability.loading')}</p>}
        {!filesQuery.isLoading && savedFiles.length === 0 && (
          <p className="text-xs text-text-muted">{t('instability.noFiles')}</p>
        )}
        {savedFiles.length > 0 && (
          <ul className="space-y-1.5" aria-label={`${t('instability.files')} (${savedFiles.length})`}>
            {savedFiles.map((file) => (
              <li key={file.id} className="space-y-1 rounded-md border border-border p-2">
                <div className="flex min-w-0 items-start justify-between gap-1">
                  <span className="min-w-0 truncate text-xs font-medium text-text-primary" title={file.source_file}>
                    {file.source_file}
                  </span>
                  <button
                    type="button"
                    onClick={() => handleRemove(file.id)}
                    disabled={demoMode || mutationBusy}
                    aria-label={`${t('instability.remove')} ${file.source_file}`}
                    title={t('instability.remove')}
                    className="h-6 w-6 shrink-0 rounded-md text-xs text-mine-red hover:bg-surface-muted disabled:opacity-50"
                  >
                    ×
                  </button>
                </div>
                <div className="flex flex-wrap gap-x-2 gap-y-0.5 text-[11px] text-text-muted">
                  <span>
                    {t('export.phase')}: {file.phase ?? '—'}
                  </span>
                  <span>
                    {t('instability.units')}: {file.import_options.units ?? file.declared_units}
                  </span>
                  <span>
                    {t('instability.benchLevel')}:{' '}
                    {file.declared_bench_level ?? t('instability.noBenchLevel')}
                  </span>
                  <span>
                    {t('instability.polygons')}: {file.n_polygons}
                  </span>
                  <span>
                    {t('instability.area')}: {file.plan_area_m2_total.toLocaleString()} m²
                  </span>
                </div>
                {file.warnings.length > 0 && (
                  <details>
                    <summary className="cursor-pointer text-[11px] text-text-secondary">
                      {t('instability.warnings')} ({file.warnings.length})
                    </summary>
                    <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] text-text-muted">
                      {file.warnings.map((warning, index) => (
                        <li key={index}>{warning}</li>
                      ))}
                    </ul>
                  </details>
                )}
              </li>
            ))}
          </ul>
        )}
        {removeError !== null && (
          <p role="alert" className="text-xs text-mine-red">
            {t(errorKeyFor(removeError, 'instability.requestFailed'))}
          </p>
        )}
        <Button
          variant="danger"
          size="sm"
          fullWidth
          className="min-h-8"
          onClick={handleClear}
          disabled={demoMode || !hasSavedFiles || mutationBusy}
          loading={clearMutation.isPending}
        >
          {t('instability.removeAll')}
        </Button>
      </div>
    </section>
  );
}
