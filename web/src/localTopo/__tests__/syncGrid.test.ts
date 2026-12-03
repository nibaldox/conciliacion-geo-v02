/**
 * F4.8b — sincronización de la grilla de planta (C3/C8 TPG1) con el servidor.
 * Motor: `FakeEngine` (envuelto para espiar `planGrid`). Servidor: doble en memoria que
 * responde como `api/routers/topo_local*.py` (`GET /topo/local/status` con
 * `plan_grid.spec`, `PUT /topo/local/plan-grid`, `409 plan_grid_spec_mismatch`).
 */

import { QueryClient } from '@tanstack/react-query';
import { waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CUTTER_VERSION,
  PLAN_GRID_MAX_NODES,
  type LoadedTopo,
  type PlanGridSpec,
} from '../../engine/contract';
import { FakeEngine } from '../../engine/fake';
import { PROCESS_MUTATION_KEY } from '../../api/hooks';
import { initialLocalTopoState, useLocalTopo } from '../../stores/localTopo';
import { TPG1_CONTENT_TYPE, type PlanGridSpecWire } from '../contract';
import { createTopoSync, type SyncHttp } from '../sync';

// ---------------------------------------------------------------------------
// Dobles
// ---------------------------------------------------------------------------

const MAX_GRID_BYTES = 1.2 * 1024 * 1024;
const KEY_A = '0123456789abcdef0123456789abcdef';
const KEY_B = 'fedcba9876543210fedcba9876543210';

/** La sesión real: 399 × 612 nodos ≈ 0,98 MB (C8). */
function specOf(grid_key = KEY_A, nx = 399, ny = 612): PlanGridSpecWire {
  return {
    x0: 1000.5,
    y0: 2000.25,
    cell_m: 0.77,
    nx,
    ny,
    bounds: [1000.5, 2000.25, 1000.5 + (nx - 1) * 0.77, 2000.25 + (ny - 1) * 0.77],
    max_nodes: PLAN_GRID_MAX_NODES,
    grid_key,
  };
}

function httpError(status: number, detail: unknown): Error {
  return Object.assign(new Error(`HTTP ${status}`), { response: { status, data: { detail } } });
}

function readBlob(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') {
    return blob.arrayBuffer().then((b) => new Uint8Array(b));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

interface DecodedGrid {
  header: Record<string, unknown>;
  z: Float32Array;
}

/** Decodifica un TPG1: `"TPG1" | u32 H | cabecera JSON | f32 LE` (C8). */
function decodeGrid(bytes: Uint8Array): DecodedGrid {
  expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe('TPG1');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLength = view.getUint32(4, true);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + headerLength)));
  const payload = bytes.slice(8 + headerLength);
  return { header, z: new Float32Array(payload.buffer, payload.byteOffset, payload.byteLength / 4) };
}

interface PutRecord {
  contentType: string | undefined;
  size: number;
  isBlob: boolean;
  header: Record<string, unknown>;
  z: Float32Array;
}

class GridServer {
  spec: PlanGridSpecWire | null = specOf();
  ready = false;
  statusCalls = 0;
  pendingCalls = 0;
  readonly puts: PutRecord[] = [];
  /** Se ejecuta en el PUT número `call` (1-based); lanzar un error lo rechaza. */
  onPut: ((call: number) => void) | null = null;
  statusError: unknown = null;
  statusSha: string;

  constructor(readonly sha: string) {
    this.statusSha = sha;
  }

  readonly http: SyncHttp = {
    get: vi.fn(async (url: string) => {
      if (url === '/topo/local/status') {
        this.statusCalls += 1;
        if (this.statusError) throw this.statusError;
        return {
          data: {
            sha256: this.statusSha,
            filename: 'topo.stl',
            sections_total: 0,
            sections_ready: 0,
            missing: [],
            cutter_version: 'v',
            plan_grid: { ready: this.ready, spec: this.spec },
          },
        };
      }
      if (url === '/topo/local/pending') {
        this.pendingCalls += 1;
        return { data: { topo_sha256: this.sha, cutter_version: CUTTER_VERSION, sections: [] } };
      }
      throw new Error(`unexpected GET ${url}`);
    }) as SyncHttp['get'],
    put: vi.fn(async (url: string, body: unknown, config?: { headers?: Record<string, string> }) => {
      if (url !== '/topo/local/plan-grid') throw new Error(`unexpected PUT ${url}`);
      const blob = body as Blob;
      const decoded = decodeGrid(await readBlob(blob));
      this.puts.push({
        contentType: config?.headers?.['Content-Type'],
        size: blob.size,
        isBlob: body instanceof Blob,
        ...decoded,
      });
      this.onPut?.(this.puts.length);
      this.ready = true;
      return { data: { stored: true } };
    }) as SyncHttp['put'],
  };
}

