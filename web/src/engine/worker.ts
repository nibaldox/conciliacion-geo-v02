/**
 * F1.9 — Worker del motor local (C7).
 *
 * Despacha `EngineRequest` y responde con `EngineEvent`. Reglas de C7:
 *  - El wasm se carga de forma perezosa en el primer `load` (no hay `init`).
 *  - `load` recibe el `File`; el propio Worker lo trocea con `file.slice()` en
 *    bloques de ≤ 8 MiB y los empuja a `StlSession.push`.
 *  - Huella: `crypto.subtle.digest` si `isSecureContext` y existe
 *    `crypto.subtle`; si no, `Sha256Stream` (crate `sha2`) del wasm, con los
 *    mismos trozos. Ambas dan la huella de `sha256sum`.
 *  - `cut` corta en sub-lotes de 8 secciones y cede al bucle de eventos entre
 *    sub-lotes: `cancel` se atiende al terminar el sub-lote en curso (una
 *    llamada wasm síncrona no se puede interrumpir). Cada `CutBatch` se libera
 *    con `free()` en `finally`.
 *  - Un Worker atiende un solo archivo: el cliente crea uno nuevo por carga y
 *    lo termina al cambiar o borrar la topografía (la memoria wasm no se
 *    devuelve).
 *  - `decimate` (F4.5) lee los buffers de la malla completa del wasm
 *    (`mesh_positions`/`mesh_indices`) y llama a `decimateMesh` (TypeScript con
 *    `meshoptimizer`, `decimate.ts`); `contours` y `planGrid` van por el wasm.
 *    Cada `ContourBatch` se libera con `free()` en `finally`; los arrays
 *    resultantes se transfieren sin copiar. La grilla toda `NaN` se devuelve
 *    tal cual (su traducción al TPG1 es de `sync.ts`).
 *
 * Sin `/// <reference lib="webworker" />`: el ámbito global se modela con la
 * interfaz mínima `EngineWorkerScope` (`contract.ts`). Toda la lógica vive en
 * `setupEngineWorker(scope, deps)` para poder probarla en proceso; el
 * arranque real solo ocurre dentro de un Worker.
 */

import {
  CUT_SUBBATCH_SIZE,
  EngineError,
  MAX_PROFILE_ITEMS,
  READ_CHUNK_BYTES,
  type ContourSet,
  type CutItem,
  type DecimatedMesh,
  type EngineErrorCode,
  type EngineEvent,
  type EngineRequest,
  type EngineWorkerScope,
  type LoadedTopo,
  type PlanGridSpec,
  type Progress,
  type SectionWire,
} from './contract';
import { decimateMesh } from './decimate';
import type * as WasmModule from './wasm/topo_wasm';

/** Subconjunto de la API del wasm que usa el Worker. */
export type WasmApi = Pick<
  typeof WasmModule,
  | 'StlSession'
  | 'Sha256Stream'
  | 'cut_sections'
  | 'dispose'
  | 'mesh_stats'
  | 'mesh_positions'
  | 'mesh_indices'
  | 'contours'
  | 'plan_grid'
> & {
  /**
   * Lee y borra la bandera «el asignador devolvió nulo» (`take_alloc_failure` del wasm). Opcional
   * para tolerar dobles de prueba y artefactos anteriores.
   */
  take_alloc_failure?: () => boolean;
};

export interface EngineWorkerDeps {
  /** Carga e instancia el wasm; por defecto, el módulo generado (carga perezosa). */
  loadWasm?: () => Promise<WasmApi>;
  /** `crypto.subtle`; `null` fuerza `Sha256Stream`. Por defecto `globalThis.crypto?.subtle`. */
  subtle?: SubtleCrypto | null;
  /** Tamaño de trozo de lectura; nunca supera `READ_CHUNK_BYTES`. */
  chunkBytes?: number;
  /** Cede al bucle de eventos entre sub-lotes de `cut`. */
  yieldToEventLoop?: () => Promise<void>;
}

const ERROR_CODES: readonly EngineErrorCode[] = [
  'unsupported_format',
  'invalid_stl',
  'non_finite_coordinates',
  'too_large',
  'out_of_memory',
  'aborted',
  'engine_unavailable',
  'internal',
];

const CODE_PREFIX = /^([a-z_]+): ([\s\S]*)$/;
const OOM_PATTERN =
  /out of memory|allocation failed|could not allocate|invalid (typed )?array (buffer )?length|invalid array buffer length|cannot allocate/i;

