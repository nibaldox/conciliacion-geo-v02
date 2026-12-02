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
 *  - `useSession.topoMeshId` refleja el REGISTRO de la topografía en el servidor,
 *    no el motor: con un registro vigente (`expected`, o el último `PUT`
 *    aceptado) se conserva `local:<sha256>` en `needs_reload`, `mismatch`,
 *    `error` y cancelaciones; solo `clear()` y la demostración lo sueltan.
 *    Los ids del servidor nunca se tocan.
 *  - Un fallo del catálogo (cuota, almacenamiento) no es fatal: la topografía
 *    sigue en memoria y tras recargar quedará en `needs_reload`.
 *  - La escritura del catálogo (decenas de MB) NO está en el camino crítico: se
 *    lanza al abrir el archivo y se solapa con el registro en el servidor; la
 *    corrida llega a `markReady` sin esperarla (`persisted: 'pending'`). Al
 *    terminar fija `persisted` (`stored` / `memory_only` + `persistReason`) solo
 *    si la corrida sigue vigente (misma lógica `superseded` que el resto). Una
 *    escritura huérfana (corrida desplazada, cancelada, fallida o limpiada por
 *    `clear()`) que terminó dejando una entrada NUEVA en el catálogo se quita
 *    (`discardOrphan`): el catálogo solo conserva por LRU archivos que fueron la
 *    topografía vigente. `restore` lee del catálogo, así que recargar antes de
 *    que termine la escritura cae en `needs_reload`, el aviso de recarga normal.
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
  TopoStoreError,
  type ExpectedTopo,
  type LoadFileResult,
  type LocalTopoState,
  type TopoCatalog,
  type TopoPersistReason,
  type TopoPersistence,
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
  loadFile(file: File, options?: LoadFileOptions): Promise<LoadFileResult>;
  /**
   * Recupera la topografía de una sesión: busca los bytes en el catálogo por
   * huella (`ready`) o queda en `needs_reload` pidiendo el archivo de nuevo.
   */
  restore(expected: ExpectedTopo, options?: CallOptions): Promise<void>;
  /** El usuario vuelve a elegir el archivo: se adopta solo si la huella coincide con `expected`. */
  verifyAndAdopt(file: File, options?: CallOptions): Promise<void>;
  /**
   * «Liberar espacio»: con la topografía `ready` sin guardar por cuota, expulsa del
   * catálogo todas las demás (conserva la vigente) y reintenta guardar la vigente,
   * actualizando `persisted`. No hace nada si no hay un archivo vigente que guardar.
   */
  freeStorage(): Promise<void>;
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
  process_running:
    'Hay un análisis en curso; espere a que termine antes de cambiar la topografía.',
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
  /** Huella que la operación espera (`restore`/`verifyAndAdopt`); `null` en `loadFile`. */
  expected: ExpectedTopo | null;
  /** Quita el listener de la señal externa; se llama al terminar la corrida. */
  end: () => void;
  /** Otra operación empezó mientras esta seguía vigente (distingue «desplazada» de «cancelada»). */
  displaced: boolean;
  /** Error que `fail` dejó en el estado por culpa de ESTA corrida. */
  failure: { code: string; message: string } | null;
}

/** Códigos del motor que culpan al archivo (no al navegador): bytes inservibles. */
const INVALID_FILE_CODES: ReadonlySet<string> = new Set([
  'invalid_stl',
  'unsupported_format',
  'non_finite_coordinates',
]);

interface SaveOutcome {
  persisted: Exclude<TopoPersistence, 'pending'>;
  reason: TopoPersistReason | null;
  /** `save` terminó sin lanzar: hay una entrada en el catálogo (aunque sea en memoria). */
  wrote: boolean;
}

/** Una escritura del catálogo en segundo plano, ligada a la corrida que la lanzó. */
interface SaveJob {
  run: Run;
  sha256: string;
  /** La huella ya estaba en el catálogo antes de esta escritura. */
  existed: boolean;
  outcome: SaveOutcome | null;
  /** `adopted`: la corrida llegó a `markReady`; `abandoned`: salió por otro camino. */
  fate: 'undecided' | 'adopted' | 'abandoned';
  concluded: boolean;
}

