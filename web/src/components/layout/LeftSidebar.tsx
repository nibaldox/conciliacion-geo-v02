import { useState, useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { DEMO_MESH_IDS, useSession, type WorkflowStepKey } from '../../stores/session';
import { useWorkspaceMode } from '../../stores/workspaceMode';
import { useLocalTopo } from '../../stores/localTopo';
import { LOCAL_MESH_PREFIX, isLocalMeshId, shortFingerprint } from '../../localTopo/contract';
import { isChatUiEnabled } from '../ai-chat/FloatingChatButton';
import { DropZone } from '../mesh/MeshUpload';
import { TryDemoButton } from '../demo/TryDemoButton';
import { SectionCurveForm } from '../sections/SectionCurveForm';
import { SectionFileUpload } from '../sections/SectionFileUpload';
import { SectionList } from '../sections/SectionList';
import { ProcessButton } from '../analysis/ProcessButton';
import { ProcessProgress } from '../analysis/ProcessProgress';
import { useSettings, useUpdateSettings } from '../../api/hooks';
import type { ProcessSettings, SettingsUpdate, Tolerances } from '../../api/types';
import { DEFAULT_SETTINGS } from '../../utils/constants';
import { Button } from '../ui/Button';
import { ProjectField, PROJECT_INPUT_CLASS } from '../ui/ProjectControls';
import { StepperItem, type StepperItemStatus } from '../ui/StepperItem';
import { IconCheck, IconLock } from '../ui/Icons';
import { useWorkflowStatus, type WorkflowStatus } from '../../hooks/useWorkflowStatus';
import { useSidebarResize } from './useSidebarResize';
import { TolerancesForm, mergeTolerance } from './TolerancesForm';
import { LanguageToggle } from './LanguageToggle';
import { InstabilityUploader } from '../instability/InstabilityUploader';
import { RecentSessionsList } from '../session/RecentSessionsList';

type SectionTab = 'curves' | 'file';

const PROCESS_FIELDS = [
  { key: 'resolution',     labelKey: 'sidebar.resolution',     step: 0.05, min: 0.05, max: 10,       fallback: DEFAULT_SETTINGS.resolution },
  { key: 'face_threshold', labelKey: 'sidebar.face_threshold', step: 1,   min: 1,   max: 90,        fallback: DEFAULT_SETTINGS.face_threshold },
  { key: 'berm_threshold', labelKey: 'sidebar.berm_threshold', step: 1,   min: 1,   max: 90,        fallback: DEFAULT_SETTINGS.berm_threshold },
] as const;

const STEP_ORDER: readonly WorkflowStepKey[] = ['surfaces', 'sections', 'parameters', 'process'];

const STEP_TITLE_KEYS: Record<WorkflowStepKey, string> = {
  surfaces: 'ux.step_surfaces',
  sections: 'ux.step_sections',
  parameters: 'ux.step_parameters',
  process: 'ux.step_process',
};

const COLLAPSED_CIRCLE_CLASSES: Record<StepperItemStatus, string> = {
  done: 'bg-mine-green text-white',
  current: 'bg-accent text-accent-fg',
  pending: 'bg-surface-muted text-text-muted',
  locked: 'bg-surface-muted text-text-dim',
};

function workflowStepDomId(key: WorkflowStepKey): string {
  return `workflow-step-${key}`;
}

/** Igualdad estructural de un bloque de ajustes (números anidados), sin depender del orden de claves. */
function sameSettingsBlock(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return Array.from(keys).every((k) => sameSettingsBlock(left[k], right[k]));
}

function stepSummary(key: WorkflowStepKey, workflow: WorkflowStatus, t: TFunction): string {
  switch (key) {
    case 'surfaces':
      if (workflow.surfacesDone) return t('ux.summary_surfaces_done');
      if (workflow.hasDesign || workflow.hasTopo) return t('ux.summary_surfaces_partial');
      return t('ux.summary_surfaces_none');
    case 'sections':
      return workflow.sectionCount > 0
        ? t('ux.summary_sections', { count: workflow.sectionCount })
        : t('ux.summary_sections_none');
    case 'parameters':
      return t('ux.summary_parameters');
    case 'process':
      if (workflow.isComplete) return t('ux.summary_process_done');
      if (workflow.isProcessing) return t('ux.summary_process_running');
      if (workflow.steps.process === 'locked') return t('ux.summary_process_blocked');
      return t('ux.summary_process_ready');
  }
}

/**
 * Chip de la topografía local en el paso 1. `topoMeshId` refleja el registro del
 * servidor (`local:<sha>`): cuenta como cargada aunque el archivo falte en este
 * navegador (`needs_reload`). No pinta nada con una malla del servidor.
 */
function LocalTopoChip({ topoMeshId }: { topoMeshId: string | null }) {
  const { t } = useTranslation();
  const loadedSha = useLocalTopo((s) => (s.status === 'ready' ? s.sha256 : null));
  if (!isLocalMeshId(topoMeshId)) return null;
  const sha = topoMeshId.slice(LOCAL_MESH_PREFIX.length);
  const state = loadedSha === sha ? 'local' : 'needs_reload';
  return (
    <p
      data-slot="topo-local-chip"
      data-state={state}
      data-tone={state === 'local' ? 'ok' : 'warn'}
      title={state === 'local' ? t('localTopo.badge.local_hint') : undefined}
      className="ui-chip flex-wrap gap-x-2"
    >
      <span>{t(state === 'local' ? 'localTopo.badge.local' : 'localTopo.badge.needs_reload')}</span>
      {sha && <span className="text-text-muted">{t('localTopo.badge.fingerprint', { short: shortFingerprint(sha) })}</span>}
    </p>
  );
}

export function LeftSidebar() {
  const { t } = useTranslation();
  const mode = useWorkspaceMode((s) => s.mode);
  const showAgentRail = isChatUiEnabled(import.meta.env.VITE_AI_CHAT) && import.meta.env.VITE_AI_FIRST === 'true' && mode === 'protagonist';
  const sidebarCollapsed = useSession((s) => s.sidebarCollapsed);
  const setSidebarCollapsed = useSession((s) => s.setSidebarCollapsed);
  const setActiveWorkspaceView = useSession((s) => s.setActiveWorkspaceView);
  const designMeshId = useSession((s) => s.designMeshId);
  const topoMeshId = useSession((s) => s.topoMeshId);
  const setDesignMeshId = useSession((s) => s.setDesignMeshId);
  const setTopoMeshId = useSession((s) => s.setTopoMeshId);
  const setMapClickHandler = useSession((s) => s.setMapClickHandler);
  const dispatchCurveSelection = useSession((s) => s.dispatchCurveSelection);
  const openWorkflowStep = useSession((s) => s.openWorkflowStep);
  const setOpenWorkflowStep = useSession((s) => s.setOpenWorkflowStep);
  const setParametersConfirmed = useSession((s) => s.setParametersConfirmed);

  const workflow = useWorkflowStatus();
  const { steps, nextStep, isProcessing } = workflow;
  const bothUploaded = !!designMeshId && !!topoMeshId;
  const isVirtualDemo = designMeshId === DEMO_MESH_IDS.design && topoMeshId === DEMO_MESH_IDS.topo;

  const [sectionTab, setSectionTab] = useState<SectionTab>('curves');

  useEffect(() => {
    if (window.matchMedia('(max-width: 767px)').matches) setSidebarCollapsed(true);
  }, [setSidebarCollapsed]);

  const { sidebarWidth, startResizing, isResizing } = useSidebarResize();

  const { data: settings } = useSettings();
  const updateSettings = useUpdateSettings();

  const [tolerancesDraft, setTolerancesDraft] = useState<Tolerances | null>(null);
  const tolerancesDraftRef = useRef<Tolerances | null>(null);

  const [processSettings, setProcessSettings] = useState<ProcessSettings>({
    resolution: DEFAULT_SETTINGS.resolution,
    face_threshold: DEFAULT_SETTINGS.face_threshold,
    berm_threshold: DEFAULT_SETTINGS.berm_threshold,
  });

  // Último bloque `process` sincronizado desde el servidor. Un refetch que devuelve un objeto
  // `settings` nuevo pero el mismo `process` (p. ej. tras autoguardar tolerancias) no debe
  // pisar un borrador local de resolución/umbrales; un cambio real del servidor sí se refleja.
  const serverProcessRef = useRef<ProcessSettings | null>(null);
  useEffect(() => {
    const serverProcess = settings?.process;
    if (!serverProcess) return;
    if (serverProcessRef.current && sameSettingsBlock(serverProcessRef.current, serverProcess)) return;
    serverProcessRef.current = serverProcess;
    setProcessSettings(serverProcess);
  }, [settings]);

  const handleProcessChange = <K extends keyof ProcessSettings>(key: K, value: number) => {
    setProcessSettings((prev) => ({ ...prev, [key]: value }));
  };

  // Guardar parámetros: solo el bloque de proceso. Las tolerancias tienen su propio autoguardado.
  const handleSaveSettings = () => {
    if (!settings) return;
    updateSettings.mutate({ process: processSettings });
  };

  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Autoguardado de tolerancias (debounce): solo `tolerances`. Enviar `process` aquí
  // invalidaría mapa de calor y perfiles, y con topo local repetiría la ronda de estaciones.
  const saveTolerances = (tolerances: Tolerances) => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null;
      updateSettings.mutate({ tolerances });
    }, 400);
  };

  useEffect(() => {
    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
  }, []);

  const aiFirst = isChatUiEnabled(import.meta.env.VITE_AI_CHAT) && import.meta.env.VITE_AI_FIRST === 'true';

  useEffect(() => {
    if (!aiFirst && openWorkflowStep === 'sections' && sectionTab === 'curves') {
      setActiveWorkspaceView('3d');
    }
  }, [aiFirst, openWorkflowStep, sectionTab, setActiveWorkspaceView]);

  const openCurvesView = () => {
    if (!aiFirst) return;
    useWorkspaceMode.getState().enterCopilot('manualView');
    setActiveWorkspaceView('3d');
  };

  const didAutoSwitchTo3D = useRef(false);
  useEffect(() => {
    if (!isChatUiEnabled(import.meta.env.VITE_AI_CHAT) || import.meta.env.VITE_AI_FIRST !== 'true') {
      if (!didAutoSwitchTo3D.current && designMeshId && topoMeshId) {
        didAutoSwitchTo3D.current = true;
        if (!isVirtualDemo) setActiveWorkspaceView('3d');
      }
    }
  }, [designMeshId, topoMeshId, isVirtualDemo, setActiveWorkspaceView]);

  const previousStepsRef = useRef(steps);
  useEffect(() => {
    const previous = previousStepsRef.current;
    previousStepsRef.current = steps;
    if (previous === steps) return;
    const becameDone = STEP_ORDER.some((key) => steps[key] === 'done' && previous[key] !== 'done');
    if (becameDone && !isVirtualDemo) setOpenWorkflowStep(nextStep);
  }, [steps, nextStep, isVirtualDemo, setOpenWorkflowStep]);

  const toggleStep = (key: WorkflowStepKey) => {
    const opening = openWorkflowStep !== key;
    setOpenWorkflowStep(opening ? key : null);
    if (opening && key === 'sections' && sectionTab === 'curves') openCurvesView();
  };

  const handleToleranceChange = <K extends keyof Tolerances>(
    key: K,
    partial: Partial<Tolerances[K]>,
  ) => {
    if (!settings) return;
    const base = tolerancesDraftRef.current ?? settings.tolerances;
    const merged = mergeTolerance(base, key, partial);
    tolerancesDraftRef.current = merged;
    setTolerancesDraft(merged);
    saveTolerances(merged);
  };

  useEffect(() => {
    setMapClickHandler((anchor) => dispatchCurveSelection({ type: 'click', anchor }));
    return () => {
      setMapClickHandler(null);
    };
  }, [setMapClickHandler, dispatchCurveSelection]);

  if (sidebarCollapsed) {
    return (
      <aside
        data-slot="left-sidebar-collapsed"
        className="w-14 h-full flex flex-col items-center overflow-y-auto py-3 border-r shrink-0 select-none"
        style={{
          backgroundColor: 'var(--color-surface-raised)',
          borderColor: 'var(--color-border)',
        }}
      >
        <button
          type="button"
          onClick={() => setSidebarCollapsed(false)}
          className="w-8 h-8 rounded-md flex items-center justify-center hover:bg-surface-muted transition-colors cursor-pointer text-xs mb-4 text-text-muted"
          title={t('sidebar.expand', { defaultValue: 'Expandir panel' })}
          aria-label={t('sidebar.expand', { defaultValue: 'Expandir panel' })}
        >
          ▶
        </button>

        <ol className="flex flex-col items-center gap-3" aria-label={t('ux.workflow')}>
          {STEP_ORDER.map((key, i) => {
            const status = steps[key];
            const title = t(STEP_TITLE_KEYS[key]);
            return (
              <li key={key}>
                <button
                  type="button"
                  data-state={status}
                  aria-label={title}
                  title={status === 'locked' ? `${title} — ${t('ux.locked_hint')}` : title}
                  onClick={() => {
                    setSidebarCollapsed(false);
                    if (status !== 'locked') {
                      setOpenWorkflowStep(key);
                      if (key === 'sections' && sectionTab === 'curves') openCurvesView();
                    }
                  }}
                  className={`flex h-8 w-8 items-center justify-center rounded-full text-xs font-semibold transition-opacity hover:opacity-80 cursor-pointer ${COLLAPSED_CIRCLE_CLASSES[status]}`}
                >
                  {status === 'done' && <IconCheck width={14} height={14} strokeWidth={3} aria-hidden="true" />}
                  {status === 'locked' && <IconLock width={12} height={12} aria-hidden="true" />}
                  {status !== 'done' && status !== 'locked' && <span>{i + 1}</span>}
                </button>
              </li>
            );
          })}
        </ol>
        <div className="mt-auto flex flex-col items-center gap-2 py-4 md:hidden">
          <LanguageToggle />
        </div>
      </aside>
    );
  }

  const stepContent: Record<WorkflowStepKey, ReactNode> = {
    surfaces: (
      <div className="space-y-2">
        <div className="space-y-2">
          <DropZone compact type="design" meshId={designMeshId} onSetMeshId={setDesignMeshId} />
          <DropZone compact type="topo" meshId={topoMeshId} onSetMeshId={setTopoMeshId} />
        </div>
        <LocalTopoChip topoMeshId={topoMeshId} />
        <p className="px-1 text-xs text-text-muted">{t('step1.file_types')}</p>
        {!bothUploaded && (
          <div>
            <TryDemoButton compact />
          </div>
        )}
      </div>
    ),
    sections: (
      <div className="space-y-1.5">
        {!bothUploaded ? (
          <div className="p-2 rounded-md border border-dashed text-center" style={{ borderColor: 'var(--status-nok-border)', backgroundColor: 'var(--status-nok-bg)' }}>
            <p className="text-xs font-medium" style={{ color: 'var(--status-nok-text)' }}>
              {t('sidebar.no_surfaces_for_sections', { defaultValue: 'Cargue superficies primero para definir secciones' })}
            </p>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-1 rounded-md shrink-0" style={{ backgroundColor: 'var(--color-surface)' }}>
              {(['curves', 'file'] as SectionTab[]).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  onClick={() => {
                    setSectionTab(tab);
                    if (tab === 'curves' && openWorkflowStep === 'sections') openCurvesView();
                  }}
                  className="h-8 text-xs font-medium rounded-md transition-colors"
                  aria-pressed={sectionTab === tab}
                  style={{
                    backgroundColor: sectionTab === tab ? 'var(--color-accent-bg)' : 'transparent',
                    color: sectionTab === tab ? 'var(--color-accent-bright)' : 'var(--color-text-muted)',
                  }}
                >
                  {t(tab === 'curves' ? 'workspace.curves' : 'workspace.file')}
                </button>
              ))}
            </div>

            <div className="min-w-0">
              {sectionTab === 'curves' && (
                <>
                  <p role="note" className="rounded-md border border-border bg-surface-raised px-2 py-1.5 text-xs text-text-secondary">
                    {t('workspace.curve_view_hint', { defaultValue: 'La vista 3D se activa automáticamente. Elige una curva en la superficie para definir la sección.' })}
                  </p>
                  <SectionCurveForm />
                </>
              )}
              {sectionTab === 'file' && <SectionFileUpload />}
            </div>

            <details className="rounded-md border border-border bg-surface-raised px-2 py-1">
              <summary className="cursor-pointer text-xs font-medium text-text-secondary">{t('step2.existing_sections')}</summary>
              <div className="mt-2 max-h-48 overflow-auto"><SectionList compact /></div>
            </details>
          </>
        )}
      </div>
    ),
    parameters: (
      <div className="space-y-2">
        <section className="space-y-2 border-b pb-2" style={{ borderColor: 'var(--color-border)' }}>
          <h4 className="text-xs font-semibold" style={{ color: 'var(--color-text-secondary)' }}>
            {t('sidebar.process_title')}
          </h4>
          <div className="grid grid-cols-3 gap-2">
            {PROCESS_FIELDS.map((f) => (
              <ProjectField key={f.key} id={`process-${f.key}`} label={t('project_input.' + f.key)} title={t(f.labelKey)}>
                <input id={`process-${f.key}`} type="number" step={f.step} min={f.min} max={f.max}
                  value={processSettings[f.key]}
                  onChange={(e) => handleProcessChange(f.key, parseFloat(e.target.value) || f.fallback)}
                  className={PROJECT_INPUT_CLASS} disabled={isProcessing} />
              </ProjectField>
            ))}
            <Button
              variant="secondary"
              className="col-span-3 min-h-8"
              onClick={handleSaveSettings}
              disabled={isProcessing || updateSettings.isPending}
              loading={updateSettings.isPending}
              fullWidth
              size="sm"
            >
              {updateSettings.isPending ? t('common.loading') : t('step3.save')}
            </Button>
            {updateSettings.isError && (
              <p
                role="alert"
                className="col-span-3 text-xs"
                style={{ color: 'var(--status-nok-text)' }}
              >
                {t(
                  (updateSettings.error as { response?: { status?: number } } | null)?.response?.status === 422
                    ? 'sidebar.settings_save_invalid'
                    : 'sidebar.settings_save_error',
                )}
              </p>
            )}
          </div>
        </section>

        {settings && (
          <TolerancesForm
            tolerances={tolerancesDraft ?? settings.tolerances}
            onChange={handleToleranceChange}
          />
        )}
        <Button
          variant="secondary"
          size="sm"
          fullWidth
          onClick={() => {
            if (!settings) return;
            const hadPendingToleranceTimer = saveTimerRef.current !== null;
            if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
            saveTimerRef.current = null;
            // Confirmar envía solo los bloques que difieren de lo guardado. El timer de
            // tolerancias se cancela arriba, así que un borrador pendiente va en este mismo PUT.
            const pending: SettingsUpdate = {};
            if (!sameSettingsBlock(processSettings, settings.process)) pending.process = processSettings;
            const tolerances = tolerancesDraftRef.current ?? settings.tolerances;
            if (hadPendingToleranceTimer || !sameSettingsBlock(tolerances, settings.tolerances)) {
              pending.tolerances = tolerances;
            }
            updateSettings.mutate(pending, {
              onSuccess: () => {
                setParametersConfirmed(true);
                setOpenWorkflowStep('process');
              },
            });
          }}
          disabled={!settings || isProcessing || updateSettings.isPending}
        >
          {t('ux.confirm_parameters')}
        </Button>
      </div>
    ),
    process: (
      <div className="flex flex-col gap-2">
        <ProcessButton />
        <ProcessProgress />
      </div>
    ),
  };

  return (
    <>
      <div
        role="presentation"
        aria-hidden="true"
        onClick={() => setSidebarCollapsed(true)}
        className="fixed inset-0 z-30 bg-black/50 md:hidden"
      />
      <aside
        data-slot="left-sidebar"
      className="project-sidebar relative h-full flex flex-col border-r shrink-0 select-none overflow-hidden"
      style={{
        width: sidebarWidth,
        backgroundColor: 'var(--color-surface-raised)',
        borderColor: 'var(--color-border)',
      }}
    >
      <div
        data-slot="project-heading"
        className="flex items-center justify-between px-4 pt-4 pb-2 shrink-0"
      >
        <h3 className="ui-section-title">{t('ux.workflow')}</h3>
        <button
          type="button"
          onClick={() => setSidebarCollapsed(true)}
          className="w-6 h-6 rounded-md flex items-center justify-center text-[9px] text-text-muted hover:bg-surface-muted transition-colors cursor-pointer"
          title={t('sidebar.collapse', { defaultValue: 'Contraer Panel' })}
          aria-label={t('sidebar.collapse', { defaultValue: 'Contraer Panel' })}
        >
          ◀
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto p-3" data-slot="project-controls">
        {showAgentRail && <RecentSessionsList />}
        {STEP_ORDER.map((key, i) => {
          const status = steps[key];
          return (
            <div key={key} title={status === 'locked' ? t('ux.locked_hint') : undefined}>
              <StepperItem
                id={workflowStepDomId(key)}
                index={i + 1}
                title={t(STEP_TITLE_KEYS[key])}
                summary={stepSummary(key, workflow, t)}
                status={status}
                expanded={status !== 'locked' && openWorkflowStep === key}
                onToggle={() => toggleStep(key)}
                isLast={i === STEP_ORDER.length - 1}
              >
                {stepContent[key]}
              </StepperItem>
            </div>
          );
        })}

        <details
          className="rounded-md border border-border bg-surface-raised px-2 py-1"
          data-slot="instability-panel"
        >
          <summary className="cursor-pointer text-xs font-medium text-text-secondary">
            {t('instability.title')}
          </summary>
          <div className="mt-2">
            <InstabilityUploader />
          </div>
        </details>
        {showAgentRail && <section className="mt-3 border-t border-border pt-3">
          <h3 className="ui-section-title">{t('workspace.analysis')}</h3>
          <div className="mt-2 flex flex-col">
            {([
              ['dashboard', 'workspace.summary'],
              ['profiles', 'workspace.profiles'],
              ['3d', 'workspace.view3d'],
              ['blast', 'workspace.blast'],
              ['export-ai', 'workspace.export'],
            ] as const).map(([view, label]) => <button key={view} type="button" className="px-3 py-2 text-left text-sm text-text-secondary hover:bg-surface-muted" onClick={() => { setActiveWorkspaceView(view); useWorkspaceMode.getState().enterCopilot('manualView'); }}>{t(label)}</button>)}
          </div>
        </section>}
      </div>

      <div
        className="absolute top-0 right-0 w-1 h-full cursor-col-resize z-50 transition-colors"
        style={{ backgroundColor: isResizing ? 'var(--color-accent)' : 'transparent' }}
        onMouseDown={startResizing}
        onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = 'var(--color-accent)')}
        onMouseLeave={(e) => {
          if (!isResizing) e.currentTarget.style.backgroundColor = 'transparent';
        }}
        aria-hidden="true"
      />
      </aside>
    </>
  );
}
