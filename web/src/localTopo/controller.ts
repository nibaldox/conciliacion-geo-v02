/**
 * Controlador de la topografía local (F2.4, contratos C6, C7, C10, C11, C13).
 *
 * Orquesta motor → huella → catálogo → `PUT /topo/local` → `topoMeshId`.
 * No dibuja nada ni conoce componentes: escribe en `useLocalTopo` y en
 * `useSession.setTopoMeshId`.
 *
 * Reglas:
 *  - Un motor (Worker) por archivo: antes de abrir otro, o al limpiar, se
 *    hace `dispose` del anterior (C7).
 *  - Una sola operación vigente: empezar otra (o `clear()`) cancela la
 *    anterior; la cancelada no escribe estado y libera su propio motor.
 *  - Un fallo del catálogo (cuota, almacenamiento) no es fatal: la topografía
 *    sigue en memoria y tras recargar quedará en `needs_reload`.
 *  - Entrar o salir del modo demostración llama `clear()` (M-07.5).
 */

import client from '../api/client';
import { getEngine as getDefaultEngine } from '../engine';
import {
  EngineError,
  type LoadedTopo,
  type TopoEngine,
} from '../engine/contract';
import { useSession } from '../stores/session';
import { initialLocalTopoState, useLocalTopo } from '../stores/localTopo';
import {
  isLocalMeshId,
  isTopoErrorCode,
  localMeshId,
  type ExpectedTopo,
  type TopoCatalog,
  type TopoLocalRegister,
  type TopoLocalRegisterResponse,
} from './contract';
import { createTopoCatalog } from './storage/catalog';

// ---------------------------------------------------------------------------
// Tipos públicos
// ---------------------------------------------------------------------------

export type RegisterTopoFn = (
  body: TopoLocalRegister,
  options: { replace: boolean },
) => Promise<TopoLocalRegisterResponse>;

export interface LocalTopoControllerDeps {
  /** Por defecto `createTopoCatalog()`, creado en el primer uso. */
  catalog?: TopoCatalog;
  /** Por defecto `PUT /topo/local[?replace=true]` con el cliente axios de la app. */
  registerTopo?: RegisterTopoFn;
  /** Por defecto `getEngine()` de `engine/index.ts`. */
  getEngine?: () => TopoEngine;
  store?: typeof useLocalTopo;
  session?: typeof useSession;
}

export interface LoadFileOptions {
  signal?: AbortSignal;
  /** Reintento tras `topo_server_mesh_exists`: `PUT /topo/local?replace=true`. */
  replaceServerMesh?: boolean;
}

export interface CallOptions {
  signal?: AbortSignal;
}

export interface LocalTopoController {
  /** Carga un STL: motor → huella → catálogo → servidor → `topoMeshId`. */
  loadFile(file: File, options?: LoadFileOptions): Promise<void>;
  /**
   * Recupera la topografía de una sesión: busca los bytes en el catálogo por
   * huella (`ready`) o queda en `needs_reload` pidiendo el archivo de nuevo.
   */
  restore(expected: ExpectedTopo, options?: CallOptions): Promise<void>;
  /** El usuario vuelve a elegir el archivo: se adopta solo si la huella coincide con `expected`. */
  verifyAndAdopt(file: File, options?: CallOptions): Promise<void>;
  /** Libera el motor y vuelve a reposo. */
  clear(): Promise<void>;
  /** Se suscribe a `useSession` (limpia al entrar o salir de demostración); devuelve la baja. */
  attach(): () => void;
}

// ---------------------------------------------------------------------------
// Mensajes (español latinoamericano neutro)
// ---------------------------------------------------------------------------

const MESSAGES: Record<string, string> = {
  unsupported_format:
    'El formato del archivo no se puede leer en el navegador (por ejemplo, un STL ASCII). Puede subirlo manualmente al servidor.',
  invalid_stl: 'El archivo no es un STL binario válido.',
  non_finite_coordinates: 'El archivo tiene coordenadas no válidas (NaN o infinito).',
  too_large: 'El archivo es demasiado grande para procesarlo en el navegador.',
  out_of_memory: 'El navegador se quedó sin memoria al procesar la topografía.',
  aborted: 'La carga se canceló.',
  engine_unavailable: 'El motor local de topografía no está disponible en este navegador.',
  topo_server_mesh_exists:
    'La sesión ya tiene una topografía en el servidor. Confirme para reemplazarla por la local.',
  topo_fingerprint_mismatch:
    'El archivo seleccionado no es el mismo que se usó en esta sesión (la huella no coincide).',
  registration_failed: 'No se pudo registrar la topografía local en el servidor.',
  internal: 'Ocurrió un error interno al cargar la topografía.',
};

