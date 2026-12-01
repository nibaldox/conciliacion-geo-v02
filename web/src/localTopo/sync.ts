/**
 * Sincronización de perfiles de sección con el servidor (F4.8a; C3, C6, C11, C13).
 *
 * `ensureProfiles()`:
 *   `GET /topo/local/pending` → `engine.cutSections` por lotes de 16 → `encodeTpf1`
 *   (binario) → `PUT /topo/local/profiles` con `Content-Type: application/vnd.conciliacion.tpf1`
 *   (el cliente HTTP fija `application/json` por defecto).
 *
 * Reglas:
 *  - Exclusión de vuelo único por topografía: llamadas simultáneas con la misma clave
 *    `${handle}:${sha256}` comparten la ejecución. Un llamador con otra topografía espera a
 *    que termine el vuelo viejo y arranca uno nuevo (no hereda su `skipped: topo_changed`).
 *  - Cancelación por llamador: abortar la señal de un llamador resuelve SU promesa como
 *    `skipped: aborted`; el vuelo compartido solo se aborta si todos sus llamadores abortaron.
 *  - Convive con el pipeline: no corre mientras `POST /process` está en curso (mutación
 *    de `useProcess` pendiente) ni con `process-status = processing`. Cuando llama el propio
 *    `useProcess` (la mutación ya está `pending` antes de su `mutationFn`) se pasa
 *    `fromProcess: true`, que omite SOLO la comprobación de la mutación.
 *  - Ningún cuerpo supera `MAX_PROFILE_BODY_MB`: un lote grande se parte por la mitad.
 *  - Rechazo parcial `unknown_section_key` (las secciones cambiaron entre `pending` y el
 *    `PUT`): se conserva lo guardado y se vuelve a pedir `pending` una vez; las claves
 *    rechazadas no se reenvían.
 *  - Errores 409/413/422/404 de C13: detienen la sincronización y dejan `sync.state = 'error'`;
 *    el detalle va en el resultado (el contrato C11 no tiene campo de error en `sync`).
 *  - Si la topografía cambia mientras se sincroniza (otro archivo, recarga) se detiene sin
 *    escribir en el store, que ya pertenece a la operación nueva.
 *  - Al guardar algo invalida `['profile']`, `['export-levels']`, `['process-status']` y `['results']`.
 */

import type { QueryClient } from '@tanstack/react-query';
import client from '../api/client';
import { PROCESS_MUTATION_KEY } from '../api/hooks';
import { getEngine as getDefaultEngine } from '../engine';
import {
  EngineError,
  MAX_PROFILE_BODY_MB,
  type CutItem,
  type SectionWire,
  type TopoEngine,
} from '../engine/contract';
import { encodeTpf1, type Tpf1BatchMeta } from '../engine/tpf1';
import { useLocalTopo } from '../stores/localTopo';
import {
  TPF1_CONTENT_TYPE,
  isTopoErrorCode,
  type LocalTopoSyncState,
  type TopoLocalPendingResponse,
  type TopoLocalProfileRejection,
  type TopoLocalProfilesResponse,
} from './contract';

// ---------------------------------------------------------------------------
// Constantes y tipos públicos
// ---------------------------------------------------------------------------

/** Secciones por lote de corte y de `PUT` (C3, F4.8a). */
export const PROFILE_BATCH_SIZE = 16;

/** Claves de react-query que dependen de los perfiles (plan F4.8a). */
export const SYNC_INVALIDATED_QUERY_KEYS = [
  ['profile'],
  ['export-levels'],
  ['process-status'],
  ['results'],
] as const;

export const PENDING_URL = '/topo/local/pending';
export const PROFILES_URL = '/topo/local/profiles';

const MAX_BODY_BYTES = MAX_PROFILE_BODY_MB * 1024 * 1024;
/** Una pasada inicial y, solo si hubo `unknown_section_key`, una segunda con `pending` nuevo. */
const MAX_PASSES = 2;
const UNKNOWN_SECTION_KEY = 'unknown_section_key';

export interface SyncRequestConfig {
  signal?: AbortSignal;
  headers?: Record<string, string>;
  params?: Record<string, unknown>;
}

