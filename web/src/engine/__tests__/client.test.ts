// @vitest-environment node
/**
 * F1.9 — Worker y cliente del motor (C7), con un Worker simulado en proceso.
 *
 * `SimWorker` enlaza el cliente con `setupEngineWorker` (el despachador real
 * de `worker.ts`) y con el wasm de producción instanciado con `initSync`; los
 * mensajes viajan por microtareas, de modo que `cancel` llega entre sub-lotes
 * de forma determinista. No hay `Worker` real: la creación se inyecta.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { createEngine, type EngineWorkerLike } from '../client';
import {
  CUT_SUBBATCH_SIZE,
  ENGINE_INFO,
  EngineError,
  MAX_PROFILE_ITEMS,
  READ_CHUNK_BYTES,
  type EngineErrorCode,
  type EngineEvent,
  type EngineRequest,
  type EngineWorkerScope,
  type Progress,
  type SectionWire,
} from '../contract';
import { getEngine, setEngine } from '../index';
import * as wasm from '../wasm/topo_wasm.js';
import { setupEngineWorker, mapWasmError, type EngineWorkerDeps, type WasmApi } from '../worker';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(HERE, '../../../../tests/fixtures/topo_local');
const stl = readFileSync(resolve(FIXTURES, 'pit_small.stlbin'));
const oracle = JSON.parse(readFileSync(resolve(FIXTURES, 'oracle_small.json'), 'utf8')) as {
  meta: { stl_sha256: string };
  mesh: { n_vertices: number; n_faces: number };
  sections: {
    name: string;
    wire: SectionWire;
    nodes: { distances: number[]; elevations: number[]; warnings: string[] };
  }[];
};
const WIRES = oracle.sections.map((s) => s.wire);
const stlFile = (bytes: Uint8Array = stl, name = 'pit_small.stl') =>
  new File([new Uint8Array(bytes)], name);

/** Un File que declara el tamaño completo pero solo entrega los primeros bytes: el wasm dice invalid_stl. */
function truncatedFile(): File {
  const file = new File([new Uint8Array(stl.subarray(0, 1000))], 'cortado.stl');
  Object.defineProperty(file, 'size', { value: stl.length });
  return file;
}

let wasmMemory: WebAssembly.Memory;
beforeAll(() => {
  wasmMemory = wasm.initSync({ module: readFileSync(resolve(HERE, '../wasm/topo_wasm_bg.wasm')) })
    .memory;
});

// ---------------------------------------------------------------------------
// Worker simulado
// ---------------------------------------------------------------------------

interface SimOptions {
  secure?: boolean;
  deps?: EngineWorkerDeps;
}

class SimWorker implements EngineWorkerLike {
  onmessage: EngineWorkerLike['onmessage'] = null;
  onerror: EngineWorkerLike['onerror'] = null;
  onmessageerror: EngineWorkerLike['onmessageerror'] = null;
  terminated = false;
  readonly received: EngineRequest[] = [];
  /** Todo lo que el Worker emite, con su lista `transfer` (aunque el cliente ya haya colgado). */
  readonly emitted: { event: EngineEvent; transfer: Transferable[] }[] = [];
  private readonly scope: EngineWorkerScope;

  constructor(opts: SimOptions = {}) {
    this.scope = {
      isSecureContext: opts.secure ?? true,
      onmessage: null,
      postMessage: (message: EngineEvent, transfer?: Transferable[]) => {
        this.emitted.push({ event: message, transfer: transfer ?? [] });
        queueMicrotask(() => {
          if (!this.terminated) this.onmessage?.({ data: message } as MessageEvent<EngineEvent>);
        });
      },
    };
    setupEngineWorker(this.scope, {
      loadWasm: () => Promise.resolve(wasm as unknown as WasmApi),
      ...opts.deps,
    });
  }

  postMessage(message: EngineRequest): void {
    this.received.push(message);
    queueMicrotask(() => {
      if (!this.terminated) this.scope.onmessage?.({ data: message } as MessageEvent<EngineRequest>);
    });
  }

  terminate(): void {
    this.terminated = true;
  }
}

function harness(opts: SimOptions | (() => SimOptions) = {}) {
  const workers: SimWorker[] = [];
  const engine = createEngine({
    createWorker: () => {
      const w = new SimWorker(typeof opts === 'function' ? opts() : opts);
      workers.push(w);
      return w;
    },
  });
  return { engine, workers };
}

