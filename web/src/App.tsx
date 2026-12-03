import { applyTheme } from './utils/theme';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Suspense, useState, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { AppLayout } from './components/layout/AppLayout';
import { ErrorBoundary } from './components/ErrorBoundary';
import { useHotkeys } from './hooks/useHotkeys';
import { DEMO_MESH_IDS, useSession } from './stores/session';
import { useTheme } from './stores/theme';
import { useResults, useSections } from './api/hooks';
import { useWorkflowStatus } from './hooks/useWorkflowStatus';

// Workspace Views
import {
  LazyMesh3DViewer,
  LazyResultsTable,
  LazyDashboard,
  LazyBlastWorkspace,
  LazyAIReporter,
  LazyProfileView,
  LazyProfilesGrid,
} from './components/lazy';
import { SectionSelector } from './components/results/SectionSelector';
import { IconGrid, IconList, IconPlay, IconSections, IconUpload } from './components/ui/Icons';
import { EmptyState, type EmptyStateProps } from './components/ui/EmptyState';
import { useStartDemo } from './components/demo/TryDemoButton';

import { ExportBlastGate } from './components/export/ExportBlastGate';
import { FloatingChatButton, isChatUiEnabled } from './components/ai-chat/FloatingChatButton';
import { useWorkspaceModeCoordinator } from './components/ai-chat/useWorkspaceModeCoordinator';
import { useWorkspaceMode } from './stores/workspaceMode';
import { LocalTopoGate, isLocalTopoGateOpen } from './components/session/LocalTopoGate';
import { TopoStorageNotice, isTopoStorageNoticeOpen } from './components/session/TopoStorageNotice';
import { useTopoSync } from './localTopo/useTopoSync';
import { LocalMeshCachePurge } from './localTopo/hooks';
import { TOPO_GENERIC_ERROR_KEY, topoErrorKey } from './localTopo/errorKeys';
import type { TopoSyncError } from './localTopo/sync';
import { Button } from './components/ui/Button';
import { useLocalTopo } from './stores/localTopo';

function WorkspaceModeCoordinator() {
  useWorkspaceModeCoordinator();
  return null;
}

/**
 * Sincroniza los perfiles de la topografía local con el servidor (F4.8a).
 * Solo se monta con la topografía lista: el hook ya es inerte en cualquier otro
 * estado y así las sesiones sin topografía local no abren consultas de más.
 */
function TopoSync({ onFailure }: { onFailure: (failure: TopoSyncFailure | null) => void }) {
  const { error, retry } = useTopoSync();
  // El aviso vive en el diseño (banner o columna principal), fuera de este árbol: se publica
  // el fallo hacia `App` y se retira al sanar o al desmontarse la sincronización.
  useEffect(() => {
    onFailure(error ? { error, retry } : null);
  }, [error, retry, onFailure]);
  useEffect(() => () => onFailure(null), [onFailure]);
  return null;
}

function TopoSyncMount({ onFailure }: { onFailure: (failure: TopoSyncFailure | null) => void }) {
  const ready = useLocalTopo((s) => s.status === 'ready');
  return ready ? <TopoSync onFailure={onFailure} /> : null;
}

interface TopoSyncFailure {
  error: TopoSyncError;
  retry: () => Promise<unknown>;
}

/**
 * Aviso no bloqueante de que la sincronización de perfiles en segundo plano falló, con
 * un botón para reintentar. El texto sale de la tabla única de códigos (C13).
 */
export function TopoSyncNotice({
  failure,
  className = '',
}: {
  failure: TopoSyncFailure;
  className?: string;
}) {
  const { t } = useTranslation();
  const [retrying, setRetrying] = useState(false);
  const retryingRef = useRef(false);
  const onRetry = async () => {
    if (retryingRef.current) return;
    retryingRef.current = true;
    setRetrying(true);
    try {
      await failure.retry();
    } finally {
      retryingRef.current = false;
      setRetrying(false);
    }
  };
  return (
    <div
      role="status"
      data-slot="topo-sync-notice"
      data-code={failure.error.code}
      className={`flex flex-wrap items-center gap-2 rounded-lg border border-[var(--status-warn-border)] bg-surface px-3 py-2 text-xs text-text-secondary ${className}`.trim()}
    >
      <p className="min-w-0 flex-1">{t(topoErrorKey(failure.error.code) ?? TOPO_GENERIC_ERROR_KEY)}</p>
      <Button type="button" size="sm" variant="secondary" loading={retrying} disabled={retrying} onClick={() => void onRetry()}>
        {t('common.retry')}
      </Button>
    </div>
  );
}

