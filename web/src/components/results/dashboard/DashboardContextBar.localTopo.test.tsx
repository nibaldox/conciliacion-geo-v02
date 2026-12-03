import '../../../i18n';
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import i18n from '../../../i18n';
import type { Tolerances } from '../../../api/types';
import { localMeshId, type LocalTopoStatus } from '../../../localTopo/contract';
import { useLocalTopo } from '../../../stores/localTopo';
import {
  DashboardContextBar,
  selectLoadedTopoSha,
  topoSourceFromLocalState,
} from './DashboardContextBar';
import { DEMO_MESH_IDS } from '../../../stores/session';

const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const OTHER_SHA = 'ffee001122334455667788990aabbccddeeff00112233445566778899aabbccd';
const SHORT = 'a1b2c3d4e5f6';
const SERVER_MESH_ID = '5d1c2b3a-0000-4000-8000-000000000001';

const BASE_TOLERANCES: Tolerances = {
  bench_height: { neg: 2.0, pos: 2.0 },
  face_angle: { neg: 5.0, pos: 5.0 },
  berm_width: { min: 7.0 },
  inter_ramp_angle: { neg: 3.0, pos: 2.0 },
  overall_angle: { neg: 2.0, pos: 2.0 },
  crest_toe_deviation: { neg: 1.0, pos: 1.0 },
};

const LOCAL_HINT =
  'El archivo STL no se envió al servidor: solo viajaron perfiles por sección y una grilla de planta.';

function renderBar(topoSource?: Parameters<typeof DashboardContextBar>[0]['topoSource']) {
  return render(
    <DashboardContextBar
      designName="fase4_diseno.stl"
      topoName="topo_2026_11.stl"
      sectionLengthM={250}
      tolerances={BASE_TOLERANCES}
      activeChips={[]}
      topoSource={topoSource}
    />,
  );
}

/** Pone el store en `status` con `sha256` y devuelve la huella que ve el dashboard. */
function loadedShaFor(status: LocalTopoStatus, sha256: string | null = SHA): string | null {
  useLocalTopo.getState().patch({ status, sha256 });
  return selectLoadedTopoSha(useLocalTopo.getState());
}

describe('DashboardContextBar — indicador de topografía local', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('es');
  });

  it('modo local: muestra que se procesó en este equipo, con la huella corta y el aviso de no envío', () => {
    const { container } = renderBar({ mode: 'local', shortFingerprint: SHORT });

    const badge = container.querySelector('[data-slot="dashboard-topo-source"]');
    expect(badge).toHaveAttribute('data-mode', 'local');
    expect(screen.getByText('Topografía procesada en este equipo')).toHaveAttribute('title', LOCAL_HINT);
    expect(screen.getByText(`Huella ${SHORT}`)).toBeInTheDocument();
  });

  it('modo server: muestra que la topografía está guardada en el servidor', () => {
    const { container } = renderBar({ mode: 'server' });

    expect(container.querySelector('[data-slot="dashboard-topo-source"]')).toHaveAttribute(
      'data-mode',
      'server',
    );
    expect(screen.getByText('Topografía guardada en el servidor')).toBeInTheDocument();
    expect(screen.queryByText(/^Huella /)).toBeNull();
  });

  it('modo needs_reload: muestra que la topografía está pendiente de cargar, con la huella esperada', () => {
    const { container } = renderBar({ mode: 'needs_reload', shortFingerprint: SHORT });

    expect(container.querySelector('[data-slot="dashboard-topo-source"]')).toHaveAttribute(
      'data-mode',
      'needs_reload',
    );
    expect(screen.getByText('Topografía pendiente de cargar en este equipo')).toBeInTheDocument();
    expect(screen.getByText(`Huella ${SHORT}`)).toBeInTheDocument();
  });

  it('sin la prop no hay indicador y la fila de contexto queda igual', () => {
    const { container } = renderBar();

    expect(container.querySelector('[data-slot="dashboard-topo-source"]')).toBeNull();
    expect(screen.queryByText('Topografía procesada en este equipo')).toBeNull();
    expect(screen.queryByText('Topografía guardada en el servidor')).toBeNull();
    expect(screen.queryByText('Topografía pendiente de cargar en este equipo')).toBeNull();
    expect(screen.getByText('topo_2026_11.stl')).toBeInTheDocument();
  });

  describe('selectLoadedTopoSha', () => {
    it('devuelve la huella solo con status ready', () => {
      expect(selectLoadedTopoSha({ status: 'ready', sha256: SHA })).toBe(SHA);
      expect(selectLoadedTopoSha({ status: 'ready', sha256: null })).toBeNull();
      expect(selectLoadedTopoSha({ status: 'loading', sha256: SHA })).toBeNull();
      expect(selectLoadedTopoSha({ status: 'mismatch', sha256: SHA })).toBeNull();
      expect(selectLoadedTopoSha({ status: 'idle', sha256: null })).toBeNull();
    });
  });

  describe('topoSourceFromLocalState', () => {
    beforeEach(() => {
      useLocalTopo.getState().reset();
    });

    it('modo demostración: sin indicador aunque el id sea la malla demo', () => {
      expect(topoSourceFromLocalState(DEMO_MESH_IDS.topo, null)).toBeUndefined();
      expect(topoSourceFromLocalState(DEMO_MESH_IDS.topo, SHA)).toBeUndefined();
    });

    it('demoMode verdadero: sin indicador aunque el id sea local', () => {
      expect(topoSourceFromLocalState(localMeshId(SHA), SHA, true)).toBeUndefined();
      expect(topoSourceFromLocalState(SERVER_MESH_ID, null, true)).toBeUndefined();
    });

    it('huella cargada coincide con el id: local, con la huella corta del id', () => {
      expect(topoSourceFromLocalState(localMeshId(SHA), loadedShaFor('ready'))).toEqual({
        mode: 'local',
        shortFingerprint: SHORT,
      });
    });

    it('ready con otra huella: pendiente de recarga', () => {
      expect(topoSourceFromLocalState(localMeshId(SHA), loadedShaFor('ready', OTHER_SHA))).toEqual({
        mode: 'needs_reload',
        shortFingerprint: SHORT,
      });
    });

    it('loading con la huella del id en el store: pendiente de recarga', () => {
      expect(topoSourceFromLocalState(localMeshId(SHA), loadedShaFor('loading'))).toEqual({
        mode: 'needs_reload',
        shortFingerprint: SHORT,
      });
    });

    it.each(['idle', 'loading', 'needs_reload', 'mismatch', 'error', 'unsupported'] as const)(
      'sin huella verificada (%s): pendiente de recarga',
      (status) => {
        expect(topoSourceFromLocalState(localMeshId(SHA), loadedShaFor(status))).toEqual({
          mode: 'needs_reload',
          shortFingerprint: SHORT,
        });
      },
    );

    it('topo del servidor: servidor, sin huella, aunque el store tenga una huella cargada', () => {
      expect(topoSourceFromLocalState(SERVER_MESH_ID, null)).toEqual({ mode: 'server' });
      expect(topoSourceFromLocalState(SERVER_MESH_ID, loadedShaFor('ready'))).toEqual({
        mode: 'server',
      });
    });

    it('sin topo en la sesión: no hay indicador', () => {
      expect(topoSourceFromLocalState(null, null)).toBeUndefined();
      expect(topoSourceFromLocalState(undefined, null)).toBeUndefined();
    });
  });
});