async function rejection(p: Promise<unknown>): Promise<EngineError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(EngineError);
    return e as EngineError;
  }
  throw new Error('se esperaba un rechazo');
}

const codeOf = async (p: Promise<unknown>): Promise<EngineErrorCode> => (await rejection(p)).code;

afterEach(() => {
  setEngine(null);
});

// ---------------------------------------------------------------------------

describe('info()', () => {
  it('devuelve ENGINE_INFO sin crear un Worker y coincide con el del wasm', async () => {
    const { engine, workers } = harness();
    const info = await engine.info();
    expect(workers).toHaveLength(0);
    expect(info).toEqual({ ...ENGINE_INFO });
    expect(info).toEqual(JSON.parse(wasm.info()));
  });
});

describe('loadStl', () => {
  it('devuelve la huella de sha256sum, el backend subtle y las estadísticas de la malla', async () => {
    const { engine, workers } = harness();
    const topo = await engine.loadStl(stlFile());
    expect(workers).toHaveLength(1);
    expect(topo.sha256).toBe(oracle.meta.stl_sha256);
    expect(topo.sha256).toBe(createHash('sha256').update(stl).digest('hex'));
    expect(topo.hashBackend).toBe('subtle');
    expect(topo.sizeBytes).toBe(stl.length);
    expect(topo.nVertices).toBe(oracle.mesh.n_vertices);
    expect(topo.nFaces).toBe(oracle.mesh.n_faces);
    expect(topo.bounds.xmin).toBeLessThan(topo.bounds.xmax);
    expect(topo.bounds.ymin).toBeLessThan(topo.bounds.ymax);
    expect(topo.bounds.zmin).toBeLessThan(topo.bounds.zmax);
    expect(Number.isInteger(topo.handle)).toBe(true);
    // El File viaja entero por postMessage: el cliente no lo lee.
    const load = workers[0].received[0];
    expect(load.type).toBe('load');
    expect(load.type === 'load' && load.file).toBeInstanceOf(File);
  });

  it('con isSecureContext=false la huella sale de Sha256Stream y es igual a la de subtle', async () => {
    const insecure = harness({ secure: false });
    const a = await insecure.engine.loadStl(stlFile());
    const secure = harness({ secure: true });
    const b = await secure.engine.loadStl(stlFile());
    expect(a.hashBackend).toBe('wasm');
    expect(b.hashBackend).toBe('subtle');
    expect(a.sha256).toBe(b.sha256);
    expect(a.sha256).toBe(oracle.meta.stl_sha256);
  });

  it('sin crypto.subtle disponible en contexto seguro también usa Sha256Stream', async () => {
    const { engine } = harness({ secure: true, deps: { subtle: null } });
    const topo = await engine.loadStl(stlFile());
    expect(topo.hashBackend).toBe('wasm');
    expect(topo.sha256).toBe(oracle.meta.stl_sha256);
  });

  it('el Worker trocea el File con slice() en bloques ≤ 8 MiB que cubren el archivo', async () => {
    expect(READ_CHUNK_BYTES).toBe(8 * 1024 * 1024);
    const file = stlFile();
    const calls: [number, number][] = [];
    const slice = file.slice.bind(file);
    file.slice = ((s?: number, e?: number) => {
      calls.push([s ?? 0, e ?? file.size]);
      return slice(s, e);
    }) as File['slice'];
    for (const secure of [true, false]) {
      calls.length = 0;
      const { engine } = harness({ secure, deps: { chunkBytes: 4097 } });
      const topo = await engine.loadStl(file);
      expect(topo.sha256).toBe(oracle.meta.stl_sha256);
      expect(calls.length).toBe(Math.ceil(stl.length / 4097));
      let pos = 0;
      for (const [s, e] of calls) {
        expect(s).toBe(pos);
        expect(e - s).toBeLessThanOrEqual(4097);
        pos = e;
      }
      expect(pos).toBe(stl.length);
    }
    // `chunkBytes` nunca puede superar el tope de C7.
    calls.length = 0;
    const big = harness({ deps: { chunkBytes: 64 * 1024 * 1024 } });
    await big.engine.loadStl(file);
    expect(calls.every(([s, e]) => e - s <= READ_CHUNK_BYTES)).toBe(true);
  });

  it('el progreso es monótono por fase y recorre read → parse → hash', async () => {
    const { engine } = harness({ deps: { chunkBytes: 8192 } });
    const seen: Progress[] = [];
    await engine.loadStl(stlFile(), { onProgress: (p) => seen.push({ ...p }) });
    const order = ['read', 'parse', 'hash'];
    expect(seen.length).toBeGreaterThan(3);
    let phaseIdx = 0;
    let lastDone = -1;
    for (const p of seen) {
      const idx = order.indexOf(p.phase);
      expect(idx).toBeGreaterThanOrEqual(phaseIdx);
      if (idx > phaseIdx) lastDone = -1;
      phaseIdx = idx;
      expect(p.done).toBeGreaterThanOrEqual(lastDone);
      expect(p.done).toBeLessThanOrEqual(p.total);
      lastDone = p.done;
    }
    const last = (phase: string) => seen.filter((p) => p.phase === phase).at(-1);
    expect(last('read')).toEqual({ phase: 'read', done: stl.length, total: stl.length });
    expect(last('parse')?.done).toBe(last('parse')?.total);
    expect(last('hash')?.done).toBe(last('hash')?.total);
  });

  it('mapea los errores del wasm a EngineErrorCode y termina el Worker', async () => {
    const { engine, workers } = harness();
    const ascii = new TextEncoder().encode('solid x\nendsolid x\n'.repeat(10));
    expect(await codeOf(engine.loadStl(stlFile(ascii)))).toBe('unsupported_format');
    expect(workers[0].terminated).toBe(true);

    expect(await codeOf(engine.loadStl(truncatedFile()))).toBe('invalid_stl');
    expect(workers).toHaveLength(2);
    expect(workers[1].terminated).toBe(true);

    const nan = new Uint8Array(stl);
    new DataView(nan.buffer).setFloat32(84 + 12, Number.NaN, true);
    expect(await codeOf(engine.loadStl(stlFile(nan)))).toBe('non_finite_coordinates');
    expect(workers[2].terminated).toBe(true);

    // Tras un error el motor sigue sirviendo con un Worker nuevo.
    const ok = await engine.loadStl(stlFile());
    expect(ok.sha256).toBe(oracle.meta.stl_sha256);
    expect(workers).toHaveLength(4);
    expect(workers[3].terminated).toBe(false);
  });

  it('el mensaje de error conserva el detalle del wasm', async () => {
    const { engine } = harness();
    const err = await rejection(engine.loadStl(truncatedFile()));
    expect(err.code).toBe('invalid_stl');
    expect(err.message).not.toMatch(/^invalid_stl: /);
    expect(err.message.length).toBeGreaterThan(0);
  });

  it('un fallo al cargar el wasm es engine_unavailable', async () => {
    const { engine, workers } = harness({
      deps: { loadWasm: () => Promise.reject(new TypeError('Failed to fetch')) },
    });
    expect(await codeOf(engine.loadStl(stlFile()))).toBe('engine_unavailable');
    expect(workers[0].terminated).toBe(true);
  });

  it('una señal ya cancelada rechaza con aborted sin crear Worker', async () => {
    const { engine, workers } = harness();
    const ac = new AbortController();
    ac.abort();
    expect(await codeOf(engine.loadStl(stlFile(), { signal: ac.signal }))).toBe('aborted');
    expect(workers).toHaveLength(0);
  });

  it('cancelar durante la carga rechaza con aborted y termina el Worker', async () => {
    const { engine, workers } = harness({ deps: { chunkBytes: 4096 } });
    const ac = new AbortController();
    const p = engine.loadStl(stlFile(), {
      signal: ac.signal,
      onProgress: (pr) => {
        if (pr.phase === 'read') ac.abort();
      },
    });
    expect(await codeOf(p)).toBe('aborted');
    expect(workers[0].terminated).toBe(true);
  });

  it('cancelar durante la carga del wasm aborta antes de emitir read ni leer el archivo', async () => {
    let requestWasm!: () => void;
    const wasmRequested = new Promise<void>((resolveFn) => {
      requestWasm = resolveFn;
    });
    let releaseWasm!: () => void;
    const wasmGate = new Promise<void>((resolveFn) => {
      releaseWasm = resolveFn;
    });
    const { engine, workers } = harness({
      deps: {
        loadWasm: async () => {
          requestWasm();
          await wasmGate;
          return wasm as unknown as WasmApi;
        },
      },
    });
    const file = stlFile();
    let slices = 0;
    const slice = file.slice.bind(file);
    file.slice = ((s?: number, e?: number) => {
      slices++;
      return slice(s, e);
    }) as File['slice'];
    const ac = new AbortController();
    const seen: Progress[] = [];
    const p = engine.loadStl(file, {
      signal: ac.signal,
      onProgress: (pr) => seen.push({ ...pr }),
    });
    await wasmRequested;
    ac.abort();
    // La cancelación llega al Worker mientras el wasm sigue cargando.
    await new Promise((resolveFn) => setTimeout(resolveFn, 0));
    releaseWasm();

    expect(await codeOf(p)).toBe('aborted');
    expect(seen.filter((pr) => pr.phase === 'read')).toHaveLength(0);
    const readEvents = workers[0].emitted.filter(
      ({ event }) => event.type === 'progress' && event.progress.phase === 'read',
    );
    expect(readEvents).toHaveLength(0);
    expect(slices).toBe(0);
    expect(workers[0].terminated).toBe(true);
  });

  it('si no se puede crear el Worker, engine_unavailable', async () => {
    const engine = createEngine({
      createWorker: () => {
        throw new Error('Worker is not defined');
      },
    });
    expect(await codeOf(engine.loadStl(stlFile()))).toBe('engine_unavailable');
  });

  it('sin Worker en el entorno y sin inyección, engine_unavailable (por defecto)', async () => {
    expect(typeof (globalThis as { Worker?: unknown }).Worker).toBe('undefined');
    expect(await codeOf(createEngine().loadStl(stlFile()))).toBe('engine_unavailable');
  });
});

