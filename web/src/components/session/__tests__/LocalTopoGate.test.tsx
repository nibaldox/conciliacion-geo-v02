/**
 * F5.4 — puerta de recarga de la topografía local.
 * Controlador real (`createLocalTopoController`) con `FakeEngine`, catálogo en
 * memoria y `registerTopo` espiado; el componente lo obtiene por
 * `getLocalTopoController()` (sustituido aquí por esa instancia).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import i18n from 'i18next';
import es from '../../../locales/es.json';
import en from '../../../locales/en.json';

const holder = vi.hoisted(() => ({
  controller: null as null | import('../../../localTopo/controller').LocalTopoController,
  syncMounted: 0,
}));

vi.mock('../../../localTopo/controller', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../localTopo/controller')>();
  return { ...actual, getLocalTopoController: () => holder.controller! };
});

// App-level mounting tests (bottom of the file): everything heavy is replaced.
vi.mock('../../../localTopo/useTopoSync', () => ({
  useTopoSync: () => {
    holder.syncMounted += 1;
    return { sync: { state: 'idle', done: 0, total: 0 }, error: null, retry: async () => null };
  },
}));
vi.mock('../../layout/AppLayout', () => ({
  AppLayout: ({ children, banner }: { children: React.ReactNode; banner?: React.ReactNode }) => (
    <>
      {banner ? <div data-slot="app-banner">{banner}</div> : null}
      {children}
    </>
  ),
}));
vi.mock('../../ErrorBoundary', () => ({ ErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('../../../api/hooks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../api/hooks')>()),
  useSections: () => ({ data: [] }),
  useResults: () => ({ data: undefined }),
  useProcessStatus: () => ({ data: undefined }),
}));
vi.mock('../../demo/TryDemoButton', () => ({ useStartDemo: () => vi.fn() }));
vi.mock('../../lazy', () => ({
  LazyMesh3DViewer: () => <div />,
  LazyResultsTable: () => <div />,
  LazyDashboard: () => <div />,
  LazyBlastWorkspace: () => <div />,
  LazyAIReporter: () => <div />,
  LazyProfileView: () => <div />,
  LazyProfilesGrid: () => <div />,
}));
vi.mock('../../results/SectionSelector', () => ({ SectionSelector: () => <div /> }));
vi.mock('../../export/ExportBlastGate', () => ({ ExportBlastGate: () => <div /> }));

import type { LoadedTopo } from '../../../engine/contract';
import { EngineError } from '../../../engine/contract';
import { FakeEngine } from '../../../engine/fake';
import { useSession } from '../../../stores/session';
import { initialLocalTopoState, useLocalTopo } from '../../../stores/localTopo';
import {
  localMeshId,
  shortFingerprint,
  type ExpectedTopo,
  type TopoCatalog,
  type TopoLocalRegister,
  type TopoStoreEntry,
} from '../../../localTopo/contract';
import { createLocalTopoController } from '../../../localTopo/controller';
import { LocalTopoGate, gateErrorKey, isLocalTopoGateOpen } from '../LocalTopoGate';
import { topoErrorKey } from '../../../localTopo/errorKeys';
import App from '../../../App';

// ---------------------------------------------------------------------------
// Dobles
// ---------------------------------------------------------------------------

class MemoryCatalog implements TopoCatalog {
  readonly backend = 'memory' as const;
  readonly files = new Map<string, File>();
  async list(): Promise<TopoStoreEntry[]> {
    return [];
  }
  async get(): Promise<TopoStoreEntry | null> {
    return null;
  }
  async save(
    file: File,
    meta: Omit<TopoStoreEntry, 'saved_at' | 'last_used_at' | 'backend'>,
  ): Promise<TopoStoreEntry> {
    this.files.set(meta.sha256, file);
    return { ...meta, saved_at: 'x', last_used_at: 'x', backend: 'memory' };
  }
  async restore(sha256: string): Promise<File | null> {
    return this.files.get(sha256) ?? null;
  }
  async markUsed(): Promise<void> {}
  async evict(): Promise<string[]> {
    return [];
  }
  async remove(sha256: string): Promise<void> {
    this.files.delete(sha256);
  }
  async requestPersistence(): Promise<boolean> {
    return false;
  }
}

function stlFile(name: string, seed: number, faces = 4): File {
  const bytes = new Uint8Array(84 + 50 * faces);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + seed) & 0xff;
  return new File([bytes], name, { type: 'model/stl' });
}

async function fingerprintOf(file: File): Promise<LoadedTopo> {
  const engine = new FakeEngine();
  const topo = await engine.loadStl(file);
  await engine.dispose(topo.handle);
  return topo;
}

function expectedFrom(topo: LoadedTopo, filename: string): ExpectedTopo {
  return {
    sha256: topo.sha256,
    filename,
    nVertices: topo.nVertices,
    nFaces: topo.nFaces,
    sizeBytes: topo.sizeBytes,
    bounds: topo.bounds,
  };
}

const testI18n = i18n.createInstance();
void testI18n.use(initReactI18next).init({
  lng: 'es',
  resources: { es: { translation: es }, en: { translation: en } },
  initAsync: false,
});

const GATE = '[data-slot="local-topo-gate"]';
const gateNode = (root: ParentNode = document) => root.querySelector(GATE);

// ---------------------------------------------------------------------------
// Preparación
// ---------------------------------------------------------------------------

let catalog: MemoryCatalog;
let register: ReturnType<typeof vi.fn>;
let queryClient: QueryClient;
let invalidate: ReturnType<typeof vi.spyOn>;
let engine: FakeEngine;

function renderGate() {
  return render(
    <I18nextProvider i18n={testI18n}>
      <QueryClientProvider client={queryClient}>
        <LocalTopoGate />
      </QueryClientProvider>
    </I18nextProvider>,
  );
}

beforeEach(() => {
  catalog = new MemoryCatalog();
  engine = new FakeEngine();
  register = vi.fn(async (body: TopoLocalRegister) => ({
    registered: true,
    changed: true,
    invalidated: true,
    sha256: body.sha256,
  }));
  holder.controller = createLocalTopoController({
    catalog,
    registerTopo: register as never,
    getEngine: () => engine,
  });
  holder.syncMounted = 0;
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  invalidate = vi.spyOn(queryClient, 'invalidateQueries');
  useLocalTopo.setState({ ...initialLocalTopoState });
  useSession.setState({ topoMeshId: null, demoMode: false });
});

afterEach(async () => {
  cleanup();
  await holder.controller?.clear();
  useLocalTopo.setState({ ...initialLocalTopoState });
  useSession.setState({ topoMeshId: null });
});

/** Sesión de otro PC: la topografía solo existe como registro (`needs_reload`). */
async function needsReload(file: File, name = 'topo-original.stl') {
  const known = await fingerprintOf(file);
  const expected = expectedFrom(known, name);
  await act(async () => {
    await holder.controller!.restore(expected);
  });
  return expected;
}