function messageFor(code: string, fallback?: string): string {
  return MESSAGES[code] ?? fallback ?? MESSAGES.internal;
}

interface HttpLikeError {
  response?: { status?: number; data?: { detail?: unknown } };
}

/** Normaliza cualquier excepción a `{code, message}` estable para la interfaz. */
export function describeError(error: unknown): { code: string; message: string } {
  if (error instanceof EngineError) return { code: error.code, message: messageFor(error.code) };
  const detail = (error as HttpLikeError | null)?.response?.data?.detail;
  const code = (detail as { code?: unknown } | undefined)?.code;
  if (isTopoErrorCode(code)) return { code, message: messageFor(code) };
  if ((error as HttpLikeError | null)?.response) {
    return { code: 'registration_failed', message: messageFor('registration_failed') };
  }
  return { code: 'internal', message: messageFor('internal') };
}

// ---------------------------------------------------------------------------
// API por defecto
// ---------------------------------------------------------------------------

const defaultRegisterTopo: RegisterTopoFn = async (body, { replace }) => {
  const response = await client.put<TopoLocalRegisterResponse>('/topo/local', body, {
    params: replace ? { replace: true } : undefined,
  });
  return response.data;
};

// ---------------------------------------------------------------------------
// Controlador
// ---------------------------------------------------------------------------

interface ActiveTopo {
  engine: TopoEngine;
  handle: number;
}

interface Run {
  id: number;
  signal: AbortSignal;
  /** Quita el listener de la señal externa; se llama al terminar la corrida. */
  end: () => void;
}

/** Códigos del motor que culpan al archivo (no al navegador): bytes inservibles. */
const INVALID_FILE_CODES: ReadonlySet<string> = new Set([
  'invalid_stl',
  'unsupported_format',
  'non_finite_coordinates',
]);