/**
 * Traduce lo que lance el wasm (o el entorno) a `EngineError`. El wasm lanza
 * `Error("<code>: <detalle>")` con códigos de C7: se toma el prefijo. Lo que no
 * encaja es `internal`; la falta de memoria se reconoce por su mensaje.
 *
 * Un fallo de asignación sin manejar en Rust→wasm aborta el módulo con
 * `WebAssembly.RuntimeError: unreachable`, indistinguible por el mensaje de un `panic` real
 * (defecto del motor). Por eso un `RuntimeError` nunca se toma por falta de memoria según su
 * texto: solo si `allocFailed` (la bandera del asignador del crate, `take_alloc_failure`) dice
 * que una reserva devolvió nulo, y solo para `unreachable`; cualquier otro caso sigue siendo
 * `internal`.
 */
export function mapWasmError(e: unknown, allocFailed = false): EngineError {
  if (e instanceof EngineError) return e;
  const message = e instanceof Error ? e.message : typeof e === 'string' ? e : '';
  const m = CODE_PREFIX.exec(message);
  if (m && (ERROR_CODES as readonly string[]).includes(m[1])) {
    return new EngineError(m[1] as EngineErrorCode, m[2]);
  }
  if (e instanceof WebAssembly.RuntimeError) {
    if (allocFailed && /^unreachable\b/i.test(message)) {
      return new EngineError(
        'out_of_memory',
        'se agotó la memoria del motor wasm (la reserva que falló abortó el módulo)',
      );
    }
    return new EngineError('internal', message || 'error desconocido');
  }
  if (OOM_PATTERN.test(message)) {
    return new EngineError('out_of_memory', message);
  }
  return new EngineError('internal', message || 'error desconocido');
}

async function defaultLoadWasm(): Promise<WasmApi> {
  const mod = await import('./wasm/topo_wasm.js');
  await mod.default();
  return mod;
}

function defaultYield(): Promise<void> {
  if (typeof MessageChannel === 'undefined') {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      port2.close();
      resolve();
    };
    port2.postMessage(null);
  });
}

function toHex(buf: ArrayBuffer): string {
  let out = '';
  for (const b of new Uint8Array(buf)) out += b.toString(16).padStart(2, '0');
  return out;
}

interface ContourMeta {
  bounds: Record<string, number>;
  elevation_min: number;
  elevation_max: number;
  interval: number;
  levels: { elevation: number; lengths: number[] }[];
}

/** Un typed array que ocupa exactamente su `ArrayBuffer` (para transferirlo sin arrastrar memoria ajena). */
function owned<T extends Float64Array | Float32Array | Uint32Array>(a: T): T {
  if (a.byteOffset === 0 && a.buffer.byteLength === a.byteLength) return a;
  return a.slice() as T;
}

interface MetaItem {
  section_key: string;
  status: 'ok' | 'failed';
  warnings: string[];
  n: number;
  offset: number;
}

