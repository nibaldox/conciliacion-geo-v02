// @vitest-environment node
/**
 * Agotamiento real de la memoria wasm a mitad de la carga (hallazgo de F6.6).
 *
 * En Rust→wasm un fallo de asignación llama a `handle_alloc_error` → abort → `unreachable`, igual
 * que un `panic` real. El crate lleva un `#[global_allocator]` envoltorio que anota el fallo
 * (`take_alloc_failure()`); el Worker lo consulta tras un `WebAssembly.RuntimeError` y solo
 * entonces responde `out_of_memory`. Aquí:
 *  - el agotamiento es real: se fija `--wasm-max-mem-pages` (bandera de V8) antes de instanciar el
 *    wasm, de modo que `memory.grow` falla a mitad del parseo de un STL grande;
 *  - un `unreachable` con memoria disponible (abort real provocado por un diseño inválido que no
 *    es una asignación) sigue siendo `internal`.
 */

import v8 from 'node:v8';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, EngineRequest, EngineWorkerScope } from '../contract';
import { mapWasmError, setupEngineWorker, type WasmApi } from '../worker';

type WasmModule = typeof import('../wasm/topo_wasm.js');

const HERE = dirname(fileURLToPath(import.meta.url));
const WASM_BYTES = readFileSync(resolve(HERE, '../wasm/topo_wasm_bg.wasm'));
/** Valor por defecto de V8 (4 GiB). */
const DEFAULT_MAX_PAGES = 65536;
const PAGE = 65536;

/** STL binario con vértices todos distintos: el parseo crece más allá de lo reservado de antemano. */
function bigStl(triangles: number): Uint8Array {
  const out = new Uint8Array(84 + triangles * 50);
  const view = new DataView(out.buffer);
  view.setUint32(80, triangles, true);
  for (let t = 0; t < triangles; t++) {
    const at = 84 + t * 50;
    view.setFloat32(at + 8, 1, true); // normal (0, 0, 1)
    for (let v = 0; v < 3; v++) {
      view.setFloat32(at + 12 + v * 12, t, true); // x único por triángulo
      view.setFloat32(at + 16 + v * 12, v, true); // y = 0, 1, 2
      view.setFloat32(at + 20 + v * 12, 0, true);
    }
  }
  return out;
}

/** Instancia nueva del wasm (el módulo generado guarda la instancia en una variable global). */
async function freshWasm(
  maxPages: number,
): Promise<{ mod: WasmModule; memory: WebAssembly.Memory }> {
  vi.resetModules();
  v8.setFlagsFromString(`--wasm-max-mem-pages=${maxPages}`);
  try {
    const mod = await import('../wasm/topo_wasm.js');
    const inst = mod.initSync({ module: WASM_BYTES });
    return { mod, memory: inst.memory };
  } finally {
    v8.setFlagsFromString(`--wasm-max-mem-pages=${DEFAULT_MAX_PAGES}`);
  }
}

interface RunResult {
  events: EngineEvent[];
  last: EngineEvent;
}

/** Corre `load` por el despachador real del Worker con el `api` dado. */
async function runLoad(api: WasmApi, bytes: Uint8Array, chunkBytes: number): Promise<RunResult> {
  const events: EngineEvent[] = [];
  let finish: (e: EngineEvent) => void = () => undefined;
  const done = new Promise<EngineEvent>((r) => (finish = r));
  const scope: EngineWorkerScope = {
    isSecureContext: false, // huella incremental del wasm: la memoria se agota dentro del wasm
    onmessage: null,
    postMessage: (event) => {
      events.push(event);
      if (event.type === 'result' || event.type === 'error') finish(event);
    },
  };
  setupEngineWorker(scope, { loadWasm: () => Promise.resolve(api), chunkBytes });
  const file = new File([new Uint8Array(bytes)], 'grande.stl');
  const req: EngineRequest = { id: 1, type: 'load', file };
  scope.onmessage?.({ data: req } as MessageEvent<EngineRequest>);
  return { events, last: await done };
}

const readProgress = (events: EngineEvent[]) =>
  events.flatMap((e) => (e.type === 'progress' && e.progress.phase === 'read' ? [e.progress] : []));

afterEach(() => {
  v8.setFlagsFromString(`--wasm-max-mem-pages=${DEFAULT_MAX_PAGES}`);
});

