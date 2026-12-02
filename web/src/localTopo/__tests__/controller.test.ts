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
  TopoStoreBackend,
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
  /** Se ejecuta tras abrir cada archivo (permite frenar el final de `loadStl`). */
  afterLoad: ((name: string) => Promise<void> | void) | null = null;

  override async loadStl(file: File, o?: EngineCallOptions): Promise<LoadedTopo> {
    this.log.push(`load:${file.name}`);
    if (this.failWith) throw this.failWith;
    const topo = await super.loadStl(file, o);
    this.log.push(`loaded:${topo.handle}`);
    await this.afterLoad?.(file.name);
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
  /** Por defecto un respaldo que sobrevive a la recarga; `'memory'` simula un navegador sin OPFS ni IndexedDB. */
  backend: TopoStoreBackend = 'indexeddb';
  readonly files = new Map<string, File>();
  /** Huellas que el catálogo ya tenía antes de la carga (de una sesión anterior). */
  readonly known = new Set<string>();
  saveError: Error | null = null;
  /** Si se define, `save` expulsa por orden de inserción (LRU simple) hasta no superarlo, sin tocar `pin`. */
  maxEntries: number | null = null;
  /** Huellas expulsadas por el LRU de `save` o por `evict`. */
  readonly evicted: string[] = [];
  /** Argumentos de cada llamada a `evict`. */
  readonly evictCalls: Array<{ keep: number | undefined; pin: string | null | undefined }> = [];
  /** `true`: `save` lanza cuota hasta que alguien llama a `evict` (espacio liberado). */
  quotaUntilEvict = false;
  /** Se ejecuta durante `evict` (simula un cambio de topografía mientras se libera espacio). */
  onEvict: (() => Promise<unknown> | void) | null = null;
  constructor(private readonly log: Log) {}

  async list(): Promise<TopoStoreEntry[]> {
    return [];
  }
  async get(sha256: string): Promise<TopoStoreEntry | null> {
    if (!this.known.has(sha256) && !this.files.has(sha256)) return null;
    return {
      sha256,
      filename: 'x',
      size_bytes: 1,
      n_vertices: 1,
      n_faces: 1,
      bounds: { xmin: 0, xmax: 0, ymin: 0, ymax: 0, zmin: 0, zmax: 0 },
      saved_at: 'x',
      last_used_at: 'x',
      backend: this.backend,
    };
  }
  async save(
    file: File,
    meta: Omit<TopoStoreEntry, 'saved_at' | 'last_used_at' | 'backend'>,
    pin?: string | null,
  ): Promise<TopoStoreEntry> {
    this.log.push(`save:${meta.sha256.slice(0, 8)}${pin ? `:pin` : ''}`);
    if (this.saveError) throw this.saveError;
    if (this.quotaUntilEvict) throw new TopoStoreError('storage_quota');
    this.files.set(meta.sha256, file);
    if (this.maxEntries !== null) {
      for (const sha of [...this.files.keys()]) {
        if (this.files.size <= this.maxEntries) break;
        if (sha === pin) continue;
        this.files.delete(sha);
        this.evicted.push(sha);
      }
    }
    return { ...meta, saved_at: 'x', last_used_at: 'x', backend: this.backend };
  }
  async restore(sha256: string): Promise<File | null> {
    this.log.push(`restore:${sha256.slice(0, 8)}`);
    return this.files.get(sha256) ?? null;
  }
  async markUsed(sha256: string): Promise<void> {
    this.log.push(`markUsed:${sha256.slice(0, 8)}`);
  }
  async evict(keep?: number, pin?: string | null): Promise<string[]> {
    this.evictCalls.push({ keep, pin });
    this.quotaUntilEvict = false;
    const dropped: string[] = [];
    for (const sha of [...this.files.keys()]) {
      if (this.files.size <= (keep ?? 0)) break;
      if (sha === pin) continue;
      this.files.delete(sha);
      dropped.push(sha);
    }
    this.evicted.push(...dropped);
    await this.onEvict?.();
    return dropped;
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

  it('W4-03: manualUploadAvailable también en needs_reload con unsupported_format', () => {
    const unsupported = { code: 'unsupported_format', message: 'x' };
    useLocalTopo.setState({ status: 'needs_reload', error: unsupported });
    expect(manualUploadAvailable(useLocalTopo.getState())).toBe(true);
    useLocalTopo.setState({ status: 'needs_reload', error: { code: 'out_of_memory', message: 'x' } });
    expect(manualUploadAvailable(useLocalTopo.getState())).toBe(false);
    useLocalTopo.setState({ status: 'needs_reload', error: null });
    expect(manualUploadAvailable(useLocalTopo.getState())).toBe(false);
    useLocalTopo.setState({ status: 'mismatch', error: unsupported });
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

    // F68A-03: el catálogo se escribe DESPUÉS de que el registro del servidor resuelve.
    await flush();
    const sha8 = expected.sha256.slice(0, 8);
    const steps = log.filter((l) => !l.startsWith('loaded'));
    expect(steps).toEqual(['load:topo.stl', `put:${sha8}`, `save:${sha8}:pin`]);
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

  it('F68AC-01: 409 process_running del PUT llega con su código (no se degrada a registration_failed)', async () => {
    register.mockRejectedValueOnce({
      isAxiosError: true,
      response: {
        status: 409,
        data: { detail: { code: 'process_running', message: 'Analysis is running' } },
      },
    });
    const result = await controller.loadFile(stlFile('topo.stl', 1));

    expect(result.status).toBe('error');
    expect(result.status === 'error' && result.error.code).toBe('process_running');
    const s = useLocalTopo.getState();
    expect(s.status).toBe('error');
    expect(s.error?.code).toBe('process_running');
    expect(s.error?.message).not.toContain('Analysis is running');
    expect(useSession.getState().topoMeshId).toBeNull();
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
    const info = engine.info.bind(engine);
    engine.info = async () => {
      ac.abort();
      return info();
    };
    await controller.loadFile(stlFile('topo.stl', 1), { signal: ac.signal });

    expect(useLocalTopo.getState().status).toBe('idle');
    expect(register).not.toHaveBeenCalled();
    const opened = log.filter((l) => l.startsWith('loaded:')).map((l) => l.split(':')[1]);
    expect(log).toContain(`dispose:${opened[0]}`);
  });
});

// ---------------------------------------------------------------------------
// loadFile: resultado propio de la corrida (W10C-01)
// ---------------------------------------------------------------------------

describe('loadFile: resultado de la corrida', () => {
  it('ready: devuelve la info de ESTA corrida (la misma que queda en el store)', async () => {
    const file = stlFile('topo.stl', 1);
    const expected = await fingerprintOf(file);

    const result = await controller.loadFile(file);

    expect(result.status).toBe('ready');
    if (result.status !== 'ready') return;
    expect(result.info.sha256).toBe(expected.sha256);
    expect(result.info.nFaces).toBe(expected.nFaces);
    expect(result.info).toBe(useLocalTopo.getState().info);
  });

  it('error: devuelve el código y el mensaje que fail deja en el estado', async () => {
    engine.failWith = new EngineError('out_of_memory');
    const result = await controller.loadFile(stlFile('topo.stl', 1));

    const stored = useLocalTopo.getState().error;
    expect(result).toEqual({ status: 'error', error: { code: 'out_of_memory', message: stored?.message } });
    expect(stored?.code).toBe('out_of_memory');
  });

  it('error: unsupported_format y topo_server_mesh_exists conservan su código', async () => {
    const unsupported = await controller.loadFile(new File([new Uint8Array(200)], 'malla.txt'));
    expect(unsupported).toMatchObject({ status: 'error', error: { code: 'unsupported_format' } });

    register.mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 409, data: { detail: { code: 'topo_server_mesh_exists' } } },
    });
    const exists = await controller.loadFile(stlFile('topo.stl', 1));
    expect(exists).toMatchObject({ status: 'error', error: { code: 'topo_server_mesh_exists' } });
    expect(useLocalTopo.getState().error?.code).toBe('topo_server_mesh_exists');
  });

  it('error: un fallo que vuelve a needs_reload (registro previo) sigue siendo error de esta corrida', async () => {
    await controller.loadFile(stlFile('a.stl', 1));
    engine.failWith = new EngineError('out_of_memory');
    const result = await controller.loadFile(stlFile('b.stl', 2));

    expect(useLocalTopo.getState().status).toBe('needs_reload');
    expect(result).toMatchObject({ status: 'error', error: { code: 'out_of_memory' } });
  });

  it('aborted: por señal antes de terminar', async () => {
    const ac = new AbortController();
    const p = controller.loadFile(stlFile('topo.stl', 1), { signal: ac.signal });
    ac.abort();
    expect(await p).toEqual({ status: 'aborted' });
  });

  it('aborted: por señal después de abrir el archivo y antes del PUT', async () => {
    const ac = new AbortController();
    const info = engine.info.bind(engine);
    engine.info = async () => {
      ac.abort();
      return info();
    };
    expect(await controller.loadFile(stlFile('topo.stl', 1), { signal: ac.signal })).toEqual({
      status: 'aborted',
    });
  });

  it('aborted: por clear() mientras espera el registro en el servidor', async () => {
    let release!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const reachedPromise = new Promise<void>((resolve) => (reached = resolve));
    register.mockImplementationOnce(async () => {
      reached();
      await gate;
      return { registered: true, changed: true, invalidated: false };
    });
    const p = controller.loadFile(stlFile('topo.stl', 1));
    await reachedPromise;
    const cleared = controller.clear();
    release();
    await cleared;
    expect(await p).toEqual({ status: 'aborted' });
  });

  it('superseded: otra carga la desplaza mientras espera el registro en el servidor', async () => {
    let release!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const reachedPromise = new Promise<void>((resolve) => (reached = resolve));
    register.mockImplementationOnce(async () => {
      reached();
      await gate;
      return { registered: true, changed: true, invalidated: false };
    });
    const a = controller.loadFile(stlFile('a.stl', 1));
    await reachedPromise;
    const b = await controller.loadFile(stlFile('b.stl', 2));
    release();

    expect(b.status).toBe('ready');
    expect(await a).toEqual({ status: 'superseded' });
    expect(useLocalTopo.getState().filename).toBe('b.stl');
  });

  it('superseded: un fallo de la corrida desplazada no se informa como error', async () => {
    let rejectPut!: (reason: unknown) => void;
    let reached!: () => void;
    const reachedPromise = new Promise<void>((resolve) => (reached = resolve));
    register.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectPut = reject;
          reached();
        }),
    );
    const a = controller.loadFile(stlFile('a.stl', 1));
    await reachedPromise;
    const b = await controller.loadFile(stlFile('b.stl', 2));
    rejectPut(new Error('boom'));

    expect(b.status).toBe('ready');
    expect(await a).toEqual({ status: 'superseded' });
    expect(useLocalTopo.getState().status).toBe('ready');
  });

  it('superseded: restore() desplaza a una carga en curso', async () => {
    let release!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const reachedPromise = new Promise<void>((resolve) => (reached = resolve));
    register.mockImplementationOnce(async () => {
      reached();
      await gate;
      return { registered: true, changed: true, invalidated: false };
    });
    const a = controller.loadFile(stlFile('a.stl', 1));
    await reachedPromise;
    const other = stlFile('b.stl', 2);
    const known = await fingerprintOf(other);
    catalog.files.set(known.sha256, other);
    await controller.restore(expectedFrom(known, 'b.stl'));
    release();

    expect(await a).toEqual({ status: 'superseded' });
    expect(useLocalTopo.getState().filename).toBe('b.stl');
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
    expect(useSession.getState().topoMeshId).toBe(localMeshId(known.sha256));
  });

  it('bytes del catálogo con otra huella → mismatch, no se adopta y se descarta la entrada', async () => {
    const known = await fingerprintOf(stlFile('topo.stl', 1));
    const other = stlFile('topo.stl', 99);
    catalog.files.set(known.sha256, other); // contenido corrupto bajo la huella esperada

    await controller.restore(expectedFrom(known));

    const s = useLocalTopo.getState();
    expect(s.status).toBe('mismatch');
    expect(s.handle).toBeNull();
    // La huella del archivo (alterado) del catálogo queda como candidata; `sha256` sigue vacío.
    expect(s.sha256).toBeNull();
    // Sin archivo del usuario: los bytes alterados vienen del catálogo, no hay `File` que ofrecer.
    expect(s.candidate).toEqual({
      sha256: (await fingerprintOf(other)).sha256,
      filename: other.name,
      file: null,
    });
    // El registro del servidor sigue vigente: topoMeshId refleja `expected`, no el motor.
    expect(useSession.getState().topoMeshId).toBe(localMeshId(known.sha256));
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

    const otherFile = stlFile('otra.stl', 7);
    await controller.verifyAndAdopt(otherFile);

    const s = useLocalTopo.getState();
    expect(s.status).toBe('mismatch');
    expect(s.handle).toBeNull();
    expect(s.sha256).toBeNull();
    expect(s.candidate).toEqual({
      sha256: (await fingerprintOf(otherFile)).sha256,
      filename: 'otra.stl',
      file: otherFile,
    });
    expect(s.candidate?.file).toBe(otherFile);
    expect(s.candidate?.sha256).not.toBe(known.sha256);
    expect(s.expected?.sha256).toBe(known.sha256);
    expect(s.error?.code).toBe('topo_fingerprint_mismatch');
    expect(useSession.getState().topoMeshId).toBe(localMeshId(known.sha256));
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
    expect(useLocalTopo.getState().candidate).toBeNull();
  });

  it('candidate se limpia al salir de mismatch (loading, error, needs_reload, clear)', async () => {
    const known = await fingerprintOf(stlFile('topo.stl', 1));
    await controller.restore(expectedFrom(known));
    expect(useLocalTopo.getState().candidate).toBeNull();

    // mismatch → loading
    await controller.verifyAndAdopt(stlFile('otra.stl', 7));
    expect(useLocalTopo.getState().candidate).not.toBeNull();
    const seen: Array<[string, unknown]> = [];
    const unsubscribe = useLocalTopo.subscribe((st) => seen.push([st.status, st.candidate]));
    engine.failWith = new EngineError('invalid_stl');
    await controller.verifyAndAdopt(stlFile('mala.stl', 3));
    unsubscribe();
    expect(seen.find(([status]) => status === 'loading')?.[1]).toBeNull();
    // mismatch → error (conservando expected)
    const s = useLocalTopo.getState();
    expect(s.status).toBe('error');
    expect(s.expected?.sha256).toBe(known.sha256);
    expect(s.candidate).toBeNull();

    // mismatch → clear
    engine.failWith = null;
    await controller.verifyAndAdopt(stlFile('otra.stl', 7));
    expect(useLocalTopo.getState().candidate).not.toBeNull();
    await controller.clear();
    expect(useLocalTopo.getState().candidate).toBeNull();

    // mismatch → needs_reload (cancelación)
    await controller.restore(expectedFrom(known));
    await controller.verifyAndAdopt(stlFile('otra.stl', 7));
    expect(useLocalTopo.getState().candidate).not.toBeNull();
    const ac = new AbortController();
    ac.abort();
    await controller.verifyAndAdopt(stlFile('otra.stl', 7), { signal: ac.signal });
    expect(useLocalTopo.getState().status).toBe('needs_reload');
    expect(useLocalTopo.getState().candidate).toBeNull();
  });

  it('candidate.file se fija en mismatch con el archivo de verifyAndAdopt y se limpia en loading, ready, error, idle y clear', async () => {
    const good = stlFile('topo.stl', 1);
    const known = await fingerprintOf(good);
    await controller.restore(expectedFrom(known));
    const filesSeen = (fn: () => Promise<void>) => {
      const seen: Array<[string, File | null | undefined]> = [];
      const unsubscribe = useLocalTopo.subscribe((st) => seen.push([st.status, st.candidate?.file]));
      return fn().finally(unsubscribe).then(() => seen);
    };
    const wrong = stlFile('otra.stl', 7);

    // → mismatch: el File candidato es el elegido; durante loading ya no está.
    const seen = await filesSeen(() => controller.verifyAndAdopt(wrong));
    expect(useLocalTopo.getState().status).toBe('mismatch');
    expect(useLocalTopo.getState().candidate?.file).toBe(wrong);
    expect(seen.find(([status]) => status === 'loading')?.[1] ?? null).toBeNull();

    // mismatch → loading (reintento) → error
    const seenError = await filesSeen(async () => {
      engine.failWith = new EngineError('invalid_stl');
      await controller.verifyAndAdopt(stlFile('mala.stl', 3));
    });
    expect(seenError.find(([status]) => status === 'loading')?.[1] ?? null).toBeNull();
    expect(useLocalTopo.getState().status).toBe('error');
    expect(useLocalTopo.getState().candidate ?? null).toBeNull();
    engine.failWith = null;

    // mismatch → loading → ready
    await controller.verifyAndAdopt(wrong);
    expect(useLocalTopo.getState().candidate?.file).toBe(wrong);
    await controller.verifyAndAdopt(good);
    expect(useLocalTopo.getState().status).toBe('ready');
    expect(useLocalTopo.getState().candidate ?? null).toBeNull();

    // mismatch → clear (idle)
    await controller.clear();
    await controller.restore(expectedFrom(known));
    await controller.verifyAndAdopt(wrong);
    expect(useLocalTopo.getState().candidate?.file).toBe(wrong);
    await controller.clear();
    expect(useLocalTopo.getState().status).toBe('idle');
    expect(useLocalTopo.getState().candidate ?? null).toBeNull();
  });

  it('un error de verifyAndAdopt (STL inválido) conserva expected para poder reintentar', async () => {
    const good = stlFile('topo.stl', 1);
    const known = await fingerprintOf(good);
    await controller.restore(expectedFrom(known));
    engine.failWith = new EngineError('invalid_stl');

    await controller.verifyAndAdopt(stlFile('mala.stl', 3));

    const s = useLocalTopo.getState();
    expect(s.status).toBe('error');
    expect(s.expected?.sha256).toBe(known.sha256);
    expect(s.candidate).toBeNull();

    engine.failWith = null;
    await controller.verifyAndAdopt(good);
    expect(useLocalTopo.getState().status).toBe('ready');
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
    expect(useSession.getState().topoMeshId).toBe(localMeshId(known.sha256));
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
    expect(useSession.getState().topoMeshId).toBe(localMeshId(known.sha256));
  });

  it('(1) cancelar verifyAndAdopt tras el motor (antes de adoptar el archivo) también vuelve a needs_reload', async () => {
    const file = stlFile('topo.stl', 1);
    const known = await fingerprintOf(file);
    const expected = expectedFrom(known);
    await controller.restore(expected);
    const ac = new AbortController();
    engine.afterLoad = () => ac.abort();

    await controller.verifyAndAdopt(file, { signal: ac.signal });

    const s = useLocalTopo.getState();
    expect(s.status).toBe('needs_reload');
    expect(s.expected).toEqual(expected);
    expect(s.handle).toBeNull();
    expect(useSession.getState().topoMeshId).toBe(localMeshId(known.sha256));
  });

  it('(2) cancelar un segundo loadFile con registro previo ready vuelve a needs_reload con ese registro', async () => {
    const fileA = stlFile('a.stl', 1);
    await controller.loadFile(fileA);
    const meshA = useSession.getState().topoMeshId;
    expect(meshA).toMatch(/^local:/);
    const shaA = useLocalTopo.getState().sha256 as string;

    const ac = new AbortController();
    const p = controller.loadFile(stlFile('b.stl', 2), { signal: ac.signal });
    ac.abort();
    await p;

    const s = useLocalTopo.getState();
    expect(s.status).toBe('needs_reload');
    expect(s.handle).toBeNull();
    expect(s.error).toBeNull();
    expect(s.expected).toMatchObject({ sha256: shaA, filename: 'a.stl' });
    expect(useSession.getState().topoMeshId).toBe(meshA);
    // El motor viejo ya se liberó.
    const opened = log.filter((l) => l.startsWith('loaded:')).map((l) => l.split(':')[1]);
    for (const h of opened) expect(log).toContain(`dispose:${h}`);
  });

  it('(2) un segundo loadFile que falla con registro previo ready vuelve a needs_reload con el error', async () => {
    await controller.loadFile(stlFile('a.stl', 1));
    const meshA = useSession.getState().topoMeshId;
    const shaA = useLocalTopo.getState().sha256 as string;
    engine.failWith = new EngineError('out_of_memory');

    await controller.loadFile(stlFile('b.stl', 2));

    const s = useLocalTopo.getState();
    expect(s.status).toBe('needs_reload');
    expect(s.expected).toMatchObject({ sha256: shaA, filename: 'a.stl' });
    expect(s.error?.code).toBe('out_of_memory');
    expect(s.handle).toBeNull();
    expect(useSession.getState().topoMeshId).toBe(meshA);
  });

  it('(2) un loadFile cuyo PUT falla con registro previo ready conserva el registro previo', async () => {
    await controller.loadFile(stlFile('a.stl', 1));
    const meshA = useSession.getState().topoMeshId;
    register.mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 500, data: {} },
    });

    await controller.loadFile(stlFile('b.stl', 2));

    const s = useLocalTopo.getState();
    expect(s.status).toBe('needs_reload');
    expect(s.expected?.filename).toBe('a.stl');
    expect(s.error?.code).toBe('registration_failed');
    expect(useSession.getState().topoMeshId).toBe(meshA);
  });

  it('(2) un loadFile que falla con registro previo en needs_reload vuelve a ese expected', async () => {
    const known = await fingerprintOf(stlFile('topo.stl', 1));
    const expected = expectedFrom(known);
    await controller.restore(expected); // → needs_reload
    engine.failWith = new EngineError('out_of_memory');

    await controller.loadFile(stlFile('otra.stl', 2));

    const s = useLocalTopo.getState();
    expect(s.status).toBe('needs_reload');
    expect(s.expected).toEqual(expected);
    expect(useSession.getState().topoMeshId).toBe(localMeshId(known.sha256));
  });

  it('(2) cancelar un loadFile con registro previo en mismatch vuelve a needs_reload con ese expected', async () => {
    const known = await fingerprintOf(stlFile('topo.stl', 1));
    const expected = expectedFrom(known);
    await controller.restore(expected);
    await controller.verifyAndAdopt(stlFile('otra.stl', 7)); // → mismatch
    expect(useLocalTopo.getState().status).toBe('mismatch');

    const ac = new AbortController();
    const p = controller.loadFile(stlFile('c.stl', 3), { signal: ac.signal });
    ac.abort();
    await p;

    const s = useLocalTopo.getState();
    expect(s.status).toBe('needs_reload');
    expect(s.expected).toEqual(expected);
    expect(useSession.getState().topoMeshId).toBe(localMeshId(known.sha256));
  });

  it('(2) un loadFile que falla sin registro previo suelta un topoMeshId local colgante', async () => {
    useSession.getState().setTopoMeshId('local:colgante');
    engine.failWith = new EngineError('out_of_memory');

    await controller.loadFile(stlFile('b.stl', 2));

    expect(useLocalTopo.getState().status).toBe('error');
    expect(useSession.getState().topoMeshId).toBeNull();
  });

  it('(2) cancelar un loadFile sin registro previo suelta un topoMeshId local colgante', async () => {
    useSession.getState().setTopoMeshId('local:colgante');
    const ac = new AbortController();
    const p = controller.loadFile(stlFile('b.stl', 2), { signal: ac.signal });
    ac.abort();
    await p;

    expect(useLocalTopo.getState().status).toBe('idle');
    expect(useSession.getState().topoMeshId).toBeNull();
  });

  it('(2) con registro previo, la cancelación durante el PUT ya registrado queda en el registro nuevo', async () => {
    await controller.loadFile(stlFile('a.stl', 1));
    const ac = new AbortController();
    register.mockImplementationOnce(async () => {
      ac.abort(); // el servidor ya aceptó la topografía nueva
      return { registered: true, changed: true, invalidated: false };
    });
    const fileB = stlFile('b.stl', 2);
    await controller.loadFile(fileB, { signal: ac.signal, replaceServerMesh: true });

    const s = useLocalTopo.getState();
    const shaB = (await fingerprintOf(fileB)).sha256;
    expect(s.status).toBe('needs_reload');
    expect(s.expected?.sha256).toBe(shaB);
    expect(useSession.getState().topoMeshId).toBe(localMeshId(shaB));
  });

  it('(2) tras un PUT con replace aceptado y cancelado, el id del servidor cede al registro local', async () => {
    useSession.getState().setTopoMeshId('abc123');
    const ac = new AbortController();
    register.mockImplementationOnce(async () => {
      ac.abort();
      return { registered: true, changed: true, invalidated: true };
    });
    const file = stlFile('b.stl', 2);
    await controller.loadFile(file, { signal: ac.signal, replaceServerMesh: true });

    const shaB = (await fingerprintOf(file)).sha256;
    expect(useLocalTopo.getState().status).toBe('needs_reload');
    expect(useSession.getState().topoMeshId).toBe(localMeshId(shaB));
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

// ---------------------------------------------------------------------------
// Correctivo C4c (R11: W3C-01, W3C-03)
// ---------------------------------------------------------------------------

/** Registra los estados por los que pasa el store (para detectar un `loading` transitorio). */
/** Varios turnos del bucle de eventos: el motor falso cede con `setTimeout` en cada paso. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 12; i++) await flush();
};

function recordStatuses(): { seen: string[]; stop: () => void } {
  const seen: string[] = [];
  const stop = useLocalTopo.subscribe((s) => seen.push(s.status));
  return { seen, stop };
}

describe('C4c / W3C-01 — releaseOwn encadenado y recomprobación de superseded', () => {
  it('una carga nueva espera al dispose de error/cancelación que sigue en curso', async () => {
    const ac = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let gated = false;
    engine.onDispose = () => {
      if (gated) return undefined;
      gated = true;
      return gate;
    };
    register.mockImplementationOnce(async () => {
      ac.abort(); // cancelación durante el PUT → shouldStop → releaseOwn
      return { registered: true, changed: true, invalidated: false };
    });

    const b = controller.loadFile(stlFile('b.stl', 2), { signal: ac.signal });
    await settle();
    expect(log.some((l) => l.startsWith('dispose:'))).toBe(true);
    expect(log.some((l) => l.startsWith('disposed:'))).toBe(false);

    const c = controller.loadFile(stlFile('c.stl', 3));
    await settle();
    expect(log).not.toContain('load:c.stl');

    release();
    await Promise.all([b, c]);
    const disposed = log.findIndex((l) => l.startsWith('disposed:'));
    expect(disposed).toBeGreaterThan(-1);
    expect(disposed).toBeLessThan(log.indexOf('load:c.stl'));
  });

  it('la corrida reemplazada durante releaseOwn (cancelación) no escribe estado', async () => {
    const ac = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let gated = false;
    engine.onDispose = () => {
      if (gated) return undefined;
      gated = true;
      return gate;
    };
    register.mockImplementationOnce(async () => {
      ac.abort();
      return { registered: true, changed: true, invalidated: false };
    });

    const b = controller.loadFile(stlFile('b.stl', 2), { signal: ac.signal });
    await settle();
    const c = controller.loadFile(stlFile('c.stl', 3));
    await settle();
    release();
    await Promise.all([b, c]);

    const s = useLocalTopo.getState();
    expect(s.status).toBe('ready');
    expect(s.filename).toBe('c.stl');
    expect(useSession.getState().topoMeshId).toBe(s.sha256 ? localMeshId(s.sha256) : 'x');
  });

  it('la corrida reemplazada durante releaseOwn (fallo) no escribe error ni aborto', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let gated = false;
    engine.onDispose = () => {
      if (gated) return undefined;
      gated = true;
      return gate;
    };
    register.mockImplementationOnce(async () => {
      throw new Error('boom');
    });

    const b = controller.loadFile(stlFile('b.stl', 2));
    await settle();
    const c = controller.loadFile(stlFile('c.stl', 3));
    await settle();
    release();
    await Promise.all([b, c]);

    const s = useLocalTopo.getState();
    expect(s.status).toBe('ready');
    expect(s.filename).toBe('c.stl');
    expect(s.error).toBeNull();
  });

  it('un motor tomado por releaseActive no se libera dos veces desde releaseOwn', async () => {
    let releaseSave!: () => void;
    const saveGate = new Promise<void>((resolve) => (releaseSave = resolve));
    const realSave = catalog.save.bind(catalog);
    let first = true;
    catalog.save = async (...args) => {
      if (first) {
        first = false;
        await saveGate;
      }
      return realSave(...args);
    };

    const b = controller.loadFile(stlFile('b.stl', 2)); // queda en saveToCatalog con `active` = b
    await settle();
    const c = controller.loadFile(stlFile('c.stl', 3)); // releaseActive toma el motor de b
    await settle();
    releaseSave();
    await Promise.all([b, c]);

    const firstHandleDisposals = log.filter((l) => /^dispose:\d+$/.test(l));
    const unique = new Set(firstHandleDisposals);
    expect(firstHandleDisposals.length).toBe(unique.size);
  });
});

describe('C4c / W3C-03 — señal ya abortada y restore con topoMeshId previo', () => {
  const abortedFirst = (): AbortController => {
    const ac = new AbortController();
    ac.abort();
    return ac;
  };

  it('loadFile con señal ya abortada no pasa por loading ni toca el motor', async () => {
    const rec = recordStatuses();
    await controller.loadFile(stlFile('a.stl', 1), { signal: abortedFirst().signal });
    rec.stop();

    expect(rec.seen).not.toContain('loading');
    expect(log.filter((l) => l.startsWith('load:'))).toEqual([]);
    expect(useLocalTopo.getState().status).toBe('idle');
    expect(useSession.getState().topoMeshId).toBeNull();
  });

  it('restore con señal ya abortada no pasa por loading ni consulta el catálogo', async () => {
    const known = await fingerprintOf(stlFile('topo.stl', 1));
    const expected = expectedFrom(known);
    const rec = recordStatuses();
    await controller.restore(expected, { signal: abortedFirst().signal });
    rec.stop();

    expect(rec.seen).not.toContain('loading');
    expect(log.filter((l) => l.startsWith('restore:') || l.startsWith('load:'))).toEqual([]);
    const s = useLocalTopo.getState();
    expect(s.status).toBe('needs_reload');
    expect(s.expected).toEqual(expected);
  });

  it('verifyAndAdopt con señal ya abortada no pasa por loading ni toca el motor', async () => {
    const file = stlFile('topo.stl', 1);
    const expected = expectedFrom(await fingerprintOf(file));
    await controller.restore(expected); // → needs_reload
    log.length = 0;
    const rec = recordStatuses();
    await controller.verifyAndAdopt(file, { signal: abortedFirst().signal });
    rec.stop();

    expect(rec.seen).not.toContain('loading');
    expect(log.filter((l) => l.startsWith('load:'))).toEqual([]);
    const s = useLocalTopo.getState();
    expect(s.status).toBe('needs_reload');
    expect(s.expected).toEqual(expected);
  });

  it.each(['loadFile', 'restore', 'verifyAndAdopt'] as const)(
    '%s abortado durante releaseActive sale antes de loading y de la E/S',
    async (op) => {
      const file = stlFile('topo.stl', 1);
      const expected = expectedFrom(await fingerprintOf(file));
      catalog.files.set(expected.sha256, file);
      await controller.loadFile(stlFile('previa.stl', 5)); // motor activo que hay que liberar
      const previousSha = useLocalTopo.getState().sha256 as string;
      if (op === 'verifyAndAdopt') {
        useLocalTopo.getState().patch({ expected });
      }
      log.length = 0;
      const ac = new AbortController();
      engine.onDispose = () => ac.abort();
      const rec = recordStatuses();

      if (op === 'loadFile') await controller.loadFile(file, { signal: ac.signal });
      else if (op === 'restore') await controller.restore(expected, { signal: ac.signal });
      else await controller.verifyAndAdopt(file, { signal: ac.signal });
      rec.stop();

      expect(rec.seen).not.toContain('loading');
      expect(log.filter((l) => l.startsWith('load:') || l.startsWith('restore:'))).toEqual([]);
      // Todas las variantes tenían un registro (la carga previa o `expected`): vuelven a needs_reload.
      expect(useLocalTopo.getState().status).toBe('needs_reload');
      expect(useSession.getState().topoMeshId).toBe(
        localMeshId(op === 'loadFile' ? previousSha : expected.sha256),
      );
    },
  );

  describe('restore(expectedB) con topoMeshId local:<shaA> previo', () => {
    async function withPreviousA(): Promise<string> {
      await controller.loadFile(stlFile('a.stl', 1));
      const mesh = useSession.getState().topoMeshId;
      expect(mesh).toMatch(/^local:/);
      return mesh as string;
    }

    it('needs_reload (sin archivo en el catálogo) pasa al local:<shaB> del registro vigente', async () => {
      await withPreviousA();
      const expectedB = expectedFrom(await fingerprintOf(stlFile('b.stl', 2)), 'b.stl');
      await controller.restore(expectedB);
      expect(useLocalTopo.getState().status).toBe('needs_reload');
      expect(useSession.getState().topoMeshId).toBe(localMeshId(expectedB.sha256));
    });

    it('mismatch pasa al local:<shaB> del registro vigente', async () => {
      await withPreviousA();
      const expectedB = expectedFrom(await fingerprintOf(stlFile('b.stl', 2)), 'b.stl');
      catalog.files.set(expectedB.sha256, stlFile('b.stl', 99)); // bytes alterados
      await controller.restore(expectedB);
      expect(useLocalTopo.getState().status).toBe('mismatch');
      expect(useSession.getState().topoMeshId).toBe(localMeshId(expectedB.sha256));
    });

    it('error pasa al local:<shaB> del registro vigente', async () => {
      await withPreviousA();
      const fileB = stlFile('b.stl', 2);
      const expectedB = expectedFrom(await fingerprintOf(fileB), 'b.stl');
      catalog.files.set(expectedB.sha256, fileB);
      engine.failWith = new EngineError('out_of_memory');
      await controller.restore(expectedB);
      expect(useLocalTopo.getState().status).toBe('error');
      expect(useSession.getState().topoMeshId).toBe(localMeshId(expectedB.sha256));
    });

    it('no toca un topoMeshId del servidor', async () => {
      useSession.getState().setTopoMeshId('abc123');
      const expectedB = expectedFrom(await fingerprintOf(stlFile('b.stl', 2)), 'b.stl');
      await controller.restore(expectedB);
      expect(useLocalTopo.getState().status).toBe('needs_reload');
      expect(useSession.getState().topoMeshId).toBe('abc123');
    });
  });
});

// ---------------------------------------------------------------------------
// C6c — W4-02a, W4-03, W4-05
// ---------------------------------------------------------------------------

describe('C6c / W4-02a — markReady no pisa ids del servidor ni de demostración', () => {
  it.each(['abc123', '__demo_topo__'])('restore que termina en ready no toca el id %s', async (serverId) => {
    const file = stlFile('topo.stl', 1);
    const known = await fingerprintOf(file);
    catalog.files.set(known.sha256, file);
    useSession.getState().setTopoMeshId(serverId);

    await controller.restore(expectedFrom(known));

    expect(useLocalTopo.getState().status).toBe('ready');
    expect(useSession.getState().topoMeshId).toBe(serverId);
  });

  it.each(['abc123', '__demo_topo__'])('verifyAndAdopt que termina en ready no toca el id %s', async (serverId) => {
    const file = stlFile('topo.stl', 1);
    const known = await fingerprintOf(file);
    await controller.restore(expectedFrom(known)); // needs_reload: el catálogo no tiene la huella
    useSession.getState().setTopoMeshId(serverId);

    await controller.verifyAndAdopt(file);

    expect(useLocalTopo.getState().status).toBe('ready');
    expect(useSession.getState().topoMeshId).toBe(serverId);
  });

  it('con topoMeshId nulo o local, restore sigue fijando local:<sha256>', async () => {
    const file = stlFile('topo.stl', 1);
    const known = await fingerprintOf(file);
    catalog.files.set(known.sha256, file);
    await controller.restore(expectedFrom(known));
    expect(useSession.getState().topoMeshId).toBe(localMeshId(known.sha256));
  });
});

describe('C6c / W4-03 — reemplazo por un STL ASCII', () => {
  it('una topo local reemplazada por un STL ASCII queda en needs_reload con subida manual', async () => {
    await controller.loadFile(stlFile('a.stl', 1));
    const meshA = useSession.getState().topoMeshId;

    await controller.loadFile(new File(['solid ascii\nendsolid ascii\n'], 'ascii.txt'));

    const s = useLocalTopo.getState();
    expect(s.status).toBe('needs_reload');
    expect(s.error?.code).toBe('unsupported_format');
    expect(manualUploadAvailable(s)).toBe(true);
    expect(useSession.getState().topoMeshId).toBe(meshA);
  });
});

describe('C6c / W4-05 — releaseActive drena pendingRelease en bucle', () => {
  it('con 3 corridas solapadas, la última espera también el dispose encadenado durante su espera', async () => {
    const gate = (): { promise: Promise<void>; open: () => void } => {
      let open!: () => void;
      const promise = new Promise<void>((resolve) => (open = resolve));
      return { promise, open };
    };
    const loadB = gate();
    const loadC = gate();
    const disposeB = gate();
    const disposeC = gate();
    engine.afterLoad = (name) => (name === 'b.stl' ? loadB.promise : name === 'c.stl' ? loadC.promise : undefined);
    const disposeGates = [disposeB.promise, disposeC.promise];
    engine.onDispose = () => disposeGates.shift();

    const opened = () => log.filter((l) => l.startsWith('loaded:')).length;
    const b = controller.loadFile(stlFile('b.stl', 2));
    await vi.waitFor(() => expect(opened()).toBe(1)); // b ya abrió su motor y queda frenada
    const c = controller.loadFile(stlFile('c.stl', 3)); // reemplaza a b
    await vi.waitFor(() => expect(opened()).toBe(2));
    loadB.open(); // b reemplazada: su dispose queda frenado
    await vi.waitFor(() => expect(log.filter((l) => l.startsWith('dispose:')).length).toBe(1));
    const d = controller.loadFile(stlFile('d.stl', 4)); // espera el dispose de b
    await flush();
    loadC.open(); // c reemplazada por d: encadena otro dispose mientras d espera
    await flush();
    disposeB.open();
    await flush();
    await flush();

    expect(log).not.toContain('load:d.stl');

    disposeC.open();
    await Promise.all([b, c, d]);
    const cHandle = log.filter((l) => l.startsWith('loaded:'))[1].split(':')[1];
    expect(log.indexOf(`disposed:${cHandle}`)).toBeLessThan(log.indexOf('load:d.stl'));
    expect(useLocalTopo.getState().filename).toBe('d.stl');
  });
});

// ---------------------------------------------------------------------------
// Persistencia en segundo plano (F6.5: la escritura del catálogo sale del camino crítico)
// ---------------------------------------------------------------------------

describe('persistencia del catálogo fuera del camino crítico', () => {
  /** Frena `catalog.save` del archivo indicado: `release()` lo completa, `fail(e)` lo rechaza. */
  function gateSave(name: string): {
    release: () => void;
    fail: (error: Error) => void;
    reached: Promise<void>;
  } {
    let release!: () => void;
    let fail!: (error: Error) => void;
    let reached!: () => void;
    const gate = new Promise<void>((resolve, reject) => {
      release = resolve;
      fail = reject;
    });
    gate.catch(() => undefined);
    const reachedPromise = new Promise<void>((resolve) => (reached = resolve));
    const original = catalog.save.bind(catalog);
    catalog.save = async (file, meta, pin) => {
      if (file.name === name) {
        reached();
        await gate;
      }
      return original(file, meta, pin);
    };
    return { release, fail, reached: reachedPromise };
  }

  const persisted = () => useLocalTopo.getState().persisted;
  const reason = () => useLocalTopo.getState().persistReason;

  it('el estado inicial no sabe nada del guardado', () => {
    expect(initialLocalTopoState.persisted).toBeNull();
    expect(initialLocalTopoState.persistReason).toBeNull();
  });

  it('guardado correcto → stored, sin motivo', async () => {
    await controller.loadFile(stlFile('topo.stl', 1));
    await settle();
    expect(useLocalTopo.getState().status).toBe('ready');
    expect(persisted()).toBe('stored');
    expect(reason()).toBeNull();
  });

  it('catálogo sin respaldo persistente (memoria) → ready con memory_only / storage_unavailable', async () => {
    catalog.backend = 'memory';
    const result = await controller.loadFile(stlFile('topo.stl', 1));
    await settle();

    expect(result.status).toBe('ready');
    expect(useLocalTopo.getState().status).toBe('ready');
    expect(persisted()).toBe('memory_only');
    expect(reason()).toBe('storage_unavailable');
  });

  it('storage_unavailable y storage_quota del catálogo → memory_only con su motivo', async () => {
    catalog.saveError = new TopoStoreError('storage_unavailable');
    await controller.loadFile(stlFile('a.stl', 1));
    await settle();
    expect(persisted()).toBe('memory_only');
    expect(reason()).toBe('storage_unavailable');

    catalog.saveError = new TopoStoreError('storage_quota');
    await controller.loadFile(stlFile('b.stl', 2));
    await settle();
    expect(useLocalTopo.getState().filename).toBe('b.stl');
    expect(persisted()).toBe('memory_only');
    expect(reason()).toBe('storage_quota');
  });

  it('un error no tipado del catálogo también deja memory_only', async () => {
    catalog.saveError = new Error('boom');
    await controller.loadFile(stlFile('topo.stl', 1));
    await settle();
    expect(persisted()).toBe('memory_only');
    expect(reason()).toBe('storage_unavailable');
  });

  it('markReady y el registro ocurren sin esperar a la escritura (queda pending)', async () => {
    const held = gateSave('topo.stl');
    const result = await controller.loadFile(stlFile('topo.stl', 1));

    // La escritura sigue frenada y la carga ya llegó a ready.
    expect(result.status).toBe('ready');
    expect(useLocalTopo.getState().status).toBe('ready');
    expect(register).toHaveBeenCalledTimes(1);
    expect(persisted()).toBe('pending');
    expect(useSession.getState().topoMeshId).toMatch(/^local:/);
    await held.reached;

    held.release();
    await settle();
    expect(persisted()).toBe('stored');
    expect(useLocalTopo.getState().status).toBe('ready');
  });

  it('la escritura arranca tras el PUT aceptado y no frena markReady', async () => {
    const held = gateSave('topo.stl');
    const p = controller.loadFile(stlFile('topo.stl', 1));
    await held.reached;
    // `save` frenada empezó cuando el PUT ya había resuelto; `markReady` no la espera.
    expect(register).toHaveBeenCalledTimes(1);
    expect(await p).toMatchObject({ status: 'ready' });
    held.release();
    await settle();
  });

  it('una escritura que falla tras ready deja la topo ready y pasa a memory_only', async () => {
    const held = gateSave('topo.stl');
    await controller.loadFile(stlFile('topo.stl', 1));
    expect(persisted()).toBe('pending');

    held.fail(new TopoStoreError('storage_quota'));
    await settle();

    const s = useLocalTopo.getState();
    expect(s.status).toBe('ready');
    expect(s.error).toBeNull();
    expect(s.persisted).toBe('memory_only');
    expect(s.persistReason).toBe('storage_quota');
    expect(useSession.getState().topoMeshId).toMatch(/^local:/);
  });

  it('la escritura tardía de una corrida desplazada no pisa el estado de la nueva', async () => {
    const heldA = gateSave('a.stl');
    const a = await controller.loadFile(stlFile('a.stl', 1));
    expect(a.status).toBe('ready');
    const b = await controller.loadFile(stlFile('b.stl', 2));
    await settle();
    expect(b.status).toBe('ready');
    expect(persisted()).toBe('stored');

    heldA.fail(new TopoStoreError('storage_quota'));
    await settle();

    const s = useLocalTopo.getState();
    expect(s.filename).toBe('b.stl');
    expect(s.persisted).toBe('stored');
    expect(s.persistReason).toBeNull();
  });

  it('la escritura tardía y correcta de una corrida desplazada tampoco pisa a la nueva (pending)', async () => {
    const heldB = gateSave('b.stl');
    const heldA = gateSave('a.stl');
    await controller.loadFile(stlFile('a.stl', 1));
    await controller.loadFile(stlFile('b.stl', 2));
    expect(persisted()).toBe('pending');

    heldA.release(); // termina la de A, la de B sigue frenada
    await settle();
    expect(useLocalTopo.getState().filename).toBe('b.stl');
    expect(persisted()).toBe('pending');

    heldB.release();
    await settle();
    expect(persisted()).toBe('stored');
  });

  it('la escritura huérfana de una corrida desplazada se quita del catálogo', async () => {
    const heldA = gateSave('a.stl');
    const fileA = stlFile('a.stl', 1);
    const shaA = (await fingerprintOf(fileA)).sha256;
    await controller.loadFile(fileA);
    await controller.loadFile(stlFile('b.stl', 2));
    await settle();

    heldA.release();
    await settle();

    expect(catalog.files.has(shaA)).toBe(false);
    expect(log).toContain(`remove:${shaA.slice(0, 8)}`);
    expect(persisted()).toBe('stored');
  });

  it('la escritura huérfana de una corrida limpiada por clear() se quita y no escribe estado', async () => {
    const held = gateSave('topo.stl');
    const file = stlFile('topo.stl', 1);
    const sha = (await fingerprintOf(file)).sha256;
    await controller.loadFile(file);
    await controller.clear();

    held.release();
    await settle();

    expect(catalog.files.has(sha)).toBe(false);
    const s = useLocalTopo.getState();
    expect(s.status).toBe('idle');
    expect(s.persisted).toBeNull();
  });

  it('una corrida cancelada antes de ready no deja su escritura en el catálogo', async () => {
    const held = gateSave('topo.stl');
    const ac = new AbortController();
    const file = stlFile('topo.stl', 1);
    const sha = (await fingerprintOf(file)).sha256;
    const info = engine.info.bind(engine);
    engine.info = async () => {
      ac.abort(); // cancelada antes de registrar en el servidor
      return info();
    };

    const result = await controller.loadFile(file, { signal: ac.signal });
    expect(result).toEqual({ status: 'aborted' });
    expect(register).not.toHaveBeenCalled();
    held.release();
    await settle();

    expect(catalog.files.has(sha)).toBe(false);
    expect(useLocalTopo.getState().persisted).toBeNull();
  });

  it('cancelada DESPUÉS del PUT aceptado: el registro es el vigente y su entrada se conserva', async () => {
    const held = gateSave('topo.stl');
    const ac = new AbortController();
    const file = stlFile('topo.stl', 1);
    const sha = (await fingerprintOf(file)).sha256;
    register.mockImplementationOnce(async () => {
      ac.abort();
      return { registered: true, changed: true, invalidated: false };
    });

    expect(await controller.loadFile(file, { signal: ac.signal })).toEqual({ status: 'aborted' });
    held.release();
    await settle();

    // El servidor ya tiene esta huella (needs_reload con expected): al recargar, restore debe encontrarla.
    expect(useLocalTopo.getState().status).toBe('needs_reload');
    expect(catalog.files.has(sha)).toBe(true);
  });

  it('una corrida con error del PUT no deja su escritura en el catálogo', async () => {
    const held = gateSave('topo.stl');
    const file = stlFile('topo.stl', 1);
    const sha = (await fingerprintOf(file)).sha256;
    register.mockRejectedValueOnce(new Error('boom'));

    const result = await controller.loadFile(file);
    expect(result.status).toBe('error');
    held.release();
    await settle();

    expect(catalog.files.has(sha)).toBe(false);
  });

  it('no quita la entrada si la huella ya estaba en el catálogo antes de la carga', async () => {
    const heldA = gateSave('a.stl');
    const fileA = stlFile('a.stl', 1);
    const shaA = (await fingerprintOf(fileA)).sha256;
    catalog.known.add(shaA); // de una sesión anterior
    await controller.loadFile(fileA);
    await controller.loadFile(stlFile('b.stl', 2));
    heldA.release();
    await settle();

    expect(log).not.toContain(`remove:${shaA.slice(0, 8)}`);
  });

  it('no quita la entrada si otra corrida vigente carga el mismo archivo', async () => {
    const heldA = gateSave('same.stl');
    const fileA = stlFile('same.stl', 1);
    const sha = (await fingerprintOf(fileA)).sha256;
    await controller.loadFile(fileA);
    // Mismo contenido, otra corrida: queda vigente con la misma huella.
    await controller.loadFile(stlFile('same.stl', 1));
    await settle();
    heldA.release();
    await settle();

    expect(catalog.files.has(sha)).toBe(true);
    expect(log).not.toContain(`remove:${sha.slice(0, 8)}`);
    expect(persisted()).toBe('stored');
  });

  it('recargar antes de que termine la escritura cae en el aviso de recarga normal (needs_reload)', async () => {
    const held = gateSave('topo.stl');
    const file = stlFile('topo.stl', 1);
    const known = await fingerprintOf(file);
    await controller.loadFile(file);
    expect(persisted()).toBe('pending');

    // «Recarga»: estado y controlador nuevos sobre el mismo catálogo (la escritura sigue en vuelo).
    useLocalTopo.getState().reset();
    useSession.getState().reset();
    const reloaded = createLocalTopoController({ catalog, registerTopo: register });
    await reloaded.restore(expectedFrom(known, 'topo.stl'));

    const s = useLocalTopo.getState();
    expect(s.status).toBe('needs_reload');
    expect(s.expected?.sha256).toBe(known.sha256);
    expect(s.persisted).toBeNull();
    expect(useSession.getState().topoMeshId).toBe(localMeshId(known.sha256));
    held.release();
    await settle();
  });

  it('restore con la huella en el catálogo → stored; con catálogo en memoria → memory_only', async () => {
    const file = stlFile('topo.stl', 1);
    const known = await fingerprintOf(file);
    catalog.files.set(known.sha256, file);

    await controller.restore(expectedFrom(known));
    expect(useLocalTopo.getState().status).toBe('ready');
    expect(persisted()).toBe('stored');

    catalog.backend = 'memory';
    await controller.restore(expectedFrom(known));
    expect(useLocalTopo.getState().status).toBe('ready');
    expect(persisted()).toBe('memory_only');
    expect(reason()).toBe('storage_unavailable');
  });

  it('verifyAndAdopt también adopta sin esperar la escritura y refleja su resultado', async () => {
    const file = stlFile('topo.stl', 1);
    const known = await fingerprintOf(file);
    await controller.restore(expectedFrom(known)); // → needs_reload
    const held = gateSave('topo.stl');

    await controller.verifyAndAdopt(file);
    expect(useLocalTopo.getState().status).toBe('ready');
    expect(persisted()).toBe('pending');

    held.fail(new TopoStoreError('storage_unavailable'));
    await settle();
    expect(useLocalTopo.getState().status).toBe('ready');
    expect(persisted()).toBe('memory_only');
    expect(reason()).toBe('storage_unavailable');
  });

  it('pasar de ready a otro estado limpia persisted', async () => {
    catalog.saveError = new TopoStoreError('storage_quota');
    await controller.loadFile(stlFile('topo.stl', 1));
    await settle();
    expect(persisted()).toBe('memory_only');

    await controller.clear();
    expect(persisted()).toBeNull();
    expect(reason()).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// F68A-03: el catálogo solo se escribe con el registro aceptado
// ---------------------------------------------------------------------------

describe('F68A-03 — escritura del catálogo solo tras un registro aceptado', () => {
  const conflict = {
    isAxiosError: true,
    response: { status: 409, data: { detail: { code: 'topo_server_mesh_exists' } } },
  };

  /** Catálogo lleno (3 entradas, el tope) con huellas conocidas. */
  function fillCatalog(): string[] {
    catalog.maxEntries = 3;
    const shas = ['aa'.repeat(32), 'bb'.repeat(32), 'cc'.repeat(32)];
    for (const sha of shas) catalog.files.set(sha, stlFile(`${sha.slice(0, 2)}.stl`, 9));
    return shas;
  }

  it('catálogo lleno + registro que falla: no se escribe ni se expulsa ninguna entrada', async () => {
    const shas = fillCatalog();
    register.mockRejectedValueOnce(conflict);

    const result = await controller.loadFile(stlFile('topo.stl', 1));
    await flush();

    expect(result).toMatchObject({ status: 'error', error: { code: 'topo_server_mesh_exists' } });
    expect(log.some((l) => l.startsWith('save:'))).toBe(false);
    expect(log.some((l) => l.startsWith('remove:'))).toBe(false);
    expect(catalog.evicted).toEqual([]);
    expect([...catalog.files.keys()]).toEqual(shas);
  });

  it('un fallo de red del registro tampoco toca el catálogo lleno', async () => {
    const shas = fillCatalog();
    register.mockRejectedValueOnce(new Error('network'));

    const result = await controller.loadFile(stlFile('topo.stl', 1));
    await flush();

    expect(result.status).toBe('error');
    expect(log.some((l) => l.startsWith('save:'))).toBe(false);
    expect([...catalog.files.keys()]).toEqual(shas);
  });

  it('cancelada mientras espera el registro (que luego falla): el catálogo queda intacto', async () => {
    const shas = fillCatalog();
    const ac = new AbortController();
    register.mockImplementationOnce(async () => {
      ac.abort();
      throw conflict;
    });

    expect(await controller.loadFile(stlFile('topo.stl', 1), { signal: ac.signal })).toEqual({
      status: 'aborted',
    });
    await flush();

    expect(log.some((l) => l.startsWith('save:') || l.startsWith('remove:'))).toBe(false);
    expect([...catalog.files.keys()]).toEqual(shas);
  });

  it('registro aceptado con el catálogo lleno: se guarda y el LRU expulsa la más antigua', async () => {
    const shas = fillCatalog();
    const file = stlFile('topo.stl', 1);
    const sha = (await fingerprintOf(file)).sha256;

    expect((await controller.loadFile(file)).status).toBe('ready');
    await flush();

    expect(catalog.evicted).toEqual([shas[0]]);
    expect(catalog.files.has(sha)).toBe(true);
    expect(useLocalTopo.getState().persisted).toBe('stored');
  });

  it('verifyAndAdopt cancelada antes de adoptar no escribe en el catálogo lleno', async () => {
    const shas = fillCatalog();
    const file = stlFile('topo.stl', 1);
    const known = await fingerprintOf(file);
    await controller.restore(expectedFrom(known, 'topo.stl')); // → needs_reload con expected
    const ac = new AbortController();
    engine.afterLoad = () => ac.abort();

    await controller.verifyAndAdopt(file, { signal: ac.signal });
    await flush();

    expect(log.some((l) => l.startsWith('save:') || l.startsWith('remove:'))).toBe(false);
    expect([...catalog.files.keys()]).toEqual(shas);
  });

  it('verifyAndAdopt vigente sí guarda en el catálogo', async () => {
    const file = stlFile('topo.stl', 1);
    const known = await fingerprintOf(file);
    await controller.restore(expectedFrom(known, 'topo.stl'));

    await controller.verifyAndAdopt(file);
    await flush();

    expect(catalog.files.get(known.sha256)).toBe(file);
    expect(useLocalTopo.getState().persisted).toBe('stored');
  });
});

// ---------------------------------------------------------------------------
// F68B-08: «Liberar espacio» (freeStorage)
// ---------------------------------------------------------------------------

describe('F68B-08 — freeStorage', () => {
  it('con cuota agotada: expulsa las otras entradas conservando la vigente y reintenta guardar', async () => {
    catalog.files.set('dd'.repeat(32), stlFile('otra.stl', 7));
    catalog.quotaUntilEvict = true;
    const file = stlFile('topo.stl', 1);
    const sha = (await fingerprintOf(file)).sha256;

    await controller.loadFile(file);
    await flush();
    expect(useLocalTopo.getState().persisted).toBe('memory_only');
    expect(useLocalTopo.getState().persistReason).toBe('storage_quota');

    await controller.freeStorage();

    expect(catalog.evictCalls).toEqual([{ keep: 0, pin: sha }]);
    expect(catalog.files.has('dd'.repeat(32))).toBe(false);
    expect(catalog.files.get(sha)).toBe(file);
    const s = useLocalTopo.getState();
    expect(s.status).toBe('ready');
    expect(s.persisted).toBe('stored');
    expect(s.persistReason).toBeNull();
  });

  it('si aun así no cabe, deja persisted en memory_only con el motivo', async () => {
    catalog.saveError = new TopoStoreError('storage_quota');
    const file = stlFile('topo.stl', 1);
    await controller.loadFile(file);
    await flush();

    await controller.freeStorage();

    expect(catalog.evictCalls).toHaveLength(1);
    const s = useLocalTopo.getState();
    expect(s.persisted).toBe('memory_only');
    expect(s.persistReason).toBe('storage_quota');
  });

  it('sin topografía vigente (idle) no hace nada', async () => {
    await controller.freeStorage();
    expect(catalog.evictCalls).toEqual([]);
    expect(log).toEqual([]);
  });

  it('tras clear() ya no hay archivo que reintentar', async () => {
    catalog.saveError = new TopoStoreError('storage_quota');
    await controller.loadFile(stlFile('topo.stl', 1));
    await flush();
    await controller.clear();

    await controller.freeStorage();

    expect(catalog.evictCalls).toEqual([]);
  });

  it('F68AC-04: si la vigente cambia durante el evict (clear), no reescribe la topografía obsoleta', async () => {
    catalog.saveError = new TopoStoreError('storage_quota');
    await controller.loadFile(stlFile('topo.stl', 1));
    await flush();
    catalog.saveError = null;
    catalog.onEvict = () => controller.clear();
    log.length = 0;

    await controller.freeStorage();

    expect(catalog.evictCalls).toHaveLength(1);
    expect(log.some((l) => l.startsWith('save:'))).toBe(false);
    expect(useLocalTopo.getState().status).toBe('idle');
  });

  it('F68AC-04: si otra topografía pasa a ser la vigente durante el evict, no escribe la anterior', async () => {
    catalog.saveError = new TopoStoreError('storage_quota');
    const first = stlFile('a.stl', 1);
    const second = stlFile('b.stl', 2);
    await controller.loadFile(first);
    await flush();
    const shaB = (await fingerprintOf(second)).sha256;
    catalog.saveError = null;
    catalog.onEvict = async () => {
      catalog.onEvict = null;
      await controller.loadFile(second);
    };
    log.length = 0;

    await controller.freeStorage();
    await flush();

    // Solo la carga de B guarda; freeStorage no reescribe A.
    const saves = log.filter((l) => l.startsWith('save:'));
    expect(saves).toEqual([`save:${shaB.slice(0, 8)}:pin`]);
    expect(useLocalTopo.getState().sha256).toBe(shaB);
  });
});
