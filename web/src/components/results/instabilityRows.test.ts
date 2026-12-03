import { describe, expect, it } from 'vitest';
import type {
  ComparisonResult,
  InstabilityBenchFlag,
  InstabilityEvaluationState,
  InstabilityRowBinding,
  InstabilityRowIdentity,
  InstabilityStorageCurrent,
  InstabilityStorageUnavailable,
  InstabilitySummaryAvailable,
} from '../../api/types';
import { joinInstabilityRows } from './instabilityRows';

// Canonical row_key literals emitted by api/instability_adapter.comparison_row_key
// (compact JSON, ensure_ascii=False, nulls preserved). They are fixture data,
// not reconstructed by the production join.
const KEY_S01_MATCH = '["S01","MATCH",1,10,"2960"]';
const KEY_S02_EXTRA_999_1 = '["S02","EXTRA",999,1,"2960"]';
const KEY_S02_EXTRA_999_2 = '["S02","EXTRA",999,2,"2959"]';
const KEY_UNICODE = '["Sección Ñandú","MATCH",3,5,"2900"]';
const KEY_NUMERIC_LEVEL = '["S01","MATCH",1,10,2960]';
const KEY_NUMERIC_LEVEL_FLOAT = '["S01","MATCH",1,10,2960.0]';
const KEY_STRING_NULL_LEVEL = '["S01","MATCH",1,10,null]';
const KEY_MISSING_TOPO = '["S01","MATCH",1,null,"2960"]';
const KEY_S02_MATCH_2 = '["S02","MATCH",2,11,"2950"]';
const KEY_S03_MATCH_3 = '["S03","MATCH",3,12,"2940"]';

const SUMMARY: InstabilitySummaryAvailable = {
  status: 'AVAILABLE',
  n_files: 1,
  n_instabilities: 1,
  plan_area_m2_total: 10,
  n_sections_crossed: 1,
  n_benches_affected: 1,
  n_benches_evaluated: 1,
  n_unsampled: 0,
  mean_bench_score_affected: null,
  mean_bench_score_unaffected: null,
};

function makeRow(overrides: Partial<ComparisonResult>): ComparisonResult {
  return {
    sector: 'Norte',
    section: 'S01',
    bench_num: 1,
    bench_num_topo: 10,
    type: 'MATCH',
    level: '2960',
    height_design: null,
    height_real: null,
    height_dev: null,
    height_status: '',
    angle_design: null,
    angle_real: null,
    angle_dev: null,
    angle_status: '',
    berm_design: null,
    berm_real: null,
    berm_min: null,
    berm_status: '',
    delta_crest: null,
    delta_toe: null,
    ...overrides,
  };
}

function identity(
  section: string | null,
  type: string | null,
  benchNum: number | null,
  benchNumTopo: number | null,
  level: string | number | null,
): InstabilityRowIdentity {
  return { section, type, bench_num: benchNum, bench_num_topo: benchNumTopo, level };
}

function binding(
  rowKey: string,
  rowIdentity: InstabilityRowIdentity,
  evaluationState: InstabilityEvaluationState = 'EVALUATED',
): InstabilityRowBinding {
  // row_index is deliberately the same value everywhere: the frontend must
  // match by identity, never by the filtered/display index.
  return { row_index: 0, row_key: rowKey, identity: rowIdentity, evaluation_state: evaluationState };
}

function flag(
  rowKey: string,
  rowIdentity: InstabilityRowIdentity,
  overrides: Partial<InstabilityBenchFlag> = {},
): InstabilityBenchFlag {
  return {
    row_index: 0,
    row_key: rowKey,
    section: rowIdentity.section ?? '',
    bench_num: rowIdentity.bench_num ?? 0,
    row_type: rowIdentity.type ?? '',
    level: String(rowIdentity.level ?? ''),
    affected: true,
    instability_ids: ['F1#0'],
    overlap_m: 1.25,
    declared_level_matches: true,
    ...overrides,
  };
}

function current(
  rowBindings: InstabilityRowBinding[],
  benchFlags: InstabilityBenchFlag[],
): InstabilityStorageCurrent {
  return {
    storage_state: 'CURRENT',
    reasons: [],
    files_revision: 'files-rev',
    analysis_revision: 'analysis-rev',
    fingerprint: 'fingerprint',
    summary: SUMMARY,
    bench_flags: benchFlags,
    crossings: [],
    row_bindings: rowBindings,
    unsampled_instability_ids: [],
    warnings: [],
    versions: { importer: '1', crossing: '1', storage: '1' },
  };
}

