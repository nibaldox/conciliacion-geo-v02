import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  useReactTable,
  getCoreRowModel,
  getSortedRowModel,
  getPaginationRowModel,
  flexRender,
  type ColumnDef,
  type SortingState,
} from '@tanstack/react-table';
import { useTranslation } from 'react-i18next';
import { useResults, useSections } from '../../api/hooks';
import { useBenchFocus } from '../../stores/benchFocus';
import { useSession } from '../../stores/session';
import {
  formatMeters,
  formatDegrees,
  formatDeviation,
  formatLocaleNumber,
  getMatchClass,
} from '../../utils/format';
import type { ComparisonResult, MatchType } from '../../api/types';
import {
  classifyBenchScore,
  resolveBenchScore,
  STATUS_BG_VAR,
  STATUS_BORDER_VAR,
  STATUS_FG_VAR,
} from './ProfileView/domain/status';
import { filterResults, type ResultFilterState } from './resultFilters.utils';
import { ProposalTable } from './ProposalTable';

interface ResultsTableProps {
  filters?: ResultFilterState;
  onFiltersChange?: (filters: ResultFilterState) => void;
  ResultFiltersComponent?: React.ComponentType<{ results: ComparisonResult[]; filters: ResultFilterState; onChange: (filters: ResultFilterState) => void }>;
}

const ID_COLUMNS = new Set(['section', 'sector', 'level', 'bench_num', 'type', 'status', 'action']);
// Tolerancia en px para decidir el final del desplazamiento (zoom fraccional).
const SCROLL_CUE_TOLERANCE_PX = 2;

function statusTextColor(status: string): string | undefined {
  const s = (status ?? '').toUpperCase();
  if (s === 'CUMPLE') return 'var(--status-ok-text)';
  if (s.includes('FUERA')) return 'var(--status-warn-text)';
  if (s.includes('NO CUMPLE')) return 'var(--status-nok-text)';
  return undefined;
}

function StatusValue({ status, children }: { status: string; children: React.ReactNode }) {
  const color = statusTextColor(status);
  return (
    <span className="font-medium" style={color ? { color } : undefined}>
      {children}
    </span>
  );
}

