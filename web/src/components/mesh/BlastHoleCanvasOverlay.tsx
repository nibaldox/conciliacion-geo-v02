import { useTranslation } from 'react-i18next';
import type { BlastHoleColorLegend } from './blastHoleColors';
import { buildColorbarTicks, colorbarTickPosition } from './blastHoleView';

export const BLAST_OVERLAY_CATEGORY_LIMIT = 12;

export interface BlastHoleCanvasOverlayProps {
  legend: BlastHoleColorLegend | null;
  showTrajectories: boolean;
  colorbarRightPx?: number;
}

const cardClass = 'rounded border border-border bg-surface-raised/80 px-2 py-1.5 text-xs text-text-primary shadow';

export function BlastHoleCanvasOverlay({ legend, showTrajectories, colorbarRightPx = 12 }: BlastHoleCanvasOverlayProps) {
  const { t } = useTranslation();
  return (
    <div data-testid="blast-canvas-overlay" className="pointer-events-none absolute inset-0 z-10">
      <ul data-testid="blast-trace-legend" className={`absolute left-2 top-14 flex flex-col gap-1 ${cardClass}`}>
        {showTrajectories && (
          <li className="flex items-center gap-2">
            <span aria-hidden="true" className="inline-block h-0 w-5 border-t-2" style={{ borderColor: 'rgba(150,150,150,0.8)' }} />
            <span>{t('blast.overlay.trajectories', { defaultValue: 'Trayectorias' })}</span>
          </li>
        )}
        <li className="flex items-center gap-2">
          <span aria-hidden="true" className="ml-1.5 mr-2.5 inline-block h-2 w-2 rounded-full" style={{ backgroundColor: 'var(--color-accent)' }} />
          <span>{t('blast.overlay.collars', { defaultValue: 'Collares' })}</span>
        </li>
      </ul>
      {legend?.kind === 'variable' && <Colorbar legend={legend} rightPx={colorbarRightPx} />}
      {legend?.kind === 'category' && <CategoryLegend legend={legend} rightPx={colorbarRightPx} />}
    </div>
  );
}

function Colorbar({ legend, rightPx }: { legend: Extract<BlastHoleColorLegend, { kind: 'variable' }>; rightPx: number }) {
  const { t } = useTranslation();
  const { min, max } = legend;
  const title = legend.unit ?? legend.sourceKey ?? '';
  const numeric = min !== null && max !== null;
  const ticks = numeric ? (min === max ? [min] : buildColorbarTicks(min, max)) : [];
  const gradient = `linear-gradient(to top, ${legend.stops.map((stop) => `${stop.color} ${stop.position * 100}%`).join(', ')})`;
  return (
    <div
      data-testid="blast-colorbar"
      role="img"
      aria-label={`${t('blast.overlay.colorbar', { defaultValue: 'Escala de color' })} ${title}`.trim()}
      className={`absolute top-1/2 flex h-[min(55%,320px)] -translate-y-1/2 flex-col gap-1 ${cardClass}`}
      style={{ right: rightPx }}
    >
      <span data-testid="blast-colorbar-title" className="font-medium">{title}</span>
      {numeric ? (
        <div className="flex min-h-0 flex-1 gap-1.5">
          <div data-testid="blast-colorbar-gradient" className="w-3.5 rounded-sm border border-border" style={{ background: min === max ? legend.stops[Math.floor(legend.stops.length / 2)]?.color : gradient }} />
          <div className="relative min-w-8">
            {ticks.map((value) => (
              <span
                key={value}
                data-testid="blast-colorbar-tick"
                className="absolute left-0 -translate-y-1/2 leading-none"
                style={{ bottom: `${min === max ? 50 : colorbarTickPosition(value, min, max) * 100}%` }}
              >
                {value}
              </span>
            ))}
          </div>
        </div>
      ) : (
        <span className="text-text-muted">{t('blast.overlay.colorbarNoData', { defaultValue: 'Sin valores numéricos' })}</span>
      )}
    </div>
  );
}

function CategoryLegend({ legend, rightPx }: { legend: Extract<BlastHoleColorLegend, { kind: 'category' }>; rightPx: number }) {
  const { t } = useTranslation();
  const entries = [...legend.entries.slice(0, BLAST_OVERLAY_CATEGORY_LIMIT), ...(legend.missing ? [legend.missing] : [])];
  return (
    <div data-testid="blast-category-legend" className={`absolute top-1/2 max-h-[55%] max-w-[200px] -translate-y-1/2 overflow-y-auto ${cardClass}`} style={{ right: rightPx }}>
      <p className="mb-1 font-medium">{t('blast.overlay.categories', { defaultValue: 'Leyenda por categoría' })}</p>
      <ul className="flex flex-col gap-1">
        {entries.map((entry) => (
          <li key={entry.label} className="flex min-w-0 items-center gap-2">
            <span aria-hidden="true" className="h-2.5 w-2.5 shrink-0 rounded-full border border-black/20" style={{ backgroundColor: entry.color }} />
            <span className="truncate">{entry.label}</span>
          </li>
        ))}
      </ul>
      {legend.entries.length > BLAST_OVERLAY_CATEGORY_LIMIT && (
        <p className="mt-1 text-text-muted">{t('blast.colors.legendLimit', { shown: BLAST_OVERLAY_CATEGORY_LIMIT, total: legend.entries.length, defaultValue: 'Se muestran {{shown}} de {{total}} categorías' })}</p>
      )}
    </div>
  );
}