/** Parte del cliente HTTP que usa la sincronización (`api/client.ts` la cumple). */
export interface SyncHttp {
  get(url: string, config?: SyncRequestConfig): Promise<{ data: unknown }>;
  put(url: string, data: unknown, config?: SyncRequestConfig): Promise<{ data: unknown }>;
}

export type SyncSkipReason = 'pipeline_running' | 'not_ready' | 'topo_changed' | 'aborted';

export interface TopoSyncError {
  code: string;
  message: string;
}

export interface TopoSyncResult {
  /**
   * `idle`: nada pendiente. `done`: se procesaron secciones. `skipped`: no corrió o se
   * detuvo sin error (`reason`). `error`: ver `error`.
   */
  state: 'idle' | 'done' | 'skipped' | 'error';
  /** Perfiles que el servidor confirmó guardados. */
  stored: number;
  /** Rechazos parciales (`unknown_section_key`) que no se pudieron resolver. */
  rejected: TopoLocalProfileRejection[];
  reason?: SyncSkipReason;
  error?: TopoSyncError;
}

export interface EnsureProfilesOptions {
  /** Cancela solo a este llamador (ver "Cancelación por llamador" arriba). */
  signal?: AbortSignal;
  /**
   * `true` si lo llama la `mutationFn` de `useProcess`: su mutación `PROCESS_MUTATION_KEY` ya
   * está `pending` y no debe bloquearse a sí misma. Omite solo esa comprobación; la señal
   * `['process-status'] === 'processing'` se mantiene. Por defecto `false`.
   */
  fromProcess?: boolean;
  /** Obligatorio si `createTopoSync` no recibió `queryClient`. */
  queryClient?: QueryClient;
}

export interface TopoSync {
  ensureProfiles(options?: EnsureProfilesOptions): Promise<TopoSyncResult>;
}

export interface TopoSyncDeps {
  http?: SyncHttp;
  getEngine?: () => TopoEngine;
  store?: typeof useLocalTopo;
  queryClient?: QueryClient;
}

// ---------------------------------------------------------------------------
// Errores (español latinoamericano neutro)
// ---------------------------------------------------------------------------

const MESSAGES: Record<string, string> = {
  topo_fingerprint_mismatch:
    'La topografía de este equipo no coincide con la registrada en el servidor (la huella es distinta).',
  cutter_version_mismatch:
    'El servidor y este navegador usan versiones distintas del cortador de perfiles. Recargue la aplicación.',
  topo_local_not_registered: 'La sesión no tiene una topografía local registrada en el servidor.',
  profile_batch_invalid: 'El servidor rechazó un lote de perfiles por no ser válido.',
  profile_body_too_large: 'Un lote de perfiles supera el tamaño máximo que acepta el servidor.',
  profile_rejected: 'El servidor rechazó perfiles calculados en este equipo.',
  engine_unavailable: 'El motor local de topografía no está disponible en este navegador.',
  out_of_memory: 'El navegador se quedó sin memoria al calcular los perfiles.',
  sync_failed: 'No se pudieron sincronizar los perfiles con el servidor.',
};

function messageFor(code: string): string {
  return MESSAGES[code] ?? MESSAGES.sync_failed;
}

class SyncFailure extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = 'SyncFailure';
    this.code = code;
  }
}

class SyncStopped extends Error {
  readonly reason: SyncSkipReason;
  constructor(reason: SyncSkipReason) {
    super(reason);
    this.name = 'SyncStopped';
    this.reason = reason;
  }
}

interface HttpLikeError {
  code?: unknown;
  response?: { status?: number; data?: { detail?: unknown } };
}

