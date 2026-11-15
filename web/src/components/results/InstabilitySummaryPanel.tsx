import { useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Bar } from 'react-chartjs-2';
import {
  BarElement,
  CategoryScale,
  Chart,
  LinearScale,
  Tooltip,
  type ChartData,
  type ChartOptions,
} from 'chart.js';
import { useInstabilityCrossing } from '../../api/instabilities';
import type {
  InstabilityStorageResponse,
  InstabilitySummaryAvailable,
} from '../../api/types';
import { useSession } from '../../stores/session';
import { useTheme } from '../../stores/theme';
import { readThemeColor } from '../../utils/theme';
import { SummaryPanel } from './SummaryControls';
import { BENCH_SCORE_MAX } from './ProfileView/domain/status';

Chart.register(BarElement, CategoryScale, LinearScale, Tooltip);

export interface InstabilitySummaryQueryState {
  demoMode: boolean;
  isFetching: boolean;
  isError: boolean;
  data: InstabilityStorageResponse | null | undefined;
}

/**
 * The dashboard summary is authoritative only while the published snapshot is
 * CURRENT and no read is pending. During a refetch the query still exposes the
 * previous payload, so gating on `isFetching` is what keeps stale metrics off
 * screen. Nothing here recomputes counts, means, areas or overlaps.
 */
export function selectCurrentInstabilitySummary({
  demoMode,
  isFetching,
  isError,
  data,
}: InstabilitySummaryQueryState): InstabilitySummaryAvailable | null {
  if (demoMode || isFetching || isError) return null;
  if (!data || data.storage_state !== 'CURRENT') return null;
  if (data.summary?.status !== 'AVAILABLE') return null;
  return data.summary;
}

function formatCount(value: number | null | undefined, language: string): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return value.toLocaleString(language);
}

function formatArea(value: number | null | undefined, language: string): ReactNode {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return `${value.toLocaleString(language)} m²`;
}

/** Nullable mean: keeps a real `0` visible instead of rendering a dash. */
function formatScore(value: number | null | undefined): ReactNode {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return `${value.toFixed(1)} / ${BENCH_SCORE_MAX}`;
}

interface CountBar {
  key: 'evaluated' | 'affected' | 'unaffected';
  label: string;
  value: number;
  color: string;
}