describe('agotamiento real de la memoria wasm a mitad de la carga', () => {
  const TRIANGLES = 60_000;
  const CHUNK = 256 * 1024;
  const stl = bigStl(TRIANGLES);

  it('carga completa sin límite y mide la memoria que necesita', async () => {
    const { mod, memory } = await freshWasm(DEFAULT_MAX_PAGES);
    const { last } = await runLoad(mod as unknown as WasmApi, stl, CHUNK);
    expect(last.type).toBe('result');
    // El caso de abajo solo prueba algo si el límite queda por debajo de esto.
    expect(memory.buffer.byteLength / PAGE).toBeGreaterThan(300);
  });

  it('un memory.grow fallido tras la reserva inicial se informa como out_of_memory', async () => {
    const unlimited = await freshWasm(DEFAULT_MAX_PAGES);
    await runLoad(unlimited.mod as unknown as WasmApi, stl, CHUNK);
    const peakPages = unlimited.memory.buffer.byteLength / PAGE;

    const limitPages = Math.floor(peakPages * 0.6);
    const { mod, memory } = await freshWasm(limitPages);
    expect(() => memory.grow(peakPages)).toThrow(); // el límite es real

    const { events, last } = await runLoad(mod as unknown as WasmApi, stl, CHUNK);

    expect(last.type).toBe('error');
    if (last.type !== 'error') return;
    expect(last.code).toBe('out_of_memory');
    expect(last.message).toMatch(/memoria/i);
    // A mitad de la carga: la reserva inicial y varios trozos ya habían pasado.
    const reads = readProgress(events);
    const doneBytes = reads[reads.length - 1].done;
    expect(doneBytes).toBeGreaterThan(CHUNK);
    expect(doneBytes).toBeLessThan(stl.length);
  });
});

describe('un unreachable con memoria disponible sigue siendo internal', () => {
  it('abort real del wasm que no es una asignación (diseño inválido en __wbindgen_malloc)', async () => {
    const { mod } = await freshWasm(DEFAULT_MAX_PAGES);
    const inst = mod.initSync({ module: WASM_BYTES }) as unknown as {
      __wbindgen_malloc: (size: number, align: number) => number;
    };
    // Alineación que no es potencia de 2: `malloc_failure()` → abort, sin pedir memoria.
    let thrown: unknown;
    try {
      inst.__wbindgen_malloc(1, 3);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(WebAssembly.RuntimeError);
    expect((thrown as Error).message).toMatch(/unreachable/);
    expect(mod.take_alloc_failure()).toBe(false);
    expect(mapWasmError(thrown, mod.take_alloc_failure()).code).toBe('internal');

    // Y por el despachador del Worker, con la misma instancia.
    const api = {
      ...mod,
      StlSession: class extends mod.StlSession {
        override push(): void {
          inst.__wbindgen_malloc(1, 3);
        }
      },
    } as unknown as WasmApi;
    const { last } = await runLoad(api, bigStl(10), 1024);
    expect(last.type).toBe('error');
    if (last.type === 'error') expect(last.code).toBe('internal');
  });

  it('un fallo de asignación real sí deja la bandera, y se consume al leerla', async () => {
    const { mod } = await freshWasm(300);
    const inst = mod.initSync({ module: WASM_BYTES }) as unknown as {
      __wbindgen_malloc: (size: number, align: number) => number;
    };
    expect(mod.take_alloc_failure()).toBe(false);
    expect(() => inst.__wbindgen_malloc(100 * 1024 * 1024, 1)).toThrow(WebAssembly.RuntimeError);
    expect(mod.take_alloc_failure()).toBe(true);
    expect(mod.take_alloc_failure()).toBe(false);
  });
});

describe('mapWasmError con la bandera de asignación', () => {
  const unreachable = () => new WebAssembly.RuntimeError('unreachable');

  it('unreachable + asignación fallida → out_of_memory', () => {
    const e = mapWasmError(unreachable(), true);
    expect(e.code).toBe('out_of_memory');
    expect(e.message).toMatch(/memoria/i);
  });

  it('unreachable sin bandera (o sin consulta) → internal', () => {
    expect(mapWasmError(unreachable(), false).code).toBe('internal');
    expect(mapWasmError(unreachable()).code).toBe('internal');
  });

  it('la bandera no disfraza otros errores', () => {
    expect(mapWasmError(new WebAssembly.RuntimeError('memory access out of bounds'), true).code).toBe(
      'internal',
    );
    expect(mapWasmError(new Error('unreachable'), true).code).toBe('internal');
    expect(mapWasmError(new Error('invalid_stl: truncado'), true).code).toBe('invalid_stl');
    expect(mapWasmError(undefined, true).code).toBe('internal');
  });

  it('el Worker consulta la bandera tras un error y la consume (no queda obsoleta)', async () => {
    const take = vi.fn(() => false);
    const api = {
      StlSession: class {
        constructor() {
          /* sin estado */
        }
        push(): void {
          throw new WebAssembly.RuntimeError('unreachable');
        }
        free(): void {
          /* nada */
        }
      },
      Sha256Stream: class {
        update(): void {
          /* nada */
        }
        free(): void {
          /* nada */
        }
      },
      dispose: () => undefined,
      take_alloc_failure: take,
    } as unknown as WasmApi;
    const { last } = await runLoad(api, bigStl(10), 1024);
    expect(take).toHaveBeenCalledTimes(1);
    expect(last.type === 'error' && last.code).toBe('internal');
  });
});
