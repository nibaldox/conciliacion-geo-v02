/**
 * F1.9 — Cliente TypeScript del motor local (C7): `createEngine(): TopoEngine`.
 *
 * Reglas de C7:
 *  - Un Worker de módulo nuevo por archivo: cada `loadStl` crea uno y termina
 *    el anterior con `terminate()`; `dispose` también lo termina. A lo sumo hay
 *    un Worker de topografía vivo (la memoria wasm no se devuelve).
 *  - El cliente no lee el archivo: envía el `File` por `postMessage` y el
 *    Worker lo trocea.
 *  - `info()` devuelve `ENGINE_INFO` sin crear un Worker.
 *  - Los errores llegan como `EngineError` con un `EngineErrorCode`.
 *  - `decimate`/`contours`/`planGrid` (F4.5) corren en el mismo Worker sobre la
 *    malla completa del wasm; los typed arrays vuelven transferidos.
 *
 * `LoadedTopo.handle` es un identificador del cliente (único por carga), no el
 * del wasm: dos Workers numeran sus mallas igual y un handle de un archivo
 * anterior nunca debe servir sobre el siguiente. El cliente traduce al handle
 * del wasm al enviar cada petición.
 */

import {
  ENGINE_INFO,
  EngineError,
  type ContourSet,
  type CutItem,
  type DecimatedMesh,
  type EngineCallOptions,
  type EngineErrorCode,
  type EngineEvent,
  type EngineInfo,
  type EngineRequest,
  type LoadedTopo,
  type PlanGridSpec,
  type Progress,
  type SectionWire,
  type TopoEngine,
} from './contract';

