import { describe, it, expect } from 'vitest';
import { designBenchOptions } from '../Dashboard';
import type { ComparisonResult } from '../../../api/types';

function makeRow(overrides: Partial<ComparisonResult> = {}): ComparisonResult {
  return {
    sector: 'Norte',
    section: 'S-01',
    bench_num: 1,
    type: 'MATCH',
    level: '3150',
    height_design: 15,
    height_real: 15,
    height_dev: 0,
    height_status: 'CUMPLE',
    angle_design: 65,
    angle_real: 65,
    angle_dev: 0,
    angle_status: 'CUMPLE',
    berm_design: 8,
    berm_real: 8,
    berm_min: 5,
    berm_status: 'CUMPLE',
    delta_crest: 0,
    delta_toe: 0,
    ...overrides,
  };
}

describe('designBenchOptions usa la cota nominal', () => {
  it('toma level_nominal como cota del banco aunque level sea distinta', () => {
    const options = designBenchOptions([
      makeRow({ bench_num: 3, type: 'MATCH', level: '3095', level_nominal: '3104' }),
      makeRow({ bench_num: 3, type: 'MATCH', level: '3104', level_nominal: '3104' }),
    ]);
    expect(options).toEqual([{ number: 3, minElevation: 3104, maxElevation: 3104 }]);
  });

  it('usa la cota nominal de una fila MISSING, no su cota cruda', () => {
    const options = designBenchOptions([
      makeRow({ bench_num: 4, type: 'MISSING', level: '3050', level_nominal: '3052' }),
    ]);
    expect(options).toEqual([{ number: 4, minElevation: 3052, maxElevation: 3052 }]);
  });

  it('usa level cuando level_nominal no viene informada', () => {
    const options = designBenchOptions([
      makeRow({ bench_num: 1, level: '3120' }),
      makeRow({ bench_num: 1, level: '3118', level_nominal: null }),
      makeRow({ bench_num: 1, level: '3116', level_nominal: '' }),
      makeRow({ bench_num: 1, level: '3114', level_nominal: '   ' }),
    ]);
    expect(options).toEqual([{ number: 1, minElevation: 3114, maxElevation: 3120 }]);
  });

  it('no genera opciones para filas EXTRA y ordena por número de banco', () => {
    const options = designBenchOptions([
      makeRow({ bench_num: 5, level: '3200', level_nominal: '3200' }),
      makeRow({ bench_num: 999, type: 'EXTRA', level: '2800', level_nominal: '2800' }),
      makeRow({ bench_num: 2, level: '3150', level_nominal: '3150' }),
    ]);
    expect(options.map((o) => o.number)).toEqual([2, 5]);
    expect(options.some((o) => o.number === 999)).toBe(false);
  });

  it('respeta level_nominal "0" como cota 0 y no cae a level', () => {
    const options = designBenchOptions([
      makeRow({ bench_num: 6, level: '3150', level_nominal: '0' }),
    ]);
    expect(options).toEqual([{ number: 6, minElevation: 0, maxElevation: 0 }]);
  });
});