export function createLocalTopoController(deps: LocalTopoControllerDeps = {}): LocalTopoController {
  const store = deps.store ?? useLocalTopo;
  const session = deps.session ?? useSession;
  const resolveEngine = deps.getEngine ?? getDefaultEngine;
  const registerTopo = deps.registerTopo ?? defaultRegisterTopo;
  let catalogInstance: TopoCatalog | null = deps.catalog ?? null;
  const catalog = (): TopoCatalog => (catalogInstance ??= createTopoCatalog());

  let generation = 0;
  let controller: AbortController | null = null;
  let active: ActiveTopo | null = null;
  /** Cola de `dispose` en curso: una carga nueva espera a que terminen. */
  let pendingRelease: Promise<void> = Promise.resolve();

  const superseded = (run: Run): boolean => run.id !== generation;

  function beginRun(external?: AbortSignal): Run {
    controller?.abort();
    const own = new AbortController();
    controller = own;
    generation += 1;
    let end = (): void => {};
    if (external) {
      if (external.aborted) own.abort();
      else {
        const onAbort = (): void => own.abort();
        external.addEventListener('abort', onAbort, { once: true });
        end = () => external.removeEventListener('abort', onAbort);
      }
    }
    return { id: generation, signal: own.signal, end };
  }

  async function disposeSafely(engine: TopoEngine, handle: number): Promise<void> {
    try {
      await engine.dispose(handle);
    } catch {
      // Un dispose fallido no debe bloquear la siguiente carga.
    }
  }

  /**
   * Libera el motor vigente (suelta la referencia en forma síncrona) y espera
   * a todo `dispose` pendiente, también el de cargas anteriores.
   */
  async function releaseActive(): Promise<void> {
    const current = active;
    active = null;
    if (current) {
      pendingRelease = pendingRelease.then(() => disposeSafely(current.engine, current.handle));
    }
    await pendingRelease;
  }

  async function releaseOwn(owned: ActiveTopo | null): Promise<void> {
    if (!owned) return;
    if (active && active.engine === owned.engine && active.handle === owned.handle) active = null;
    await disposeSafely(owned.engine, owned.handle);
  }

  /** Sin motor activo, un `local:<sha>` en la sesión apunta a nada: se suelta. */
  function dropDanglingLocalMesh(): void {
    if (!active && isLocalMeshId(session.getState().topoMeshId)) {
      session.getState().setTopoMeshId(null);
    }
  }

  /**
   * Cancelación del usuario: con `expected` vuelve a pedir el archivo
   * (`needs_reload`); sin él vuelve a reposo y no deja un `topoMeshId` local colgante.
   */
  function settleAborted(): void {
    const { expected } = store.getState();
    if (expected) {
      store.getState().patch({
        ...initialLocalTopoState,
        status: 'needs_reload',
        expected,
        filename: expected.filename,
      });
      return;
    }
    store.getState().reset();
    dropDanglingLocalMesh();
  }

  /**
   * `true` si la operación debe detenerse. Reemplazada → sin tocar estado;
   * cancelada por el usuario → vuelve a reposo.
   */
  async function shouldStop(run: Run, owned: ActiveTopo | null): Promise<boolean> {
    if (superseded(run)) {
      await releaseOwn(owned);
      return true;
    }
    if (run.signal.aborted) {
      await releaseOwn(owned);
      settleAborted();
      return true;
    }
    return false;
  }

  async function fail(run: Run, owned: ActiveTopo | null, error: unknown): Promise<void> {
    if (superseded(run)) {
      await releaseOwn(owned);
      return;
    }
    await releaseOwn(owned);
    if (run.signal.aborted || (error instanceof EngineError && error.code === 'aborted')) {
      settleAborted();
      return;
    }
    if (!store.getState().expected) dropDanglingLocalMesh();
    store.getState().patch({
      ...initialLocalTopoState,
      expected: store.getState().expected,
      filename: store.getState().filename,
      status: 'error',
      error: describeError(error),
    });
  }

  /** Abre el archivo en el motor. Devuelve `null` si la operación terminó (error, cancelación). */
  async function openInEngine(
    run: Run,
    file: File,
    /** Solo en `restore`: si el archivo del catálogo es inservible se descarta la entrada. */
    catalogEntry: ExpectedTopo | null = null,
  ): Promise<{ owned: ActiveTopo; info: LoadedTopo } | null> {
    const engine = resolveEngine();
    let info: LoadedTopo;
    try {
      info = await engine.loadStl(file, {
        signal: run.signal,
        onProgress: (progress) => {
          if (!superseded(run) && !run.signal.aborted) store.getState().patch({ progress });
        },
      });
    } catch (error) {
      if (
        catalogEntry &&
        error instanceof EngineError &&
        INVALID_FILE_CODES.has(error.code) &&
        !superseded(run) &&
        !run.signal.aborted
      ) {
        // Bytes corruptos en el catálogo: se descartan y se pide el archivo de nuevo.
        try {
          await catalog().remove(catalogEntry.sha256);
        } catch {
          // ignorado
        }
        if (await shouldStop(run, null)) return null;
        store.getState().patch({
          ...initialLocalTopoState,
          status: 'needs_reload',
          expected: catalogEntry,
          filename: catalogEntry.filename,
        });
        return null;
      }
      await fail(run, null, error);
      return null;
    }
    const owned: ActiveTopo = { engine, handle: info.handle };
    if (superseded(run)) {
      await disposeSafely(engine, info.handle);
      return null;
    }
    active = owned;
    if (await shouldStop(run, owned)) return null;
    return { owned, info };
  }

  async function saveToCatalog(file: File, info: LoadedTopo): Promise<void> {
    try {
      await catalog().save(
        file,
        {
          sha256: info.sha256,
          filename: file.name,
          size_bytes: info.sizeBytes,
          n_vertices: info.nVertices,
          n_faces: info.nFaces,
          bounds: info.bounds,
        },
        info.sha256,
      );
    } catch {
      // Sin cuota o sin almacenamiento: la topografía sigue en memoria.
    }
  }

  function markReady(file: File, info: LoadedTopo, expected: ExpectedTopo | null): void {
    store.getState().patch({
      ...initialLocalTopoState,
      status: 'ready',
      sha256: info.sha256,
      filename: file.name,
      handle: info.handle,
      info,
      expected,
    });
    session.getState().setTopoMeshId(localMeshId(info.sha256));
  }

  function markBeginning(file: string | null, expected: ExpectedTopo | null): void {
    store.getState().patch({
      ...initialLocalTopoState,
      status: 'loading',
      filename: file,
      expected,
    });
  }

  // -------------------------------------------------------------------------

  async function loadFile(file: File, options: LoadFileOptions = {}): Promise<void> {
    const run = beginRun(options.signal);
    try {
      await runLoadFile(run, file, options);
    } finally {
      run.end();
    }
  }

  async function runLoadFile(run: Run, file: File, options: LoadFileOptions): Promise<void> {
    await releaseActive();
    if (superseded(run)) return;
    markBeginning(file.name, null);

    const opened = await openInEngine(run, file);
    if (!opened) return;
    const { owned, info } = opened;

    try {
      await saveToCatalog(file, info);
      if (await shouldStop(run, owned)) return;

      const engineInfo = await owned.engine.info();
      const body: TopoLocalRegister = {
        sha256: info.sha256,
        filename: file.name,
        size_bytes: info.sizeBytes,
        n_vertices: info.nVertices,
        n_faces: info.nFaces,
        bounds: info.bounds,
        engine: { kind: engineInfo.kind, version: engineInfo.version, fp_mode: engineInfo.fpMode },
      };
      await registerTopo(body, { replace: options.replaceServerMesh === true });
      if (await shouldStop(run, owned)) return;
    } catch (error) {
      await fail(run, owned, error);
      return;
    }
    markReady(file, info, null);
  }

  async function restore(expected: ExpectedTopo, options: CallOptions = {}): Promise<void> {
    const run = beginRun(options.signal);
    try {
      await runRestore(run, expected);
    } finally {
      run.end();
    }
  }

  async function runRestore(run: Run, expected: ExpectedTopo): Promise<void> {
    await releaseActive();
    if (superseded(run)) return;
    markBeginning(expected.filename, expected);

    let file: File | null = null;
    try {
      file = await catalog().restore(expected.sha256);
    } catch {
      file = null;
    }
    if (await shouldStop(run, null)) return;
    if (!file) {
      store.getState().patch({ ...initialLocalTopoState, status: 'needs_reload', expected, filename: expected.filename });
      return;
    }

    const opened = await openInEngine(run, file, expected);
    if (!opened) return;
    const { owned, info } = opened;

    if (info.sha256 !== expected.sha256) {
      // Bytes del catálogo alterados: se descartan para no repetir el fallo.
      try {
        await catalog().remove(expected.sha256);
      } catch {
        // ignorado
      }
      await releaseOwn(owned);
      if (await shouldStop(run, null)) return;
      store.getState().patch({
        ...initialLocalTopoState,
        status: 'mismatch',
        expected,
        filename: expected.filename,
        error: { code: 'topo_fingerprint_mismatch', message: messageFor('topo_fingerprint_mismatch') },
      });
      return;
    }

    try {
      await catalog().markUsed(info.sha256);
    } catch {
      // ignorado
    }
    if (await shouldStop(run, owned)) return;
    markReady(file, info, expected);
  }

  async function verifyAndAdopt(file: File, options: CallOptions = {}): Promise<void> {
    const expected = store.getState().expected;
    if (!expected) {
      store.getState().patch({
        status: 'error',
        error: { code: 'internal', message: messageFor('internal') },
      });
      return;
    }
    const run = beginRun(options.signal);
    try {
      await runVerifyAndAdopt(run, file, expected);
    } finally {
      run.end();
    }
  }

  async function runVerifyAndAdopt(run: Run, file: File, expected: ExpectedTopo): Promise<void> {
    await releaseActive();
    if (superseded(run)) return;
    markBeginning(file.name, expected);

    const opened = await openInEngine(run, file);
    if (!opened) return;
    const { owned, info } = opened;

    if (info.sha256 !== expected.sha256) {
      await releaseOwn(owned);
      if (await shouldStop(run, null)) return;
      store.getState().patch({
        ...initialLocalTopoState,
        status: 'mismatch',
        expected,
        filename: file.name,
        error: { code: 'topo_fingerprint_mismatch', message: messageFor('topo_fingerprint_mismatch') },
      });
      return;
    }

    await saveToCatalog(file, info);
    if (await shouldStop(run, owned)) return;
    markReady(file, info, expected);
  }

  async function clear(): Promise<void> {
    controller?.abort();
    controller = null;
    generation += 1;
    store.getState().reset();
    if (isLocalMeshId(session.getState().topoMeshId)) session.getState().setTopoMeshId(null);
    await releaseActive();
  }

  function attach(): () => void {
    return session.subscribe((state, previous) => {
      if (state.demoMode !== previous.demoMode) void clear();
    });
  }

  return { loadFile, restore, verifyAndAdopt, clear, attach };
}

// ---------------------------------------------------------------------------
// Instancia de la aplicación
// ---------------------------------------------------------------------------

let appController: LocalTopoController | null = null;

/** Controlador único de la aplicación; se suscribe a `useSession` en la primera llamada. */
export function getLocalTopoController(): LocalTopoController {
  if (!appController) {
    appController = createLocalTopoController();
    appController.attach();
  }
  return appController;
}
