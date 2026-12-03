import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import es from '../../../../../locales/es.json';
import { useSession } from '../../../../../stores/session';
import { DEFAULT_FILTER_STATE } from '../../domain/filters';
import type { ProfileViewModel } from '../../domain/types';
import type { InstabilityCrossing } from '../../../../../api/types';
import { ProfileView } from '../ProfileView';

const instabilityMock = vi.hoisted(() => ({
  current: {
    available: false,
    active: false,
    crossings: [] as InstabilityCrossing[],
    unsampledInstabilityIds: [] as string[],
  },
}));

vi.mock('../../../ProfilePlanThumbnail', () => ({ ProfilePlanThumbnail: () => null }));
vi.mock('../SectionHeader', () => ({ SectionHeader: () => null }));
vi.mock('../../../../../api/hooks', async () => ({
  ...await vi.importActual<typeof import('../../../../../api/hooks')>('../../../../../api/hooks'),
  useBlastHoles: () => ({ data: undefined }),
}));
vi.mock('../../../../charts/Plot', () => ({
  default: ({ data, layout }: {
    data: Array<{ name?: string; meta?: { profileViewRole?: string } }>;
    layout?: { shapes?: unknown[] };
  }) => (
    <div
      data-testid="profile-plot"
      data-trace-names={JSON.stringify(data.map((trace) => trace.name))}
      data-shapes={JSON.stringify(layout?.shapes ?? [])}
    />
  ),
}));
vi.mock('../../application', async () => ({
  ...await vi.importActual<typeof import('../../application')>('../../application'),
  useProfileViewModel: () => ({ viewModel, isLoading: false, error: null }),
  useProfileInstabilities: () => instabilityMock.current,
}));

const viewModel: ProfileViewModel = {
  section: { id: 'section-1', name: 'S-01', sector: 'Norte', azimuth: 0, length: 100, origin: [0, 0] },
  lines: [{ kind: 'topo', points: [
    { distance: 0, elevation: 100 },
    { distance: 5, elevation: 90 },
    { distance: 10, elevation: 80 },
  ] }],
  benches: [],
};

const i18n = createInstance();
void i18n.init({ lng: 'es', resources: { es: { translation: es } }, initAsync: false });

function makeCrossing(overrides: Partial<InstabilityCrossing> = {}): InstabilityCrossing {
  return {
    section: 'S-01',
    instability_id: 'P-01',
    d_start: 2,
    d_end: 5,
    length_m: 3,
    z_min: 85,
    z_max: 95,
    ...overrides,
  };
}

function enableInstabilities() {
  window.localStorage.setItem(
    'profileView.filters',
    JSON.stringify({ ...DEFAULT_FILTER_STATE, showInstabilities: true }),
  );
}

const renderView = () => render(<I18nextProvider i18n={i18n}><ProfileView /></I18nextProvider>);

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  useSession.getState().reset();
  useSession.getState().setSelectedSection('section-1');
  instabilityMock.current = {
    available: true,
    active: true,
    crossings: [makeCrossing()],
    unsampledInstabilityIds: [],
  };
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
    unobserve() {}
  });
});

describe('ProfileView instability bands (B12)', () => {
  it('draws the server band as an underlay and states the global Z scope', () => {
    enableInstabilities();
    renderView();

    const shapes = JSON.parse(screen.getByTestId('profile-plot').getAttribute('data-shapes') ?? '[]');
    expect(shapes).toHaveLength(1);
    expect(shapes[0]).toMatchObject({
      type: 'rect', x0: 2, x1: 5, y0: 85, y1: 95, layer: 'below',
      fillcolor: 'rgba(216, 27, 96, 0.1)',
    });
    expect(JSON.parse(screen.getByTestId('profile-plot').getAttribute('data-trace-names') ?? '[]'))
      .toContain('Inestabilidades DXF');

    expect(screen.getByText(es.instability.globalZNotice)).toBeInTheDocument();
    expect(screen.queryByText(es.instability.clippedNotice)).not.toBeInTheDocument();
  });

  it('adds the generic clipped notice when the visible window crops the global range', () => {
    enableInstabilities();
    instabilityMock.current = {
      ...instabilityMock.current,
      crossings: [makeCrossing({ z_max: 300 })],
    };
    renderView();

    expect(screen.getByText(es.instability.globalZNotice)).toBeInTheDocument();
    expect(screen.getByText(es.instability.clippedNotice)).toBeInTheDocument();
  });

  it('toggles the bands and the notice off through the persisted filter', async () => {
    const user = userEvent.setup();
    enableInstabilities();
    renderView();

    expect(screen.getByText(es.instability.globalZNotice)).toBeInTheDocument();

    await user.click(screen.getByRole('switch', { name: /mostrar en perfiles/i }));

    expect(screen.queryByText(es.instability.globalZNotice)).not.toBeInTheDocument();
    const shapes = JSON.parse(screen.getByTestId('profile-plot').getAttribute('data-shapes') ?? '[]');
    expect(shapes).toHaveLength(0);
    expect(JSON.parse(window.localStorage.getItem('profileView.filters') ?? '{}').showInstabilities).toBe(false);
  });

  it('keeps the toggle hidden and the notice absent when the section has no crossings', () => {
    enableInstabilities();
    instabilityMock.current = {
      available: false,
      active: false,
      crossings: [],
      unsampledInstabilityIds: [],
    };
    renderView();

    expect(screen.queryByRole('switch', { name: /mostrar en perfiles/i })).not.toBeInTheDocument();
    expect(screen.queryByText(es.instability.globalZNotice)).not.toBeInTheDocument();
  });

  it('lists the global unsampled ids once without implying they are unaffected', () => {
    enableInstabilities();
    instabilityMock.current = {
      ...instabilityMock.current,
      unsampledInstabilityIds: ['P-77', 'P-78'],
    };
    renderView();

    expect(screen.getByText(`${es.instability.unsampled}: P-77, P-78`)).toBeInTheDocument();
  });

  it('does not render bands when the persisted flag is off', () => {
    window.localStorage.setItem('profileView.filters', JSON.stringify(DEFAULT_FILTER_STATE));
    renderView();

    expect(screen.getByRole('switch', { name: /mostrar en perfiles/i })).toHaveAttribute('aria-checked', 'false');
    expect(screen.queryByText(es.instability.globalZNotice)).not.toBeInTheDocument();
    expect(JSON.parse(screen.getByTestId('profile-plot').getAttribute('data-shapes') ?? '[]')).toHaveLength(0);
  });
});
