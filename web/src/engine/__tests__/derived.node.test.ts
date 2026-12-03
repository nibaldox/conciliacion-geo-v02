// @vitest-environment node
/**
 * F4.5 — decimado, curvas de nivel y grilla de planta por la API de `TopoEngine`.
 *
 * El cliente real habla con `setupEngineWorker` (el despachador de `worker.ts`) por un Worker
 * simulado en proceso, con el wasm de producción instanciado con `initSync` sobre
 * `pit_small.stlbin`. Se comprueba:
 *  - `mesh_positions`/`mesh_indices` entregan la malla completa (coinciden con el STL);
 *  - `decimate`: malla completa si cabe, ≤ `maxFaces` si no, `roi`, buffers transferidos;
 *  - `contours` y `planGrid` reproducen los oráculos de Python de F4.2 y F4.3;
 *  - los objetos wasm (`ContourBatch`, `CutBatch`) se liberan siempre;
 *  - ya no se responde `engine_unavailable`.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

import { createEngine, type EngineWorkerLike } from '../client';
import {
  type EngineErrorCode,
  type EngineEvent,
  type EngineRequest,
  type EngineWorkerScope,
  type LoadedTopo,
  type Progress,
  type TopoEngine,
} from '../contract';
import * as wasm from '../wasm/topo_wasm.js';
import { setupEngineWorker, type WasmApi } from '../worker';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(HERE, '../../../../tests/fixtures/topo_local');
const stl = readFileSync(resolve(FIXTURES, 'pit_small.stlbin'));
const stlFile = () => new File([new Uint8Array(stl)], 'pit_small.stl');

interface OracleContours {
  results: {
    interval: number;
    result: {
      bounds: Record<string, number>;
      elevation_min: number;
      elevation_max: number;
      interval: number;
      lines: { elevation: number; segments: [number, number][][] }[];
    };
  }[];
}
interface OracleGrid {
  grids: {
    name: string;
    spec: { x0: number; y0: number; cell_m: number; nx: number; ny: number } | null;
    z: (number | null)[] | null;
  }[];
}
const oracleContours = JSON.parse(
  readFileSync(resolve(FIXTURES, 'oracle_contours_small.json'), 'utf8'),
) as OracleContours;
const oracleGrid = JSON.parse(
  readFileSync(resolve(FIXTURES, 'oracle_grid_small.json'), 'utf8'),
) as OracleGrid;

beforeAll(() => {
  wasm.initSync({ module: readFileSync(resolve(HERE, '../wasm/topo_wasm_bg.wasm')) });
});

// ---------------------------------------------------------------------------
// Worker simulado (mismo esquema que client.test.ts, con transferencia real de buffers)
// ---------------------------------------------------------------------------

class SimWorker implements EngineWorkerLike {
  onmessage: EngineWorkerLike['onmessage'] = null;
  onerror: EngineWorkerLike['onerror'] = null;
  onmessageerror: EngineWorkerLike['onmessageerror'] = null;
  terminated = false;
  /** Lista de transferencia de cada evento emitido. */
  readonly transfers: Transferable[][] = [];
  readonly events: EngineEvent[] = [];
  private readonly scope: EngineWorkerScope;

  constructor(api: WasmApi) {
    this.scope = {
      isSecureContext: true,
      onmessage: null,
      postMessage: (message: EngineEvent, transfer?: Transferable[]) => {
        this.transfers.push(transfer ?? []);
        this.events.push(message);
        queueMicrotask(() => {
          if (!this.terminated) this.onmessage?.({ data: message } as MessageEvent<EngineEvent>);
        });
      },
    };
    setupEngineWorker(this.scope, { loadWasm: () => Promise.resolve(api) });
  }

  postMessage(message: EngineRequest): void {
    queueMicrotask(() => {
      if (!this.terminated) this.scope.onmessage?.({ data: message } as MessageEvent<EngineRequest>);
    });
  }

  terminate(): void {
    this.terminated = true;
  }
}

