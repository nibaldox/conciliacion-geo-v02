import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import i18n from 'i18next';
import es from '../../../locales/es.json';
import en from '../../../locales/en.json';
import { formatLocaleNumber, formatLocalePercent } from '../../../utils/format';
import { LevelComplianceTable } from './LevelComplianceTable';
import type { LevelComplianceRow } from './geotechSelectors';

const testI18n = i18n.createInstance();
void testI18n.use(initReactI18next).init({
  lng: 'es',
  fallbackLng: 'es',
  resources: { es: { translation: es }, en: { translation: en } },
});

const EXTRA_HINT = 'Bancos topográficos sin banco de diseño en esa cota';

const levels: LevelComplianceRow[] = [
  {
    level: '3056',
    compared: 0,
    notBuilt: 0,
    extra: 3,
    meanScore: null,
    heightPassPct: null,
    anglePassPct: null,
    bermPassPct: null,
    smallSample: true,
  },
  {
    level: '2845',
    compared: 156,
    notBuilt: 4,
    extra: 0,
    meanScore: 82.4,
    heightPassPct: 91.2,
    anglePassPct: 76.5,
    bermPassPct: 71.8,
    smallSample: false,
  },
];

function renderTable() {
  return render(
    <I18nextProvider i18n={testI18n}>
      <LevelComplianceTable levels={levels} activeLevels={[]} onToggleLevel={vi.fn()} />
    </I18nextProvider>,
  );
}

function headerTexts(): string[] {
  return screen.getAllByRole('columnheader').map((th) => th.textContent?.trim() ?? '');
}

describe('LevelComplianceTable · columna Adic.', () => {
  it('muestra «Adic.» justo después de «No const.» y antes de «Score»', () => {
    renderTable();

    expect(headerTexts()).toEqual([
      'Cota',
      'Comparados',
      'No const.',
      'Adic.',
      'Score',
      'Altura',
      'Ángulo',
      'Berma',
    ]);
  });

  it('el encabezado «Adic.» explica el dato con title', () => {
    renderTable();

    expect(screen.getByRole('columnheader', { name: 'Adic.' })).toHaveAttribute(
      'title',
      EXTRA_HINT,
    );
  });

  it('la cota con solo bancos adicionales muestra row.extra y el título explicativo', () => {
    const { container } = renderTable();
    const row = container.querySelector('tr[data-level="3056"]') as HTMLElement;
    expect(row).toBeInTheDocument();

    const extraIndex = headerTexts().indexOf('Adic.');
    expect(extraIndex).toBeGreaterThan(0);
    const cell = row.children[extraIndex] as HTMLElement;

    expect(cell.textContent?.trim()).toBe('3');
    expect(cell).toHaveAttribute('title', EXTRA_HINT);
    expect(cell).toHaveClass('text-right', 'tabular-nums');
  });

  it('la fila normal conserva sus valores y su celda Adic. queda en 0 sin título', () => {
    const { container } = renderTable();
    const row = container.querySelector('tr[data-level="2845"]') as HTMLElement;
    expect(row).toBeInTheDocument();

    const headers = headerTexts();
    const valueOf = (header: string) =>
      (row.children[headers.indexOf(header)] as HTMLElement | undefined)?.textContent?.trim();

    expect(valueOf('Comparados')).toBe('156');
    expect(valueOf('No const.')).toBe('4');
    expect(valueOf('Score')).toBe(formatLocaleNumber(82.4, 'es', 1));
    expect(valueOf('Altura')).toBe(formatLocalePercent(91.2, 'es', 1));
    expect(valueOf('Ángulo')).toBe(formatLocalePercent(76.5, 'es', 1));
    expect(valueOf('Berma')).toBe(formatLocalePercent(71.8, 'es', 1));
    expect(valueOf('Adic.')).toBe('0');

    const extraCell = row.children[headers.indexOf('Adic.')] as HTMLElement;
    expect(extraCell).not.toHaveAttribute('title');
  });
});
