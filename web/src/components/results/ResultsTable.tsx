import { useEffect, useMemo, useState } from 'react';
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
import { useResults } from '../../api/hooks';
import { useInstabilityCrossing } from '../../api/instabilities';
import { useSession } from '../../stores/session';
import {
  formatMeters,
  formatDegrees,
  formatDeviation,
  getMatchClass,
} from '../../utils/format';
import type { ComparisonResult, MatchType } from '../../api/types';
import { filterResults, type ResultFilterState } from './resultFilters.utils';
import { joinInstabilityRows, type InstabilityRowAdvisory } from './instabilityRows';
import { ProposalTable } from './ProposalTable';

interface ResultsTableProps {
  filters?: ResultFilterState;
  onFiltersChange?: (filters: ResultFilterState) => void;
  ResultFiltersComponent?: React.ComponentType<{ results: ComparisonResult[]; filters: ResultFilterState; onChange: (filters: ResultFilterState) => void }>;
}

const ID_COLUMNS = new Set(['section', 'sector', 'level', 'bench_num', 'type', 'instability_ids']);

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

/**
 * Visible "Sí"/"No"/"—" with a full accessible label. Absence of an advisory
 * value is rendered as "—", never as "No".
 */
function BooleanAdvisoryCell({
  value,
  yes,
  no,
  yesLabel,
  noLabel,
  unavailableLabel,
}: {
  value: boolean | null;
  yes: string;
  no: string;
  yesLabel: string;
  noLabel: string;
  unavailableLabel: string;
}) {
  if (value === null) {
    return (
      <span className="text-text-muted">
        <span aria-hidden="true">—</span>
        <span className="sr-only">{unavailableLabel}</span>
      </span>
    );
  }
  return (
    <span>
      <span aria-hidden="true">{value ? yes : no}</span>
      <span className="sr-only">{value ? yesLabel : noLabel}</span>
    </span>
  );
}

type OrderMode = 'section' | 'level';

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
  if (mode === 'level') {
    if (lb !== la) return lb - la;
    return compareSections(a.section, b.section);
  }
  const s = compareSections(a.section, b.section);
  return s !== 0 ? s : lb - la;
}