/** Espía de `free()` sobre los objetos que devuelve el wasm. */
function spiedApi(): { api: WasmApi; created: number; freed: () => number } {
  let created = 0;
  let freed = 0;
  const track = <T extends { free(): void }>(obj: T): T => {
    created++;
    const free = obj.free.bind(obj);
    obj.free = () => {
      freed++;
      free();
    };
    return obj;
  };
  const api = {
    ...wasm,
    contours: (h: number, i: number) => track(wasm.contours(h, i)),
    cut_sections: (h: number, j: string) => track(wasm.cut_sections(h, j)),
  } as unknown as WasmApi;
  const state = {
    api,
    get created() {
      return created;
    },
    freed: () => freed,
  };
  return state;
}

async function loaded(api: WasmApi = wasm as unknown as WasmApi) {
  const workers: SimWorker[] = [];
  const engine = createEngine({
    createWorker: () => {
      const w = new SimWorker(api);
      workers.push(w);
      return w;
    },
  });
  const topo = await engine.loadStl(stlFile());
  return { engine, topo, workers };
}

async function codeOf(p: Promise<unknown>): Promise<EngineErrorCode | 'ok'> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return (e as { code: EngineErrorCode }).code;
  }
}

/** Triángulos del STL binario (f32 → f64), 3 vértices × xyz por cara. */
function stlTriangles(): Float64Array {
  const n = stl.readUInt32LE(80);
  const out = new Float64Array(n * 9);
  for (let f = 0; f < n; f++) {
    const base = 84 + f * 50 + 12;
    for (let k = 0; k < 9; k++) out[f * 9 + k] = stl.readFloatLE(base + k * 4);
  }
  return out;
}

/** Posiciones y caras de la malla completa del wasm, para el handle del wasm de `topo`. */
function wasmMesh(topo: LoadedTopo) {
  // El primer wasm handle de una sesión nueva en el proceso de prueba no es predecible: se busca
  // el que coincide con las estadísticas de `topo`.
  for (let h = 1; h < 200; h++) {
    try {
      const st = wasm.mesh_stats(h);
      if (st[0] === topo.nVertices && st[1] === topo.nFaces) {
        return { handle: h, positions: wasm.mesh_positions(h), indices: wasm.mesh_indices(h) };
      }
    } catch {
      /* handle desconocido */
    }
  }
  throw new Error('handle del wasm no encontrado');
}

// ---------------------------------------------------------------------------

describe('buffers de la malla completa (wasm)', () => {
  it('mesh_positions / mesh_indices describen la malla del STL', async () => {
    const { topo } = await loaded();
    const { positions, indices } = wasmMesh(topo);
    expect(positions).toBeInstanceOf(Float64Array);
    expect(indices).toBeInstanceOf(Uint32Array);
    expect(positions.length).toBe(topo.nVertices * 3);
    expect(indices.length).toBe(topo.nFaces * 3);
    const tri = stlTriangles();
    expect(tri.length).toBe(topo.nFaces * 9);
    // Los vértices se sueldan a 1e-3; cada esquina cae a ≤ 1e-3 de la del STL.
    let worst = 0;
    for (let f = 0; f < topo.nFaces; f++) {
      for (let k = 0; k < 3; k++) {
        const v = indices[3 * f + k];
        expect(v).toBeLessThan(topo.nVertices);
        for (let a = 0; a < 3; a++) {
          worst = Math.max(worst, Math.abs(positions[3 * v + a] - tri[f * 9 + 3 * k + a]));
        }
      }
    }
    expect(worst).toBeLessThanOrEqual(1e-3);
  });

  it('un handle liberado o desconocido lanza internal', () => {
    expect(() => wasm.mesh_positions(987_654)).toThrow(/^internal: /);
    expect(() => wasm.mesh_indices(987_654)).toThrow(/^internal: /);
  });
});