describe('un Worker por archivo (C7)', () => {
  it('dos loadStl seguidos crean dos Workers y el primero queda terminado', async () => {
    const { engine, workers } = harness();
    const a = await engine.loadStl(stlFile());
    expect(workers).toHaveLength(1);
    expect(workers[0].terminated).toBe(false);
    const b = await engine.loadStl(stlFile());
    expect(workers).toHaveLength(2);
    expect(workers[0].terminated).toBe(true);
    expect(workers[1].terminated).toBe(false);
    expect(a.handle).not.toBe(b.handle);
    // El handle viejo ya no sirve aunque el wasm numere igual en el Worker nuevo.
    expect(await codeOf(engine.cutSections(a.handle, WIRES.slice(0, 1)))).toBe('aborted');
    const ok = await engine.cutSections(b.handle, WIRES.slice(0, 1));
    expect(ok).toHaveLength(1);
  });

  it('cargar de nuevo con un corte en curso lo rechaza con aborted', async () => {
    const { engine, workers } = harness();
    const a = await engine.loadStl(stlFile());
    const pending = engine.cutSections(a.handle, WIRES);
    const second = engine.loadStl(stlFile());
    expect(await codeOf(pending)).toBe('aborted');
    await second;
    expect(workers[0].terminated).toBe(true);
  });

  it('dispose termina el Worker y los métodos posteriores rechazan con aborted', async () => {
    const { engine, workers } = harness();
    const topo = await engine.loadStl(stlFile());
    await engine.dispose(topo.handle);
    expect(workers[0].terminated).toBe(true);
    expect(await codeOf(engine.cutSections(topo.handle, WIRES.slice(0, 1)))).toBe('aborted');
    await expect(engine.dispose(topo.handle)).resolves.toBeUndefined();
    // Se puede volver a cargar con un Worker nuevo.
    const again = await engine.loadStl(stlFile());
    expect(workers).toHaveLength(2);
    expect(again.sha256).toBe(oracle.meta.stl_sha256);
  });

  it('un error no fatal del Worker (onerror) rechaza lo pendiente con engine_unavailable', async () => {
    const { engine, workers } = harness();
    const topo = await engine.loadStl(stlFile());
    const pending = engine.cutSections(topo.handle, WIRES);
    workers[0].onerror?.({ message: 'boom', preventDefault() {} } as unknown as ErrorEvent);
    expect(await codeOf(pending)).toBe('engine_unavailable');
    expect(workers[0].terminated).toBe(true);
  });
});