function unavailable(state: 'STALE' | 'NOT_AVAILABLE'): InstabilityStorageUnavailable {
  return {
    storage_state: state,
    reasons: ['INPUTS_CHANGED'],
    files_revision: 'files-rev',
    analysis_revision: null,
    fingerprint: null,
    summary: null,
    bench_flags: null,
    crossings: null,
    row_bindings: null,
    unsampled_instability_ids: [],
    warnings: [],
    versions: { importer: '1', crossing: '1', storage: '1' },
  };
}

describe('joinInstabilityRows', () => {
  it('une por identidad estricta y conserva affected=false y overlap_m=0 sin mutar la fila', () => {
    const rows = [
      makeRow({ section: 'S01', type: 'MATCH', bench_num: 1, bench_num_topo: 10, level: '2960' }),
      makeRow({
        section: 'S02', sector: 'Sur', type: 'EXTRA', bench_num: 999, bench_num_topo: 1, level: '2960',
      }),
    ];
    const before = structuredClone(rows);
    const response = current(
      [
        binding(KEY_S01_MATCH, identity('S01', 'MATCH', 1, 10, '2960')),
        binding(KEY_S02_EXTRA_999_1, identity('S02', 'EXTRA', 999, 1, '2960')),
      ],
      [
        flag(KEY_S01_MATCH, identity('S01', 'MATCH', 1, 10, '2960'), {
          affected: false,
          instability_ids: [],
          overlap_m: 0,
          declared_level_matches: false,
        }),
        flag(KEY_S02_EXTRA_999_1, identity('S02', 'EXTRA', 999, 1, '2960'), {
          affected: true,
          instability_ids: ['F2#3', 'F2#7'],
          overlap_m: 2.5,
          declared_level_matches: true,
        }),
      ],
    );

    const view = joinInstabilityRows(rows, response);

    expect(view).toHaveLength(2);
    expect(view[0].row).toBe(rows[0]);
    expect(view[0].advisory).toEqual({
      affected: false,
      instability_ids: [],
      overlap_m: 0,
      declared_level_matches: false,
      evaluation_state: 'EVALUATED',
    });
    expect(view[1].advisory).toEqual({
      affected: true,
      instability_ids: ['F2#3', 'F2#7'],
      overlap_m: 2.5,
      declared_level_matches: true,
      evaluation_state: 'EVALUATED',
    });
    expect(rows).toEqual(before);
  });

  it('no convierte la ausencia de flag en No: binding EVALUATED sin flag queda —', () => {
    const rows = [makeRow({})];
    const response = current([binding(KEY_S01_MATCH, identity('S01', 'MATCH', 1, 10, '2960'))], []);

    const [view] = joinInstabilityRows(rows, response);

    expect(view.advisory.affected).toBeNull();
    expect(view.advisory.instability_ids).toEqual([]);
    expect(view.advisory.overlap_m).toBeNull();
    expect(view.advisory.declared_level_matches).toBeNull();
    expect(view.advisory.evaluation_state).toBe('UNEVALUABLE');
  });

  it('respeta UNEVALUABLE y AMBIGUOUS del servidor y el caso plano sin flag', () => {
    const rows = [
      makeRow({ section: 'S01', bench_num_topo: 10 }),
      makeRow({ section: 'S02', bench_num: 2, bench_num_topo: 11, level: '2950' }),
      makeRow({ section: 'S03', bench_num: 3, bench_num_topo: 12, level: '2940' }),
    ];
    const response = current(
      [
        binding(KEY_S01_MATCH, identity('S01', 'MATCH', 1, 10, '2960'), 'UNEVALUABLE'),
        binding(KEY_S02_MATCH_2, identity('S02', 'MATCH', 2, 11, '2950'), 'AMBIGUOUS'),
        binding(KEY_S03_MATCH_3, identity('S03', 'MATCH', 3, 12, '2940')),
      ],
      [],
    );

    const view = joinInstabilityRows(rows, response);

    expect(view.map((entry) => entry.advisory.affected)).toEqual([null, null, null]);
    expect(view.map((entry) => entry.advisory.evaluation_state)).toEqual([
      'UNEVALUABLE',
      'AMBIGUOUS',
      'UNEVALUABLE',
    ]);
  });

  it('STALE, NOT_AVAILABLE, revisión nula, null y undefined dejan todas las filas como —', () => {
    const rows = [makeRow({}), makeRow({ section: 'S02', bench_num: 2 })];
    const revisionNull = {
      ...current([], []),
      analysis_revision: null,
    } as unknown as InstabilityStorageCurrent;

    for (const response of [unavailable('STALE'), unavailable('NOT_AVAILABLE'), revisionNull, null, undefined]) {
      const view = joinInstabilityRows(rows, response);
      expect(view).toHaveLength(2);
      for (const entry of view) {
        expect(entry.advisory.affected).toBeNull();
        expect(entry.advisory.instability_ids).toEqual([]);
        expect(entry.advisory.evaluation_state).toBeNull();
      }
    }
  });

  it('duplica la identidad de filas: ambas son AMBIGUOUS aunque exista un único flag', () => {
    const rows = [
      makeRow({ section: 'S01' }),
      makeRow({ section: 'S01' }),
    ];
    const response = current(
      [binding(KEY_S01_MATCH, identity('S01', 'MATCH', 1, 10, '2960'))],
      [flag(KEY_S01_MATCH, identity('S01', 'MATCH', 1, 10, '2960'))],
    );

    const view = joinInstabilityRows(rows, response);

    expect(view.map((entry) => entry.advisory.affected)).toEqual([null, null]);
    expect(view.map((entry) => entry.advisory.evaluation_state)).toEqual(['AMBIGUOUS', 'AMBIGUOUS']);
  });

  it('dos bindings con la misma identidad local (level 2960 y 2960.0) son AMBIGUOUS sin elegir el primero', () => {
    const rows = [makeRow({ level: 2960 as unknown as string })];
    const response = current(
      [
        binding(KEY_NUMERIC_LEVEL, identity('S01', 'MATCH', 1, 10, 2960)),
        binding(KEY_NUMERIC_LEVEL_FLOAT, identity('S01', 'MATCH', 1, 10, 2960.0)),
      ],
      [
        flag(KEY_NUMERIC_LEVEL, identity('S01', 'MATCH', 1, 10, 2960), { affected: true }),
        flag(KEY_NUMERIC_LEVEL_FLOAT, identity('S01', 'MATCH', 1, 10, 2960.0), { affected: false }),
      ],
    );

    expect(KEY_NUMERIC_LEVEL).not.toBe(KEY_NUMERIC_LEVEL_FLOAT);

    const [view] = joinInstabilityRows(rows, response);

    expect(view.advisory.affected).toBeNull();
    expect(view.advisory.evaluation_state).toBe('AMBIGUOUS');
  });

  it('no confunde string "2960" con el número 2960, ni "null" con null', () => {
    const rows = [
      makeRow({ section: 'S01', level: '2960' }),
      makeRow({ section: 'S01', level: 'null' }),
    ];
    const response = current(
      [
        binding(KEY_NUMERIC_LEVEL, identity('S01', 'MATCH', 1, 10, 2960)),
        binding(KEY_STRING_NULL_LEVEL, identity('S01', 'MATCH', 1, 10, null)),
      ],
      [
        flag(KEY_NUMERIC_LEVEL, identity('S01', 'MATCH', 1, 10, 2960)),
        flag(KEY_STRING_NULL_LEVEL, identity('S01', 'MATCH', 1, 10, null)),
      ],
    );

    const view = joinInstabilityRows(rows, response);

    expect(view.map((entry) => entry.advisory.affected)).toEqual([null, null]);
    expect(view.map((entry) => entry.advisory.evaluation_state)).toEqual(['UNEVALUABLE', 'UNEVALUABLE']);
  });

  it('campo opcional ausente equivale a null (bench_num_topo)', () => {
    const row = makeRow({ section: 'S01' });
    delete row.bench_num_topo;
    const response = current(
      [binding(KEY_MISSING_TOPO, identity('S01', 'MATCH', 1, null, '2960'))],
      [flag(KEY_MISSING_TOPO, identity('S01', 'MATCH', 1, null, '2960'))],
    );

    const [view] = joinInstabilityRows([row], response);

    expect(view.advisory.affected).toBe(true);
    expect(view.advisory.evaluation_state).toBe('EVALUATED');
  });

  it('conserva Unicode en la identidad local', () => {
    const row = makeRow({ section: 'Sección Ñandú', bench_num: 3, bench_num_topo: 5, level: '2900' });
    const response = current(
      [binding(KEY_UNICODE, identity('Sección Ñandú', 'MATCH', 3, 5, '2900'))],
      [flag(KEY_UNICODE, identity('Sección Ñandú', 'MATCH', 3, 5, '2900'), { instability_ids: ['Ñ1'] })],
    );

    const [view] = joinInstabilityRows([row], response);

    expect(view.advisory.affected).toBe(true);
    expect(view.advisory.instability_ids).toEqual(['Ñ1']);
  });

  it('dos flags con el mismo row_key son AMBIGUOUS, no se elige el primero', () => {
    const rows = [makeRow({})];
    const rowIdentity = identity('S01', 'MATCH', 1, 10, '2960');
    const response = current(
      [binding(KEY_S01_MATCH, rowIdentity)],
      [
        flag(KEY_S01_MATCH, rowIdentity, { affected: true }),
        flag(KEY_S01_MATCH, rowIdentity, { affected: false }),
      ],
    );

    const [view] = joinInstabilityRows(rows, response);

    expect(view.advisory.affected).toBeNull();
    expect(view.advisory.evaluation_state).toBe('AMBIGUOUS');
  });

  it('dos bindings con el mismo row_key (aunque la identidad difiera) son AMBIGUOUS', () => {
    const rows = [makeRow({ section: 'S01' }), makeRow({ section: 'S02', bench_num: 2, bench_num_topo: 11, level: '2950' })];
    const response = current(
      [
        binding(KEY_S01_MATCH, identity('S01', 'MATCH', 1, 10, '2960')),
        binding(KEY_S01_MATCH, identity('S02', 'MATCH', 2, 11, '2950')),
      ],
      [flag(KEY_S01_MATCH, identity('S01', 'MATCH', 1, 10, '2960'))],
    );

    const view = joinInstabilityRows(rows, response);

    expect(view.map((entry) => entry.advisory.affected)).toEqual([null, null]);
    expect(view.map((entry) => entry.advisory.evaluation_state)).toEqual(['AMBIGUOUS', 'AMBIGUOUS']);
  });

  it('999 EXTRA con topo distintos: flags correctos tras reordenar y filtrar filas', () => {
    const rowTopo2 = makeRow({
      section: 'S02', sector: 'Sur', type: 'EXTRA', bench_num: 999, bench_num_topo: 2, level: '2959',
    });
    const rowTopo1 = makeRow({
      section: 'S02', sector: 'Sur', type: 'EXTRA', bench_num: 999, bench_num_topo: 1, level: '2960',
    });
    const rowMatch = makeRow({ section: 'S01' });
    const response = current(
      [
        binding(KEY_S02_EXTRA_999_2, identity('S02', 'EXTRA', 999, 2, '2959')),
        binding(KEY_S02_EXTRA_999_1, identity('S02', 'EXTRA', 999, 1, '2960')),
        binding(KEY_S01_MATCH, identity('S01', 'MATCH', 1, 10, '2960')),
      ],
      [
        flag(KEY_S02_EXTRA_999_2, identity('S02', 'EXTRA', 999, 2, '2959'), {
          affected: true, instability_ids: ['P2'], overlap_m: 3.5,
        }),
        flag(KEY_S02_EXTRA_999_1, identity('S02', 'EXTRA', 999, 1, '2960'), {
          affected: false, instability_ids: [], overlap_m: 0,
        }),
        flag(KEY_S01_MATCH, identity('S01', 'MATCH', 1, 10, '2960'), {
          affected: true, instability_ids: ['P0'], overlap_m: 1,
        }),
      ],
    );

    const reordered = joinInstabilityRows([rowTopo2, rowMatch, rowTopo1], response);
    expect(reordered.map((entry) => entry.advisory.affected)).toEqual([true, true, false]);
    expect(reordered.map((entry) => entry.advisory.instability_ids)).toEqual([['P2'], ['P0'], []]);
    expect(reordered[2].advisory.overlap_m).toBe(0);

    const filtered = joinInstabilityRows([rowTopo1, rowTopo2], response);
    expect(filtered.map((entry) => entry.advisory.instability_ids)).toEqual([[], ['P2']]);
    expect(filtered.map((entry) => entry.advisory.affected)).toEqual([false, true]);
  });
});