export function createLocalTopoController(deps: LocalTopoControllerDeps = {}): LocalTopoController {
  const store = deps.store ?? useLocalTopo;
  const session = deps.session ?? useSession;
  const resolveEngine = deps.getEngine ?? getDefaultEngine;
  const registerTopo = deps.registerTopo ?? defaultRegisterTopo;
  let catalogInstance: TopoCatalog | null = deps.catalog ?? null;
  const catalog = (): TopoCatalog => (catalogInstance ??= createTopoCatalog());

  let generation = 0;
  let controller: AbortController | null = null;
  let currentRun: Run | null = null;
  let active: ActiveTopo | null = null;
  /**
   * Último registro conocido de la topografía local en el servidor (`expected`
   * de `restore`/`verifyAndAdopt`, o lo aceptado por el último `PUT`). Solo vale
   * mientras `topoMeshId` siga siendo su `local:<sha256>` (ver `previousRegistry`).
   */
  let registry: ExpectedTopo | null = null;
  /** Cola de `dispose` en curso: una carga nueva espera a que terminen. */
  let pendingRelease: Promise<void> = Promise.resolve();
  /** Motores ya encadenados en `pendingRelease`: nunca se libera dos veces el mismo. */
  const scheduled = new WeakSet<ActiveTopo>();

  const superseded = (run: Run): boolean => run.id !== generation;

  function beginRun(external: AbortSignal | undefined, expected: ExpectedTopo | null): Run {
    // La corrida anterior queda desplazada, salvo que ya estuviera cancelada (señal o `clear`).
    if (currentRun && !currentRun.signal.aborted) currentRun.displaced = true;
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
    const run: Run = { id: generation, signal: own.signal, expected, end, displaced: false, failure: null };
    currentRun = run;
    return run;
  }

  /** Resultado de una corrida que se detuvo sin llegar a `markReady` ni fallar. */
  function stoppedResult(run: Run): LoadFileResult {
    if (run.failure) return { status: 'error', error: run.failure };
    return run.displaced ? { status: 'superseded' } : { status: 'aborted' };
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
  /** Encadena el `dispose` de `topo` en `pendingRelease` (una sola vez por motor). */
  function scheduleDispose(topo: ActiveTopo): void {
    if (scheduled.has(topo)) return;
    scheduled.add(topo);
    pendingRelease = pendingRelease.then(() => disposeSafely(topo.engine, topo.handle));
  }

  /**
   * Espera la cola de `dispose` hasta que no cambie durante la espera: otra
   * corrida pudo encadenar un `dispose` nuevo mientras tanto.
   */
  async function drainPendingRelease(): Promise<void> {
    let seen: Promise<void>;
    do {
      seen = pendingRelease;
      await seen;
    } while (seen !== pendingRelease);
  }

  /** Archivo de la topografía `ready` cargada en esta pestaña (para reintentar el guardado). */
  let readyFile: { sha256: string; file: File } | null = null;

  async function releaseActive(): Promise<void> {
    const current = active;
    active = null;
    readyFile = null;
    if (current) scheduleDispose(current);
    await drainPendingRelease();
  }

  /**
   * Libera el motor propio de una corrida. Su `dispose` también queda en
   * `pendingRelease` (una operación nueva lo espera) y no se repite si
   * `releaseActive` ya lo tomó.
   */
  async function releaseOwn(owned: ActiveTopo | null): Promise<void> {
    if (!owned) return;
    if (active === owned) active = null;
    scheduleDispose(owned);
    await drainPendingRelease();
  }

  /** Suelta un `topoMeshId` local sin registro que lo respalde (nunca uno del servidor). */
  function dropLocalMesh(): void {
    if (isLocalMeshId(session.getState().topoMeshId)) session.getState().setTopoMeshId(null);
  }

  /**
   * `topoMeshId` sigue al registro vigente: pasa a `local:<sha256>` salvo que ya
   * sea un id del servidor (que no se toca).
   */
  function holdRegistry(target: ExpectedTopo): void {
    registry = target;
    const current = session.getState().topoMeshId;
    const id = localMeshId(target.sha256);
    if ((current === null || isLocalMeshId(current)) && current !== id) {
      session.getState().setTopoMeshId(id);
    }
  }

  /** Registro previo de una carga nueva: solo si `topoMeshId` aún lo refleja. */
  function previousRegistry(): ExpectedTopo | null {
    if (!registry) return null;
    return session.getState().topoMeshId === localMeshId(registry.sha256) ? registry : null;
  }

  function expectedOf(filename: string, info: LoadedTopo): ExpectedTopo {
    return {
      sha256: info.sha256,
      filename,
      nVertices: info.nVertices,
      nFaces: info.nFaces,
      sizeBytes: info.sizeBytes,
      bounds: info.bounds,
    };
  }

  /** Vuelve a pedir el archivo conservando el registro (`needs_reload`). */
  function settleNeedsReload(target: ExpectedTopo, error: LocalTopoState['error'] = null): void {
    holdRegistry(target);
    store.getState().patch({
      ...initialLocalTopoState,
      status: 'needs_reload',
      expected: target,
      filename: target.filename,
      error,
    });
  }

  /**
   * Cancelación del usuario: con registro (`expected` de la operación o el
   * previo de un `loadFile`) vuelve a pedir el archivo (`needs_reload`); sin él
   * vuelve a reposo y no deja un `topoMeshId` local colgante.
   */
  function settleAborted(run: Run): void {
    const target = run.expected ?? previousRegistry();
    if (target) {
      settleNeedsReload(target);
      return;
    }
    store.getState().reset();
    dropLocalMesh();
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
      // Otra operación pudo tomar el control mientras se liberaba el motor.
      if (!superseded(run)) settleAborted(run);
      return true;
    }
    return false;
  }

  async function fail(run: Run, owned: ActiveTopo | null, error: unknown): Promise<void> {
    await releaseOwn(owned);
    if (superseded(run)) return;
    if (run.signal.aborted || (error instanceof EngineError && error.code === 'aborted')) {
      settleAborted(run);
      return;
    }
    const described = describeError(error);
    if (run.expected) holdRegistry(run.expected);
    else {
      // `loadFile` fallido: se vuelve al registro previo (el motor viejo ya se liberó).
      const previous = previousRegistry();
      if (previous) {
        run.failure = described;
        settleNeedsReload(previous, described);
        return;
      }
      dropLocalMesh();
    }
    run.failure = described;
    store.getState().patch({
      ...initialLocalTopoState,
      expected: store.getState().expected,
      filename: store.getState().filename,
      status: 'error',
      error: described,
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
        settleNeedsReload(catalogEntry);
        return null;
      }
      await fail(run, null, error);
      return null;
    }
    const owned: ActiveTopo = { engine, handle: info.handle };
    if (superseded(run)) {
      await releaseOwn(owned);
      return null;
    }
    active = owned;
    if (await shouldStop(run, owned)) return null;
    return { owned, info };
  }

  // -- Persistencia en el catálogo (fuera del camino crítico) ----------------

  const jobs = new Set<SaveJob>();

  const SAVED: SaveOutcome = { persisted: 'stored', reason: null, wrote: true };

  /** Escribe en el catálogo; nunca rechaza: el resultado describe si sobrevivirá a una recarga. */
  async function writeToCatalog(file: File, info: LoadedTopo): Promise<SaveOutcome> {
    try {
      const target = catalog();
      await target.save(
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
      // Sin OPFS ni IndexedDB el catálogo guarda en memoria: no sobrevive a la recarga.
      return target.backend === 'memory'
        ? { persisted: 'memory_only', reason: 'storage_unavailable', wrote: true }
        : SAVED;
    } catch (error) {
      const reason: TopoPersistReason =
        error instanceof TopoStoreError && error.code === 'storage_quota'
          ? 'storage_quota'
          : 'storage_unavailable';
      return { persisted: 'memory_only', reason, wrote: false };
    }
  }

  /**
   * Lanza la escritura sin esperarla. Solo se llama con el registro aceptado (o la
   * adopción vigente); la corrida decide enseguida su destino con `adoptSave`
   * (llegó a `markReady`) o `abandonSave` (cualquier otra salida).
   */
  function startSave(run: Run, file: File, info: LoadedTopo): SaveJob {
    const job: SaveJob = {
      run,
      sha256: info.sha256,
      existed: true,
      outcome: null,
      fate: 'undecided',
      concluded: false,
    };
    jobs.add(job);
    void (async () => {
      try {
        // Una huella que el catálogo ya tenía (sesión anterior) nunca se quita como huérfana.
        job.existed = (await catalog().get(info.sha256)) !== null;
      } catch {
        job.existed = true;
      }
      job.outcome = await writeToCatalog(file, info);
      await concludeSave(job);
    })();
    return job;
  }

  /** Lo que `markReady` debe mostrar: el resultado si la escritura ya terminó, si no `pending`. */
  function persistenceOf(job: SaveJob): Pick<LocalTopoState, 'persisted' | 'persistReason'> {
    return job.outcome
      ? { persisted: job.outcome.persisted, persistReason: job.outcome.reason }
      : { persisted: 'pending', persistReason: null };
  }

  function adoptSave(job: SaveJob): Promise<void> {
    job.fate = 'adopted';
    return concludeSave(job);
  }

  function abandonSave(job: SaveJob): Promise<void> {
    job.fate = 'abandoned';
    return concludeSave(job);
  }

  /** La huella sigue siendo la topografía vigente, o la tiene otra escritura que aún cuenta. */
  function sha256InUse(job: SaveJob): boolean {
    if (registry?.sha256 === job.sha256 || store.getState().sha256 === job.sha256) return true;
    for (const other of jobs) {
      if (other !== job && other.sha256 === job.sha256 && !other.concluded) return true;
    }
    return false;
  }

  /**
   * Cierra una escritura cuando ya hay resultado Y destino. Adoptada y vigente: fija
   * `persisted`. En cualquier otro caso (corrida desplazada, cancelada, fallida o
   * limpiada) no toca el estado y, si dejó una entrada nueva, la quita del catálogo
   * para que el LRU no conserve archivos que nunca fueron (o ya no son) la vigente.
   */
  async function concludeSave(job: SaveJob): Promise<void> {
    if (job.concluded || !job.outcome || job.fate === 'undecided') return;
    job.concluded = true;
    try {
      const current = store.getState();
      if (
        job.fate === 'adopted' &&
        !superseded(job.run) &&
        current.status === 'ready' &&
        current.sha256 === job.sha256
      ) {
        if (
          current.persisted !== job.outcome.persisted ||
          current.persistReason !== job.outcome.reason
        ) {
          store.getState().patch({ persisted: job.outcome.persisted, persistReason: job.outcome.reason });
        }
        return;
      }
      if (!job.outcome.wrote || job.existed || sha256InUse(job)) return;
      try {
        await catalog().remove(job.sha256);
      } catch {
        // ignorado: el LRU del catálogo la expulsará con el resto.
      }
    } finally {
      jobs.delete(job);
    }
  }

  function markReady(
    file: File,
    info: LoadedTopo,
    expected: ExpectedTopo | null,
    persistence: Pick<LocalTopoState, 'persisted' | 'persistReason'>,
  ): void {
    store.getState().patch({
      ...initialLocalTopoState,
      status: 'ready',
      sha256: info.sha256,
      filename: file.name,
      handle: info.handle,
      info,
      expected,
      ...persistence,
    });
    holdRegistry(expected ?? expectedOf(file.name, info));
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

  async function loadFile(file: File, options: LoadFileOptions = {}): Promise<LoadFileResult> {
    const run = beginRun(options.signal, null);
    try {
      return await runLoadFile(run, file, options);
    } finally {
      run.end();
    }
  }

  async function runLoadFile(
    run: Run,
    file: File,
    options: LoadFileOptions,
  ): Promise<LoadFileResult> {
    await releaseActive();
    if (await shouldStop(run, null)) return stoppedResult(run);
    markBeginning(file.name, null);

    const opened = await openInEngine(run, file);
    if (!opened) return stoppedResult(run);
    const { owned, info } = opened;

    let job: SaveJob | null = null;
    try {
      const engineInfo = await owned.engine.info();
      if (await shouldStop(run, owned)) return stoppedResult(run);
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
      // El servidor ya tiene esta topografía: desde aquí es el registro vigente,
      // aunque la operación se cancele o la reemplacen justo después.
      if (!superseded(run)) {
        // También reemplaza un id del servidor: `replace=true` ya lo invalidó allí.
        registry = expectedOf(file.name, info);
        session.getState().setTopoMeshId(localMeshId(info.sha256));
        // Solo con el registro aceptado se toca el catálogo: un registro rechazado o
        // cancelado antes nunca escribe ni expulsa por LRU. La escritura (decenas de
        // MB) corre en paralelo y no frena `markReady`.
        job = startSave(run, file, info);
      }
      if ((await shouldStop(run, owned)) || !job) {
        // La entrada se conserva si el registro sigue vigente (`sha256InUse`).
        if (job) void abandonSave(job);
        return stoppedResult(run);
      }
    } catch (error) {
      await fail(run, owned, error);
      return stoppedResult(run);
    }
    if (!job) return stoppedResult(run); // inalcanzable: `!job` ya detuvo la corrida arriba
    markReady(file, info, null, persistenceOf(job));
    readyFile = { sha256: info.sha256, file };
    void adoptSave(job);
    return { status: 'ready', info };
  }

  async function restore(expected: ExpectedTopo, options: CallOptions = {}): Promise<void> {
    const run = beginRun(options.signal, expected);
    holdRegistry(expected);
    try {
      await runRestore(run, expected);
    } finally {
      run.end();
    }
  }

  async function runRestore(run: Run, expected: ExpectedTopo): Promise<void> {
    await releaseActive();
    if (await shouldStop(run, null)) return;
    markBeginning(expected.filename, expected);

    let file: File | null = null;
    try {
      file = await catalog().restore(expected.sha256);
    } catch {
      file = null;
    }
    if (await shouldStop(run, null)) return;
    if (!file) {
      settleNeedsReload(expected);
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
      holdRegistry(expected);
      store.getState().patch({
        ...initialLocalTopoState,
        status: 'mismatch',
        expected,
        candidate: { sha256: info.sha256, filename: file.name, file: null },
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
    // Los bytes ya estaban en el catálogo: solo falta saber si ese respaldo sobrevive a la recarga.
    const inMemory = catalog().backend === 'memory';
    markReady(file, info, expected, {
      persisted: inMemory ? 'memory_only' : 'stored',
      persistReason: inMemory ? 'storage_unavailable' : null,
    });
  }

  async function verifyAndAdopt(file: File, options: CallOptions = {}): Promise<void> {
    const expected = store.getState().expected;
    if (!expected) {
      store.getState().patch({
        status: 'error',
        candidate: null,
        persisted: null,
        persistReason: null,
        error: { code: 'internal', message: messageFor('internal') },
      });
      return;
    }
    const run = beginRun(options.signal, expected);
    holdRegistry(expected);
    try {
      await runVerifyAndAdopt(run, file, expected);
    } finally {
      run.end();
    }
  }

  async function runVerifyAndAdopt(run: Run, file: File, expected: ExpectedTopo): Promise<void> {
    await releaseActive();
    if (await shouldStop(run, null)) return;
    markBeginning(file.name, expected);

    const opened = await openInEngine(run, file);
    if (!opened) return;
    const { owned, info } = opened;

    if (info.sha256 !== expected.sha256) {
      await releaseOwn(owned);
      if (await shouldStop(run, null)) return;
      holdRegistry(expected);
      store.getState().patch({
        ...initialLocalTopoState,
        status: 'mismatch',
        expected,
        candidate: { sha256: info.sha256, filename: file.name, file },
        filename: file.name,
        error: { code: 'topo_fingerprint_mismatch', message: messageFor('topo_fingerprint_mismatch') },
      });
      return;
    }

    // Igual que en `loadFile`: solo una adopción que sigue vigente escribe en el
    // catálogo, y la escritura no frena la adopción.
    if (await shouldStop(run, owned)) return;
    const job = startSave(run, file, info);
    markReady(file, info, expected, persistenceOf(job));
    readyFile = { sha256: info.sha256, file };
    void adoptSave(job);
  }

  async function freeStorage(): Promise<void> {
    const current = store.getState();
    const kept = readyFile;
    if (current.status !== 'ready' || !current.info || !kept || kept.sha256 !== current.sha256) return;
    const { sha256, info } = current;
    const startedGeneration = generation;
    try {
      // `keep = 0` con la vigente protegida: solo ella queda en el catálogo.
      await catalog().evict(0, sha256);
    } catch {
      // ignorado: el reintento de abajo informa si aún no cabe.
    }
    // La vigente pudo cambiar o limpiarse durante el `evict` (otra carga, `clear()`): no se
    // reescriben decenas de MB de una topografía que ya no corresponde a nadie.
    const afterEvict = store.getState();
    if (
      generation !== startedGeneration ||
      afterEvict.status !== 'ready' ||
      afterEvict.sha256 !== sha256
    ) {
      return;
    }
    const outcome = await writeToCatalog(kept.file, info);
    const now = store.getState();
    if (now.status !== 'ready' || now.sha256 !== sha256) {
      // La vigente cambió mientras se escribía: la entrada nueva no corresponde a nadie.
      if (outcome.wrote) {
        try {
          if (registry?.sha256 !== sha256) await catalog().remove(sha256);
        } catch {
          // ignorado
        }
      }
      return;
    }
    if (now.persisted !== outcome.persisted || now.persistReason !== outcome.reason) {
      store.getState().patch({ persisted: outcome.persisted, persistReason: outcome.reason });
    }
  }

  async function clear(): Promise<void> {
    controller?.abort();
    controller = null;
    generation += 1;
    registry = null;
    store.getState().reset();
    dropLocalMesh();
    await releaseActive();
  }

  function attach(): () => void {
    return session.subscribe((state, previous) => {
      if (state.demoMode !== previous.demoMode) void clear();
    });
  }

  return { loadFile, restore, verifyAndAdopt, freeStorage, clear, attach };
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