/** Normaliza cualquier excepción a `{code, message}` (códigos C13 + `sync_failed`). */
function describeSyncError(error: unknown): TopoSyncError {
  if (error instanceof SyncFailure) return { code: error.code, message: messageFor(error.code) };
  if (error instanceof EngineError) return { code: error.code, message: messageFor(error.code) };
  const response = (error as HttpLikeError | null)?.response;
  const code = (response?.data?.detail as { code?: unknown } | undefined)?.code;
  if (isTopoErrorCode(code)) return { code, message: messageFor(code) };
  // `body_size_middleware` o un proxy pueden responder sin código de contrato.
  if (response?.status === 413) {
    return { code: 'profile_body_too_large', message: messageFor('profile_body_too_large') };
  }
  if (response?.status === 422) {
    return { code: 'profile_batch_invalid', message: messageFor('profile_batch_invalid') };
  }
  return { code: 'sync_failed', message: messageFor('sync_failed') };
}

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Cota superior del tamaño de un cuerpo TPF1 (cabecera holgada + 16 B por nodo). */
function estimateBodyBytes(items: readonly CutItem[]): number {
  let bytes = 512;
  for (const item of items) {
    bytes += 200 + 48 * item.warnings.length + 16 * item.distances.length;
  }
  return bytes;
}

/**
 * Codifica `items` en uno o más cuerpos TPF1 de a lo sumo `MAX_PROFILE_BODY_MB`. Un lote
 * grande se parte por la mitad; una sola sección que no cabe es un error (no ocurre con
 * `MAX_NODES_PER_ITEM`, pero el servidor lo rechazaría con 413).
 */
function* encodeWithinLimit(meta: Tpf1BatchMeta, items: readonly CutItem[]): Generator<Blob> {
  if (items.length > 1 && estimateBodyBytes(items) > MAX_BODY_BYTES) {
    const half = Math.ceil(items.length / 2);
    yield* encodeWithinLimit(meta, items.slice(0, half));
    yield* encodeWithinLimit(meta, items.slice(half));
    return;
  }
  const blob = encodeTpf1(meta, items);
  if (blob.size > MAX_BODY_BYTES) {
    if (items.length > 1) {
      const half = Math.ceil(items.length / 2);
      yield* encodeWithinLimit(meta, items.slice(0, half));
      yield* encodeWithinLimit(meta, items.slice(half));
      return;
    }
    throw new SyncFailure('profile_body_too_large');
  }
  yield blob;
}

/**
 * `true` si el pipeline corre: `POST /process` en curso (mutación pendiente de `useProcess`,
 * identificada por `PROCESS_MUTATION_KEY`) o `['process-status']` en `processing`.
 * Con `fromProcess` se omite solo la mutación (la del propio llamador, ya `pending`).
 */
export function isPipelineRunning(
  qc: QueryClient,
  options: { fromProcess?: boolean } = {},
): boolean {
  const status = qc.getQueryData<{ status?: string } | undefined>(['process-status']);
  if (status?.status === 'processing') return true;
  if (options.fromProcess) return false;
  return qc.isMutating({ mutationKey: PROCESS_MUTATION_KEY }) > 0;
}

function asPending(data: unknown): TopoLocalPendingResponse {
  const pending = data as Partial<TopoLocalPendingResponse> | null;
  if (!pending || !Array.isArray(pending.sections) || typeof pending.topo_sha256 !== 'string') {
    throw new SyncFailure('sync_failed');
  }
  return pending as TopoLocalPendingResponse;
}

function asProfilesResponse(data: unknown): TopoLocalProfilesResponse {
  const body = data as Partial<TopoLocalProfilesResponse> | null;
  return {
    stored: typeof body?.stored === 'number' ? body.stored : 0,
    rejected: Array.isArray(body?.rejected) ? body.rejected : [],
  };
}

// ---------------------------------------------------------------------------
// Sincronizador
// ---------------------------------------------------------------------------