function WorkspaceEmptyState(props: EmptyStateProps) {
  return (
    <div className="flex h-full w-full items-center justify-center p-6">
      <EmptyState {...props} />
    </div>
  );
}

// ─── Profiles workspace (grid ↔ detail toggle) ─────────────

export function ProfilesWorkspace() {
  const { t } = useTranslation();
  const setSelectedSection = useSession((s) => s.setSelectedSection);
  const selectedSection = useSession((s) => s.selectedSection);
  const mode = useSession((s) => s.profilesMode);
  const setMode = useSession((s) => s.setProfilesMode);
  const { data: sections } = useSections();
  const { data: results } = useResults();

  // Primera sección (orden de useSections) con al menos una fila de resultados.
  // Coincidencia exacta por nombre, igual que el Dashboard (coverageSelectors.ts).
  const firstSectionWithResults = useMemo(() => {
    if (!sections || !results) return null;
    const sectionsWithRows = new Set(results.map((row) => row.section));
    return sections.find((section) => sectionsWithRows.has(section.name))?.id ?? null;
  }, [sections, results]);

  // Autoselección: una vez por entrada a Detalle (también al montar directamente en Detalle).
  // Se rearma al salir de Detalle. Usa useSession.setState para no marcar selectedByUser.
  const detailEntryHandled = useRef(false);
  useEffect(() => {
    if (mode !== 'detail') {
      detailEntryHandled.current = false;
      return;
    }
    if (detailEntryHandled.current) return;
    if (selectedSection !== null) {
      detailEntryHandled.current = true;
      return;
    }
    if (firstSectionWithResults === null) return;
    detailEntryHandled.current = true;
    useSession.setState({ selectedSection: firstSectionWithResults, selectedByUser: false });
  }, [mode, selectedSection, firstSectionWithResults]);

  const handleGridSelect = (id: string) => {
    setSelectedSection(id);
    setMode('detail');
  };

  const modes = [
    { key: 'grid', icon: IconGrid, label: t('profiles.mode_grid', { defaultValue: 'Grilla' }) },
    { key: 'detail', icon: IconList, label: t('profiles.mode_detail', { defaultValue: 'Detalle' }) },
  ] as const;

  return (
    <div className="flex flex-col gap-4 min-h-0">
      <div className="shrink-0 flex flex-wrap items-center justify-end gap-2">
        <div className="mr-auto w-full min-w-0 md:w-auto md:min-w-80 md:flex-1 md:max-w-2xl">{mode === 'detail' && <SectionSelector />}</div>
        <div data-slot="profiles-mode-toggle" role="group" aria-label={t('ux.profiles_mode')} className="inline-flex shrink-0 items-center gap-0.5 rounded-lg border border-border bg-surface-muted p-0.5">
          {modes.map(({ key, icon: Icon, label }) => (
            <button
              key={key}
              type="button"
              onClick={() => setMode(key)}
              aria-pressed={mode === key}
              className={[
                'flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent',
                mode === key ? 'bg-surface-raised text-text-primary shadow-sm' : 'text-text-secondary hover:text-text-primary',
              ].join(' ')}
            >
              <Icon className="h-3.5 w-3.5" aria-hidden="true" /> {label}
            </button>
          ))}
        </div>
      </div>

      {/* Content */}
      {mode === 'grid' ? (
        <div className="flex-1 overflow-y-auto min-h-0">
          <Suspense fallback={<LoadingSpinner />}>
            <LazyProfilesGrid onSectionSelect={handleGridSelect} />
          </Suspense>
        </div>
      ) : (
        <div className="space-y-3 flex-1 flex flex-col min-h-0">
          <div className="flex-1 min-h-0">
            <Suspense fallback={<LoadingSpinner />}>
              <LazyProfileView />
            </Suspense>
          </div>
        </div>
      )}
    </div>
  );
}



function WorkspaceFrame({ aiFirst }: { aiFirst: boolean }) {
  const { t } = useTranslation();
  return <div className="h-full min-h-0">
    <Suspense fallback={<div role="status" aria-label={t('common.loading', { defaultValue: 'Cargando…' })} className="workspace-skeleton"><div /><div /></div>}>
      <WorkspaceRouter aiFirst={aiFirst} />
    </Suspense>
  </div>;
}

