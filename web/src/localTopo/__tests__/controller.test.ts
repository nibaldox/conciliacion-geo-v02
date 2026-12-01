/**
 * F2.4 — controlador y store de la topografía local (C11).
 * Motor: `FakeEngine` (envuelto para registrar el orden de llamadas). Almacén:
 * catálogo falso en memoria. La API se inyecta con `registerTopo`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EngineError, type EngineCallOptions, type LoadedTopo } from '../../engine/contract';
import { FakeEngine } from '../../engine/fake';
import { setEngine } from '../../engine';
import { useSession } from '../../stores/session';
import { TopoStoreError, UPLOAD_TO_SERVER_STORAGE_KEY, localMeshId } from '../contract';
import type {
  ExpectedTopo,
  TopoCatalog,
  TopoLocalRegister,
  TopoStoreEntry,
} from '../contract';
import {
  createLocalTopoController,
  type LocalTopoController,
  type RegisterTopoFn,
} from '../controller';
import { initialLocalTopoState, manualUploadAvailable, useLocalTopo } from '../../stores/localTopo';

// ---------------------------------------------------------------------------
// Dobles
// ---------------------------------------------------------------------------

type Log = string[];

class SpyEngine extends FakeEngine {
  constructor(private readonly log: Log) {
    super();
  }
  failWith: EngineError | null = null;
  /** Se ejecuta al empezar cada `dispose` (permite cancelar o frenar la liberación). */
  onDispose: ((handle: number) => Promise<void> | void) | null = null;

  override async loadStl(file: File, o?: EngineCallOptions): Promise<LoadedTopo> {
    this.log.push(`load:${file.name}`);
    if (this.failWith) throw this.failWith;
    const topo = await super.loadStl(file, o);
    this.log.push(`loaded:${topo.handle}`);
    return topo;
  }

  override async dispose(handle: number): Promise<void> {
    this.log.push(`dispose:${handle}`);
    await this.onDispose?.(handle);
    this.log.push(`disposed:${handle}`);
    return super.dispose(handle);
  }
}

class FakeCatalog implements TopoCatalog {
  readonly backend = 'memory' as const;
  readonly files = new Map<string, File>();
  saveError: Error | null = null;
  constructor(private readonly log: Log) {}

