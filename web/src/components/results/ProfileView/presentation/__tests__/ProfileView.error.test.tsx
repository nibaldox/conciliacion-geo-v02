/**
 * F68B-05 — el error de carga del perfil se traduce por `detail.code` (tabla única de
 * códigos de la topografía local) en lugar de mostrar el `error.message` de Axios.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import es from '../../../../../locales/es.json';
import { useSession } from '../../../../../stores/session';
import { ProfileView } from '../ProfileView';

vi.mock('../../../ProfilePlanThumbnail', () => ({ ProfilePlanThumbnail: () => null }));
vi.mock('../SectionHeader', () => ({ SectionHeader: () => null }));
vi.mock('../../../../charts/Plot', () => ({ default: () => null }));
vi.mock('../../../../../api/hooks', async () => ({
  ...(await vi.importActual<typeof import('../../../../../api/hooks')>('../../../../../api/hooks')),
  useBlastHoles: () => ({ data: undefined }),
  useSections: () => ({ data: [] }),
  useSectionProfiles: () => [],
  useMeshVerticesRoi: () => ({ data: undefined, isLoading: false, error: null }),
}));
vi.mock('../../application', async () => ({
  ...(await vi.importActual<typeof import('../../application')>('../../application')),
  useProfileViewModel: () => ({ viewModel: null, isLoading: false, error: currentError, refetch }),
  useProfileInstabilities: () => ({ available: false, active: false, crossings: [], unsampledInstabilityIds: [] }),
}));

let currentError: Error | null = null;
const refetch = vi.fn();

const i18n = createInstance();
void i18n.init({ lng: 'es', resources: { es: { translation: es } }, initAsync: false });

function axiosError(status: number, detail: unknown): Error {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    isAxiosError: true,
    response: { status, data: { detail } },
  });
}

function renderView() {
  return render(
    <I18nextProvider i18n={i18n}>
      <ProfileView />
    </I18nextProvider>,
  );
}

beforeEach(() => {
  useSession.getState().reset();
  useSession.setState({ selectedSection: 'section-1' });
  refetch.mockReset();
});

describe('ProfileView — error de carga', () => {
  it('409 topo_profiles_missing → localTopo.process.blocked, no el mensaje de Axios', () => {
    currentError = axiosError(409, { code: 'topo_profiles_missing', message: 'texto del servidor' });
    renderView();

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(es.localTopo.process.blocked);
    expect(alert).not.toHaveTextContent('Request failed');
    expect(alert).not.toHaveTextContent('texto del servidor');
  });

  it('otros códigos de la tabla (cortador distinto, motor) se traducen por la tabla', () => {
    currentError = axiosError(409, { code: 'cutter_version_mismatch' });
    renderView();
    expect(screen.getByRole('alert')).toHaveTextContent(es.localTopo.sync.error.cutter_version_mismatch);
  });

  it('un código fuera de la tabla conserva el mensaje del error', () => {
    currentError = axiosError(500, { code: 'otro_codigo' });
    renderView();
    expect(screen.getByRole('alert')).toHaveTextContent('Request failed with status code 500');
  });

  it('un error sin detail (red) conserva su mensaje', () => {
    currentError = new Error('Network Error');
    renderView();
    expect(screen.getByRole('alert')).toHaveTextContent('Network Error');
  });
});