function WorkspaceRouter({ aiFirst }: { aiFirst: boolean }) {
  const activeWorkspaceView = useSession((s) => s.activeWorkspaceView);
  const designMeshId = useSession((s) => s.designMeshId);
  const topoMeshId = useSession((s) => s.topoMeshId);
  const isVirtualDemoSession = designMeshId === DEMO_MESH_IDS.design || topoMeshId === DEMO_MESH_IDS.topo;
  const { data: sections } = useSections();
  const { isComplete } = useWorkflowStatus();
  const wasComplete = useRef(false);
  const setSidebarCollapsed = useSession((s) => s.setSidebarCollapsed);
  const setOpenWorkflowStep = useSession((s) => s.setOpenWorkflowStep);
  const setActiveWorkspaceView = useSession((s) => s.setActiveWorkspaceView);
  const demoMode = useSession((s) => s.demoMode);
  const startDemo = useStartDemo();
  const { t } = useTranslation();

  const openStep = (step: 'surfaces' | 'sections' | 'process') => {
    setSidebarCollapsed(false);
    setOpenWorkflowStep(step);
  };

  const bothUploaded = !!designMeshId && !!topoMeshId;
  const hasSections = sections && sections.length > 0;
  useEffect(() => {
    if (!aiFirst && isComplete && !wasComplete.current && useSession.getState().activeWorkspaceView === '3d') {
      setActiveWorkspaceView('dashboard');
    }
    wasComplete.current = isComplete;
  }, [aiFirst, isComplete, setActiveWorkspaceView]);

  const content = (() => {
  if (!bothUploaded && activeWorkspaceView !== '3d') {
    return (
      <WorkspaceEmptyState
        data-slot="empty-no-mesh"
        icon={<IconUpload className="h-7 w-7" />}
        title={t('ux.empty_mesh_title')}
        description={t('ux.empty_mesh_desc')}
        primaryAction={{ label: t('ux.empty_mesh_cta'), onClick: () => openStep('surfaces') }}
        secondaryAction={demoMode ? undefined : { label: t('ux.empty_demo_cta'), onClick: () => { void startDemo(); } }}
      />
    );
  }

  if (bothUploaded && !hasSections && !(isVirtualDemoSession && activeWorkspaceView === 'export-ai') && (activeWorkspaceView === 'profiles' || activeWorkspaceView === 'dashboard' || activeWorkspaceView === 'blast' || activeWorkspaceView === 'export-ai')) {
    return (
      <WorkspaceEmptyState
        data-slot="empty-no-sections"
        icon={<IconSections className="h-7 w-7" />}
        title={t('ux.empty_sections_title')}
        description={t('ux.empty_sections_desc')}
        primaryAction={{ label: t('ux.empty_sections_cta'), onClick: () => { openStep('sections'); setActiveWorkspaceView('3d'); } }}
      />
    );
  }

  if (bothUploaded && hasSections && !isComplete && !(isVirtualDemoSession && activeWorkspaceView === 'export-ai') && (activeWorkspaceView === 'profiles' || activeWorkspaceView === 'dashboard' || activeWorkspaceView === 'blast' || activeWorkspaceView === 'export-ai')) {
    return (
      <WorkspaceEmptyState
        data-slot="empty-no-process"
        icon={<IconPlay className="h-7 w-7" />}
        title={t('ux.empty_process_title')}
        description={t('ux.empty_process_desc')}
        primaryAction={{ label: t('ux.empty_process_cta'), onClick: () => openStep('process') }}
      />
    );
  }

  switch (activeWorkspaceView) {
    case '3d':
      return <LazyMesh3DViewer />;
    case 'profiles':
      return <ProfilesWorkspace />;

    case 'dashboard':
      return (
        <div className="h-full flex flex-col gap-6 overflow-y-auto pr-1">
          <div className="shrink-0">
            <LazyDashboard />
          </div>
          <section data-slot="detail-table" className="min-w-0 shrink-0 space-y-3 pb-2">
            <h3 className="ui-section-title">{t('ux.detail_table')}</h3>
            <LazyResultsTable />
          </section>
        </div>
      );
    case 'blast':
      return (
        <div className="flex h-full min-h-0 flex-col">
          <LazyBlastWorkspace />
        </div>
      );
    case 'export-ai':
      return (
        <div data-slot="export-workspace" className="h-full flex flex-col gap-5 overflow-y-auto pb-4">
          <ExportBlastGate />
          {!isVirtualDemoSession && <LazyAIReporter />}
        </div>
      );
    default:
      return null;
  }
  })();
  return <div key={activeWorkspaceView} className="workspace-view h-full min-h-0"><ErrorBoundary>{content}</ErrorBoundary></div>;
}