describe('cutSections', () => {
  it('coincide con el oráculo y corta en sub-lotes de 8 liberando cada CutBatch', async () => {
    expect(CUT_SUBBATCH_SIZE).toBe(8);
    const sizes: number[] = [];
    let frees = 0;
    const spied = {
      ...wasm,
      cut_sections: (h: number, json: string) => {
        sizes.push((JSON.parse(json) as unknown[]).length);
        const batch = wasm.cut_sections(h, json);
        const free = batch.free.bind(batch);
        batch.free = () => {
          frees++;
          free();
        };
        return batch;
      },
    } as unknown as WasmApi;
    const { engine, workers } = harness({ deps: { loadWasm: () => Promise.resolve(spied) } });
    const topo = await engine.loadStl(stlFile());
    const seen: Progress[] = [];
    const items = await engine.cutSections(topo.handle, WIRES, {
      onProgress: (p) => seen.push({ ...p }),
    });

    expect(sizes).toEqual([8, 8, 3]);
    expect(frees).toBe(3);
    expect(items).toHaveLength(oracle.sections.length);
    let maxAbs = 0;
    let failed = 0;
    items.forEach((got, i) => {
      const want = oracle.sections[i];
      expect(got.sectionKey).toBe(want.wire.section_key);
      expect(got.warnings).toEqual(want.nodes.warnings);
      expect(got.distances).toBeInstanceOf(Float64Array);
      expect(got.elevations).toBeInstanceOf(Float64Array);
      if (want.nodes.warnings.length > 0) {
        failed++;
        expect(got.status).toBe('failed');
        expect(got.distances).toHaveLength(0);
        expect(got.elevations).toHaveLength(0);
        return;
      }
      expect(got.status).toBe('ok');
      expect(got.distances).toHaveLength(want.nodes.distances.length);
      expect(got.elevations).toHaveLength(want.nodes.elevations.length);
      for (let k = 0; k < got.distances.length; k++) {
        maxAbs = Math.max(
          maxAbs,
          Math.abs(got.distances[k] - want.nodes.distances[k]),
          Math.abs(got.elevations[k] - want.nodes.elevations[k]),
        );
      }
    });
    expect(failed).toBe(4);
    expect(maxAbs).toBeLessThanOrEqual(1e-9);

    const cuts = seen.filter((p) => p.phase === 'cut');
    expect(cuts.map((p) => p.done)).toEqual([8, 16, 19]);
    expect(cuts.every((p) => p.total === 19)).toBe(true);

    // Transferibles de la respuesta: dos ArrayBuffer por ítem (los `failed` aportan dos vacíos),
    // todos distintos, propios de cada ítem y ajenos a la memoria del wasm.
    const results = workers[0].emitted.filter(
      ({ event }) => event.type === 'result' && Array.isArray(event.payload),
    );
    const transfer = results.at(-1)?.transfer ?? [];
    expect(transfer).toHaveLength(2 * items.length);
    expect(new Set(transfer).size).toBe(transfer.length);
    for (const it of items) {
      for (const arr of [it.distances, it.elevations]) {
        expect(transfer).toContain(arr.buffer);
        expect(arr.byteOffset).toBe(0);
        expect(arr.buffer.byteLength).toBe(arr.byteLength);
      }
    }
    expect(transfer).not.toContain(wasmMemory.buffer);
  });

  it('lote vacío devuelve []', async () => {
    const { engine } = harness();
    const topo = await engine.loadStl(stlFile());
    expect(await engine.cutSections(topo.handle, [])).toEqual([]);
  });

  it('cancelar durante cut rechaza con aborted tras el sub-lote en curso', async () => {
    const sizes: number[] = [];
    let frees = 0;
    const spied = {
      ...wasm,
      cut_sections: (h: number, json: string) => {
        sizes.push((JSON.parse(json) as unknown[]).length);
        const batch = wasm.cut_sections(h, json);
        const free = batch.free.bind(batch);
        batch.free = () => {
          frees++;
          free();
        };
        return batch;
      },
    } as unknown as WasmApi;
    const { engine, workers } = harness({ deps: { loadWasm: () => Promise.resolve(spied) } });
    const topo = await engine.loadStl(stlFile());
    const ac = new AbortController();
    const p = engine.cutSections(topo.handle, WIRES, {
      signal: ac.signal,
      onProgress: (pr) => {
        if (pr.phase === 'cut' && pr.done === 8) ac.abort();
      },
    });
    expect(await codeOf(p)).toBe('aborted');
    expect(sizes).toEqual([8]); // el sub-lote en curso termina; el siguiente no arranca
    expect(frees).toBe(1);
    expect(workers[0].received.some((m) => m.type === 'cancel')).toBe(true);
    // El Worker sigue vivo y el handle sigue sirviendo.
    expect(workers[0].terminated).toBe(false);
    const again = await engine.cutSections(topo.handle, WIRES.slice(0, 2));
    expect(again).toHaveLength(2);
  });

  it('una señal ya cancelada rechaza con aborted sin enviar nada', async () => {
    const { engine, workers } = harness();
    const topo = await engine.loadStl(stlFile());
    const before = workers[0].received.length;
    const ac = new AbortController();
    ac.abort();
    expect(await codeOf(engine.cutSections(topo.handle, WIRES, { signal: ac.signal }))).toBe(
      'aborted',
    );
    expect(workers[0].received.length).toBe(before);
  });

  it('más de MAX_PROFILE_ITEMS secciones es too_large', async () => {
    const { engine } = harness();
    const topo = await engine.loadStl(stlFile());
    const many = Array.from({ length: MAX_PROFILE_ITEMS + 1 }, () => WIRES[0]);
    expect(await codeOf(engine.cutSections(topo.handle, many))).toBe('too_large');
    // Sigue sano.
    expect(await engine.cutSections(topo.handle, WIRES.slice(0, 1))).toHaveLength(1);
  });

  it('una entrada no finita se mapea a non_finite_coordinates', async () => {
    const { engine } = harness();
    const topo = await engine.loadStl(stlFile());
    const bad = [{ ...WIRES[0], dx: Number.NaN }];
    expect(await codeOf(engine.cutSections(topo.handle, bad))).toBe('non_finite_coordinates');
  });
});