function MatchBadge({ type, t }: { type: MatchType; t: (k: string) => string }) {
  const cls = getMatchClass(type);
  const key = `table.status_${type.toLowerCase()}`;
  return (
    <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${cls}`}>
      {t(key)}
    </span>
  );
}

type OrderMode = 'section' | 'level' | 'severity';

function levelNum(level: string): number {
  if (!level || level.trim() === '') return Number.NEGATIVE_INFINITY;
  const n = Number(level);
  return Number.isFinite(n) ? n : Number.NEGATIVE_INFINITY;
}

function compareSections(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareByOrder(a: ComparisonResult, b: ComparisonResult, mode: OrderMode): number {
  const la = levelNum(a.level);
  const lb = levelNum(b.level);
  if (mode === 'severity') {
    const aMatch = a.type === 'MATCH';
    const bMatch = b.type === 'MATCH';
    if (aMatch !== bMatch) return aMatch ? -1 : 1;
    if (aMatch && bMatch) {
      const scoreA = resolveBenchScore(a);
      const scoreB = resolveBenchScore(b);
      if (scoreA !== null && scoreB !== null) {
        if (scoreA !== scoreB) return scoreA - scoreB;
      } else if (scoreA !== null) {
        return -1;
      } else if (scoreB !== null) {
        return 1;
      }
    }
    const s = compareSections(a.section, b.section);
    if (s !== 0) return s;
    if (lb !== la) return lb - la;
    return a.bench_num - b.bench_num;
  }
  if (mode === 'level') {
    if (lb !== la) return lb - la;
    return compareSections(a.section, b.section);
  }
  const s = compareSections(a.section, b.section);
  return s !== 0 ? s : lb - la;
}

export function ResultsTable({ filters: filtersProp }: ResultsTableProps = {}) {
  const filtersFromSession = useSession((s) => s.filters);
  const setSelectedSection = useSession((s) => s.setSelectedSection);
  const setProfilesMode = useSession((s) => s.setProfilesMode);
  const setActiveWorkspaceView = useSession((s) => s.setActiveWorkspaceView);
  const filters = filtersProp ?? filtersFromSession;
  const { data: results, isLoading, error } = useResults();
  const { data: sections } = useSections();
  const { t, i18n } = useTranslation();
  const isEnglish = i18n.resolvedLanguage?.toLowerCase().startsWith('en') ?? false;

  const [sorting, setSorting] = useState<SortingState>([]);
  const [orderMode, setOrderMode] = useState<OrderMode>('section');

  const sectionIdByName = useMemo(() => {
    const map = new Map<string, string | null>();
    if (sections) {
      for (const sec of sections) {
        if (map.has(sec.name)) {
          map.set(sec.name, null);
        } else {
          map.set(sec.name, sec.id);
        }
      }
    }
    return map;
  }, [sections]);

  const filteredData = useMemo(
    () => filterResults(results ?? [], filters),
    [results, filters],
  );
  const orderedData = useMemo(
    () => [...filteredData].sort((a, b) => compareByOrder(a, b, orderMode)),
    [filteredData, orderMode],
  );

  const idColumns = useMemo<ColumnDef<ComparisonResult, unknown>[]>(() => {
    const sectionCol: ColumnDef<ComparisonResult, unknown> = {
      accessorKey: 'section',
      header: t('table.col_section'),
      size: 100,
    };
    const sectorCol: ColumnDef<ComparisonResult, unknown> = {
      accessorKey: 'sector',
      header: t('table.col_sector', { defaultValue: 'Sector' }),
      size: 90,
      cell: ({ getValue }) => {
        const sector = getValue<string>();
        return sector === '' ? '—' : sector;
      },
    };
    const levelCol: ColumnDef<ComparisonResult, unknown> = {
      accessorKey: 'level',
      header: t('table.col_level', { defaultValue: 'Nivel' }),
      size: 70,
      cell: ({ getValue }) => {
        const level = getValue<string>();
        return level === '' ? '—' : level;
      },
    };
    const benchCol: ColumnDef<ComparisonResult, unknown> = {
      accessorKey: 'bench_num',
      header: t('table.col_bench'),
      size: 70,
      cell: ({ getValue }) => `B${getValue<number>()}`,
    };
    return orderMode === 'level'
      ? [sectorCol, levelCol, sectionCol, benchCol]
      : [sectionCol, sectorCol, levelCol, benchCol];
  }, [t, orderMode]);

  const columns = useMemo<ColumnDef<ComparisonResult, unknown>[]>(
    () => [
      ...idColumns,
      {
        accessorKey: 'type',
        header: t('table.col_type'),
        size: 90,
        cell: ({ getValue }) => <MatchBadge type={getValue() as MatchType} t={t} />,
      },
      {
        id: 'status',
        accessorFn: (row) => (row.type === 'MATCH' ? classifyBenchScore(resolveBenchScore(row)) : undefined),
        sortUndefined: 'last',
        header: t('table.col_status', { defaultValue: 'Estado' }),
        size: 110,
        cell: ({ row }) => {
          if (row.original.type !== 'MATCH') {
            return <span className="text-text-muted">—</span>;
          }
          const status = classifyBenchScore(resolveBenchScore(row.original));
          const label =
            status === 'CUMPLE'
              ? t('status.cumple', { defaultValue: 'CUMPLE' })
              : status === 'NO_CUMPLE'
                ? t('status.no_cumple', { defaultValue: 'NO CUMPLE' })
                : t('dashboard.rail.status_unknown', { defaultValue: 'Sin dato' });
          return (
            <span
              className="inline-block rounded-full border px-2 py-0.5 text-xs font-medium"
              style={{
                backgroundColor: STATUS_BG_VAR[status],
                color: STATUS_FG_VAR[status],
                borderColor: STATUS_BORDER_VAR[status],
              }}
            >
              {label}
            </span>
          );
        },
      },
      {
        id: 'score',
        accessorFn: (row) => resolveBenchScore(row) ?? undefined,
        sortUndefined: 'last',
        header: t('table.col_score', { defaultValue: 'Score' }),
        size: 85,
        cell: ({ getValue }) => {
          const score = getValue<number | undefined>();
          if (score == null) {
            return <span className="text-text-muted">—</span>;
          }
          const status = classifyBenchScore(score);
          return (
            <span className="font-medium tabular-nums" style={{ color: STATUS_FG_VAR[status] }}>
              {formatLocaleNumber(score, i18n.language, 0)}/100
            </span>
          );
        },
      },
      {
        id: 'action',
        enableSorting: false,
        header: t('table.col_action', { defaultValue: 'Acción' }),
        size: 90,
        cell: ({ row }) => {
          const sectionId = sectionIdByName.get(row.original.section) ?? null;
          if (!sectionId) {
            return <span className="text-text-muted">—</span>;
          }
          return (
            <button
              type="button"
              onClick={() => {
                setSelectedSection(sectionId);
                setProfilesMode('detail');
                setActiveWorkspaceView('profiles');
                useBenchFocus.getState().requestBench(sectionId, row.original.bench_num);
              }}
              aria-label={t('dashboard.priority.open_profile_aria', {
                section: row.original.section,
                defaultValue: `${t('table.open_profile', { defaultValue: 'Abrir perfil' })} ${row.original.section}`,
              })}
              title={t('table.open_profile', { defaultValue: 'Abrir perfil' })}
              className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-xs font-medium text-accent transition-colors hover:bg-surface-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            >
              → {isEnglish ? 'Profile' : 'Perfil'}
            </button>
          );
        },
      },
      {
        accessorKey: 'delta_crest',
        header: t('table.col_delta_crest', { defaultValue: 'Δ Cresta' }),
        size: 90,
        cell: ({ getValue }) => (
          <span>{formatDeviation(getValue<number | null>())}</span>
        ),
      },
      {
        accessorKey: 'delta_toe',
        header: t('table.col_delta_toe', { defaultValue: 'Δ Pata' }),
        size: 90,
        cell: ({ getValue }) => (
          <span>{formatDeviation(getValue<number | null>())}</span>
        ),
      },
      // Height group
      {
        accessorKey: 'height_design',
        header: t('table.col_height_design'),
        size: 90,
        cell: ({ getValue }) => (
          <span>{formatMeters(getValue<number | null>())}</span>
        ),
      },
      {
        accessorKey: 'height_real',
        header: t('table.col_height_real'),
        size: 90,
        cell: ({ row, getValue }) => (
          <StatusValue status={row.original.height_status}>
            {formatMeters(getValue<number | null>())}
          </StatusValue>
        ),
      },
      {
        accessorKey: 'height_dev',
        header: t('table.col_height_dev'),
        size: 90,
        cell: ({ getValue }) => (
          <span>{formatDeviation(getValue<number | null>())}</span>
        ),
      },
      // Angle group
      {
        accessorKey: 'angle_design',
        header: t('table.col_angle_design'),
        size: 90,
        cell: ({ getValue }) => (
          <span>{formatDegrees(getValue<number | null>())}</span>
        ),
      },
      {
        accessorKey: 'angle_real',
        header: t('table.col_angle_real'),
        size: 90,
        cell: ({ row, getValue }) => (
          <StatusValue status={row.original.angle_status}>
            {formatDegrees(getValue<number | null>())}
          </StatusValue>
        ),
      },
      {
        accessorKey: 'angle_dev',
        header: t('table.col_angle_dev'),
        size: 90,
        cell: ({ getValue }) => (
          <span>{formatDeviation(getValue<number | null>())}</span>
        ),
      },
      // Berm group
      {
        accessorKey: 'berm_design',
        header: t('table.col_berm_design'),
        size: 90,
        cell: ({ getValue }) => (
          <span>{formatMeters(getValue<number | null>())}</span>
        ),
      },
      {
        accessorKey: 'berm_real',
        header: t('table.col_berm_real'),
        size: 90,
        cell: ({ row, getValue }) => (
          <StatusValue status={row.original.berm_status}>
            {formatMeters(getValue<number | null>())}
          </StatusValue>
        ),
      },
      {
        accessorKey: 'berm_min',
        header: t('table.col_berm_min'),
        size: 90,
        cell: ({ getValue }) => (
          <span>{formatMeters(getValue<number | null>())}</span>
        ),
      },
      {
        accessorKey: 'spill_width',
        header: t('table.col_spill', { defaultValue: 'B. Derrame (m)' }),
        size: 90,
        cell: ({ getValue }) => (
          <span>{formatMeters(getValue<number | null>())}</span>
        ),
      },
      {
        accessorKey: 'effective_berm',
        header: t('table.col_berm_effective', { defaultValue: 'B. Efectiva (m)' }),
        size: 90,
        cell: ({ getValue }) => (
          <span>{formatMeters(getValue<number | null>())}</span>
        ),
      },
    ],
    [t, i18n.language, isEnglish, idColumns, sectionIdByName, setSelectedSection, setProfilesMode, setActiveWorkspaceView],
  );

  const table = useReactTable({
    data: orderedData,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
    initialState: {
      pagination: { pageSize: 25 },
    },
  });

  const scrollRef = useRef<HTMLDivElement>(null);
  const [showScrollCue, setShowScrollCue] = useState(false);
  const showTable = !isLoading && !error && filteredData.length > 0;

  // Pista decorativa: visible mientras quede contenido por desplazar a la derecha.
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) {
      setShowScrollCue(false);
      return;
    }
    const update = () => {
      setShowScrollCue(scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - SCROLL_CUE_TOLERANCE_PX);
    };
    update();
    scroller.addEventListener('scroll', update, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(scroller);
    const tableEl = scroller.querySelector('table');
    if (tableEl) observer?.observe(tableEl);
    return () => {
      scroller.removeEventListener('scroll', update);
      observer?.disconnect();
    };
  }, [filteredData, showTable, i18n.language]);

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-64 gap-3" style={{ color: 'var(--color-text-muted)' }}>
        <svg className="animate-spin h-5 w-5" style={{ color: 'var(--color-mine-blue)' }} viewBox="0 0 24 24" fill="none">
          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
        </svg>
        {t('table.loading')}
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex items-center justify-center h-64 text-sm" style={{ color: 'var(--status-nok-text)' }}>
        {t('table.loading_error')}
      </div>
    );
  }

  if (filteredData.length === 0) {
    return (
      <div className="flex items-center justify-center h-64 text-sm" style={{ color: 'var(--color-text-muted)' }}>
        {t('table.empty')}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <details data-slot="proposal-expander" className="text-xs">
        <summary className="cursor-pointer select-none text-text-secondary hover:text-text-primary">
          🧪 {t('proposal.title')}
        </summary>
        <div className="pt-3">
          <ProposalTable rows={orderedData} showSection />
        </div>
      </details>
      <div className="flex items-center gap-2 text-xs">
        <label htmlFor="results-order" className="text-text-muted">
          {t('table.order_label', { defaultValue: 'Orden' })}
        </label>
        <select
          id="results-order"
          value={orderMode}
          onChange={(e) => setOrderMode(e.target.value as OrderMode)}
          className="h-8 rounded-md border border-border bg-surface-sunken px-2 text-xs text-text-primary"
        >
          <option value="section">{t('table.order_by_section', { defaultValue: 'Por Sección' })}</option>
          <option value="level">{t('table.order_by_level', { defaultValue: 'Por Nivel' })}</option>
          <option value="severity">{t('table.order_by_severity', { defaultValue: 'Por gravedad' })}</option>
        </select>
      </div>
      <div className="relative">
        <div ref={scrollRef} className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              {table.getHeaderGroups().map((headerGroup) => (
                <tr key={headerGroup.id} className="border-b border-border">
                  {headerGroup.headers.map((header) => (
                    <th
                      key={header.id}
                      className={`select-none whitespace-nowrap px-3 py-2 text-xs font-medium text-text-muted ${header.column.getCanSort() ? 'cursor-pointer hover:text-text-primary' : ''} ${ID_COLUMNS.has(header.column.id) ? 'text-left' : 'text-right'}`}
                      style={{ width: header.getSize() }}
                      onClick={header.column.getCanSort() ? header.column.getToggleSortingHandler() : undefined}
                    >
                      <div className={`flex items-center gap-1 ${ID_COLUMNS.has(header.column.id) ? '' : 'justify-end'}`}>
                        {flexRender(header.column.columnDef.header, header.getContext())}
                        {{
                          asc: ' ↑',
                          desc: ' ↓',
                        }[header.column.getIsSorted() as string] ?? ''}
                      </div>
                    </th>
                  ))}
                </tr>
              ))}
            </thead>
            <tbody>
              {table.getRowModel().rows.map((row) => (
                <tr key={row.id} className="border-b border-border last:border-b-0 hover:bg-surface-muted">
                  {row.getVisibleCells().map((cell) => (
                    <td
                      key={cell.id}
                      className={`whitespace-nowrap px-3 py-1.5 text-text-primary ${ID_COLUMNS.has(cell.column.id) ? 'text-left' : 'text-right tabular-nums'}`}
                    >
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {showScrollCue && (
          <div
            data-slot="table-scroll-cue"
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-0 w-8 bg-linear-to-l from-surface-muted to-transparent"
          />
        )}
      </div>

      {/* Pagination controls */}
      <div className="flex items-center justify-between px-1 text-xs text-text-muted">
        <div className="flex items-center gap-2">
          <span>
            {t('table.page_info', {
              page: table.getState().pagination.pageIndex + 1,
              total: table.getPageCount(),
            })}
          </span>
          <span aria-hidden="true">·</span>
          <span>{t('table.n_results', { count: filteredData.length })}</span>
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={() => table.setPageIndex(0)}
            disabled={!table.getCanPreviousPage()}
            className="rounded-md border border-border px-2 py-0.5 text-xs text-text-secondary transition-colors hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
          >
            «
          </button>
          <button
            onClick={() => table.previousPage()}
            disabled={!table.getCanPreviousPage()}
            className="rounded-md border border-border px-2 py-0.5 text-xs text-text-secondary transition-colors hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
          >
            ‹
          </button>
          <button
            onClick={() => table.nextPage()}
            disabled={!table.getCanNextPage()}
            className="rounded-md border border-border px-2 py-0.5 text-xs text-text-secondary transition-colors hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
          >
            ›
          </button>
          <button
            onClick={() => table.setPageIndex(table.getPageCount() - 1)}
            disabled={!table.getCanNextPage()}
            className="rounded-md border border-border px-2 py-0.5 text-xs text-text-secondary transition-colors hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
          >
            »
          </button>
        </div>
      </div>
    </div>
  );
}