describe('decimate', () => {
  it('con maxFaces ≥ nFaces devuelve la malla completa (misma geometría)', async () => {
    const { engine, topo } = await loaded();
    const full = wasmMesh(topo);
    const mesh = await engine.decimate(topo.handle, { maxFaces: topo.nFaces + 10 });
    expect(mesh.faces.length).toBe(topo.nFaces * 3);
    expect(mesh.x.length).toBe(topo.nVertices);
    expect(mesh.y.length).toBe(topo.nVertices);
    expect(mesh.z.length).toBe(topo.nVertices);
    // Mismas posiciones e índices que mesh_positions/mesh_indices (los vértices usados conservan el orden).
    for (let i = 0; i < topo.nVertices; i++) {
      expect(mesh.x[i]).toBe(full.positions[3 * i]);
      expect(mesh.y[i]).toBe(full.positions[3 * i + 1]);
      expect(mesh.z[i]).toBe(full.positions[3 * i + 2]);
    }
    expect(Array.from(mesh.faces)).toEqual(Array.from(full.indices));
  });

  it('con maxFaces menor devuelve ≤ maxFaces caras, índices válidos y sin NaN', async () => {
    const { engine, topo } = await loaded();
    const maxFaces = Math.floor(topo.nFaces / 4);
    expect(maxFaces).toBeGreaterThan(10);
    const mesh = await engine.decimate(topo.handle, { maxFaces });
    const nf = mesh.faces.length / 3;
    expect(nf).toBeGreaterThan(0);
    expect(nf).toBeLessThanOrEqual(maxFaces);
    const nv = mesh.x.length;
    expect(mesh.y.length).toBe(nv);
    expect(mesh.z.length).toBe(nv);
    for (let i = 0; i < mesh.faces.length; i++) expect(mesh.faces[i]).toBeLessThan(nv);
    for (const arr of [mesh.x, mesh.y, mesh.z]) {
      for (let i = 0; i < nv; i++) expect(Number.isFinite(arr[i])).toBe(true);
    }
  });

  it('con roi solo devuelve caras que intersecan la caja', async () => {
    const { engine, topo } = await loaded();
    const b = topo.bounds;
    const roi: [number, number, number, number] = [
      b.xmin,
      b.ymin,
      b.xmin + (b.xmax - b.xmin) / 3,
      b.ymin + (b.ymax - b.ymin) / 3,
    ];
    const mesh = await engine.decimate(topo.handle, { maxFaces: topo.nFaces, roi });
    const nf = mesh.faces.length / 3;
    expect(nf).toBeGreaterThan(0);
    expect(nf).toBeLessThan(topo.nFaces);
    for (let f = 0; f < nf; f++) {
      const ids = [mesh.faces[3 * f], mesh.faces[3 * f + 1], mesh.faces[3 * f + 2]];
      const xs = ids.map((i) => mesh.x[i]);
      const ys = ids.map((i) => mesh.y[i]);
      expect(Math.max(...xs)).toBeGreaterThanOrEqual(roi[0]);
      expect(Math.min(...xs)).toBeLessThanOrEqual(roi[2]);
      expect(Math.max(...ys)).toBeGreaterThanOrEqual(roi[1]);
      expect(Math.min(...ys)).toBeLessThanOrEqual(roi[3]);
    }
  });

  it('transfiere los cuatro buffers y cada uno ocupa exactamente su ArrayBuffer', async () => {
    const { engine, topo, workers } = await loaded();
    const before = workers[0].transfers.length;
    const mesh = await engine.decimate(topo.handle, { maxFaces: Math.floor(topo.nFaces / 3) });
    const sent = workers[0].transfers.slice(before).find((t) => t.length > 0) ?? [];
    for (const arr of [mesh.x, mesh.y, mesh.z, mesh.faces]) {
      expect(sent).toContain(arr.buffer);
      expect(arr.byteOffset).toBe(0);
      expect(arr.buffer.byteLength).toBe(arr.byteLength);
    }
  });

  it('el Worker emite progreso de las fases decimate, contours y grid', async () => {
    const { engine, topo, workers } = await loaded();
    await engine.decimate(topo.handle, { maxFaces: 100 });
    await engine.contours(topo.handle, { interval: 15 });
    await engine.planGrid(topo.handle, { x0: 0, y0: 0, cell_m: 10, nx: 4, ny: 3 });
    const phases = workers[0].events
      .filter((e) => e.type === 'progress')
      .map((e) => (e as Extract<EngineEvent, { type: 'progress' }>).progress)
      .filter((p) => ['decimate', 'contours', 'grid'].includes(p.phase));
    for (const phase of ['decimate', 'contours', 'grid'] as Progress['phase'][]) {
      const mine = phases.filter((p) => p.phase === phase);
      expect(mine.length).toBeGreaterThanOrEqual(1);
      expect(mine[mine.length - 1].done).toBe(mine[mine.length - 1].total);
    }
  });

  it('maxFaces inválido es un error tipado, no engine_unavailable', async () => {
    const { engine, topo } = await loaded();
    expect(await codeOf(engine.decimate(topo.handle, { maxFaces: 0 }))).toBe('internal');
  });
});