  async list(): Promise<TopoStoreEntry[]> {
    return [];
  }
  async get(): Promise<TopoStoreEntry | null> {
    return null;
  }
  async save(
    file: File,
    meta: Omit<TopoStoreEntry, 'saved_at' | 'last_used_at' | 'backend'>,
    pin?: string | null,
  ): Promise<TopoStoreEntry> {
    this.log.push(`save:${meta.sha256.slice(0, 8)}${pin ? `:pin` : ''}`);
    if (this.saveError) throw this.saveError;
    this.files.set(meta.sha256, file);
    return { ...meta, saved_at: 'x', last_used_at: 'x', backend: 'memory' };
  }
  async restore(sha256: string): Promise<File | null> {
    this.log.push(`restore:${sha256.slice(0, 8)}`);
    return this.files.get(sha256) ?? null;
  }
  async markUsed(sha256: string): Promise<void> {
    this.log.push(`markUsed:${sha256.slice(0, 8)}`);
  }
  async evict(): Promise<string[]> {
    return [];
  }
  async remove(sha256: string): Promise<void> {
    this.log.push(`remove:${sha256.slice(0, 8)}`);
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

function expectedFrom(topo: LoadedTopo, filename = 'topo.stl'): ExpectedTopo {
  return {
    sha256: topo.sha256,
    filename,
    nVertices: topo.nVertices,
    nFaces: topo.nFaces,
    sizeBytes: topo.sizeBytes,
    bounds: topo.bounds,
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

// ---------------------------------------------------------------------------
// Preparación
// ---------------------------------------------------------------------------

let log: Log;
let engine: SpyEngine;
let catalog: FakeCatalog;
let register: ReturnType<typeof vi.fn<RegisterTopoFn>>;
let controller: LocalTopoController;
let detach: () => void;

beforeEach(() => {
  log = [];
  engine = new SpyEngine(log);
  setEngine(engine);
  catalog = new FakeCatalog(log);
  register = vi.fn<RegisterTopoFn>(async (body) => {
    log.push(`put:${body.sha256.slice(0, 8)}`);
    return { registered: true, changed: true, invalidated: false };
  });
  useLocalTopo.getState().reset();
  useSession.getState().reset();
  controller = createLocalTopoController({ catalog, registerTopo: register });
  detach = controller.attach();
});

afterEach(() => {
  detach();
  setEngine(null);
});

/** Carga un archivo y devuelve su huella (usa un motor aparte para no ensuciar el registro). */
async function fingerprintOf(file: File): Promise<LoadedTopo> {
  return new FakeEngine().loadStl(file);
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

describe('store de la topografía local', () => {
  it('inicia en reposo con heatmapSync idle', () => {
    const s = useLocalTopo.getState();
    expect(s.status).toBe('idle');
    expect(s.heatmapSync).toBe('idle');
    expect(s.sync).toEqual({ state: 'idle', done: 0, total: 0 });
    expect(s.handle).toBeNull();
    expect(s.expected).toBeNull();
    expect(initialLocalTopoState.heatmapSync).toBe('idle');
  });

  it('setHeatmapSync cambia el estado y reset lo devuelve a idle', () => {
    useLocalTopo.getState().setHeatmapSync('preparing');
    expect(useLocalTopo.getState().heatmapSync).toBe('preparing');
    useLocalTopo.getState().reset();
    expect(useLocalTopo.getState().heatmapSync).toBe('idle');
  });

  it('manualUploadAvailable solo con unsupported_format', () => {
    expect(manualUploadAvailable(useLocalTopo.getState())).toBe(false);
    useLocalTopo.setState({ status: 'error', error: { code: 'unsupported_format', message: 'x' } });
    expect(manualUploadAvailable(useLocalTopo.getState())).toBe(true);
    useLocalTopo.setState({ status: 'error', error: { code: 'out_of_memory', message: 'x' } });
    expect(manualUploadAvailable(useLocalTopo.getState())).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// loadFile
// ---------------------------------------------------------------------------

describe('loadFile', () => {
  it('flujo feliz: motor → huella → catálogo → PUT → topoMeshId local', async () => {
    const file = stlFile('topo.stl', 1);
    const expected = await fingerprintOf(file);

    await controller.loadFile(file);

    const s = useLocalTopo.getState();
    expect(s.status).toBe('ready');
    expect(s.sha256).toBe(expected.sha256);
    expect(s.filename).toBe('topo.stl');
    expect(s.handle).toBe(s.info?.handle);
    expect(s.info?.nFaces).toBe(expected.nFaces);
    expect(s.error).toBeNull();
    expect(s.progress).toBeNull();
    expect(useSession.getState().topoMeshId).toBe(localMeshId(expected.sha256));

    const sha8 = expected.sha256.slice(0, 8);
    const steps = log.filter((l) => !l.startsWith('loaded'));
    expect(steps).toEqual(['load:topo.stl', `save:${sha8}:pin`, `put:${sha8}`]);
    // La huella fija la entrada de la sesión activa para que el LRU no la expulse.
    expect(catalog.files.get(expected.sha256)).toBe(file);
  });

  it('el PUT lleva el registro completo con la información del motor', async () => {
    const file = stlFile('topo.stl', 2, 6);
    const expected = await fingerprintOf(file);
    await controller.loadFile(file);

    expect(register).toHaveBeenCalledTimes(1);
    const [body, opts] = register.mock.calls[0] as [TopoLocalRegister, { replace: boolean }];
    expect(body).toEqual({
      sha256: expected.sha256,
      filename: 'topo.stl',
      size_bytes: file.size,
      n_vertices: expected.nVertices,
      n_faces: expected.nFaces,
      bounds: expected.bounds,
      engine: { kind: 'wasm', version: '0.1.0', fp_mode: 26 },
    });
    expect(opts).toEqual({ replace: false });
  });

  it('informa el progreso mientras carga y lo limpia al terminar', async () => {
    const seen: string[] = [];
    const unsub = useLocalTopo.subscribe((s) => {
      if (s.progress) seen.push(`${s.status}:${s.progress.phase}`);
    });
    await controller.loadFile(stlFile('topo.stl', 3));
    unsub();
    expect(seen).toContain('loading:read');
    expect(useLocalTopo.getState().progress).toBeNull();
  });

  it('cargar una segunda topografía hace dispose del motor anterior antes de crear otro', async () => {
    await controller.loadFile(stlFile('a.stl', 1));
    const first = useLocalTopo.getState().handle;
    expect(first).not.toBeNull();
    log.length = 0;

    await controller.loadFile(stlFile('b.stl', 2));

    const iDispose = log.indexOf(`dispose:${first}`);
    const iLoad = log.indexOf('load:b.stl');
    expect(iDispose).toBeGreaterThanOrEqual(0);
    expect(iDispose).toBeLessThan(iLoad);
    expect(useLocalTopo.getState().handle).not.toBe(first);
    expect(useLocalTopo.getState().filename).toBe('b.stl');
  });

  it('una carga cancelada por otra descarta su resultado y libera su motor', async () => {
    const a = controller.loadFile(stlFile('a.stl', 1));
    const b = controller.loadFile(stlFile('b.stl', 2));
    await Promise.all([a, b]);

    const s = useLocalTopo.getState();
    expect(s.status).toBe('ready');
    expect(s.filename).toBe('b.stl');
    expect(register).toHaveBeenCalledTimes(1);
    // Todo handle abierto distinto del vigente fue liberado.
    const loaded = log.filter((l) => l.startsWith('loaded:')).map((l) => l.split(':')[1]);
    const disposed = log.filter((l) => l.startsWith('dispose:')).map((l) => l.split(':')[1]);
    for (const h of loaded) {
      if (Number(h) !== s.handle) expect(disposed).toContain(h);
    }
  });

  it('error out_of_memory → status error con código y sin tocar catálogo ni servidor', async () => {
    engine.failWith = new EngineError('out_of_memory');
    await controller.loadFile(stlFile('topo.stl', 1));

    const s = useLocalTopo.getState();
    expect(s.status).toBe('error');
    expect(s.error?.code).toBe('out_of_memory');
    expect(s.error?.message).toBeTruthy();
    expect(s.handle).toBeNull();
    expect(manualUploadAvailable(s)).toBe(false);
    expect(register).not.toHaveBeenCalled();
    expect(log.some((l) => l.startsWith('save:'))).toBe(false);
    expect(useSession.getState().topoMeshId).toBeNull();
  });

  it('unsupported_format → error con código y acción de subida manual', async () => {
    await controller.loadFile(new File([new Uint8Array(200)], 'malla.txt'));

    const s = useLocalTopo.getState();
    expect(s.status).toBe('error');
    expect(s.error?.code).toBe('unsupported_format');
    expect(manualUploadAvailable(s)).toBe(true);
    expect(register).not.toHaveBeenCalled();
  });

  it('un error de cuota del catálogo no impide continuar (la topo sigue en memoria)', async () => {
    catalog.saveError = new TopoStoreError('storage_quota');
    await controller.loadFile(stlFile('topo.stl', 1));

    expect(useLocalTopo.getState().status).toBe('ready');
    expect(register).toHaveBeenCalledTimes(1);
    expect(useSession.getState().topoMeshId).toMatch(/^local:/);
  });

  it('409 topo_server_mesh_exists → error con código, sin adoptar; reintentar con replace funciona', async () => {
    register.mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 409, data: { detail: { code: 'topo_server_mesh_exists' } } },
    });
    const file = stlFile('topo.stl', 1);
    await controller.loadFile(file);

    let s = useLocalTopo.getState();
    expect(s.status).toBe('error');
    expect(s.error?.code).toBe('topo_server_mesh_exists');
    expect(s.handle).toBeNull();
    expect(useSession.getState().topoMeshId).toBeNull();
    const opened = log.filter((l) => l.startsWith('loaded:')).map((l) => l.split(':')[1]);
    expect(log).toContain(`dispose:${opened[0]}`);

    await controller.loadFile(file, { replaceServerMesh: true });
    s = useLocalTopo.getState();
    expect(s.status).toBe('ready');
    const [, opts] = register.mock.calls[1];
    expect(opts).toEqual({ replace: true });
  });

  it('cancelar con AbortSignal limpia el estado y libera el motor', async () => {
    const ac = new AbortController();
    const p = controller.loadFile(stlFile('topo.stl', 1), { signal: ac.signal });
    ac.abort();
    await p;

    const s = useLocalTopo.getState();
    expect(s.status).toBe('idle');
    expect(s.handle).toBeNull();
    expect(s.error).toBeNull();
    expect(s.progress).toBeNull();
    expect(register).not.toHaveBeenCalled();
    expect(useSession.getState().topoMeshId).toBeNull();
  });

  it('cancelar después de cargar (antes del PUT) también libera el motor', async () => {
    const ac = new AbortController();
    catalog.save = async (_file, meta) => {
      ac.abort();
      return { ...meta, saved_at: 'x', last_used_at: 'x', backend: 'memory' } satisfies TopoStoreEntry;
    };
    await controller.loadFile(stlFile('topo.stl', 1), { signal: ac.signal });

    expect(useLocalTopo.getState().status).toBe('idle');
    expect(register).not.toHaveBeenCalled();
    const opened = log.filter((l) => l.startsWith('loaded:')).map((l) => l.split(':')[1]);
    expect(log).toContain(`dispose:${opened[0]}`);
  });
});

// ---------------------------------------------------------------------------
// clear
// ---------------------------------------------------------------------------

describe('clear', () => {
  it('hace dispose del motor, vuelve a idle y suelta el topoMeshId local', async () => {
    await controller.loadFile(stlFile('topo.stl', 1));
    const handle = useLocalTopo.getState().handle;
    useLocalTopo.getState().setHeatmapSync('preparing');

    await controller.clear();

    expect(log).toContain(`dispose:${handle}`);
    const s = useLocalTopo.getState();
    expect(s).toMatchObject({ status: 'idle', handle: null, sha256: null, info: null, error: null });
    expect(s.heatmapSync).toBe('idle');
    expect(useSession.getState().topoMeshId).toBeNull();
  });

  it('no toca un topoMeshId que no es local', async () => {
    useSession.getState().setTopoMeshId('abc123');
    await controller.clear();
    expect(useSession.getState().topoMeshId).toBe('abc123');
  });

  it('conserva el interruptor uploadToServer', async () => {
    useLocalTopo.setState({ uploadToServer: true });
    await controller.clear();
    expect(useLocalTopo.getState().uploadToServer).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// restore
// ---------------------------------------------------------------------------

describe('restore', () => {
  it('con la huella en el catálogo → ready sin llamar al servidor', async () => {
    const file = stlFile('topo.stl', 1);
    const known = await fingerprintOf(file);
    catalog.files.set(known.sha256, file);

    await controller.restore(expectedFrom(known));

    const s = useLocalTopo.getState();
    expect(s.status).toBe('ready');
    expect(s.sha256).toBe(known.sha256);
    expect(s.expected?.sha256).toBe(known.sha256);
    expect(s.handle).not.toBeNull();
    expect(register).not.toHaveBeenCalled();
    expect(useSession.getState().topoMeshId).toBe(localMeshId(known.sha256));
    expect(log).toContain(`markUsed:${known.sha256.slice(0, 8)}`);
  });

  it('sin la huella en el catálogo → needs_reload y conserva expected', async () => {
    const known = await fingerprintOf(stlFile('topo.stl', 1));
    const expected = expectedFrom(known);

    await controller.restore(expected);

    const s = useLocalTopo.getState();
    expect(s.status).toBe('needs_reload');
    expect(s.expected).toEqual(expected);
    expect(s.handle).toBeNull();
    expect(log.some((l) => l.startsWith('load:'))).toBe(false);
  });

  it('bytes del catálogo con otra huella → mismatch, no se adopta y se descarta la entrada', async () => {
    const known = await fingerprintOf(stlFile('topo.stl', 1));
    const other = stlFile('topo.stl', 99);
    catalog.files.set(known.sha256, other); // contenido corrupto bajo la huella esperada

    await controller.restore(expectedFrom(known));

    const s = useLocalTopo.getState();
    expect(s.status).toBe('mismatch');
    expect(s.handle).toBeNull();
    expect(useSession.getState().topoMeshId).toBeNull();
    const opened = log.filter((l) => l.startsWith('loaded:')).map((l) => l.split(':')[1]);
    expect(log).toContain(`dispose:${opened[0]}`);
    expect(catalog.files.has(known.sha256)).toBe(false);
  });

  it('un fallo del catálogo equivale a no tener la huella', async () => {
    const known = await fingerprintOf(stlFile('topo.stl', 1));
    catalog.restore = async () => {
      throw new TopoStoreError('storage_unavailable');
    };
    await controller.restore(expectedFrom(known));
    expect(useLocalTopo.getState().status).toBe('needs_reload');
  });

  it('restaurar hace dispose del motor anterior', async () => {
    await controller.loadFile(stlFile('a.stl', 1));
    const first = useLocalTopo.getState().handle;
    const known = await fingerprintOf(stlFile('b.stl', 2));
    await controller.restore(expectedFrom(known));
    expect(log).toContain(`dispose:${first}`);
  });
});

// ---------------------------------------------------------------------------
// verifyAndAdopt
// ---------------------------------------------------------------------------

describe('verifyAndAdopt', () => {
  it('misma huella que expected → ready, se guarda en el catálogo y no se vuelve a registrar', async () => {
    const file = stlFile('topo.stl', 1);
    const known = await fingerprintOf(file);
    await controller.restore(expectedFrom(known)); // → needs_reload
    expect(useLocalTopo.getState().status).toBe('needs_reload');

    await controller.verifyAndAdopt(file);

    const s = useLocalTopo.getState();
    expect(s.status).toBe('ready');
    expect(s.sha256).toBe(known.sha256);
    expect(catalog.files.get(known.sha256)).toBe(file);
    expect(register).not.toHaveBeenCalled();
    expect(useSession.getState().topoMeshId).toBe(localMeshId(known.sha256));
  });

  it('huella distinta de expected → mismatch y no se adopta', async () => {
    const known = await fingerprintOf(stlFile('topo.stl', 1));
    await controller.restore(expectedFrom(known));

    await controller.verifyAndAdopt(stlFile('otra.stl', 7));

    const s = useLocalTopo.getState();
    expect(s.status).toBe('mismatch');
    expect(s.handle).toBeNull();
    expect(s.expected?.sha256).toBe(known.sha256);
    expect(s.error?.code).toBe('topo_fingerprint_mismatch');
    expect(useSession.getState().topoMeshId).toBeNull();
    expect(log.some((l) => l.startsWith('save:'))).toBe(false);
    const opened = log.filter((l) => l.startsWith('loaded:')).map((l) => l.split(':')[1]);
    expect(log).toContain(`dispose:${opened[0]}`);
  });

  it('sin expected previo es un error interno y no adopta nada', async () => {
    await controller.verifyAndAdopt(stlFile('topo.stl', 1));
    const s = useLocalTopo.getState();
    expect(s.status).toBe('error');
    expect(s.error?.code).toBe('internal');
    expect(log.some((l) => l.startsWith('load:'))).toBe(false);
  });

  it('un mismatch puede corregirse con el archivo correcto', async () => {
    const good = stlFile('topo.stl', 1);
    const known = await fingerprintOf(good);
    await controller.restore(expectedFrom(known));
    await controller.verifyAndAdopt(stlFile('otra.stl', 7));
    expect(useLocalTopo.getState().status).toBe('mismatch');

    await controller.verifyAndAdopt(good);
    expect(useLocalTopo.getState().status).toBe('ready');
    expect(useLocalTopo.getState().error).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Modo demostración
// ---------------------------------------------------------------------------

describe('modo demostración', () => {
  it('entrar a demostración limpia el estado y libera el motor', async () => {
    await controller.loadFile(stlFile('topo.stl', 1));
    const handle = useLocalTopo.getState().handle;

    useSession.setState({ demoMode: true, topoMeshId: '__demo_topo__' });
    await flush();

    expect(log).toContain(`dispose:${handle}`);
    expect(useLocalTopo.getState()).toMatchObject({ status: 'idle', handle: null, sha256: null });
    // El id de demostración no es local: no se toca.
    expect(useSession.getState().topoMeshId).toBe('__demo_topo__');
  });

  it('salir de demostración limpia el estado', async () => {
    useSession.setState({ demoMode: true });
    await flush();
    useLocalTopo.setState({ status: 'needs_reload', expected: expectedFrom(await fingerprintOf(stlFile('t.stl', 1))) });

    useSession.setState({ demoMode: false });
    await flush();

    expect(useLocalTopo.getState()).toMatchObject({ status: 'idle', expected: null });
  });

  it('otros cambios de la sesión no limpian', async () => {
    await controller.loadFile(stlFile('topo.stl', 1));
    useSession.getState().setSelectedSection('S1');
    await flush();
    expect(useLocalTopo.getState().status).toBe('ready');
  });

  it('tras detach() ya no reacciona a la demostración', async () => {
    await controller.loadFile(stlFile('topo.stl', 1));
    detach();
    useSession.setState({ demoMode: true });
    await flush();
    expect(useLocalTopo.getState().status).toBe('ready');
    detach = controller.attach();
  });
});

// ---------------------------------------------------------------------------
// Correctivo C3c (R10: W3-02, W3-07)
// ---------------------------------------------------------------------------

describe('C3c / W3-02 — estados sin salida', () => {
  it('(1) cancelar verifyAndAdopt con expected → needs_reload conservando expected', async () => {
    const file = stlFile('topo.stl', 1);
    const known = await fingerprintOf(file);
    const expected = expectedFrom(known);
    await controller.restore(expected); // → needs_reload

    const ac = new AbortController();
    const p = controller.verifyAndAdopt(file, { signal: ac.signal });
    ac.abort();
    await p;

    const s = useLocalTopo.getState();
    expect(s.status).toBe('needs_reload');
    expect(s.expected).toEqual(expected);
    expect(s.handle).toBeNull();
    expect(s.error).toBeNull();
    expect(useSession.getState().topoMeshId).toBeNull();
  });

  it('(1) cancelar restore con expected → needs_reload conservando expected', async () => {
    const file = stlFile('topo.stl', 1);
    const known = await fingerprintOf(file);
    catalog.files.set(known.sha256, file);
    const expected = expectedFrom(known);

    const ac = new AbortController();
    const p = controller.restore(expected, { signal: ac.signal });
    ac.abort();
    await p;

    const s = useLocalTopo.getState();
    expect(s.status).toBe('needs_reload');
    expect(s.expected).toEqual(expected);
    expect(s.handle).toBeNull();
    expect(useSession.getState().topoMeshId).toBeNull();
  });

  it('(1) cancelar verifyAndAdopt tras el motor (al guardar en el catálogo) también vuelve a needs_reload', async () => {
    const file = stlFile('topo.stl', 1);
    const known = await fingerprintOf(file);
    const expected = expectedFrom(known);
    await controller.restore(expected);
    const ac = new AbortController();
    catalog.save = async (_f, meta) => {
      ac.abort();
      return { ...meta, saved_at: 'x', last_used_at: 'x', backend: 'memory' } satisfies TopoStoreEntry;
    };

    await controller.verifyAndAdopt(file, { signal: ac.signal });

    const s = useLocalTopo.getState();
    expect(s.status).toBe('needs_reload');
    expect(s.expected).toEqual(expected);
    expect(s.handle).toBeNull();
  });

  it('(2) cancelar un segundo loadFile sin expected suelta el topoMeshId local colgante', async () => {
    await controller.loadFile(stlFile('a.stl', 1));
    expect(useSession.getState().topoMeshId).toMatch(/^local:/);

    const ac = new AbortController();
    const p = controller.loadFile(stlFile('b.stl', 2), { signal: ac.signal });
    ac.abort();
    await p;

    const s = useLocalTopo.getState();
    expect(s.status).toBe('idle');
    expect(s.handle).toBeNull();
    expect(useSession.getState().topoMeshId).toBeNull();
  });

  it('(2) un segundo loadFile que falla sin expected suelta el topoMeshId local colgante', async () => {
    await controller.loadFile(stlFile('a.stl', 1));
    expect(useSession.getState().topoMeshId).toMatch(/^local:/);
    engine.failWith = new EngineError('out_of_memory');

    await controller.loadFile(stlFile('b.stl', 2));

    expect(useLocalTopo.getState().status).toBe('error');
    expect(useSession.getState().topoMeshId).toBeNull();
  });

  it('(2) no toca un topoMeshId del servidor al cancelar o fallar', async () => {
    useSession.getState().setTopoMeshId('abc123');
    engine.failWith = new EngineError('out_of_memory');
    await controller.loadFile(stlFile('b.stl', 2));
    expect(useSession.getState().topoMeshId).toBe('abc123');
  });

  it('(3) restore con archivo inválido en el catálogo → borra la entrada y needs_reload', async () => {
    const known = await fingerprintOf(stlFile('topo.stl', 1));
    const expected = expectedFrom(known);
    // Bytes truncados bajo la huella esperada: el motor responde invalid_stl.
    catalog.files.set(known.sha256, new File([new Uint8Array(10)], 'topo.stl'));

    await controller.restore(expected);

    const s = useLocalTopo.getState();
    expect(s.status).toBe('needs_reload');
    expect(s.expected).toEqual(expected);
    expect(s.error).toBeNull();
    expect(s.handle).toBeNull();
    expect(log).toContain(`remove:${known.sha256.slice(0, 8)}`);
    expect(catalog.files.has(known.sha256)).toBe(false);
  });

  it('(3) restore con archivo inválido y cancelado no borra la entrada', async () => {
    const known = await fingerprintOf(stlFile('topo.stl', 1));
    catalog.files.set(known.sha256, new File([new Uint8Array(10)], 'topo.stl'));
    const ac = new AbortController();
    const p = controller.restore(expectedFrom(known), { signal: ac.signal });
    ac.abort();
    await p;
    expect(catalog.files.has(known.sha256)).toBe(true);
    expect(useLocalTopo.getState().status).toBe('needs_reload');
  });

  it('(3) un fallo del motor que no culpa al archivo (memoria) sigue siendo error y conserva la entrada', async () => {
    const file = stlFile('topo.stl', 1);
    const known = await fingerprintOf(file);
    catalog.files.set(known.sha256, file);
    engine.failWith = new EngineError('out_of_memory');

    await controller.restore(expectedFrom(known));

    expect(useLocalTopo.getState().status).toBe('error');
    expect(catalog.files.has(known.sha256)).toBe(true);
  });

  it('(4) cancelar mientras se libera el motor en un mismatch de verifyAndAdopt no escribe mismatch', async () => {
    const known = await fingerprintOf(stlFile('topo.stl', 1));
    const expected = expectedFrom(known);
    await controller.restore(expected);
    const ac = new AbortController();
    engine.onDispose = () => ac.abort();

    await controller.verifyAndAdopt(stlFile('otra.stl', 7), { signal: ac.signal });

    const s = useLocalTopo.getState();
    expect(s.status).toBe('needs_reload');
    expect(s.error).toBeNull();
    expect(s.expected).toEqual(expected);
  });

  it('(4) cancelar mientras se libera el motor en un mismatch de restore no escribe mismatch', async () => {
    const known = await fingerprintOf(stlFile('topo.stl', 1));
    const expected = expectedFrom(known);
    catalog.files.set(known.sha256, stlFile('topo.stl', 99));
    const ac = new AbortController();
    engine.onDispose = () => ac.abort();

    await controller.restore(expected, { signal: ac.signal });

    const s = useLocalTopo.getState();
    expect(s.status).toBe('needs_reload');
    expect(s.error).toBeNull();
    expect(s.expected).toEqual(expected);
  });
});

describe('C3c / W3-07 — ciclo de vida y store', () => {
  it('una tercera carga espera al dispose en curso de la primera', async () => {
    await controller.loadFile(stlFile('a.stl', 1));
    const first = useLocalTopo.getState().handle;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    engine.onDispose = (h) => (h === first ? gate : undefined);

    const b = controller.loadFile(stlFile('b.stl', 2)); // empieza dispose(a), queda frenado
    await flush();
    expect(log).toContain(`dispose:${first}`);
    const c = controller.loadFile(stlFile('c.stl', 3)); // reemplaza a b
    await flush();

    expect(log).not.toContain(`disposed:${first}`);
    expect(log).not.toContain('load:c.stl');

    release();
    await Promise.all([b, c]);
    expect(log.indexOf(`disposed:${first}`)).toBeLessThan(log.indexOf('load:c.stl'));
    expect(useLocalTopo.getState().filename).toBe('c.stl');
  });

  it('quita el listener de abort de la señal externa al terminar la corrida', async () => {
    const ac = new AbortController();
    const add = vi.spyOn(ac.signal, 'addEventListener');
    const remove = vi.spyOn(ac.signal, 'removeEventListener');

    await controller.loadFile(stlFile('a.stl', 1), { signal: ac.signal });
    expect(add).toHaveBeenCalledWith('abort', expect.any(Function), expect.anything());
    const added = add.mock.calls.filter((c) => c[0] === 'abort').length;
    const removed = remove.mock.calls.filter((c) => c[0] === 'abort').length;
    expect(removed).toBe(added);
  });

  it('quita el listener también cuando la corrida falla o se reemplaza', async () => {
    const ac = new AbortController();
    const remove = vi.spyOn(ac.signal, 'removeEventListener');
    engine.failWith = new EngineError('out_of_memory');
    await controller.loadFile(stlFile('a.stl', 1), { signal: ac.signal });
    expect(remove.mock.calls.filter((c) => c[0] === 'abort').length).toBe(1);
  });

  it('setUploadToServer persiste en localStorage y reset conserva la preferencia', () => {
    localStorage.removeItem(UPLOAD_TO_SERVER_STORAGE_KEY);
    useLocalTopo.getState().setUploadToServer(true);
    expect(useLocalTopo.getState().uploadToServer).toBe(true);
    expect(localStorage.getItem(UPLOAD_TO_SERVER_STORAGE_KEY)).toBe('true');

    useLocalTopo.getState().reset();
    expect(useLocalTopo.getState().uploadToServer).toBe(true);

    useLocalTopo.getState().setUploadToServer(false);
    expect(useLocalTopo.getState().uploadToServer).toBe(false);
    expect(localStorage.getItem(UPLOAD_TO_SERVER_STORAGE_KEY)).toBeNull();
  });

  it('setUploadToServer sin almacenamiento disponible igual cambia el estado', () => {
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    try {
      expect(() => useLocalTopo.getState().setUploadToServer(true)).not.toThrow();
      expect(useLocalTopo.getState().uploadToServer).toBe(true);
    } finally {
      spy.mockRestore();
      useLocalTopo.getState().setUploadToServer(false);
    }
  });
});