describe('decimate / contours / planGrid (F4.5)', () => {
  it('ya no lanzan engine_unavailable: el detalle está en derived.node.test.ts', async () => {
    const { engine } = harness();
    const topo = await engine.loadStl(stlFile());
    const mesh = await engine.decimate(topo.handle, { maxFaces: 100 });
    expect(mesh.faces.length / 3).toBeLessThanOrEqual(100);
    const set = await engine.contours(topo.handle, { interval: 15 });
    expect(set.lines.length).toBeGreaterThan(0);
    const grid = await engine.planGrid(topo.handle, { x0: 0, y0: 0, cell_m: 1, nx: 2, ny: 2 });
    expect(grid).toBeInstanceOf(Float32Array);
    expect(grid.length).toBe(4);
  });

  it('sin topografía cargada rechazan con aborted', async () => {
    const { engine } = harness();
    expect(await codeOf(engine.decimate(1, { maxFaces: 100 }))).toBe('aborted');
    expect(await codeOf(engine.contours(1, { interval: 5 }))).toBe('aborted');
    expect(
      await codeOf(engine.planGrid(1, { x0: 0, y0: 0, cell_m: 1, nx: 2, ny: 2 })),
    ).toBe('aborted');
  });
});

describe('mapWasmError', () => {
  it('toma el prefijo <code>: del mensaje del wasm', () => {
    for (const code of [
      'unsupported_format',
      'invalid_stl',
      'non_finite_coordinates',
      'too_large',
      'out_of_memory',
      'aborted',
      'engine_unavailable',
      'internal',
    ] as const) {
      const e = mapWasmError(new Error(`${code}: detalle del motor`));
      expect(e.code).toBe(code);
      expect(e.message).toBe('detalle del motor');
    }
  });

  it('conserva un EngineError y trata lo desconocido como internal', () => {
    const own = new EngineError('too_large', 'x');
    expect(mapWasmError(own)).toBe(own);
    expect(mapWasmError(new Error('algo raro')).code).toBe('internal');
    expect(mapWasmError(new Error('no_existe: nada')).code).toBe('internal');
    expect(mapWasmError('texto suelto').code).toBe('internal');
    expect(mapWasmError(undefined).code).toBe('internal');
    expect(mapWasmError(new WebAssembly.RuntimeError('unreachable')).code).toBe('internal');
  });

  it('detecta la falta de memoria', () => {
    expect(mapWasmError(new RangeError('Array buffer allocation failed')).code).toBe(
      'out_of_memory',
    );
    expect(mapWasmError(new RangeError('Invalid typed array length: 4294967296')).code).toBe(
      'out_of_memory',
    );
    expect(mapWasmError(new Error('WebAssembly.Memory(): could not allocate memory')).code).toBe(
      'out_of_memory',
    );
    expect(mapWasmError(new Error('Out of memory')).code).toBe('out_of_memory');
  });
});

describe('getEngine() por defecto', () => {
  it('devuelve un motor real (no FakeEngine) cuyo info() no crea Worker', async () => {
    setEngine(null);
    const engine = getEngine();
    expect(engine).toBe(getEngine());
    expect(await engine.info()).toEqual({ ...ENGINE_INFO });
    expect(engine.constructor.name).not.toBe('FakeEngine');
  });
});