export function ResultsTable({ filters: filtersProp }: ResultsTableProps = {}) {
  const filtersFromSession = useSession((s) => s.filters);
  const demoMode = useSession((s) => s.demoMode);
  const filters = filtersProp ?? filtersFromSession;
  const { data: results, isLoading, error } = useResults();
  const crossing = useInstabilityCrossing();
  const { t } = useTranslation();

  const [sorting, setSorting] = useState<SortingState>([]);
  const [orderMode, setOrderMode] = useState<OrderMode>('section');
  const [onlyAffected, setOnlyAffected] = useState(false);

  const filteredData = useMemo(
    () => filterResults(results ?? [], filters),
    [results, filters],
  );
  const orderedData = useMemo(
    () => [...filteredData].sort((a, b) => compareByOrder(a, b, orderMode)),
    [filteredData, orderMode],
  );

  // Never reuse a cached CURRENT snapshot while it is being refreshed or the
  // query is in error: the advisory columns must be "—" until the payload is
  // both CURRENT and fresh.
  const currentCrossing =
    !demoMode &&
    !crossing.isFetching &&
    !crossing.isError &&
    crossing.data?.storage_state === 'CURRENT'
      ? crossing.data
      : null;
  const canFilterAffected = (currentCrossing?.bench_flags.length ?? 0) > 0;

  const instabilityView = useMemo(
    () => joinInstabilityRows(orderedData, currentCrossing),
    [orderedData, currentCrossing],
  );
  const advisoryByRow = useMemo(() => {
    const byRow = new WeakMap<ComparisonResult, InstabilityRowAdvisory>();
    for (const entry of instabilityView) byRow.set(entry.row, entry.advisory);
    return byRow;
  }, [instabilityView]);

  // The toggle is table-local and is bypassed immediately (not only in the
  // effect) when the snapshot stops being usable, so the table can never show
  // an empty "all affected" view caused by unavailable data.
  const onlyAffectedActive = onlyAffected && canFilterAffected;
  const visibleView = useMemo(
    () =>
      onlyAffectedActive
        ? instabilityView.filter((entry) => entry.advisory.affected === true)
        : instabilityView,
    [instabilityView, onlyAffectedActive],
  );
  const tableData = useMemo(() => visibleView.map((entry) => entry.row), [visibleView]);

  useEffect(() => {
    if (onlyAffected && !canFilterAffected) setOnlyAffected(false);
  }, [onlyAffected, canFilterAffected]);

  const showAdvisoryNotice =
    !demoMode &&
    !crossing.isFetching &&
    (crossing.isError || crossing.data != null) &&
    currentCrossing === null;
  const advisoryStatusText =
    crossing.data?.storage_state === 'STALE'
      ? t('instability.statusStale')
      : t('instability.statusUnavailable');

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
      // Advisory instability columns. They are view-only: scores, filters and
      // exports keep using the official comparison rows untouched.
      {
        id: 'instability_status',
        header: t('instability.affected'),
        size: 90,
        enableSorting: false,
        accessorFn: (row) => advisoryByRow.get(row) ?? null,
        cell: ({ getValue }) => {
          const advisory = getValue<InstabilityRowAdvisory | null>();
          return (
            <BooleanAdvisoryCell
              value={advisory?.affected ?? null}
              yes={t('common.yes')}
              no={t('common.no')}
              yesLabel={t('instability.affected')}
              noLabel={t('instability.notAffected')}
              unavailableLabel={t('instability.notEvaluable')}
            />
          );
        },
      },
      {
        id: 'instability_ids',
        header: 'IDs',
        size: 140,
        enableSorting: false,
        accessorFn: (row) => advisoryByRow.get(row) ?? null,
        cell: ({ getValue }) => {
          const ids = getValue<InstabilityRowAdvisory | null>()?.instability_ids ?? [];
          if (ids.length === 0) {
            return <span className="text-text-muted">—</span>;
          }
          return (
            <span className="inline-block max-w-56 truncate align-bottom" title={ids.join(', ')}>
              {ids.join(', ')}
            </span>
          );
        },
      },
      {
        id: 'instability_overlap',
        header: t('instability.overlap'),
        size: 100,
        enableSorting: false,
        accessorFn: (row) => advisoryByRow.get(row) ?? null,
        cell: ({ getValue }) => {
          const advisory = getValue<InstabilityRowAdvisory | null>();
          return <span>{formatMeters(advisory?.overlap_m ?? null)}</span>;
        },
      },
      {
        id: 'instability_declared',
        header: t('instability.declaredLevelMatch'),
        size: 110,
        enableSorting: false,
        accessorFn: (row) => advisoryByRow.get(row) ?? null,
        cell: ({ getValue }) => {
          const advisory = getValue<InstabilityRowAdvisory | null>();
          return (
            <BooleanAdvisoryCell
              value={advisory?.declared_level_matches ?? null}
              yes={t('common.yes')}
              no={t('common.no')}
              yesLabel={t('instability.declaredLevelMatch')}
              noLabel={`${t('instability.declaredLevelMatch')}: ${t('common.no')}`}
              unavailableLabel={t('instability.notEvaluable')}
            />
          );
        },
      },
    ],
    [t, idColumns, advisoryByRow],
  );

  const table = useReactTable({
    data: tableData,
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
      <div className="flex flex-wrap items-center gap-3 text-xs">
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
        </select>
        <label
          htmlFor="results-only-affected"
          className={`flex items-center gap-1.5 ${canFilterAffected ? 'cursor-pointer text-text-secondary' : 'cursor-not-allowed text-text-muted opacity-60'}`}
          aria-describedby={showAdvisoryNotice ? 'results-instability-notice' : undefined}
        >
          <input
            id="results-only-affected"
            type="checkbox"
            checked={onlyAffectedActive}
            disabled={!canFilterAffected}
            onChange={(event) => {
              const checked = event.target.checked;
              setOnlyAffected(checked);
              if (checked) table.setPageIndex(0);
            }}
            className="h-3.5 w-3.5 accent-[var(--color-mine-blue)]"
          />
          {t('instability.onlyAffected')}
        </label>
      </div>
      {showAdvisoryNotice && (
        <p
          id="results-instability-notice"
          role="status"
          className="rounded-md border border-border bg-surface-sunken px-3 py-2 text-xs text-text-muted"
        >
          {t('instability.informationalNotice')} <span className="font-medium">{advisoryStatusText}</span>
        </p>
      )}
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            {table.getHeaderGroups().map((headerGroup) => (
              <tr key={headerGroup.id} className="border-b border-border">
                {headerGroup.headers.map((header) => (
                  <th
                    key={header.id}
                    className={`select-none whitespace-nowrap px-3 py-2 text-xs font-medium text-text-muted ${header.column.getCanSort() ? 'cursor-pointer hover:text-text-primary' : 'cursor-default'} ${ID_COLUMNS.has(header.column.id) ? 'text-left' : 'text-right'}`}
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
            {visibleView.length === 0 && (
              <tr>
                <td
                  colSpan={table.getVisibleLeafColumns().length}
                  className="px-3 py-6 text-center text-sm text-text-muted"
                >
                  {t('instability.noResults')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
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
          <span>{t('table.n_results', { count: tableData.length })}</span>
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
