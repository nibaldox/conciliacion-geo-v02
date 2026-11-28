import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Header } from './Header';
import { LeftSidebar } from './LeftSidebar';
import { ViewsToolbar } from './ViewsToolbar';
import { DemoBanner } from '../demo/DemoBanner';
import { useSession } from '../../stores/session';
import { AgentWorkspaceShell } from '../ai-chat/AgentWorkspaceShell';
import { useWorkflowStatus } from '../../hooks/useWorkflowStatus';

interface AppLayoutProps { children: ReactNode; assistant?: boolean; banner?: ReactNode }

export function AppLayout({ children, assistant = false, banner }: AppLayoutProps) {
  if (assistant) return <AssistantLayout banner={banner}>{children}</AssistantLayout>;
  return <LayoutFrame banner={banner}>{children}</LayoutFrame>;
}

function AssistantLayout({ children, banner }: { children: ReactNode; banner?: ReactNode }) {
  const { isComplete } = useWorkflowStatus();
  return <LayoutFrame assistant dataEntry={!isComplete} banner={banner}>{children}</LayoutFrame>;
}

function LayoutFrame({ children, assistant = false, dataEntry = false, banner }: AppLayoutProps & { dataEntry?: boolean }) {
  const view = useSession((s) => s.activeWorkspaceView);
  const setSidebarCollapsed = useSession((s) => s.setSidebarCollapsed);
  const isSpatialView = view === '3d';
  const isBlastView = view === 'blast';
  const { t } = useTranslation();
  const titles = { '3d': 'workspace.view3d', profiles: 'workspace.profiles', dashboard: 'workspace.summary', blast: 'workspace.blast', 'export-ai': 'workspace.export' };

  const content = <div className={`min-h-0 flex-1 p-3 md:p-6 ${isSpatialView || isBlastView ? 'flex flex-col overflow-hidden' : 'overflow-auto'}`}>
    <div className={`mx-auto flex w-full flex-col ${isSpatialView ? 'min-h-0 flex-1' : isBlastView ? 'min-h-0 flex-1 max-w-[1800px]' : 'min-h-full max-w-[1800px]'}`}>
      <div className={isBlastView ? 'flex min-h-0 flex-1 flex-col' : 'min-h-0 flex-1'}>{children}</div>
    </div>
  </div>;

  const canvasHeader = <>
    <div data-slot="step-title-bar" className="flex shrink-0 flex-wrap items-center justify-between gap-3 bg-surface-raised px-3 pt-4 pb-1 md:px-6">
      <h2 tabIndex={-1} className="text-xl font-semibold tracking-tight md:text-2xl">{t(titles[view])}</h2>
      <DemoBanner />
    </div>
    <ViewsToolbar onNavigate={() => {
      if (typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 767px)').matches) setSidebarCollapsed(true);
    }} />
  </>;

  return (
    <div data-slot="app-layout" className="flex h-dvh flex-col overflow-hidden bg-surface font-sans text-text-primary">
      <a href="#main-content" className="skip-to-content">{t('workspace.skip')}</a>
      <Header />
      {banner ? <div data-slot="app-banner" className="shrink-0 px-3 pt-2 md:px-6">{banner}</div> : null}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <LeftSidebar />
        <main id="main-content" tabIndex={-1} className="flex min-w-0 flex-1 flex-col overflow-hidden">
          {assistant ? <AgentWorkspaceShell canvasHeader={canvasHeader} dataEntry={dataEntry}>{content}</AgentWorkspaceShell> : <>{canvasHeader}{content}</>}
        </main>
      </div>
    </div>
  );
}
