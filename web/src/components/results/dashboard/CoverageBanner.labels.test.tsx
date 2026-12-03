import '../../../i18n';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import i18n from '../../../i18n';
import { CoverageBanner } from './CoverageBanner';
import type { DashboardCoverage } from './coverageSelectors';

function makeCoverage(overrides: Partial<DashboardCoverage> = {}): DashboardCoverage {
  return {
    totalSectionsDefined: 80,
    evaluatedSections: 77,
    evaluatedFilteredSections: 77,
    missingSections: [],
    totalRows: 120,
    designBenches: 110,
    comparedBenches: 100,
    evaluableCompleteBenches: 75,
    notBuiltBenches: 10,
    extraBenches: 10,
    truncatedStateBenches: 25,
    notExcavatedStateBenches: 10,
    unmeasuredStateBenches: 2,
    truncatedBermDesignCount: 25,
    truncatedBermDesignPct: 25,
    bermZeroRealCount: 4,
    ...overrides,
  };
}

/** Conteo mostrado junto a un rótulo del desglose (el <strong> hermano). */
function breakdownCount(label: string): string | null {
  return screen.getByText(label).parentElement?.querySelector('strong')?.textContent ?? null;
}

// Caso A: la sesión trae estados de diseño (hasDesignStates = true).
const WITH_STATES = makeCoverage({ truncatedStateBenches: 99, truncatedBermDesignCount: 65 });
// Caso B: sin estados de diseño (hasDesignStates = false).
const WITHOUT_STATES = makeCoverage({
  truncatedStateBenches: 0,
  notExcavatedStateBenches: 0,
  unmeasuredStateBenches: 0,
  truncatedBermDesignCount: 65,
});

describe('CoverageBanner · rótulos de «truncados» (es)', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('es');
  });

  afterEach(async () => {
    await i18n.changeLanguage('es');
  });

  it('con estados de diseño, el desglose nombra el conteo «Bancos truncados por la sección» con 99', () => {
    render(<CoverageBanner coverage={WITH_STATES} defaultBermMin={7} />);

    expect(screen.getByText('Bancos truncados por la sección:')).toBeInTheDocument();
    expect(screen.queryByText('Truncados:')).not.toBeInTheDocument();
    expect(breakdownCount('Bancos truncados por la sección:')).toBe('99');
  });

  it('sin estados de diseño, el desglose nombra el conteo «Bermas de diseño truncadas» con 65', () => {
    render(<CoverageBanner coverage={WITHOUT_STATES} defaultBermMin={7} />);

    expect(screen.getByText('Bermas de diseño truncadas:')).toBeInTheDocument();
    expect(screen.queryByText('Truncados:')).not.toBeInTheDocument();
    expect(breakdownCount('Bermas de diseño truncadas:')).toBe('65');
  });

  it('el aviso truncated-berm-warning sigue mostrando 65 en ambos casos', () => {
    for (const coverage of [WITH_STATES, WITHOUT_STATES]) {
      const { container, unmount } = render(<CoverageBanner coverage={coverage} defaultBermMin={7} />);
      const warning = container.querySelector('[data-slot="truncated-berm-warning"]');

      expect(warning).toHaveTextContent('65 bancos comparados');
      unmount();
    }
  });

  it('en inglés, los dos rótulos nuevos se muestran en inglés', async () => {
    await i18n.changeLanguage('en');

    const { unmount } = render(<CoverageBanner coverage={WITH_STATES} defaultBermMin={7} />);
    expect(screen.getByText('Benches truncated by the section:')).toBeInTheDocument();
    expect(breakdownCount('Benches truncated by the section:')).toBe('99');
    unmount();

    render(<CoverageBanner coverage={WITHOUT_STATES} defaultBermMin={7} />);
    expect(screen.getByText('Truncated design berms:')).toBeInTheDocument();
    expect(breakdownCount('Truncated design berms:')).toBe('65');
  });
});
