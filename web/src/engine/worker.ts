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
 *  - `decimate`, `contours` y `planGrid` responden `engine_unavailable` hasta
 *    F4.5.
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
  type CutItem,
  type EngineErrorCode,
  type EngineEvent,
  type EngineRequest,
  type EngineWorkerScope,
  type LoadedTopo,
  type Progress,
  type SectionWire,
} from './contract';
import type * as WasmModule from './wasm/topo_wasm';

/** Subconjunto de la API del wasm que usa el Worker. */
export type WasmApi = Pick<
  typeof WasmModule,
  'StlSession' | 'Sha256Stream' | 'cut_sections' | 'dispose' | 'mesh_stats'
>;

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
 */
export function mapWasmError(e: unknown): EngineError {
  if (e instanceof EngineError) return e;
  const message = e instanceof Error ? e.message : typeof e === 'string' ? e : '';
  const m = CODE_PREFIX.exec(message);
  if (m && (ERROR_CODES as readonly string[]).includes(m[1])) {
    return new EngineError(m[1] as EngineErrorCode, m[2]);
  }
  if (OOM_PATTERN.test(message) && !(e instanceof WebAssembly.RuntimeError)) {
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
  let used = false;

  const post = (event: EngineEvent, transfer?: Transferable[]) =>
    scope.postMessage(event, transfer);
  const progress = (id: number, p: Progress) => post({ id, type: 'progress', progress: p });

  const getWasm = (): Promise<WasmApi> => {
    wasmPromise ??= (deps.loadWasm ?? defaultLoadWasm)().catch((e: unknown) => {
      throw new EngineError(
        'engine_unavailable',
        e instanceof Error ? e.message : 'no se pudo cargar el motor wasm',
      );
    });
    return wasmPromise;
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
      if (stream && !streamDone) stream.free();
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
        const data = batch.data;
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
        case 'decimate':
        case 'contours':
        case 'planGrid':
          throw new EngineError('engine_unavailable', `${req.type} no está disponible aún`);
        default:
          throw new EngineError('internal', 'mensaje desconocido');
      }
    } catch (e) {
      const err = mapWasmError(e);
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
