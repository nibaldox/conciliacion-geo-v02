import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { Tolerances } from '../../../api/types';
import {
  LOCAL_MESH_PREFIX,
  isLocalMeshId,
  shortFingerprint,
  type LocalTopoState,
} from '../../../localTopo/contract';
import { DEFAULT_TOLERANCES } from '../../../utils/constants';
import { formatLocaleNumber } from '../../../utils/format';

/**
 * Id de la malla demo de la sesión. Es `DEMO_MESH_IDS.topo` de `stores/session`;
 * se repite aquí para no importar el store en el componente (los tests de
 * Dashboard mockean ese módulo). La prueba compara ambos valores.
 */
const DEMO_TOPO_MESH_ID = '__demo_topo__';

export interface DashboardContextChip {
  readonly key: string;
  readonly label: string;
  readonly onRemove: () => void;
}

/** Dónde se procesó la topografía de la sesión (F5.5). */
export type DashboardTopoSourceMode = 'local' | 'server' | 'needs_reload';

export interface DashboardTopoSource {
  readonly mode: DashboardTopoSourceMode;
  /** `sha256.slice(0, 12)`; ausente en modo servidor si no se conoce. */
  readonly shortFingerprint?: string;
}

export interface DashboardContextBarProps {
  readonly designName: string | null;
  readonly topoName: string | null;
  readonly sectionLengthM: number | null;
  readonly tolerances: Tolerances;
  readonly activeChips: readonly DashboardContextChip[];
  readonly onClearAllFilters?: () => void;
  readonly filterTrigger?: ReactNode;
  /** Sin esta prop no se muestra indicador y el render no cambia. */
  readonly topoSource?: DashboardTopoSource;
}

/**
 * Huella de la topografía local que el store tiene cargada y verificada en
 * este navegador. Solo `ready` cuenta (igual que `LeftSidebar`): `loading` y
 * `mismatch` mantienen un `sha256` que aún no está verificado.
 */
export function selectLoadedTopoSha(
  state: Pick<LocalTopoState, 'status' | 'sha256'>,
): string | null {
  return state.status === 'ready' ? state.sha256 : null;
}

/**
 * Deriva el indicador de la topografía de la sesión (F5.5, W5-02).
 *
 * - Modo demostración (`demoMode` o id `DEMO_MESH_IDS.topo`): sin indicador.
 * - Id `local:<sha>`: `local` solo si `loadedSha === sha`; en el resto,
 *   `needs_reload`. `loadedSha` lo calcula `selectLoadedTopoSha`.
 * - Otro id: topo del servidor, sin huella; el store global no manda.
 */
export function topoSourceFromLocalState(
  topoMeshId: string | null | undefined,
  loadedSha: string | null,
  demoMode = false,
): DashboardTopoSource | undefined {
  if (demoMode || !topoMeshId || topoMeshId === DEMO_TOPO_MESH_ID) return undefined;
  if (!isLocalMeshId(topoMeshId)) return { mode: 'server' };

  const sha = topoMeshId.slice(LOCAL_MESH_PREFIX.length);
  const fingerprint = shortFingerprint(sha);
  if (loadedSha === sha) return { mode: 'local', shortFingerprint: fingerprint };
  return { mode: 'needs_reload', shortFingerprint: fingerprint };
}