export function setupEngineWorker(scope: EngineWorkerScope, deps: EngineWorkerDeps = {}): void {
  const chunkBytes = Math.max(1, Math.min(deps.chunkBytes ?? READ_CHUNK_BYTES, READ_CHUNK_BYTES));
  const yieldNow = deps.yieldToEventLoop ?? defaultYield;
  const active = new Set<number>();
  const cancelled = new Set<number>();
  let wasmPromise: Promise<WasmApi> | null = null;
  let wasmApi: WasmApi | null = null;
  let used = false;

  const post = (event: EngineEvent, transfer?: Transferable[]) =>
    scope.postMessage(event, transfer);
  const progress = (id: number, p: Progress) => post({ id, type: 'progress', progress: p });

  const getWasm = (): Promise<WasmApi> => {
    wasmPromise ??= (deps.loadWasm ?? defaultLoadWasm)().then(
      (api) => (wasmApi = api),
      (e: unknown) => {
        throw new EngineError(
          'engine_unavailable',
          e instanceof Error ? e.message : 'no se pudo cargar el motor wasm',
        );
      },
    );
    return wasmPromise;
  };

  /**
   * Lee y borra la bandera de fallo de asignación del wasm. Se consume tras CADA error (no solo
   * tras un abort): un `try_reserve` que el motor maneja también la levanta y, si quedara puesta,
   * un `panic` posterior se disfrazaría de falta de memoria. Una instancia abortada sigue siendo
   * invocable para esta lectura (no reserva memoria).
   */
  const takeAllocFailure = (): boolean => {
    try {
      return wasmApi?.take_alloc_failure?.() ?? false;
    } catch {
      return false;
    }
  };

  const checkCancel = (id: number) => {
    if (cancelled.has(id)) throw new EngineError('aborted', 'cancelado');
  };

  const pickSubtle = (): SubtleCrypto | null => {
    if (!scope.isSecureContext) return null;
    if (deps.subtle !== undefined) return deps.subtle;
    return (globalThis as { crypto?: Crypto }).crypto?.subtle ?? null;
  };

  async function load(id: number, file: File): Promise<LoadedTopo> {
    if (used) throw new EngineError('internal', 'un Worker atiende un solo archivo');
    used = true;
    const wasm = await getWasm();
    checkCancel(id);
    const total = file.size;
    const subtle = pickSubtle();

    // Camino subtle: materializa el archivo para digerirlo. Si no cabe, se
    // usa el hash incremental del wasm.
    let whole: Uint8Array<ArrayBuffer> | null = null;
    if (subtle) {
      try {
        whole = new Uint8Array(total);
      } catch {
        whole = null;
      }
    }
    let stream: InstanceType<WasmApi['Sha256Stream']> | null = null;
    let streamDone = false;
    let session: InstanceType<WasmApi['StlSession']> | null = null;
    let handle: number | null = null;
    try {
      stream = whole ? null : new wasm.Sha256Stream();
      session = new wasm.StlSession(total);
      progress(id, { phase: 'read', done: 0, total });
      for (let pos = 0; pos < total; ) {
        checkCancel(id);
        const end = Math.min(pos + chunkBytes, total);
        const bytes = new Uint8Array(await file.slice(pos, end).arrayBuffer());
        checkCancel(id);
        session.push(bytes);
        if (whole) whole.set(bytes, pos);
        else stream?.update(bytes);
        pos = end;
        progress(id, { phase: 'read', done: pos, total });
      }
      checkCancel(id);

      progress(id, { phase: 'parse', done: 0, total: 1 });
      handle = session.finish();
      progress(id, { phase: 'parse', done: 1, total: 1 });

      progress(id, { phase: 'hash', done: 0, total: 1 });
      let sha256: string;
      if (whole && subtle) {
        sha256 = toHex(await subtle.digest('SHA-256', whole));
      } else {
        streamDone = true;
        sha256 = (stream as InstanceType<WasmApi['Sha256Stream']>).finalize_hex();
      }
      whole = null;
      progress(id, { phase: 'hash', done: 1, total: 1 });
      checkCancel(id);

      const st = wasm.mesh_stats(handle);
      const result: LoadedTopo = {
        handle,
        sha256,
        hashBackend: stream ? 'wasm' : 'subtle',
        sizeBytes: st[2],
        nVertices: st[0],
        nFaces: st[1],
        bounds: {
          xmin: st[3],
          xmax: st[4],
          ymin: st[5],
          ymax: st[6],
          zmin: st[7],
          zmax: st[8],
        },
      };
      handle = null; // entregado: ya no se libera aquí
      return result;
    } catch (e) {
      if (handle !== null) wasm.dispose(handle);
      throw e;
    } finally {
      if (session) {
        try {
          session.free();
        } catch {
          /* ya liberada */
        }
      }
      if (stream && !streamDone) {
        try {
          stream.free();
        } catch {
          /* ya liberada: no enmascara el error original */
        }
      }
    }
  }

  async function cut(
    id: number,
    handle: number,
    sections: SectionWire[],
  ): Promise<{ items: CutItem[]; transfer: Transferable[] }> {
    if (sections.length > MAX_PROFILE_ITEMS) {
      throw new EngineError(
        'too_large',
        `${sections.length} secciones; el máximo por llamada es ${MAX_PROFILE_ITEMS}`,
      );
    }
    const wasm = await getWasm();
    const items: CutItem[] = [];
    const transfer: Transferable[] = [];
    const total = sections.length;
    for (let i = 0; i < total; i += CUT_SUBBATCH_SIZE) {
      checkCancel(id);
      const batchSections = sections.slice(i, i + CUT_SUBBATCH_SIZE);
      let batch: ReturnType<WasmApi['cut_sections']> | undefined;
      try {
        batch = wasm.cut_sections(handle, JSON.stringify(batchSections));
        const meta = JSON.parse(batch.meta) as MetaItem[];
        const data = batch.take_data();
        if (meta.length !== batchSections.length) {
          throw new EngineError('internal', 'el motor devolvió un número de cortes inesperado');
        }
        for (const m of meta) {
          const ok = m.status === 'ok';
          const distances = ok ? data.slice(m.offset, m.offset + m.n) : new Float64Array(0);
          const elevations = ok
            ? data.slice(m.offset + m.n, m.offset + 2 * m.n)
            : new Float64Array(0);
          items.push({
            sectionKey: m.section_key,
            status: m.status,
            warnings: m.warnings,
            distances,
            elevations,
          });
          transfer.push(distances.buffer, elevations.buffer);
        }
      } finally {
        batch?.free();
      }
      const done = Math.min(i + CUT_SUBBATCH_SIZE, total);
      progress(id, { phase: 'cut', done, total });
      if (done < total) await yieldNow();
    }
    return { items, transfer };
  }

  async function decimate(
    id: number,
    handle: number,
    maxFaces: number,
    roi?: [number, number, number, number],
  ): Promise<{ mesh: DecimatedMesh; transfer: Transferable[] }> {
    const wasm = await getWasm();
    checkCancel(id);
    progress(id, { phase: 'decimate', done: 0, total: 1 });
    // Copias fuera de la memoria wasm (≈10 MB + ≈10 MB con 829 677 caras); no hay vistas sobre `memory.buffer`.
    const positions = wasm.mesh_positions(handle);
    const indices = wasm.mesh_indices(handle);
    const mesh = await decimateMesh({ positions, indices }, { maxFaces, roi });
    checkCancel(id);
    const out: DecimatedMesh = {
      x: owned(mesh.x),
      y: owned(mesh.y),
      z: owned(mesh.z),
      faces: owned(mesh.faces),
    };
    progress(id, { phase: 'decimate', done: 1, total: 1 });
    return { mesh: out, transfer: [out.x.buffer, out.y.buffer, out.z.buffer, out.faces.buffer] };
  }

  async function contours(id: number, handle: number, interval: number): Promise<ContourSet> {
    const wasm = await getWasm();
    checkCancel(id);
    progress(id, { phase: 'contours', done: 0, total: 1 });
    let batch: ReturnType<WasmApi['contours']> | undefined;
    let set: ContourSet;
    try {
      batch = wasm.contours(handle, interval);
      const meta = JSON.parse(batch.meta) as ContourMeta;
      const data = batch.take_data();
      let at = 0;
      const lines: ContourSet['lines'] = meta.levels.map((level) => ({
        elevation: level.elevation,
        segments: level.lengths.map((n) => {
          const line: [number, number][] = new Array<[number, number]>(n);
          for (let k = 0; k < n; k++, at += 2) line[k] = [data[at], data[at + 1]];
          return line;
        }),
      }));
      if (at !== data.length) {
        throw new EngineError('internal', 'el motor devolvió un número de puntos inesperado');
      }
      set = {
        bounds: meta.bounds,
        elevation_min: meta.elevation_min,
        elevation_max: meta.elevation_max,
        interval: meta.interval,
        lines,
      };
    } finally {
      batch?.free();
    }
    checkCancel(id);
    progress(id, { phase: 'contours', done: 1, total: 1 });
    return set;
  }

  async function planGrid(
    id: number,
    handle: number,
    spec: PlanGridSpec,
  ): Promise<{ grid: Float32Array; transfer: Transferable[] }> {
    const wasm = await getWasm();
    checkCancel(id);
    progress(id, { phase: 'grid', done: 0, total: 1 });
    const grid = owned(wasm.plan_grid(handle, spec.x0, spec.y0, spec.cell_m, spec.nx, spec.ny));
    checkCancel(id);
    progress(id, { phase: 'grid', done: 1, total: 1 });
    return { grid, transfer: [grid.buffer] };
  }

  async function dispatch(req: EngineRequest): Promise<void> {
    const { id } = req;
    active.add(id);
    try {
      switch (req.type) {
        case 'load': {
          post({ id, type: 'result', payload: await load(id, req.file) });
          break;
        }
        case 'cut': {
          const { items, transfer } = await cut(id, req.handle, req.sections);
          post({ id, type: 'result', payload: items }, transfer);
          break;
        }
        case 'dispose': {
          (await getWasm()).dispose(req.handle);
          post({ id, type: 'result', payload: null });
          break;
        }
        case 'decimate': {
          const { mesh, transfer } = await decimate(id, req.handle, req.maxFaces, req.roi);
          post({ id, type: 'result', payload: mesh }, transfer);
          break;
        }
        case 'contours': {
          post({ id, type: 'result', payload: await contours(id, req.handle, req.interval) });
          break;
        }
        case 'planGrid': {
          const { grid, transfer } = await planGrid(id, req.handle, req.spec);
          post({ id, type: 'result', payload: grid }, transfer);
          break;
        }
        default:
          throw new EngineError('internal', 'mensaje desconocido');
      }
    } catch (e) {
      const err = mapWasmError(e, takeAllocFailure());
      post({ id, type: 'error', code: err.code, message: err.message });
    } finally {
      active.delete(id);
      cancelled.delete(id);
    }
  }

  scope.onmessage = (ev) => {
    const req = ev.data;
    if (req.type === 'cancel') {
      // Solo tiene efecto sobre una petición en curso.
      if (active.has(req.target)) cancelled.add(req.target);
      return;
    }
    void dispatch(req);
  };
}

// Arranque real: solo dentro de un Worker (no en el hilo principal ni en pruebas).
if (typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope !== 'undefined') {
  setupEngineWorker(globalThis as unknown as EngineWorkerScope);
}