describe('contours', () => {
  it('reproduce el oráculo de F4.2 (cabecera, niveles, conteos y longitudes)', async () => {
    const { engine, topo } = await loaded();
    const entry = oracleContours.results.find((r) => r.interval === 15) ?? oracleContours.results[0];
    const set = await engine.contours(topo.handle, { interval: entry.interval });
    const want = entry.result;
    expect(set.interval).toBe(want.interval);
    expect(set.elevation_min).toBe(want.elevation_min);
    expect(set.elevation_max).toBe(want.elevation_max);
    expect(set.bounds).toEqual(want.bounds);
    expect(set.lines.map((l) => l.elevation)).toEqual(want.lines.map((l) => l.elevation));
    const length = (segs: [number, number][][]) =>
      segs.reduce(
        (s, p) =>
          s + p.slice(1).reduce((t, q, i) => t + Math.hypot(q[0] - p[i][0], q[1] - p[i][1]), 0),
        0,
      );
    for (let i = 0; i < want.lines.length; i++) {
      const got = set.lines[i];
      expect(got.segments.length).toBe(want.lines[i].segments.length);
      const a = length(got.segments);
      const b = length(want.lines[i].segments);
      expect(Math.abs(a - b) / b).toBeLessThanOrEqual(1e-3);
      for (const p of got.segments) {
        expect(p.length).toBeGreaterThanOrEqual(2);
        for (const q of p) {
          expect(q).toHaveLength(2);
          expect(Number.isFinite(q[0]) && Number.isFinite(q[1])).toBe(true);
        }
      }
    }
  });

  it('un intervalo inválido es un error tipado y no deja objetos wasm sin liberar', async () => {
    const spy = spiedApi();
    const { engine, topo } = await loaded(spy.api);
    expect(await codeOf(engine.contours(topo.handle, { interval: 0 }))).toBe('internal');
    expect(await codeOf(engine.contours(topo.handle, { interval: Number.NaN }))).toBe('internal');
    expect(spy.created).toBe(spy.freed());
  });

  it('libera siempre el ContourBatch', async () => {
    const spy = spiedApi();
    const { engine, topo } = await loaded(spy.api);
    await engine.contours(topo.handle, { interval: 15 });
    await engine.contours(topo.handle, { interval: 5 });
    expect(spy.created).toBe(2);
    expect(spy.freed()).toBe(2);
  });

  it('libera el CutBatch aunque la sección sea inválida', async () => {
    const spy = spiedApi();
    const { engine, topo } = await loaded(spy.api);
    const bad = [{ section_key: 'k', name: 'S', origin: [0, 0], dx: Number.NaN, dy: 1, lower: -1, upper: 1 }];
    expect(await codeOf(engine.cutSections(topo.handle, bad as never))).toBe('non_finite_coordinates');
    expect(spy.created).toBe(spy.freed());
  });
});

