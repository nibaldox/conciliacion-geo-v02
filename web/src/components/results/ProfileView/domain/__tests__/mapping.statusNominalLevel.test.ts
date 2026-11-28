import { describe, it, expect } from 'vitest';
import { toComparisonBenchStatuses } from '../mapping';
import type { ComparisonResultDto } from '../types';

// Fixture local: los constructores de mapping.test.ts no están exportados.
function makeComparison(overrides: Partial<ComparisonResultDto> = {}): ComparisonResultDto {
  return {
    sector: 'Norte',
    section: 'S-001',
    bench_num: 5,
    type: 'MATCH',
    level: '4040',
    height_design: 15,
    height_real: 14.8,
    height_dev: -0.2,
    height_status: 'CUMPLE',
    angle_design: 65,
    angle_real: 70,
    angle_dev: 5,
    angle_status: 'CUMPLE',
    berm_design: 8,
    berm_real: 8.4,
    berm_min: 8,
    berm_status: 'CUMPLE',
    delta_crest: 0,
    delta_toe: 0,
    ...overrides,
  };
}

/** designElevation que produce toComparisonBenchStatuses para una sola fila. */
function elevationOf(comparison: ComparisonResultDto): number | null {
  const rows = toComparisonBenchStatuses([comparison], 'S-001');
  expect(rows).toHaveLength(1);
  return rows[0]!.designElevation;
}

describe('toComparisonBenchStatuses: designElevation usa la cota nominal', () => {
  it('uses level_nominal over level for a MISSING design bench', () => {
    const missing = makeComparison({
      type: 'MISSING',
      bench_num_topo: null,
      level: '3050',
      level_nominal: '3052',
      height_status: 'NO CONSTRUIDO',
      angle_status: '-',
      berm_status: 'FALTA BANCO',
    });
    expect(elevationOf(missing)).toBe(3052);
  });

  it('uses level_nominal over level for a MATCH design bench', () => {
    expect(elevationOf(makeComparison({ type: 'MATCH', level: '3066', level_nominal: '3065' }))).toBe(3065);
  });

  it('trims the nominal level before converting it', () => {
    expect(elevationOf(makeComparison({ level: '3050', level_nominal: ' 3052 ' }))).toBe(3052);
  });

  it.each([
    ['absent', undefined],
    ['null', null],
    ['empty', ''],
    ['blank', '   '],
  ])('falls back to level when level_nominal is %s', (_label, nominal) => {
    expect(elevationOf(makeComparison({ level: '3050', level_nominal: nominal }))).toBe(3050);
  });

  it('falls back to a trimmed level when level_nominal is blank', () => {
    expect(elevationOf(makeComparison({ level: ' 3050 ', level_nominal: '  ' }))).toBe(3050);
  });

  it('returns null when both the nominal level and the level are blank', () => {
    expect(elevationOf(makeComparison({ level: '   ', level_nominal: '' }))).toBeNull();
  });

  it('returns null for an EXTRA row even when it has both levels', () => {
    expect(elevationOf(makeComparison({
      type: 'EXTRA',
      bench_num: 999,
      bench_num_topo: 3,
      level: '3050',
      level_nominal: '3052',
    }))).toBeNull();
  });

  it('keeps the nominal level text when it is not numeric (same rule as designLevel)', () => {
    // designLevel (toDesignLevel) toma 'abc' porque tiene contenido tras trim();
    // designElevation sigue esa misma cota, así que el resultado es null y no cae a level.
    expect(elevationOf(makeComparison({ level: '3050', level_nominal: 'abc' }))).toBeNull();
  });
});
