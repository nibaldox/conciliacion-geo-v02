// @vitest-environment jsdom
/**
 * Con topografía local, la vista en planta pide al motor 150 000 caras
 * (`PLAN_VIEW_MAX_FACES`, igual que el `step` del servidor) y no las 600 000 del
 * visor 3D: otra clave de React Query y otra simplificación.
 */
import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComparisonResult } from '../../../api/types';
import { setEngine, type LoadedTopo } from '../../../engine';
import { FakeEngine } from '../../../engine/fake';
import { localMeshId } from '../../../localTopo/contract';
import { LOCAL_VIEWER_MAX_FACES } from '../../../localTopo/hooks';
import { initialLocalTopoState, useLocalTopo } from '../../../stores/localTopo';
import { useSession } from '../../../stores/session';
import { CompliancePlanView } from '../CompliancePlanView';
import { PLAN_VIEW_MAX_FACES } from '../planGeometry';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../../api/hooks', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../api/hooks')>(),
  useSections: () => ({ data: [] }),
  useSectionProfiles: () => [],
}));
let engine: FakeEngine;
let info: LoadedTopo;

beforeEach(async () => {
  engine = new FakeEngine();
  setEngine(engine);
  useLocalTopo.setState({ ...initialLocalTopoState });
  info = await engine.loadStl(new File([new Uint8Array(84 + 50 * 3).fill(7)], 'topo.stl', { type: 'model/stl' }));
  useLocalTopo.getState().patch({ status: 'ready', sha256: info.sha256, filename: 'topo.stl', handle: info.handle, info, expected: null });
  useSession.setState({ topoMeshId: localMeshId(info.sha256) });
});

afterEach(() => {
  setEngine(null);
  useLocalTopo.setState({ ...initialLocalTopoState });
  useSession.setState({ topoMeshId: null });
  vi.restoreAllMocks();
});

describe('CompliancePlanView con topografía local', () => {
  it('PLAN_VIEW_MAX_FACES es 150 000 y es menor que el presupuesto del visor', () => {
    expect(PLAN_VIEW_MAX_FACES).toBe(150_000);
    expect(PLAN_VIEW_MAX_FACES).toBeLessThan(LOCAL_VIEWER_MAX_FACES);
  });

  it('pide 150 000 caras al motor con una clave distinta de la del visor', async () => {
    const decimate = vi.spyOn(engine, 'decimate');
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: qc }, children);
    render(
      <CompliancePlanView results={[{ section: 'A' }] as ComparisonResult[]} statuses={new Map()} />,
      { wrapper },
    );
    await waitFor(() => expect(decimate).toHaveBeenCalled());
    expect(decimate).toHaveBeenCalledTimes(1);
    expect(decimate).toHaveBeenCalledWith(info.handle, { maxFaces: PLAN_VIEW_MAX_FACES });
    expect(decimate).not.toHaveBeenCalledWith(expect.anything(), { maxFaces: LOCAL_VIEWER_MAX_FACES });
    const keys = qc.getQueryCache().getAll().map((query) => query.queryKey);
    expect(keys).toContainEqual(['local-mesh-vertices', info.sha256, PLAN_VIEW_MAX_FACES]);
    expect(keys).not.toContainEqual(['local-mesh-vertices', info.sha256, LOCAL_VIEWER_MAX_FACES]);
  });
});