function TopoSourceBadge({ source }: { readonly source: DashboardTopoSource }) {
  const { t } = useTranslation();
  const isLocal = source.mode === 'local';
  const label =
    source.mode === 'local'
      ? t('localTopo.badge.local')
      : source.mode === 'server'
        ? t('localTopo.badge.server')
        : t('localTopo.badge.needs_reload');
  const tone = isLocal ? 'accent' : source.mode === 'needs_reload' ? 'warn' : undefined;

  return (
    <span
      data-slot="dashboard-topo-source"
      data-mode={source.mode}
      className="inline-flex flex-wrap items-center gap-1.5"
    >
      <span
        className="ui-chip"
        data-tone={tone}
        title={isLocal ? t('localTopo.badge.local_hint') : undefined}
      >
        {label}
      </span>
      {source.shortFingerprint ? (
        <span className="font-mono tabular-nums text-text-muted">
          {t('localTopo.badge.fingerprint', { short: source.shortFingerprint })}
        </span>
      ) : null}
    </span>
  );
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function formatPairedTolerance(
  range: Record<string, number> | undefined,
  unit: string,
  language: string,
): string {
  if (!range) return '—';
  const neg = range.neg;
  const pos = range.pos;
  if (isFiniteNumber(neg) && isFiniteNumber(pos)) {
    if (Math.abs(neg - pos) < 1e-9) {
      return `±${formatLocaleNumber(pos, language, 1)}${unit}`;
    }
    return `−${formatLocaleNumber(neg, language, 1)} / +${formatLocaleNumber(pos, language, 1)}${unit}`;
  }
  const single = isFiniteNumber(pos) ? pos : isFiniteNumber(neg) ? neg : range.max;
  if (isFiniteNumber(single)) {
    return `±${formatLocaleNumber(single, language, 1)}${unit}`;
  }
  return '—';
}

function formatMinTolerance(
  range: Record<string, number> | undefined,
  unit: string,
  language: string,
): string {
  const min = range?.min;
  if (!isFiniteNumber(min)) return '—';
  return `≥ ${formatLocaleNumber(min, language, 1)}${unit}`;
}

export function DashboardContextBar({
  designName,
  topoName,
  sectionLengthM,
  tolerances,
  activeChips,
  onClearAllFilters,
  filterTrigger,
  topoSource,
}: DashboardContextBarProps) {
  const { t, i18n } = useTranslation();
  const language = i18n.resolvedLanguage ?? i18n.language;

  const heightText = formatPairedTolerance(tolerances.bench_height, ' m', language);
  const angleText = formatPairedTolerance(tolerances.face_angle, '°', language);
  const bermText = formatMinTolerance(tolerances.berm_width, ' m', language);
  const crestToeText = formatPairedTolerance(
    tolerances.crest_toe_deviation ?? DEFAULT_TOLERANCES.crest_toe_deviation,
    ' m',
    language,
  );
  const sectionLengthText =
    sectionLengthM != null && Number.isFinite(sectionLengthM)
      ? `${formatLocaleNumber(sectionLengthM, language, Number.isInteger(sectionLengthM) ? 0 : 1)} m`
      : null;

  return (
    <section
      data-slot="dashboard-context-bar"
      className="space-y-2 border-b border-border pb-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-text-secondary">
          <span className="inline-flex items-center gap-1.5">
            <span className="text-text-muted">{t('dashboard.context.design')}:</span>
            <strong className="font-medium text-text-primary">{designName || '—'}</strong>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="text-text-muted">{t('dashboard.context.topo')}:</span>
            <strong className="font-medium text-text-primary">{topoName || '—'}</strong>
          </span>
          {topoSource ? <TopoSourceBadge source={topoSource} /> : null}
          {sectionLengthText ? (
            <span className="inline-flex items-center gap-1.5">
              <span className="text-text-muted">{t('dashboard.context.section_length')}:</span>
              <strong className="font-medium tabular-nums text-text-primary">{sectionLengthText}</strong>
            </span>
          ) : null}
        </div>
        {filterTrigger ? (
          <div className="flex shrink-0 items-center gap-2">{filterTrigger}</div>
        ) : null}
      </div>

      <div
        data-slot="dashboard-criteria-line"
        className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border pt-2 text-text-secondary"
      >
        <span className="font-medium text-text-muted">{t('dashboard.context.criteria_label')}:</span>
        <span className="tabular-nums">
          {t('dashboard.context.height_tol')}{' '}
          <strong className="font-medium text-text-primary">{heightText}</strong>
        </span>
        <span aria-hidden="true" className="text-text-muted">·</span>
        <span className="tabular-nums">
          {t('dashboard.context.angle_tol')}{' '}
          <strong className="font-medium text-text-primary">{angleText}</strong>
        </span>
        <span aria-hidden="true" className="text-text-muted">·</span>
        <span className="tabular-nums">
          {t('dashboard.context.berm_min')}{' '}
          <strong className="font-medium text-text-primary">{bermText}</strong>
        </span>
        <span aria-hidden="true" className="text-text-muted">·</span>
        <span className="tabular-nums">
          {t('dashboard.context.crest_toe_tol')}{' '}
          <strong className="font-medium text-text-primary">{crestToeText}</strong>
        </span>
        <span aria-hidden="true" className="text-text-muted">·</span>
        <span className="text-text-muted">{t('dashboard.context.formula_short')}</span>
      </div>

      {activeChips.length > 0 ? (
        <div
          data-slot="dashboard-active-filters"
          className="flex flex-wrap items-center gap-1.5 border-t border-border pt-2"
        >
          <span className="mr-1 text-text-muted">{t('dashboard.context.active_filters')}:</span>
          {activeChips.map((chip) => (
            <span key={chip.key} className="ui-chip" data-tone="accent">
              <span>{chip.label}</span>
              <button
                type="button"
                onClick={chip.onRemove}
                aria-label={`${t('dashboard.context.clear_filter')}: ${chip.label}`}
                className="ml-0.5 inline-flex h-4 w-4 items-center justify-center rounded-full text-current hover:bg-surface-muted/40"
              >
                ×
              </button>
            </span>
          ))}
          {onClearAllFilters ? (
            <button
              type="button"
              onClick={onClearAllFilters}
              className="ml-1 text-xs font-medium text-text-muted underline-offset-2 hover:text-text-primary hover:underline"
            >
              {t('dashboard.context.clear_filter')}
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