describe('planGrid', () => {
  const grids = oracleGrid.grids.filter((g) => g.spec !== null);

  it('el oráculo trae al menos una grilla con spec', () => {
    expect(grids.length).toBeGreaterThan(0);
  });

  for (const g of grids) {
    it(`reproduce el oráculo de F4.3 «${g.name}» (máscara NaN y |Δz| ≤ 1e-3)`, async () => {
      const { engine, topo } = await loaded();
      const spec = g.spec as NonNullable<typeof g.spec>;
      const grid = await engine.planGrid(topo.handle, {
        x0: spec.x0,
        y0: spec.y0,
        cell_m: spec.cell_m,
        nx: spec.nx,
        ny: spec.ny,
      });
      expect(grid).toBeInstanceOf(Float32Array);
      expect(grid.length).toBe(spec.nx * spec.ny);
      let maskDiff = 0;
      let maxDz = 0;
      for (let i = 0; i < grid.length; i++) {
        // `z: null` en el oráculo = Python no devuelve grilla (ninguna cara cubre): aquí, toda NaN.
        const want = g.z ? g.z[i] : null;
        const got = grid[i];
        if (want === null) {
          if (!Number.isNaN(got)) maskDiff++;
        } else if (Number.isNaN(got)) {
          maskDiff++;
        } else {
          maxDz = Math.max(maxDz, Math.abs(got - want));
        }
      }
      if (!g.z) expect(grid.every((v) => Number.isNaN(v))).toBe(true);
      expect(1 - maskDiff / grid.length).toBeGreaterThanOrEqual(0.999);
      expect(maxDz).toBeLessThanOrEqual(1e-3);
    });
  }

  it('una grilla sin cobertura se devuelve tal cual, toda NaN', async () => {
    const { engine, topo } = await loaded();
    const grid = await engine.planGrid(topo.handle, { x0: 0, y0: 0, cell_m: 10, nx: 4, ny: 3 });
    expect(grid.length).toBe(12);
    expect(grid.every((v) => Number.isNaN(v))).toBe(true);
  });

  it('las especificaciones inválidas son errores tipados', async () => {
    const { engine, topo } = await loaded();
    const ok = { x0: 0, y0: 0, cell_m: 1, nx: 2, ny: 2 };
    expect(await codeOf(engine.planGrid(topo.handle, { ...ok, nx: 0 }))).toBe('internal');
    expect(await codeOf(engine.planGrid(topo.handle, { ...ok, cell_m: 0 }))).toBe('internal');
    expect(await codeOf(engine.planGrid(topo.handle, { ...ok, x0: Number.NaN }))).toBe('internal');
    expect(await codeOf(engine.planGrid(topo.handle, { ...ok, nx: 1.5 }))).toBe('internal');
    expect(await codeOf(engine.planGrid(topo.handle, { ...ok, nx: 3000, ny: 3000 }))).toBe('too_large');
  });
});

describe('ciclo de vida', () => {
  it('tras dispose, decimate/contours/planGrid rechazan con aborted', async () => {
    const { engine, topo } = await loaded();
    await engine.dispose(topo.handle);
    const e: TopoEngine = engine;
    expect(await codeOf(e.decimate(topo.handle, { maxFaces: 10 }))).toBe('aborted');
    expect(await codeOf(e.contours(topo.handle, { interval: 5 }))).toBe('aborted');
    expect(
      await codeOf(e.planGrid(topo.handle, { x0: 0, y0: 0, cell_m: 1, nx: 2, ny: 2 })),
    ).toBe('aborted');
  });

  it('un handle de otra carga rechaza con aborted', async () => {
    const { engine, topo } = await loaded();
    expect(await codeOf(engine.decimate(topo.handle + 99, { maxFaces: 10 }))).toBe('aborted');
  });
});
