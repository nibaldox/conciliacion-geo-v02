import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import i18n from '../../../i18n';
import { ResultsTable } from '../ResultsTable';
import { useSession } from '../../../stores/session';
import type { ComparisonResult } from '../../../api/types';

beforeAll(async () => {
  await i18n.changeLanguage('es');
});

function makeRow(overrides: Partial<ComparisonResult>): ComparisonResult {
  return {
    sector: 'Norte', section: 'S01', bench_num: 1, type: 'MATCH', level: '2960',
    height_design: null, height_real: null, height_dev: null, height_status: '',
    angle_design: null, angle_real: null, angle_dev: null, angle_status: '',
    berm_design: null, berm_real: null, berm_min: null, berm_status: '',
    delta_crest: null, delta_toe: null,
    ...overrides,
  };
}

const defaultResults: ComparisonResult[] = [
  makeRow({ section: 'S01', delta_toe: 1.25 }),
  makeRow({ section: 'S02', sector: 'Sur', bench_num: 2, level: '2945', type: 'MISSING' }),
];

let fakeResults: ComparisonResult[] = defaultResults;
let fakeLoading = false;

vi.mock('../../../api/instabilities', () => ({
  useInstabilityCrossing: () => ({ data: null, isFetching: false, isError: false }),
}));

vi.mock('../../../api/hooks', () => ({
  useResults: () => ({ data: fakeLoading ? undefined : fakeResults, isLoading: fakeLoading, error: null }),
  useSections: () => ({ data: [], isLoading: false, error: null }),
}));

// jsdom no hace layout: la geometría se simula solo en el contenedor con
// desplazamiento horizontal, es decir, el div cuyo hijo directo es la tabla.
const geometry = { scrollWidth: 0, clientWidth: 0, scrollLeft: 0 };
type GeometryKey = keyof typeof geometry;
const GEOMETRY_KEYS: GeometryKey[] = ['scrollWidth', 'clientWidth', 'scrollLeft'];

function installScrollGeometry(scrollWidth: number, clientWidth: number, scrollLeft = 0) {
  geometry.scrollWidth = scrollWidth;
  geometry.clientWidth = clientWidth;
  geometry.scrollLeft = scrollLeft;
}

beforeAll(() => {
  for (const key of GEOMETRY_KEYS) {
    Object.defineProperty(HTMLElement.prototype, key, {
      configurable: true,
      get(this: HTMLElement) {
        return this.querySelector(':scope > table') ? geometry[key] : 0;
      },
    });
  }
});

afterAll(() => {
  for (const key of GEOMETRY_KEYS) {
    Reflect.deleteProperty(HTMLElement.prototype, key);
  }
});

beforeEach(() => {
  fakeResults = defaultResults;
  fakeLoading = false;
  installScrollGeometry(0, 0, 0);
  useSession.setState({
    filters: { sector: [], section: [], level: [], bench: [] },
    selectedSection: null,
    profilesMode: 'grid',
    activeWorkspaceView: 'dashboard',
  });
});

function scroller(): HTMLElement {
  return screen.getByRole('table').parentElement as HTMLElement;
}

function cue(): Element | null {
  return document.querySelector('[data-slot="table-scroll-cue"]');
}

describe('ResultsTable pista de desplazamiento horizontal', () => {
  it('muestra la pista en el borde derecho mientras quede contenido por desplazar', () => {
    installScrollGeometry(900, 400, 0);
    render(<ResultsTable />);
    fireEvent.scroll(scroller());
    expect(cue()).toBeInTheDocument();
  });

  it('no muestra la pista cuando la tabla no desborda', () => {
    installScrollGeometry(400, 400, 0);
    render(<ResultsTable />);
    fireEvent.scroll(scroller());
    expect(cue()).toBeNull();
  });

  it('no muestra la pista cuando ya se llegó al final del desplazamiento', () => {
    installScrollGeometry(900, 400, 500);
    render(<ResultsTable />);
    fireEvent.scroll(scroller());
    expect(cue()).toBeNull();
  });

  it('oculta la pista al desplazarse hasta el final', () => {
    installScrollGeometry(900, 400, 0);
    render(<ResultsTable />);
    fireEvent.scroll(scroller());
    expect(cue()).toBeInTheDocument();
    geometry.scrollLeft = 500;
    fireEvent.scroll(scroller());
    expect(cue()).toBeNull();
  });

  it('muestra la pista cuando llegan datos tardíos con desborde, sin remontar', () => {
    fakeLoading = true;
    installScrollGeometry(900, 400, 0);
    const { rerender } = render(<ResultsTable />);
    expect(cue()).toBeNull();
    fakeLoading = false;
    rerender(<ResultsTable />);
    expect(cue()).toBeInTheDocument();
  });

  it('oculta la pista al llegar al final real con zoom fraccional (tolerancia de 2 px)', () => {
    installScrollGeometry(1725, 635, 1088.8889);
    render(<ResultsTable />);
    fireEvent.scroll(scroller());
    expect(cue()).toBeNull();
  });

  it('mantiene la pista cuando faltan 3 px o más por desplazar', () => {
    installScrollGeometry(900, 400, 497);
    render(<ResultsTable />);
    fireEvent.scroll(scroller());
    expect(cue()).toBeInTheDocument();
  });
});