function LoadingSpinner() {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col items-center justify-center h-64 gap-3">
      <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-accent" />
      <span className="text-xs font-mono" style={{ color: 'var(--color-text-muted)' }}>
        {t('common.loading', { defaultValue: 'Cargando…' })}
      </span>
    </div>
  );
}

function App({ sessionRestoreFailed = false }: { sessionRestoreFailed?: boolean }) {
  const [queryClient] = useState(() => new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        retry: 1,
        refetchOnWindowFocus: false,
      },
    },
  }));

  const { isDark } = useTheme();
  const { i18n } = useTranslation();
  const setActiveWorkspaceView = useSession((s) => s.setActiveWorkspaceView);
  const aiFirst = isChatUiEnabled(import.meta.env.VITE_AI_CHAT) && import.meta.env.VITE_AI_FIRST === 'true';
  const [restoreNoticeDismissed, setRestoreNoticeDismissed] = useState(false);
  const topoGateOpen = useLocalTopo(isLocalTopoGateOpen);
  const topoStorageNoticeOpen = useLocalTopo(isTopoStorageNoticeOpen);
  const [topoSyncFailure, setTopoSyncFailure] = useState<TopoSyncFailure | null>(null);

  // Workspace view hotkeys
  useHotkeys(['1', '2', '3', '4', '5'], (e) => {
    const target = e.key;
    if (aiFirst) useWorkspaceMode.getState().enterCopilot('manualView');
    if (target === '1') setActiveWorkspaceView('dashboard');
    if (target === '2') setActiveWorkspaceView('profiles');
    if (target === '3') setActiveWorkspaceView('3d');
    if (target === '4') setActiveWorkspaceView('blast');
    if (target === '5') setActiveWorkspaceView('export-ai');
  });

  // Apply dark class to root element
  useEffect(() => {
    applyTheme(isDark);
  }, [isDark]);

  // Sync <html lang> with i18n language
  useEffect(() => {
    const handler = (lng: string) => {
      document.documentElement.lang = lng.startsWith('es') ? 'es' : 'en';
    };
    handler(i18n.language);
    i18n.on('languageChanged', handler);
    return () => i18n.off('languageChanged', handler);
  }, [i18n]);

  const restoreNotice = sessionRestoreFailed && !restoreNoticeDismissed ? (
    <div role="alert" className={`flex items-start justify-between gap-3 rounded-lg border p-3 text-sm ${aiFirst ? 'bg-surface-raised' : 'mx-4 mt-3'}`} style={{ borderColor: 'var(--status-nok-border)', color: 'var(--status-nok-text)' }}>
      <span>{i18n.t('sessionRecovery.failed')}</span>
      <button type="button" aria-label={i18n.t('sessionRecovery.dismiss')} onClick={() => setRestoreNoticeDismissed(true)} className="inline-flex min-h-7 min-w-7 shrink-0 items-center justify-center rounded text-text-secondary hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">×</button>
    </div>
  ) : null;

  // Con la puerta abierta la sincronización no corre (la topografía no está `ready`) y el
  // aviso se retira solo; con el aviso de almacenamiento ambos son independientes.
  const syncNotice = topoSyncFailure ? (
    <TopoSyncNotice failure={topoSyncFailure} className={aiFirst ? '' : 'mx-4 mt-3'} />
  ) : null;

  const workspace = (
    <AppLayout
      assistant={aiFirst}
      banner={aiFirst && (restoreNotice || topoGateOpen || topoStorageNoticeOpen || syncNotice) ? (
        <div className="flex flex-col gap-2">
          {restoreNotice}
          <LocalTopoGate />
          <TopoStorageNotice />
          {syncNotice}
        </div>
      ) : undefined}
    >
      {!aiFirst && restoreNotice}
      {!aiFirst && <LocalTopoGate className="mx-4 mt-3" />}
      {!aiFirst && <TopoStorageNotice className="mx-4 mt-3" />}
      {!aiFirst && syncNotice}
      <ErrorBoundary>
        <WorkspaceFrame aiFirst={aiFirst} />
      </ErrorBoundary>
    </AppLayout>
  );
  return (
    <QueryClientProvider client={queryClient}>
      <TopoSyncMount onFailure={setTopoSyncFailure} />
      <LocalMeshCachePurge />
      {aiFirst ? (
        <>
          <WorkspaceModeCoordinator />
          {workspace}
        </>
      ) : <>{workspace}<FloatingChatButton /></>}
    </QueryClientProvider>
  );
}

export default App;