export function InstabilitySummaryPanel() {
  const { t, i18n } = useTranslation();
  const demoMode = useSession((s) => s.demoMode);
  const crossing = useInstabilityCrossing();
  const isDark = useTheme((s) => s.isDark);

  const summary = selectCurrentInstabilitySummary({
    demoMode,
    isFetching: crossing.isFetching,
    isError: crossing.isError,
    data: crossing.data,
  });

  const stateLabel = demoMode
    ? t('instability.demoUnavailable')
    : crossing.isFetching
      ? t('instability.loading')
      : crossing.isError
        ? t('instability.requestFailed')
        : !crossing.data || crossing.data.storage_state === 'NOT_AVAILABLE'
          ? t('instability.statusUnavailable')
          : crossing.data.storage_state === 'STALE'
            ? t('instability.statusStale')
            : summary !== null
              ? t('instability.statusCurrent')
              : t('instability.statusUnavailable');

  const stateCode = demoMode
    ? 'DEMO'
    : crossing.isFetching
      ? 'LOADING'
      : crossing.isError
        ? 'ERROR'
        : (crossing.data?.storage_state ?? 'NOT_AVAILABLE');

  const showNoResults =
    summary === null &&
    !demoMode &&
    !crossing.isFetching &&
    !crossing.isError &&
    (crossing.data == null || crossing.data.storage_state === 'NOT_AVAILABLE');

  const chart = useMemo(() => {
    if (summary === null) return null;
    const evaluated = summary.n_benches_evaluated;
    const affected = summary.n_benches_affected;
    // The complement is only a presentation split of two server counts; it is
    // never a new aggregate and it is omitted when either side is null.
    const unaffected =
      typeof evaluated === 'number' && typeof affected === 'number' && evaluated >= affected
        ? evaluated - affected
        : null;
    const colors = {
      evaluated: readThemeColor('--color-text-muted', '#6b7280'),
      affected: readThemeColor('--status-nok-text', '#dc2626'),
      unaffected: readThemeColor('--status-ok-text', '#16a34a'),
      axis: readThemeColor('--color-text-secondary', '#6b7280'),
      grid: readThemeColor('--color-border', '#e5e7eb'),
    };
    const bars: CountBar[] = ([
      { key: 'evaluated', label: t('instability.evaluableRows'), value: evaluated ?? NaN, color: colors.evaluated },
      { key: 'affected', label: t('instability.affectedRows'), value: affected ?? NaN, color: colors.affected },
      { key: 'unaffected', label: t('instability.notAffected'), value: unaffected ?? NaN, color: colors.unaffected },
    ] as CountBar[]).filter((bar) => Number.isFinite(bar.value));
    if (bars.length === 0) return null;
    const max = Math.max(...bars.map((bar) => bar.value));
    const data: ChartData<'bar'> = {
      labels: bars.map((bar) => bar.label),
      datasets: [
        {
          data: bars.map((bar) => bar.value),
          backgroundColor: bars.map((bar) => bar.color),
          borderWidth: 0,
          borderRadius: 2,
        },
      ],
    };
    const options: ChartOptions<'bar'> = {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      plugins: { legend: { display: false }, tooltip: { enabled: true } },
      scales: {
        x: {
          grid: { display: false },
          ticks: { color: colors.axis, font: { size: 10 } },
        },
        y: {
          beginAtZero: true,
          suggestedMax: max === 0 ? 1 : max * 1.2,
          ticks: { precision: 0, color: colors.axis, font: { size: 10 } },
          grid: { color: colors.grid },
        },
      },
    };
    const ariaLabel = `${t('instability.summaryTitle')}: ${bars
      .map((bar) => `${bar.label} ${formatCount(bar.value, i18n.language)}`)
      .join(', ')}`;
    return { bars, data, options, ariaLabel };
  }, [summary, t, i18n.language, isDark]);

  return (
    <SummaryPanel
      slot="instability-summary"
      // Layout keys off this panel's own width (the app shell keeps a fixed
      // rail beside it), not the viewport: breakpoints like md: lie at 800px.
      className="@container"
      title={t('instability.summaryTitle')}
      actions={
        <span
          data-testid="instability-summary-scope"
          className="border border-border px-2 py-0.5 text-[11px] font-medium text-text-secondary"
        >
          {t('instability.summaryGlobalScope')}
        </span>
      }
    >
      <div className="space-y-1 text-xs text-text-muted">
        <p role="note">{t('instability.informationalNotice')}</p>
        <p>{t('instability.summaryNotice')}</p>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        <span
          data-testid="instability-summary-state"
          data-state={stateCode}
          className="text-text-muted"
        >
          {stateLabel}
        </span>
        {showNoResults && <span className="text-text-muted">{t('instability.noResults')}</span>}
      </div>
      {/* The chart sits beside the metrics only from 650px of panel width; below that it stacks.
          Metrics measure their own column: 2 cells wide, 3 from 420px (side-by-side or stacked). */}
      <div data-testid="instability-summary-layout" className="grid gap-4 @min-[650px]:grid-cols-[minmax(0,1fr)_minmax(240px,340px)]">
        <div className="@container min-w-0">
          <dl
            data-testid="instability-summary-counts"
            className="m-0 grid grid-cols-2 gap-x-4 gap-y-3 @min-[420px]:grid-cols-3"
          >
            <Metric field="n_files" label={t('instability.files')} value={formatCount(summary?.n_files, i18n.language)} />
            <Metric field="n_instabilities" label={t('instability.totalPolygons')} value={formatCount(summary?.n_instabilities, i18n.language)} />
            <Metric field="n_sections_crossed" label={t('dashboard.kpi.profiles_label', { defaultValue: 'Perfiles' })} value={formatCount(summary?.n_sections_crossed, i18n.language)} />
            <Metric field="n_benches_evaluated" label={t('instability.evaluableRows')} value={formatCount(summary?.n_benches_evaluated, i18n.language)} />
            <Metric field="n_benches_affected" label={t('instability.affectedRows')} value={formatCount(summary?.n_benches_affected, i18n.language)} />
            <Metric field="n_unsampled" label={t('instability.unsampled')} value={formatCount(summary?.n_unsampled, i18n.language)} />
            <Metric field="plan_area_m2_total" label={t('instability.area')} value={formatArea(summary?.plan_area_m2_total, i18n.language)} />
            <Metric field="mean_bench_score_affected" label={t('instability.meanScoreAffected')} value={formatScore(summary?.mean_bench_score_affected)} />
            <Metric field="mean_bench_score_unaffected" label={t('instability.meanScoreUnaffected')} value={formatScore(summary?.mean_bench_score_unaffected)} />
          </dl>
        </div>
        <div className="min-w-0">
          {chart !== null ? (
            <>
              <div role="img" aria-label={chart.ariaLabel} className="h-[140px]">
                <Bar data={chart.data} options={chart.options} />
              </div>
              <dl className="m-0 mt-2 flex flex-wrap gap-x-4 gap-y-0.5 text-[11px] text-text-muted">
                {chart.bars.map((bar) => (
                  <div key={bar.key} className="flex items-center gap-1.5">
                    <span aria-hidden="true" className="inline-block h-2 w-2" style={{ backgroundColor: bar.color }} />
                    <dt className="m-0">{bar.label}</dt>
                    <dd className="m-0 font-medium tabular-nums text-text-secondary">
                      {formatCount(bar.value, i18n.language)}
                    </dd>
                  </div>
                ))}
              </dl>
            </>
          ) : (
            <p className="flex h-[140px] items-center justify-center border border-dashed border-border text-xs text-text-muted">
              —
            </p>
          )}
        </div>
      </div>
    </SummaryPanel>
  );
}

function Metric({ field, label, value }: { field: string; label: string; value: ReactNode }) {
  return (
    <div data-metric={field} className="min-w-0">
      <dt className="text-[11px] text-text-muted">{label}</dt>
      <dd className="m-0 break-words text-sm font-medium tabular-nums text-text-primary">{value}</dd>
    </div>
  );
}