export function createTopoSync(deps: TopoSyncDeps = {}): TopoSync {
  const http = deps.http ?? (client as SyncHttp);
  const resolveEngine = deps.getEngine ?? getDefaultEngine;
  const store = deps.store ?? useLocalTopo;
  /** Vuelo compartido por los llamadores de una misma topografía (`${handle}:${sha256}`). */
  interface Flight {
    key: string;
    handle: number;
    sha256: string;
    qc: QueryClient;
    /** Algún llamador viene de `useProcess` (no se vuelve a comprobar su mutación al arrancar). */
    fromProcess: boolean;
    controller: AbortController;
    callers: Set<object>;
    promise: Promise<TopoSyncResult>;
  }
  /** El vuelo más reciente (en curso o en espera de que termine el anterior). */
  let latest: Flight | null = null;

  const skipped = (reason: SyncSkipReason): TopoSyncResult => ({
    state: 'skipped',
    reason,
    stored: 0,
    rejected: [],
  });

  async function run(flight: Flight): Promise<TopoSyncResult> {
    const { qc, handle, sha256 } = flight;
    const { signal } = flight.controller;

    if (signal.aborted) return skipped('aborted');
    const start = store.getState();
    if (start.status !== 'ready' || start.handle === null || !start.sha256) {
      return skipped('not_ready');
    }
    if (start.handle !== handle || start.sha256 !== sha256) return skipped('topo_changed');
    if (isPipelineRunning(qc, { fromProcess: flight.fromProcess })) {
      return skipped('pipeline_running');
    }

    /** `true` mientras el store siga describiendo la misma topografía lista. */
    const current = (): boolean => {
      const s = store.getState();
      return s.status === 'ready' && s.handle === handle && s.sha256 === sha256;
    };
    /** Lanza si la operación debe detenerse en silencio (cancelada o topografía distinta). */
    const checkpoint = (): void => {
      if (signal.aborted) throw new SyncStopped('aborted');
      if (!current()) throw new SyncStopped('topo_changed');
    };
    const setSync = (next: LocalTopoSyncState): void => {
      if (current()) store.getState().patch({ sync: next });
    };

    let stored = 0;
    let processed = 0;
    let total = 0;
    const rejected = new Map<string, TopoLocalProfileRejection>();

    try {
      const engine = resolveEngine();
      const engineInfo = await engine.info();
      checkpoint();

      for (let pass = 1; pass <= MAX_PASSES; pass++) {
        const pendingResponse = await http.get(PENDING_URL, {
          params: { kind: 'section' },
          signal,
        });
        checkpoint();
        const pending = asPending(pendingResponse.data);
        if (pending.topo_sha256 !== sha256) throw new SyncFailure('topo_fingerprint_mismatch');
        if (pending.cutter_version !== engineInfo.cutterVersion) {
          throw new SyncFailure('cutter_version_mismatch');
        }

        // Las rechazadas en la pasada anterior no se reenvían (evita el bucle).
        const sections: SectionWire[] = pending.sections.filter((s) => !rejected.has(s.section_key));
        if (sections.length === 0) break;
        total = processed + sections.length;

        const meta: Tpf1BatchMeta = {
          kind: 'section',
          topo_sha256: sha256,
          cutter_version: pending.cutter_version,
          engine: { kind: 'wasm', version: engineInfo.version, fp_mode: engineInfo.fpMode },
        };

        let newRejections = 0;
        for (const batch of chunk(sections, PROFILE_BATCH_SIZE)) {
          setSync({ state: 'cutting', done: processed, total });
          const items = await engine.cutSections(handle, batch, { signal });
          checkpoint();

          setSync({ state: 'uploading', done: processed, total });
          for (const body of encodeWithinLimit(meta, items)) {
            const response = await http.put(PROFILES_URL, body, {
              headers: { 'Content-Type': TPF1_CONTENT_TYPE },
              signal,
            });
            const result = asProfilesResponse(response.data);
            stored += result.stored;
            for (const rejection of result.rejected) {
              if (rejection.reason !== UNKNOWN_SECTION_KEY) throw new SyncFailure('profile_rejected');
              if (!rejected.has(rejection.section_key)) newRejections += 1;
              rejected.set(rejection.section_key, rejection);
            }
            checkpoint();
          }
          processed += batch.length;
        }
        if (newRejections === 0) break;
      }

      if (processed === 0) {
        // Nada pendiente: no se toca nada salvo un `sync` que quedó en curso o en error.
        if (current() && store.getState().sync.state !== 'idle') {
          store.getState().patch({ sync: { state: 'idle', done: 0, total: 0 } });
        }
        return { state: 'idle', stored, rejected: [] };
      }
      setSync({ state: 'done', done: processed, total: processed });
      return { state: 'done', stored, rejected: [...rejected.values()] };
    } catch (error) {
      if (error instanceof SyncStopped) return stopped(error.reason);
      if (
        signal.aborted ||
        (error instanceof EngineError && error.code === 'aborted') ||
        (error as HttpLikeError | null)?.code === 'ERR_CANCELED'
      ) {
        return stopped('aborted');
      }
      setSync({ state: 'error', done: processed, total });
      return {
        state: 'error',
        stored,
        rejected: [...rejected.values()],
        error: describeSyncError(error),
      };
    } finally {
      // Lo guardado cuenta aunque la sincronización termine en error o se detenga.
      if (stored > 0) {
        for (const queryKey of SYNC_INVALIDATED_QUERY_KEYS) {
          void qc.invalidateQueries({ queryKey: [...queryKey] });
        }
      }
    }

    function stopped(reason: SyncSkipReason): TopoSyncResult {
      // `topo_changed`: el store ya es de otra operación y no se toca.
      if (reason === 'aborted') setSync({ state: 'idle', done: 0, total: 0 });
      return { state: 'skipped', reason, stored, rejected: [...rejected.values()] };
    }
  }

  /** Crea un vuelo nuevo que espera a que termine el anterior (otra topografía). */
  function startFlight(
    previous: Flight | null,
    key: string,
    handle: number,
    sha256: string,
    qc: QueryClient,
    fromProcess: boolean,
  ): Flight {
    const flight: Flight = {
      key,
      handle,
      sha256,
      qc,
      fromProcess,
      controller: new AbortController(),
      callers: new Set(),
      // Se asigna abajo; `run` lee `flight` solo después de esperar al vuelo anterior.
      promise: undefined as unknown as Promise<TopoSyncResult>,
    };
    const begin = previous ? previous.promise.then(() => undefined, () => undefined) : null;
    flight.promise = (begin ? begin.then(() => run(flight)) : run(flight)).finally(() => {
      if (latest === flight) latest = null;
    });
    return flight;
  }

  async function ensureProfiles(options: EnsureProfilesOptions = {}): Promise<TopoSyncResult> {
    const qc = options.queryClient ?? deps.queryClient;
    if (!qc) throw new Error('ensureProfiles requires a QueryClient');
    const { signal, fromProcess = false } = options;

    if (signal?.aborted) return skipped('aborted');
    const state = store.getState();
    if (state.status !== 'ready' || state.handle === null || !state.sha256) {
      return skipped('not_ready');
    }
    // La comprobación del pipeline es por llamador: no depende del vuelo al que se una.
    if (isPipelineRunning(qc, { fromProcess })) return skipped('pipeline_running');

    const key = `${state.handle}:${state.sha256}`;
    let flight = latest;
    if (!flight || flight.key !== key || flight.controller.signal.aborted) {
      flight = startFlight(flight, key, state.handle, state.sha256, qc, fromProcess);
      latest = flight;
    }
    if (fromProcess) flight.fromProcess = true;

    const joined = flight;
    const caller = {};
    joined.callers.add(caller);
    return new Promise<TopoSyncResult>((resolve, reject) => {
      const onAbort = (): void => {
        if (!joined.callers.delete(caller)) return;
        // El vuelo compartido solo se aborta si ya no queda ningún llamador.
        if (joined.callers.size === 0) joined.controller.abort();
        resolve(skipped('aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      joined.promise.then(
        (result) => {
          signal?.removeEventListener('abort', onAbort);
          if (joined.callers.delete(caller)) resolve(result);
        },
        (error: unknown) => {
          signal?.removeEventListener('abort', onAbort);
          if (joined.callers.delete(caller)) reject(error);
        },
      );
    });
  }

  return { ensureProfiles };
}

// ---------------------------------------------------------------------------
// Instancia de la aplicación
// ---------------------------------------------------------------------------

let appSync: TopoSync | null = null;

/** Sincronizador único de la aplicación (un solo vuelo para todos los consumidores). */
export function getTopoSync(): TopoSync {
  return (appSync ??= createTopoSync());
}

/** `ensureProfiles` de la aplicación: usa el motor, el store y el cliente HTTP reales. */
export function ensureProfiles(
  queryClient: QueryClient,
  options: Omit<EnsureProfilesOptions, 'queryClient'> = {},
): Promise<TopoSyncResult> {
  return getTopoSync().ensureProfiles({ ...options, queryClient });
}