// ---------------------------------------------------------------------------
// Pruebas
// ---------------------------------------------------------------------------

describe('LocalTopoGate', () => {
  it.each(['idle', 'loading', 'ready', 'error', 'unsupported'] as const)(
    'en estado %s no deja ningún nodo en el DOM',
    (status) => {
      useLocalTopo.setState({ status });
      const { container } = renderGate();
      expect(gateNode(container)).toBeNull();
      expect(container.innerHTML).toBe('');
    },
  );

  it('needs_reload muestra el nombre y la huella corta, y el botón Cargar archivo', async () => {
    const expected = await needsReload(stlFile('a.stl', 1));
    renderGate();

    const gate = gateNode()!;
    expect(gate).not.toBeNull();
    expect(gate.getAttribute('data-state')).toBe('needs_reload');
    expect(screen.getByText(es.localTopo.reload.title)).toBeTruthy();
    const body = gate.textContent ?? '';
    expect(body).toContain('«topo-original.stl»');
    expect(body).toContain(shortFingerprint(expected.sha256));
    expect(body).not.toContain(expected.sha256);
    expect(screen.getByRole('button', { name: 'Cargar archivo' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: es.localTopo.reload.replace })).toBeNull();
  });

  it('archivo correcto → ready, la puerta desaparece, sin PUT ni invalidaciones', async () => {
    const good = stlFile('mi-copia.stl', 1);
    await needsReload(good);
    renderGate();

    await userEvent.upload(gateNode()!.querySelector('input[type="file"]') as HTMLInputElement, good);

    await waitFor(() => expect(useLocalTopo.getState().status).toBe('ready'));
    await waitFor(() => expect(gateNode()).toBeNull());
    expect(register).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('archivo con otra huella → mismatch, no se adopta, sin PUT y sin reemplazo automático', async () => {
    const expected = await needsReload(stlFile('a.stl', 1));
    renderGate();

    await userEvent.upload(
      gateNode()!.querySelector('input[type="file"]') as HTMLInputElement,
      stlFile('otro.stl', 7),
    );

    await waitFor(() => expect(gateNode()?.getAttribute('data-state')).toBe('mismatch'));
    expect(useLocalTopo.getState().handle).toBeNull();
    expect(useSession.getState().topoMeshId).toBe(localMeshId(expected.sha256));
    expect(register).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    const text = gateNode()!.textContent ?? '';
    expect(text).toContain(shortFingerprint(expected.sha256));
    expect(text).toContain('El archivo no coincide con la topografía de la sesión');
    // La huella del archivo elegido (no «—») aparece en lugar de la esperada.
    const otherSha = (await fingerprintOf(stlFile('otro.stl', 7))).sha256;
    expect(text).toContain(`huella ${shortFingerprint(otherSha)} en lugar de ${shortFingerprint(expected.sha256)}`);
    expect(text).not.toContain('huella — en lugar');
    expect(screen.getByRole('button', { name: es.localTopo.reload.replace })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cargar archivo' })).toBeTruthy();
  });

  it('confirmar el reemplazo hace un PUT nuevo, invalida y pasa a ready', async () => {
    const expected = await needsReload(stlFile('a.stl', 1));
    const other = stlFile('otro.stl', 7);
    const otherSha = (await fingerprintOf(other)).sha256;
    renderGate();
    await userEvent.upload(gateNode()!.querySelector('input[type="file"]') as HTMLInputElement, other);
    await waitFor(() => expect(gateNode()?.getAttribute('data-state')).toBe('mismatch'));
    expect(register).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: es.localTopo.reload.replace }));

    await waitFor(() => expect(useLocalTopo.getState().status).toBe('ready'));
    expect(register).toHaveBeenCalledTimes(1);
    const [body, options] = register.mock.calls[0] as [TopoLocalRegister, { replace: boolean }];
    expect(body.sha256).toBe(otherSha);
    expect(body.sha256).not.toBe(expected.sha256);
    expect(options.replace).toBe(false);
    expect(useSession.getState().topoMeshId).toBe(localMeshId(otherSha));
    const keys = invalidate.mock.calls.map((call: unknown[]) => JSON.stringify((call[0] as { queryKey: unknown }).queryKey));
    for (const key of [
      'meshes',
      'recent-sessions',
      'process-status',
      'sections',
      'results',
      'profile',
      'design-achievement',
      'proposed-compliance',
      'blast-correlation',
      'blast-damage-model',
      'horizontal-deviation-mesh',
      'export-levels',
    ]) {
      expect(keys).toContain(JSON.stringify([key]));
    }
    await waitFor(() => expect(gateNode()).toBeNull());
  });

  describe('el reemplazo decide con el resultado de su corrida (W10C-01)', () => {
    async function openMismatch() {
      await needsReload(stlFile('a.stl', 1));
      renderGate();
      await userEvent.upload(gateNode()!.querySelector('input[type="file"]') as HTMLInputElement, stlFile('otro.stl', 7));
      await waitFor(() => expect(gateNode()?.getAttribute('data-state')).toBe('mismatch'));
      invalidate.mockClear();
      return screen.getByRole('button', { name: es.localTopo.reload.replace });
    }

    it.each(['superseded', 'aborted'] as const)(
      'con %s no invalida aunque el store quede en ready de otra topografía',
      async (status) => {
        const replace = await openMismatch();
        const loadFile = vi.spyOn(holder.controller!, 'loadFile').mockImplementation(async () => {
          useLocalTopo.setState({ status: 'ready' });
          return { status };
        });
        await userEvent.click(replace);
        await waitFor(() => expect(loadFile).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(screen.queryByRole('button', { name: es.localTopo.reload.replace })).toBeNull());
        expect(invalidate).not.toHaveBeenCalled();
      },
    );

    it('con error no invalida', async () => {
      const replace = await openMismatch();
      const loadFile = vi.spyOn(holder.controller!, 'loadFile').mockResolvedValue({
        status: 'error',
        error: { code: 'registration_failed', message: 'x' },
      });
      await userEvent.click(replace);
      await waitFor(() => expect(loadFile).toHaveBeenCalledTimes(1));
      expect(invalidate).not.toHaveBeenCalled();
    });

    it('con ready invalida usando el resultado, aunque el store ya no esté en ready', async () => {
      const replace = await openMismatch();
      const info = await fingerprintOf(stlFile('otro.stl', 7));
      const loadFile = vi.spyOn(holder.controller!, 'loadFile').mockImplementation(async () => {
        useLocalTopo.setState({ status: 'needs_reload' });
        return { status: 'ready', info };
      });
      await userEvent.click(replace);
      await waitFor(() => expect(loadFile).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(invalidate).toHaveBeenCalled());
      const keys = invalidate.mock.calls.map((call: unknown[]) => JSON.stringify((call[0] as { queryKey: unknown }).queryKey));
      expect(keys).toContain(JSON.stringify(['meshes']));
      expect(keys).toContain(JSON.stringify(['process-status']));
    });
  });

  it('el reemplazo invalida también en modo demo (force) las consultas dependientes de secciones', async () => {
    await needsReload(stlFile('a.stl', 1));
    useSession.setState({ demoMode: true });
    renderGate();
    await userEvent.upload(gateNode()!.querySelector('input[type="file"]') as HTMLInputElement, stlFile('otro.stl', 7));
    await waitFor(() => expect(gateNode()?.getAttribute('data-state')).toBe('mismatch'));
    invalidate.mockClear();

    await userEvent.click(screen.getByRole('button', { name: es.localTopo.reload.replace }));

    await waitFor(() => expect(useLocalTopo.getState().status).toBe('ready'));
    const keys = invalidate.mock.calls.map((call: unknown[]) => JSON.stringify((call[0] as { queryKey: unknown }).queryKey));
    expect(keys).toContain(JSON.stringify(['process-status']));
    expect(keys).toContain(JSON.stringify(['design-achievement']));
  });

  it('un doble clic en el mismo turno registra una sola vez', async () => {
    await needsReload(stlFile('a.stl', 1));
    renderGate();
    await userEvent.upload(gateNode()!.querySelector('input[type="file"]') as HTMLInputElement, stlFile('otro.stl', 7));
    await waitFor(() => expect(gateNode()?.getAttribute('data-state')).toBe('mismatch'));
    const button = screen.getByRole('button', { name: es.localTopo.reload.replace });

    await act(async () => {
      button.click();
      button.click();
    });

    await waitFor(() => expect(useLocalTopo.getState().status).toBe('ready'));
    expect(register).toHaveBeenCalledTimes(1);
  });

  it('el archivo candidato vive en el controlador: al cambiar de registro ya no se ofrece reemplazar', async () => {
    await needsReload(stlFile('a.stl', 1));
    renderGate();
    await userEvent.upload(gateNode()!.querySelector('input[type="file"]') as HTMLInputElement, stlFile('otro.stl', 7));
    await waitFor(() => expect(gateNode()?.getAttribute('data-state')).toBe('mismatch'));
    expect(screen.getByRole('button', { name: es.localTopo.reload.replace })).toBeTruthy();

    await act(async () => {
      await holder.controller!.clear();
    });
    await needsReload(stlFile('b.stl', 2), 'b.stl');

    expect(useLocalTopo.getState().candidate ?? null).toBeNull();
    expect(screen.queryByRole('button', { name: es.localTopo.reload.replace })).toBeNull();
  });

  it('un mismatch sin archivo elegido (bytes del catálogo alterados) no ofrece reemplazar', async () => {
    const original = stlFile('a.stl', 1);
    const expected = await needsReload(original);
    catalog.files.set(expected.sha256, stlFile('alterado.stl', 9));
    await act(async () => {
      await holder.controller!.restore(expected);
    });
    expect(useLocalTopo.getState().status).toBe('mismatch');
    renderGate();

    expect(gateNode()?.getAttribute('data-state')).toBe('mismatch');
    expect(screen.queryByRole('button', { name: es.localTopo.reload.replace })).toBeNull();
    expect(screen.getByRole('button', { name: 'Cargar archivo' })).toBeTruthy();
  });

  it('un archivo corregido tras un mismatch adopta y cierra la puerta', async () => {
    const good = stlFile('a.stl', 1);
    await needsReload(good);
    renderGate();
    const input = () => gateNode()!.querySelector('input[type="file"]') as HTMLInputElement;
    await userEvent.upload(input(), stlFile('otro.stl', 7));
    await waitFor(() => expect(gateNode()?.getAttribute('data-state')).toBe('mismatch'));

    await userEvent.upload(input(), good);

    await waitFor(() => expect(useLocalTopo.getState().status).toBe('ready'));
    expect(register).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('un error que acompaña a needs_reload (reemplazo fallido) se muestra con su texto traducido', async () => {
    const expected = await needsReload(stlFile('a.stl', 1));
    act(() => {
      useLocalTopo.setState({ error: { code: 'invalid_stl', message: 'texto provisional' } });
    });
    renderGate();

    const text = gateNode()!.textContent ?? '';
    expect(text).toContain(es.localTopo.error.invalid_stl);
    expect(text).not.toContain('texto provisional');
    expect(text).toContain(shortFingerprint(expected.sha256));
  });

  it.each([
    'cutter_version_mismatch',
    'topo_server_mesh_exists',
    'profile_body_too_large',
    'profile_batch_invalid',
    'topo_local_not_registered',
    'profile_rejected',
    'plan_grid_spec_mismatch',
    'plan_grid_invalid',
  ] as const)('el código de sincronización %s se muestra con su texto propio, no con el provisional', async (code) => {
    await needsReload(stlFile('a.stl', 1));
    act(() => {
      useLocalTopo.setState({ error: { code, message: 'texto provisional' } });
    });
    renderGate();

    const text = gateNode()!.textContent ?? '';
    expect(text).toContain(es.localTopo.sync.error[code]);
    expect(text).not.toContain(es.localTopo.error.generic);
    expect(text).not.toContain('texto provisional');
  });

  it('un código interno se muestra con el texto genérico', async () => {
    await needsReload(stlFile('a.stl', 1));
    act(() => {
      useLocalTopo.setState({ error: { code: 'internal', message: 'texto provisional' } });
    });
    renderGate();
    expect(gateNode()!.textContent ?? '').toContain(es.localTopo.error.generic);
  });

  it('un error al verificar con registro vigente deja la puerta abierta para reintentar', async () => {
    const good = stlFile('a.stl', 1);
    const expected = await needsReload(good);
    renderGate();
    const failing = vi.spyOn(engine, 'loadStl').mockRejectedValueOnce(new EngineError('invalid_stl'));

    await userEvent.upload(
      gateNode()!.querySelector('input[type="file"]') as HTMLInputElement,
      stlFile('mala.stl', 3),
    );

    await waitFor(() => expect(useLocalTopo.getState().status).toBe('error'));
    const gate = gateNode()!;
    expect(gate).not.toBeNull();
    expect(gate.getAttribute('data-state')).toBe('error');
    const text = gate.textContent ?? '';
    expect(text).toContain(es.localTopo.error.invalid_stl);
    expect(text).toContain(shortFingerprint(expected.sha256));
    expect(screen.getByRole('button', { name: 'Cargar archivo' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: es.localTopo.reload.replace })).toBeNull();

    failing.mockRestore();
    await userEvent.upload(gateNode()!.querySelector('input[type="file"]') as HTMLInputElement, good);
    await waitFor(() => expect(useLocalTopo.getState().status).toBe('ready'));
    await waitFor(() => expect(gateNode()).toBeNull());
  });

  it('un error sin registro vigente (expected null) no abre la puerta', () => {
    useLocalTopo.setState({ status: 'error', expected: null, error: { code: 'invalid_stl', message: 'x' } });
    const { container } = renderGate();
    expect(gateNode(container)).toBeNull();
  });

  it('la puerta se cierra si el estado vuelve a reposo', async () => {
    await needsReload(stlFile('a.stl', 1));
    renderGate();
    expect(gateNode()).not.toBeNull();

    await act(async () => {
      await holder.controller!.clear();
    });

    expect(gateNode()).toBeNull();
  });

  it('muestra los textos en inglés con el idioma en', async () => {
    await needsReload(stlFile('a.stl', 1));
    await testI18n.changeLanguage('en');
    try {
      renderGate();
      expect(screen.getByRole('button', { name: 'Load file' })).toBeTruthy();
      expect(screen.getByText(en.localTopo.reload.title)).toBeTruthy();
    } finally {
      await testI18n.changeLanguage('es');
    }
  });
});

describe('isLocalTopoGateOpen', () => {
  const expected = { sha256: 'a'.repeat(64) } as ExpectedTopo;
  it.each([
    ['needs_reload', expected, true],
    ['mismatch', expected, true],
    ['error', expected, true],
    ['error', null, false],
    ['needs_reload', null, false],
    ['idle', expected, false],
    ['loading', expected, false],
    ['ready', expected, false],
    ['unsupported', expected, false],
  ] as const)('status %s con expected %j → %s', (status, exp, open) => {
    expect(isLocalTopoGateOpen({ status, expected: exp })).toBe(open);
  });
});

describe('gateErrorKey', () => {
  it.each([
    ['unsupported_format', 'localTopo.error.unsupported_format'],
    ['invalid_stl', 'localTopo.error.invalid_stl'],
    ['out_of_memory', 'localTopo.error.out_of_memory'],
    ['engine_unavailable', 'localTopo.error.engine_unavailable'],
  ])('%s tiene clave propia', (code, key) => {
    expect(gateErrorKey(code)).toBe(key);
  });

  it.each([
    'topo_fingerprint_mismatch',
    'cutter_version_mismatch',
    'profile_body_too_large',
    'profile_batch_invalid',
    'topo_local_not_registered',
    'profile_rejected',
    'plan_grid_spec_mismatch',
    'plan_grid_invalid',
  ])('el código de sincronización %s tiene clave propia bajo localTopo.sync.error', (code) => {
    if (code === 'topo_fingerprint_mismatch') {
      // En la puerta lo explica `localTopo.reload.mismatch`; la clave existe para otros usos.
      expect(gateErrorKey(code)).toBeNull();
      return;
    }
    expect(gateErrorKey(code)).toBe(`localTopo.sync.error.${code}`);
  });

  it.each(['sync_failed', 'registration_failed', 'internal', 'algo_desconocido'])(
    'el código %s usa el texto genérico',
    (code) => {
      expect(gateErrorKey(code)).toBe('localTopo.error.generic');
    },
  );

  it('F68A-04: topo_server_mesh_exists (409 al usar este archivo) usa su clave propia, no la genérica', () => {
    expect(gateErrorKey('topo_server_mesh_exists')).toBe('localTopo.sync.error.topo_server_mesh_exists');
  });

  it('F68B-05: topo_profiles_missing y process_running salen de la tabla única de códigos', () => {
    expect(gateErrorKey('topo_profiles_missing')).toBe('localTopo.process.blocked');
    expect(gateErrorKey('process_running')).toBe(topoErrorKey('process_running'));
  });

  it('topo_fingerprint_mismatch no pinta error aparte (lo cubre localTopo.reload.mismatch)', () => {
    expect(gateErrorKey('topo_fingerprint_mismatch')).toBeNull();
  });

  it('todas las claves devueltas existen en es.json y en.json', () => {
    const lookup = (dict: unknown, key: string) =>
      key.split('.').reduce<unknown>((acc, part) => (acc as Record<string, unknown> | undefined)?.[part], dict);
    for (const code of [
      'unsupported_format',
      'invalid_stl',
      'out_of_memory',
      'engine_unavailable',
      'cutter_version_mismatch',
      'profile_body_too_large',
      'profile_batch_invalid',
      'topo_local_not_registered',
      'profile_rejected',
      'plan_grid_spec_mismatch',
      'plan_grid_invalid',
      'topo_server_mesh_exists',
      'topo_profiles_missing',
      'process_running',
      'internal',
    ]) {
      const key = gateErrorKey(code)!;
      expect(typeof lookup(es, key)).toBe('string');
      expect(typeof lookup(en, key)).toBe('string');
    }
  });
});

describe('montaje en App', () => {
  function renderApp() {
    return render(
      <I18nextProvider i18n={testI18n}>
        <App />
      </I18nextProvider>,
    );
  }

  it('muestra la puerta dentro del árbol cuando la topografía está pendiente de recarga', async () => {
    await needsReload(stlFile('a.stl', 1));
    renderApp();
    expect(gateNode()).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Cargar archivo' })).toBeTruthy();
  });

  it('sin topografía local no hay puerta ni sincronización', () => {
    renderApp();
    expect(gateNode()).toBeNull();
    expect(holder.syncMounted).toBe(0);
  });

  it('con la topografía lista monta useTopoSync dentro del QueryClientProvider de App', async () => {
    useLocalTopo.setState({ status: 'ready' });
    renderApp();
    expect(holder.syncMounted).toBeGreaterThan(0);
    expect(gateNode()).toBeNull();
  });

  describe('aviso de topografía solo en memoria', () => {
    const NOTICE = '[data-slot="topo-storage-notice"]';
    const memoryOnly = () =>
      useLocalTopo.setState({
        status: 'ready',
        persisted: 'memory_only',
        persistReason: 'storage_unavailable',
      });

    it('con ready + memory_only se muestra el aviso (una sola vez) y la puerta sigue cerrada', () => {
      memoryOnly();
      renderApp();
      expect(document.querySelectorAll(NOTICE)).toHaveLength(1);
      expect(screen.getByText(es.localTopo.storage.unavailable)).toBeTruthy();
      expect(gateNode()).toBeNull();
    });

    it('con la topografía guardada o aún escribiéndose no hay aviso', () => {
      useLocalTopo.setState({ status: 'ready', persisted: 'stored' });
      const { unmount } = renderApp();
      expect(document.querySelector(NOTICE)).toBeNull();
      unmount();
      useLocalTopo.setState({ status: 'ready', persisted: 'pending' });
      renderApp();
      expect(document.querySelector(NOTICE)).toBeNull();
    });
  });

  describe('modo aiFirst', () => {
    beforeEach(() => {
      vi.stubEnv('VITE_AI_CHAT', 'true');
      vi.stubEnv('VITE_AI_FIRST', 'true');
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      // Un espía del prototipo no puede sobrevivir a su prueba, aunque esta falle a mitad (W8C2-02).
      expect(vi.isMockFunction(QueryClient.prototype.invalidateQueries)).toBe(false);
    });

    it('en reposo no deja el contenedor app-banner en el DOM', () => {
      renderApp();
      expect(document.querySelector('[data-slot="app-banner"]')).toBeNull();
    });

    it('con la topografía lista tampoco hay app-banner', () => {
      useLocalTopo.setState({ status: 'ready' });
      renderApp();
      expect(document.querySelector('[data-slot="app-banner"]')).toBeNull();
    });

    it('flujo completo: la puerta se desmonta durante loading y el reemplazo sigue ofrecido con el archivo elegido', async () => {
      await needsReload(stlFile('a.stl', 1));
      const loadFile = vi.spyOn(holder.controller!, 'loadFile');
      const other = stlFile('otro.stl', 7);
      const otherSha = (await fingerprintOf(other)).sha256;
      // App crea su propio QueryClient: se espía el prototipo.
      const appInvalidate = vi.spyOn(QueryClient.prototype, 'invalidateQueries');
      let unsubscribe: () => void = () => {};
      try {
        renderApp();
        // Durante `loading` el banner desaparece y la puerta se desmonta.
        let unmountedDuringLoading = false;
        unsubscribe = useLocalTopo.subscribe((st) => {
          if (st.status === 'loading' && document.querySelector(GATE) === null) unmountedDuringLoading = true;
        });
        await userEvent.upload(gateNode()!.querySelector('input[type="file"]') as HTMLInputElement, other);
        await waitFor(() => expect(gateNode()?.getAttribute('data-state')).toBe('mismatch'));
        unsubscribe();
        expect(unmountedDuringLoading).toBe(true);
        expect(useLocalTopo.getState().candidate?.file).toBe(other);

        const replace = screen.getByRole('button', { name: es.localTopo.reload.replace });
        appInvalidate.mockClear();
        await userEvent.click(replace);

        await waitFor(() => expect(useLocalTopo.getState().status).toBe('ready'));
        expect(loadFile).toHaveBeenCalledTimes(1);
        expect(loadFile.mock.calls[0][0]).toBe(other);
        expect(register).toHaveBeenCalledTimes(1);
        expect((register.mock.calls[0][0] as TopoLocalRegister).sha256).toBe(otherSha);
        const keys = appInvalidate.mock.calls.map((call: unknown[]) => JSON.stringify((call[0] as { queryKey: unknown }).queryKey));
        for (const key of ['meshes', 'recent-sessions', 'design-achievement', 'blast-damage-model']) {
          expect(keys).toContain(JSON.stringify([key]));
        }
      } finally {
        unsubscribe();
        appInvalidate.mockRestore();
      }
    });

    it('el aviso de solo memoria va en el banner, una sola vez', () => {
      useLocalTopo.setState({
        status: 'ready',
        persisted: 'memory_only',
        persistReason: 'storage_unavailable',
      });
      renderApp();
      const slot = document.querySelector('[data-slot="app-banner"]');
      expect(slot).not.toBeNull();
      expect(slot!.querySelectorAll('[data-slot="topo-storage-notice"]')).toHaveLength(1);
      expect(document.querySelectorAll('[data-slot="topo-storage-notice"]')).toHaveLength(1);
    });

    it('con la puerta abierta el banner la contiene en un contenedor con separación', async () => {
      await needsReload(stlFile('a.stl', 1));
      renderApp();
      const slot = document.querySelector('[data-slot="app-banner"]');
      expect(slot).not.toBeNull();
      expect(slot!.querySelector(GATE)).not.toBeNull();
      const wrapper = slot!.firstElementChild!;
      expect(wrapper.classList.contains('flex')).toBe(true);
      expect(wrapper.classList.contains('flex-col')).toBe(true);
      expect(wrapper.classList.contains('gap-2')).toBe(true);
      expect(wrapper.contains(gateNode())).toBe(true);
    });
  });
});