class SpyEngine extends FakeEngine {
  readonly gridSpecs: PlanGridSpec[] = [];
  gridFactory: ((spec: PlanGridSpec) => Float32Array) | null = null;

  override async planGrid(handle: number, spec: PlanGridSpec): Promise<Float32Array> {
    this.gridSpecs.push({ ...spec });
    if (this.gridFactory) return this.gridFactory(spec);
    return super.planGrid(handle, spec);
  }
}

async function openTopo(engine: SpyEngine, fill = 7): Promise<LoadedTopo> {
  const bytes = new Uint8Array(84 + 50 * 4).fill(fill);
  const info = await engine.loadStl(new File([bytes], 'topo.stl'));
  useLocalTopo.setState({
    ...initialLocalTopoState,
    status: 'ready',
    sha256: info.sha256,
    filename: 'topo.stl',
    handle: info.handle,
    info,
  });
  return info;
}

interface Setup {
  engine: SpyEngine;
  server: GridServer;
  qc: QueryClient;
  info: LoadedTopo;
  sync: ReturnType<typeof createTopoSync>;
}

async function setup(): Promise<Setup> {
  const engine = new SpyEngine();
  const info = await openTopo(engine);
  const server = new GridServer(info.sha256);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const sync = createTopoSync({ http: server.http, getEngine: () => engine, queryClient: qc });
  return { engine, server, qc, info, sync };
}

/** Bloquea el próximo `GET` (status en un vuelo solo de grilla; pending si hay perfiles) hasta `release()`; `entered` resuelve al llegar. */
function gateNextGet(server: GridServer): { release: () => void; entered: Promise<void> } {
  let release!: () => void;
  let enter!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const entered = new Promise<void>((resolve) => (enter = resolve));
  const original = server.http.get as unknown as (...a: unknown[]) => Promise<{ data: unknown }>;
  vi.mocked(server.http.get).mockImplementationOnce((async (...args: unknown[]) => {
    enter();
    await gate;
    return original(...args);
  }) as SyncHttp['get']);
  return { release, entered };
}

beforeEach(() => {
  useLocalTopo.getState().reset();
});

