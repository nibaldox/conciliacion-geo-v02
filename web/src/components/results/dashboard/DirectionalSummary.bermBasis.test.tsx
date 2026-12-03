import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import i18n from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import type { ComparisonResult } from '../../../api/types';
import es from '../../../locales/es.json';
import { DirectionalSummary } from './DirectionalSummary';
import { computeDirectionalStats } from './geotechSelectors';

const testI18n = i18n.createInstance();
void testI18n.use(initReactI18next).init({
  lng: 'es',
  resources: { es: { translation: es } },
  initAsync: false,
});

const TOLERANCES = { heightPos: 2, heightNeg: 2, bermMin: 7 };

const makeRow = (overrides: Partial<ComparisonResult> = {}): ComparisonResult =>
  ({
    sector: 'North',
    section: 'S1',
    bench_num: 1,
    type: 'MATCH',
    level: '2840',
    level_nominal: '2840',
    height_design: 15,
    height_real: 15,
    height_dev: 0,
    height_status: 'CUMPLE',
    angle_design: 70,
    angle_real: 70,
    angle_dev: 0,
    angle_status: 'CUMPLE',
    berm_design: 9,
    berm_real: 9,
    berm_min: 7,
    berm_status: 'CUMPLE',
    effective_berm: 8,
    effective_berm_status: 'CUMPLE',
    delta_crest: 0,
    delta_toe: 0,
    bench_score: 100,
    ...overrides,
  }) as ComparisonResult;

function renderSummary(rows: ComparisonResult[]) {
  const stats = computeDirectionalStats(rows, TOLERANCES);
  return render(
    <I18nextProvider i18n={testI18n}>
      <DirectionalSummary stats={stats} rows={rows} />
    </I18nextProvider>,
  );
}

describe('DirectionalSummary: base de bermas de diseño no truncadas', () => {
  it('declara la base de los conteos de berma en el mismo bloque', () => {
    // 4 bancos no truncados (berm_design >= berm_min), con berm_real medido:
    //   2 con berm_real < berm_min (7 m), 1 con berm_real < 5 m.
    // 1 banco truncado (berm_design 5 < 7) que no debe contarse en la base.
    const rows = [
      makeRow({ bench_num: 1, berm_design: 9, berm_real: 8.5, berm_status: 'CUMPLE' }),
      makeRow({ bench_num: 2, berm_design: 9, berm_real: 6.2, berm_status: 'NO CUMPLE' }),
      makeRow({ bench_num: 3, berm_design: 9, berm_real: 4.5, berm_status: 'NO CUMPLE' }),
      makeRow({ bench_num: 4, berm_design: 8.5, berm_real: 7.8, berm_status: 'CUMPLE' }),
      makeRow({ bench_num: 5, berm_design: 5, berm_real: 4, berm_min: 7, berm_status: 'NO CUMPLE' }),
    ];

    const { container } = renderSummary(rows);
    const bermBlock = container.querySelector('[data-parameter="berm"]')!;

    expect(bermBlock).toHaveTextContent('2 < Berma mín. · 1 < 5 m');
    expect(bermBlock).toHaveTextContent('en 4 bermas de diseño no truncadas');
  });

  it('no muestra la base ni los conteos cuando no hay bermas de diseño válidas', () => {
    const rows = [
      makeRow({ bench_num: 1, berm_design: 5, berm_real: 4, berm_status: 'NO CUMPLE' }),
      makeRow({ bench_num: 2, berm_design: 6, berm_real: 5, berm_status: 'NO CUMPLE' }),
    ];

    const { container } = renderSummary(rows);
    const bermBlock = container.querySelector('[data-parameter="berm"]')!;

    expect(bermBlock).not.toHaveTextContent('no truncadas');
    expect(bermBlock).not.toHaveTextContent('< Berma mín.');
  });
});
