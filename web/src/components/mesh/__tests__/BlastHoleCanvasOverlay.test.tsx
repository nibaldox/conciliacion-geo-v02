import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BlastHoleCanvasOverlay } from '../BlastHoleCanvasOverlay';
import { mapBlastHoleColors } from '../blastHoleColors';
import type { BlastHole3DRecord } from '../BlastHoleFilters';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string; [key: string]: unknown }) => {
    const value = options?.defaultValue ?? key;
    return value.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(options?.[name] ?? ''));
  } }),
}));

function hole(rowId: string, attributes: Record<string, unknown>): BlastHole3DRecord {
  return { row_id: rowId, hole_id: rowId, collar: [0, 0, 0], toe: null, geometry_status: 'complete', provenance: {}, attributes, section_relation: null, section_distance_m: null };
}

afterEach(() => cleanup());

describe('BlastHoleCanvasOverlay', () => {
  const kg = mapBlastHoleColors([hole('a', { Kilos_Cargados_real: 100 }), hole('b', { Kilos_Cargados_real: 900 })], { kind: 'variable', variable: 'charge' }).legend;

  it('shows the Trayectorias and Collares legend entries', () => {
    render(<BlastHoleCanvasOverlay legend={kg} showTrajectories />);
    const legend = within(screen.getByTestId('blast-trace-legend'));
    expect(legend.getByText('Trayectorias')).toBeInTheDocument();
    expect(legend.getByText('Collares')).toBeInTheDocument();
  });

  it('omits Trayectorias when no hole has a toe', () => {
    render(<BlastHoleCanvasOverlay legend={kg} showTrajectories={false} />);
    expect(screen.queryByText('Trayectorias')).toBeNull();
    expect(screen.getByText('Collares')).toBeInTheDocument();
  });

  it('renders a vertical kg colorbar with the Turbo gradient and 0-1000 ticks', () => {
    render(<BlastHoleCanvasOverlay legend={kg} showTrajectories />);
    expect(screen.getByTestId('blast-colorbar-title')).toHaveTextContent('kg');
    expect(screen.getAllByTestId('blast-colorbar-tick').map((tick) => tick.textContent)).toEqual(['0', '200', '400', '600', '800', '1000']);
    const gradient = screen.getByTestId('blast-colorbar-gradient').getAttribute('style') ?? '';
    expect(gradient).toContain('linear-gradient(to top');
    expect(gradient).toContain('rgb(48, 18, 59) 0%');
    expect(gradient).toContain('rgb(122, 4, 2) 100%');
  });

  it('positions ticks proportionally and honours the right offset', () => {
    render(<BlastHoleCanvasOverlay legend={kg} showTrajectories colorbarRightPx={348} />);
    const ticks = screen.getAllByTestId('blast-colorbar-tick');
    expect(ticks[0]).toHaveStyle({ bottom: '0%' });
    expect(ticks[1]).toHaveStyle({ bottom: '20%' });
    expect(ticks[5]).toHaveStyle({ bottom: '100%' });
    expect(screen.getByTestId('blast-colorbar')).toHaveStyle({ right: '348px' });
  });

  it('uses the unit as the colorbar title for PF and says so when there are no numeric values', () => {
    const empty = mapBlastHoleColors([hole('a', { pf_voronoi_bench_g_per_ton: null })], { kind: 'variable', variable: 'powderFactorPrimary', rangeMode: 'data' }).legend;
    render(<BlastHoleCanvasOverlay legend={empty} showTrajectories />);
    expect(screen.getByTestId('blast-colorbar-title')).toHaveTextContent('g/t');
    expect(screen.getByText('Sin valores numéricos')).toBeInTheDocument();
    expect(screen.queryAllByTestId('blast-colorbar-tick')).toHaveLength(0);
  });

  it('keeps a discrete legend for categories instead of a colorbar', () => {
    const legend = mapBlastHoleColors([hole('a', { Banco_Original: 'B1' }), hole('b', { Banco_Original: 'B2' })], { kind: 'category', category: 'bench' }).legend;
    render(<BlastHoleCanvasOverlay legend={legend} showTrajectories />);
    expect(screen.queryByTestId('blast-colorbar')).toBeNull();
    const list = within(screen.getByTestId('blast-category-legend'));
    expect(list.getByText('B1')).toBeInTheDocument();
    expect(list.getByText('B2')).toBeInTheDocument();
  });

  it('renders only the trace legend without a color legend', () => {
    render(<BlastHoleCanvasOverlay legend={null} showTrajectories />);
    expect(screen.queryByTestId('blast-colorbar')).toBeNull();
    expect(screen.getByTestId('blast-trace-legend')).toBeInTheDocument();
  });
});