afterEach(() => {
  useLocalTopo.getState().reset();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// ensurePlanGrid
// ---------------------------------------------------------------------------

describe('ensurePlanGrid', () => {
  it('grilla pendiente: status → planGrid(spec) → TPG1 → un PUT binario de ≤1,2 MB', async () => {
    const { server, engine, sync, info } = await setup();

    const result = await sync.ensurePlanGrid();

    expect(result).toEqual({ state: 'uploaded' });
    expect(server.statusCalls).toBe(1);
    const spec = server.spec!;
    expect(engine.gridSpecs).toEqual([
      { x0: spec.x0, y0: spec.y0, cell_m: spec.cell_m, nx: spec.nx, ny: spec.ny },
    ]);
    expect(server.puts).toHaveLength(1);
    const put = server.puts[0];
    expect(put.contentType).toBe(TPG1_CONTENT_TYPE);
    expect(put.contentType).toBe('application/vnd.conciliacion.tpg1');
    expect(put.isBlob).toBe(true);
    expect(put.size).toBeGreaterThan(spec.nx * spec.ny * 4);
    expect(put.size).toBeLessThanOrEqual(MAX_GRID_BYTES);
    // `grid_key` se reenvía literal (C5/C8) y la geometría es la del servidor.
    expect(put.header).toEqual({
      contract: 'plan-grid.v1',
      topo_sha256: info.sha256,
      grid_key: KEY_A,
      x0: spec.x0,
      y0: spec.y0,
      cell_m: spec.cell_m,
      nx: spec.nx,
      ny: spec.ny,
    });
    expect(put.z).toHaveLength(spec.nx * spec.ny);
    expect(put.z[0]).toBe(100);
  });

  it('spec null: no pide el motor ni sube nada', async () => {
    const { server, engine, sync } = await setup();
    server.spec = null;

    const result = await sync.ensurePlanGrid();

    expect(result).toEqual({ state: 'no_spec' });
    expect(server.statusCalls).toBe(1);
    expect(engine.gridSpecs).toEqual([]);
    expect(server.puts).toEqual([]);
    expect(server.http.put).not.toHaveBeenCalled();
  });

  it('plan_grid.ready (el servidor ya tiene la vigente): no rasteriza ni sube', async () => {
    const { server, engine, sync } = await setup();
    server.ready = true;

    const result = await sync.ensurePlanGrid();

    expect(result).toEqual({ state: 'ready' });
    expect(engine.gridSpecs).toEqual([]);
    expect(server.http.put).not.toHaveBeenCalled();
  });

  it('grilla toda NaN (como plan_surface_from_mesh → None): no sube y no vuelve a rasterizar la misma spec', async () => {
    const { server, engine, sync } = await setup();
    engine.gridFactory = (spec) => new Float32Array(spec.nx * spec.ny).fill(NaN);

    expect(await sync.ensurePlanGrid()).toEqual({ state: 'empty' });
    expect(engine.gridSpecs).toHaveLength(1);
    expect(server.http.put).not.toHaveBeenCalled();

    // Mismo `grid_key`: el resultado vacío se recuerda (rasterizar 250 000 nodos no es gratis).
    expect(await sync.ensurePlanGrid()).toEqual({ state: 'empty' });
    expect(engine.gridSpecs).toHaveLength(1);
    expect(server.statusCalls).toBe(2);

    // Las secciones cambiaron (otra `grid_key`): se rasteriza de nuevo, ahora con cobertura.
    server.spec = specOf(KEY_B, 100, 80);
    engine.gridFactory = null;
    expect(await sync.ensurePlanGrid()).toEqual({ state: 'uploaded' });
    expect(engine.gridSpecs).toHaveLength(2);
    expect(server.puts).toHaveLength(1);
  });

  it('una sola celda con cobertura basta para subir (NaN parcial viaja tal cual)', async () => {
    const { server, engine, sync } = await setup();
    engine.gridFactory = (spec) => {
      const z = new Float32Array(spec.nx * spec.ny).fill(NaN);
      z[5] = 3100.5;
      return z;
    };

    expect(await sync.ensurePlanGrid()).toEqual({ state: 'uploaded' });
    const { z } = server.puts[0];
    expect(z[5]).toBe(3100.5);
    expect(Number.isNaN(z[0])).toBe(true);
  });

  it('409 plan_grid_spec_mismatch: pide el spec nuevo y reintenta una sola vez', async () => {
    const { server, engine, sync } = await setup();
    server.onPut = (call) => {
      if (call === 1) {
        server.spec = specOf(KEY_B, 300, 200); // las secciones cambiaron durante la subida
        throw httpError(409, { code: 'plan_grid_spec_mismatch', expected: KEY_B });
      }
    };

    const result = await sync.ensurePlanGrid();

    expect(result).toEqual({ state: 'uploaded' });
    expect(server.statusCalls).toBe(2);
    expect(engine.gridSpecs.map((s) => [s.nx, s.ny])).toEqual([
      [399, 612],
      [300, 200],
    ]);
    expect(server.puts.map((p) => p.header.grid_key)).toEqual([KEY_A, KEY_B]);
    expect(server.puts[1].z).toHaveLength(300 * 200);
  });

  it('un segundo 409 no reintenta más: error plan_grid_spec_mismatch', async () => {
    const { server, sync } = await setup();
    server.onPut = () => {
      throw httpError(409, { code: 'plan_grid_spec_mismatch' });
    };

    const result = await sync.ensurePlanGrid();

    expect(result.state).toBe('error');
    expect(result.error?.code).toBe('plan_grid_spec_mismatch');
    expect(server.puts).toHaveLength(2);
    expect(server.statusCalls).toBe(2);
  });

  it('tras el 409 el spec nuevo puede ser null o ya estar vigente: no hay segundo PUT', async () => {
    const a = await setup();
    a.server.onPut = () => {
      a.server.spec = null;
      throw httpError(409, { code: 'plan_grid_spec_mismatch' });
    };
    expect(await a.sync.ensurePlanGrid()).toEqual({ state: 'no_spec' });
    expect(a.server.puts).toHaveLength(1);

    useLocalTopo.getState().reset();
    const b = await setup();
    b.server.onPut = () => {
      b.server.ready = true;
      throw httpError(409, { code: 'plan_grid_spec_mismatch' });
    };
    expect(await b.sync.ensurePlanGrid()).toEqual({ state: 'ready' });
    expect(b.server.puts).toHaveLength(1);
  });

  it('cambiar las secciones vuelve a generar la grilla', async () => {
    const { server, engine, sync } = await setup();

    expect(await sync.ensurePlanGrid()).toEqual({ state: 'uploaded' });
    expect(await sync.ensurePlanGrid()).toEqual({ state: 'ready' }); // sin cambios: nada
    expect(server.puts).toHaveLength(1);

    server.spec = specOf(KEY_B, 120, 90);
    server.ready = false;
    expect(await sync.ensurePlanGrid()).toEqual({ state: 'uploaded' });
    expect(engine.gridSpecs).toHaveLength(2);
    expect(server.puts.map((p) => p.header.grid_key)).toEqual([KEY_A, KEY_B]);
  });

  it('no toca el progreso de perfiles del store (sync)', async () => {
    const { sync } = await setup();
    const before = useLocalTopo.getState().sync;

    await sync.ensurePlanGrid();

    expect(useLocalTopo.getState().sync).toEqual(before);
  });

  it('una spec con más nodos que max_nodes se rechaza sin rasterizar', async () => {
    const { server, engine, sync } = await setup();
    server.spec = { ...specOf(KEY_A, 600, 500), max_nodes: PLAN_GRID_MAX_NODES };

    const result = await sync.ensurePlanGrid();

    expect(result.state).toBe('error');
    expect(result.error?.code).toBe('plan_grid_invalid');
    expect(engine.gridSpecs).toEqual([]);
    expect(server.puts).toEqual([]);
  });

  it.each([
    ['x0 no finito', { x0: NaN }],
    ['y0 infinito', { y0: Infinity }],
    ['cell_m no finito', { cell_m: -Infinity }],
    ['cell_m cero', { cell_m: 0 }],
    ['cell_m negativo', { cell_m: -0.77 }],
  ])('spec con %s: plan_grid_invalid sin llamar al motor ni subir (W8-07)', async (_name, patch) => {
    const { server, engine, sync } = await setup();
    server.spec = { ...specOf(), ...patch };

    const result = await sync.ensurePlanGrid();

    expect(result.state).toBe('error');
    expect(result.error?.code).toBe('plan_grid_invalid');
    expect(engine.gridSpecs).toEqual([]);
    expect(server.puts).toEqual([]);
  });

  it('una grilla con ±Infinity y sin finitos no es «vacía»: encodeTpg1 la rechaza (C8) y no se sube (W8-07)', async () => {
    const { server, engine, sync } = await setup();
    engine.gridFactory = (spec) => {
      const z = new Float32Array(spec.nx * spec.ny).fill(NaN);
      z[0] = Infinity;
      z[1] = -Infinity;
      return z;
    };

    const result = await sync.ensurePlanGrid();

    expect(result.state).toBe('error'); // no `empty`
    expect(result.error?.code).toBe('sync_failed'); // `encodeTpg1` lanza un Error sin código de contrato
    expect(server.puts).toEqual([]);
    expect(server.http.put).not.toHaveBeenCalled();

    // No se recuerda como vacía: con la misma spec se vuelve a rasterizar.
    await sync.ensurePlanGrid();
    expect(engine.gridSpecs).toHaveLength(2);
  });

  it('la huella del servidor distinta de la local detiene antes de rasterizar', async () => {
    const { server, engine, sync } = await setup();
    server.statusSha = 'f'.repeat(64);

    const result = await sync.ensurePlanGrid();

    expect(result.state).toBe('error');
    expect(result.error?.code).toBe('topo_fingerprint_mismatch');
    expect(engine.gridSpecs).toEqual([]);
  });

  it('404 topo_local_not_registered en status marca error sin rasterizar', async () => {
    const { server, engine, sync } = await setup();
    server.statusError = httpError(404, { code: 'topo_local_not_registered' });

    const result = await sync.ensurePlanGrid();

    expect(result.state).toBe('error');
    expect(result.error?.code).toBe('topo_local_not_registered');
    expect(engine.gridSpecs).toEqual([]);
  });

  it('un fallo de red es un error genérico', async () => {
    const { server, sync } = await setup();
    server.statusError = new Error('Network Error');

    const result = await sync.ensurePlanGrid();

    expect(result.state).toBe('error');
    expect(result.error?.code).toBe('sync_failed');
  });

  it('sin topografía lista no consulta al servidor', async () => {
    const { server, sync } = await setup();
    useLocalTopo.getState().reset();

    expect(await sync.ensurePlanGrid()).toMatchObject({ state: 'skipped', reason: 'not_ready' });
    expect(server.statusCalls).toBe(0);
  });

  it('no corre mientras el pipeline procesa; fromProcess omite solo la mutación', async () => {
    const { server, sync, qc } = await setup();
    const mutation = qc
      .getMutationCache()
      .build(qc, { mutationKey: PROCESS_MUTATION_KEY, mutationFn: () => new Promise<never>(() => {}) });
    void mutation.execute({ resolution: 0.1, berm_threshold: 20 });
    await waitFor(() => expect(mutation.state.status).toBe('pending'));

    expect(await sync.ensurePlanGrid()).toMatchObject({ state: 'skipped', reason: 'pipeline_running' });
    expect(server.statusCalls).toBe(0);

    expect(await sync.ensurePlanGrid({ fromProcess: true })).toEqual({ state: 'uploaded' });

    qc.setQueryData(['process-status'], { status: 'processing' });
    expect(await sync.ensurePlanGrid({ fromProcess: true })).toMatchObject({
      state: 'skipped',
      reason: 'pipeline_running',
    });
  });

  it('una señal ya cancelada no hace nada; cancelar durante status no rasteriza ni sube', async () => {
    const { server, engine, sync } = await setup();
    const done = new AbortController();
    done.abort();
    expect(await sync.ensurePlanGrid({ signal: done.signal })).toMatchObject({
      state: 'skipped',
      reason: 'aborted',
    });
    expect(server.statusCalls).toBe(0);

    const { release, entered } = gateNextGet(server);
    const aborter = new AbortController();
    const pending = sync.ensurePlanGrid({ signal: aborter.signal });
    await entered;
    aborter.abort();
    await expect(pending).resolves.toMatchObject({ state: 'skipped', reason: 'aborted' });
    release();
    await new Promise((r) => setTimeout(r, 0));
    expect(engine.gridSpecs).toEqual([]);
    expect(server.puts).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Vuelo único compartido con los perfiles
// ---------------------------------------------------------------------------

describe('ensurePlanGrid y el vuelo único', () => {
  it('llamadas simultáneas comparten una sola ejecución', async () => {
    const { server, sync } = await setup();

    const [a, b] = await Promise.all([sync.ensurePlanGrid(), sync.ensurePlanGrid()]);

    expect(a).toBe(b);
    expect(server.statusCalls).toBe(1);
    expect(server.puts).toHaveLength(1);
  });

  it('ensureProfiles y ensurePlanGrid simultáneos van en el mismo vuelo (un solo arranque)', async () => {
    const { server, sync } = await setup();

    const [profiles, grid] = await Promise.all([sync.ensureProfiles(), sync.ensurePlanGrid()]);

    expect(profiles).toMatchObject({ state: 'idle' });
    expect(grid).toEqual({ state: 'uploaded' });
    expect(server.pendingCalls).toBe(1);
    expect(server.statusCalls).toBe(1);
    expect(server.puts).toHaveLength(1);
  });

  it('quien llega cuando la fase de grilla ya cerró arranca un vuelo nuevo que espera al anterior', async () => {
    const { server, engine, sync } = await setup();
    const { release, entered } = gateNextGet(server);

    const first = sync.ensurePlanGrid(); // vuelo solo de grilla, retenido en `status`
    await entered;
    const profiles = sync.ensureProfiles(); // la fase de perfiles ya cerró: vuelo nuevo
    let profilesSettled = false;
    void profiles.then(() => (profilesSettled = true));
    await Promise.resolve();
    expect(profilesSettled).toBe(false);
    expect(server.pendingCalls).toBe(0);

    release();
    await expect(first).resolves.toEqual({ state: 'uploaded' });
    await expect(profiles).resolves.toMatchObject({ state: 'idle' });
    expect(server.pendingCalls).toBe(1);
    expect(engine.gridSpecs).toHaveLength(1);
  });

  it('un llamador de grilla que aborta no obliga al vuelo a rasterizar para los demás', async () => {
    const { server, engine, sync } = await setup();
    const { release, entered } = gateNextGet(server);
    const aborter = new AbortController();

    const profiles = sync.ensureProfiles();
    const grid = sync.ensurePlanGrid({ signal: aborter.signal });
    await entered; // el vuelo común ya arrancó: la fase de perfiles está retenida en `pending`
    aborter.abort();
    await expect(grid).resolves.toMatchObject({ state: 'skipped', reason: 'aborted' });
    release();
    await expect(profiles).resolves.toMatchObject({ state: 'idle' });
    expect(engine.gridSpecs).toEqual([]);
    expect(server.puts).toEqual([]);
  });
});