/** Lo mínimo que el cliente usa de un `Worker` (real o simulado). */
export interface EngineWorkerLike {
  postMessage(message: EngineRequest, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((ev: MessageEvent<EngineEvent>) => void) | null;
  onerror: ((ev: ErrorEvent) => void) | null;
  onmessageerror: ((ev: MessageEvent) => void) | null;
}

export interface CreateEngineOptions {
  /** Crea el Worker de un archivo. Por defecto, el Worker de módulo de `worker.ts`. */
  createWorker?: () => EngineWorkerLike;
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

function defaultCreateWorker(): EngineWorkerLike {
  if (typeof Worker === 'undefined') {
    throw new EngineError('engine_unavailable', 'Este entorno no admite Web Workers');
  }
  // La forma literal es la que Vite reconoce para empaquetar el Worker.
  return new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
}

interface Pending {
  resolve(payload: unknown): void;
  reject(error: EngineError): void;
  onProgress?: (p: Progress) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/** Un Worker, el archivo que atiende y las peticiones en vuelo. */
interface Session {
  worker: EngineWorkerLike;
  /** Identificador público (`LoadedTopo.handle`). */
  handle: number;
  /** Handle de la malla dentro del wasm; `null` hasta que termina la carga. */
  wasmHandle: number | null;
  pending: Map<number, Pending>;
  closed: boolean;
}

function aborted(message = 'cancelado'): EngineError {
  return new EngineError('aborted', message);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw aborted();
}

export function createEngine(options: CreateEngineOptions = {}): TopoEngine {
  const createWorker = options.createWorker ?? defaultCreateWorker;
  let current: Session | null = null;
  let nextRequestId = 1;
  let nextHandle = 1;

  function detach(p: Pending): void {
    if (p.signal && p.onAbort) p.signal.removeEventListener('abort', p.onAbort);
  }

  /** Termina el Worker y rechaza lo que estuviera en vuelo. */
  function close(session: Session, error: EngineError = aborted('Worker terminado')): void {
    if (session.closed) return;
    session.closed = true;
    if (current === session) current = null;
    session.worker.onmessage = null;
    session.worker.onerror = null;
    session.worker.onmessageerror = null;
    try {
      session.worker.terminate();
    } catch {
      /* ya terminado */
    }
    const pending = [...session.pending.values()];
    session.pending.clear();
    for (const p of pending) {
      detach(p);
      p.reject(error);
    }
  }

  function onEvent(session: Session, ev: EngineEvent): void {
    const p = session.pending.get(ev.id);
    if (!p) return;
    if (ev.type === 'progress') {
      try {
        p.onProgress?.(ev.progress);
      } catch {
        /* un observador defectuoso no debe romper la operación */
      }
      return;
    }
    session.pending.delete(ev.id);
    detach(p);
    if (ev.type === 'result') {
      // Una cancelación pedida durante la última etapa gana sobre el resultado.
      if (p.signal?.aborted) p.reject(aborted());
      else p.resolve(ev.payload);
      return;
    }
    const code = ERROR_CODES.includes(ev.code) ? ev.code : 'internal';
    p.reject(new EngineError(code, ev.message));
  }

  function openSession(): Session {
    let worker: EngineWorkerLike;
    try {
      worker = createWorker();
    } catch (e) {
      if (e instanceof EngineError) throw e;
      throw new EngineError(
        'engine_unavailable',
        e instanceof Error ? e.message : 'no se pudo crear el Worker',
      );
    }
    const session: Session = {
      worker,
      handle: nextHandle++,
      wasmHandle: null,
      pending: new Map(),
      closed: false,
    };
    worker.onmessage = (ev) => onEvent(session, ev.data);
    worker.onerror = (ev) => {
      ev.preventDefault?.();
      close(session, new EngineError('engine_unavailable', ev.message || 'error del Worker'));
    };
    worker.onmessageerror = () => {
      close(session, new EngineError('internal', 'mensaje ilegible del Worker'));
    };
    return session;
  }

  function request<T>(
    session: Session,
    build: (id: number) => EngineRequest,
    o?: EngineCallOptions,
  ): Promise<T> {
    if (session.closed) return Promise.reject(aborted('Worker terminado'));
    const id = nextRequestId++;
    return new Promise<T>((resolve, reject) => {
      const p: Pending = {
        resolve: resolve as (payload: unknown) => void,
        reject,
        onProgress: o?.onProgress,
        signal: o?.signal,
      };
      if (o?.signal) {
        p.onAbort = () => {
          if (session.closed || !session.pending.has(id)) return;
          // El Worker atiende `cancel` al terminar el sub-lote en curso y responde `aborted`.
          session.worker.postMessage({ id: nextRequestId++, type: 'cancel', target: id });
        };
        o.signal.addEventListener('abort', p.onAbort, { once: true });
      }
      session.pending.set(id, p);
      try {
        session.worker.postMessage(build(id));
      } catch (e) {
        session.pending.delete(id);
        detach(p);
        reject(
          e instanceof DOMException && e.name === 'DataCloneError'
            ? new EngineError('internal', 'no se pudo enviar el archivo al Worker')
            : new EngineError('engine_unavailable', e instanceof Error ? e.message : String(e)),
        );
      }
    });
  }

  /** Sesión viva y cargada para un handle público; si no, `aborted`. */
  function sessionFor(handle: number): Session {
    const s = current;
    if (!s || s.closed || s.handle !== handle || s.wasmHandle === null) {
      throw aborted('La topografía ya no está cargada');
    }
    return s;
  }

  return {
    async info(): Promise<EngineInfo> {
      return { ...ENGINE_INFO };
    },

    async loadStl(file: File, o?: EngineCallOptions): Promise<LoadedTopo> {
      throwIfAborted(o?.signal);
      if (current) close(current);
      const session = openSession();
      current = session;
      let loaded: LoadedTopo;
      try {
        loaded = await request<LoadedTopo>(session, (id) => ({ id, type: 'load', file }), o);
      } catch (e) {
        close(session);
        throw e;
      }
      if (session.closed) throw aborted('Worker terminado');
      session.wasmHandle = loaded.handle;
      return { ...loaded, handle: session.handle };
    },

    async cutSections(
      handle: number,
      sections: SectionWire[],
      o?: EngineCallOptions,
    ): Promise<CutItem[]> {
      throwIfAborted(o?.signal);
      const s = sessionFor(handle);
      const wasmHandle = s.wasmHandle as number;
      return request<CutItem[]>(
        s,
        (id) => ({ id, type: 'cut', handle: wasmHandle, sections }),
        o,
      );
    },

    async decimate(
      handle: number,
      o: { maxFaces: number; roi?: [number, number, number, number] },
    ): Promise<DecimatedMesh> {
      const s = sessionFor(handle);
      const wasmHandle = s.wasmHandle as number;
      return request<DecimatedMesh>(s, (id) => ({
        id,
        type: 'decimate',
        handle: wasmHandle,
        maxFaces: o.maxFaces,
        ...(o.roi ? { roi: o.roi } : {}),
      }));
    },

    async contours(handle: number, o: { interval: number }): Promise<ContourSet> {
      const s = sessionFor(handle);
      const wasmHandle = s.wasmHandle as number;
      return request<ContourSet>(s, (id) => ({
        id,
        type: 'contours',
        handle: wasmHandle,
        interval: o.interval,
      }));
    },

    async planGrid(handle: number, spec: PlanGridSpec): Promise<Float32Array> {
      const s = sessionFor(handle);
      const wasmHandle = s.wasmHandle as number;
      return request<Float32Array>(s, (id) => ({
        id,
        type: 'planGrid',
        handle: wasmHandle,
        spec,
      }));
    },

    async dispose(handle: number): Promise<void> {
      // Terminar el Worker libera toda su memoria wasm; no hace falta mensaje.
      if (current && current.handle === handle) close(current);
    },
  };
}
