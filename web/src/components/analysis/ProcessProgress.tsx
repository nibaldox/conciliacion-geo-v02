import { useTranslation } from 'react-i18next';
import { useProcessStatus } from '../../api/hooks';
import { isPipelineBusyStatus } from '../../localTopo/sync';

export function ProcessProgress() {
  const { data: status } = useProcessStatus();
  const { t } = useTranslation();

  if (!status || status.status === 'idle') return null;

  const isProcessing = isPipelineBusyStatus(status.status);
  const total = status.total_sections ?? 0;
  const completed = status.completed_sections ?? 0;
  const current = status.current_section;
  
  const isComplete = status.status === 'complete';
  const progressPct = isComplete ? 100 : (total > 0 ? (completed / total) * 100 : 0);
  const displayCompleted = isComplete ? (status.n_results || total) : completed;
  const displayTotal = isComplete ? (status.n_results || total) : total;

  return (
    <div className="w-full max-w-xl space-y-2">
      {/* Progress text */}
      {isProcessing && (
        <p className="text-xs text-center" style={{ color: 'var(--color-text-secondary)' }}>
          {t('step3.processing_section', { current: current ?? '...', total })}
        </p>
      )}

      {isComplete && (
        <p className="text-xs text-center font-medium" style={{ color: 'var(--status-ok-text)' }}>
          {t('step3.complete', { count: status.n_results })}
        </p>
      )}

      {status.status === 'error' && (
        <p className="text-xs text-center font-medium" style={{ color: 'var(--status-nok-text)' }}>
          {t('step3.error')}
        </p>
      )}

      {/* Progress bar */}
      <div className="w-full rounded-full h-2 overflow-hidden" style={{ backgroundColor: 'var(--color-surface-muted)' }}>
        <div
          className="h-full rounded-full transition-all duration-500 ease-out"
          style={{
            width: `${progressPct}%`,
            backgroundColor: isComplete ? 'var(--color-mine-green)' : isProcessing ? 'var(--color-mine-blue)' : 'var(--color-mine-red)'
          }}
        />
      </div>

      {/* Progress numbers */}
      <div className="flex justify-between text-xs" style={{ color: 'var(--color-text-muted)' }}>
        <span>{t('step3.n_completed', { completed: displayCompleted, total: displayTotal })}</span>
        <span>{Math.round(progressPct)}%</span>
      </div>
    </div>
  );
}
