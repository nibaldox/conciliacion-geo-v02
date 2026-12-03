/**
 * Sincronización de perfiles de sección y de la grilla de planta con el servidor
 * (F4.8a y F4.8b; C3, C6, C8, C11, C13).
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
 *
 * `ensurePlanGrid()` (F4.8b, C8):
 *   `GET /topo/local/status` → `engine.planGrid(handle, spec)` → `encodeTpg1` (binario) →
 *   `PUT /topo/local/plan-grid` con `Content-Type: application/vnd.conciliacion.tpg1`.
 *  - Comparte el vuelo único (misma clave, mismas reglas de cancelación y de pipeline) con
 *    `ensureProfiles`. Un vuelo ejecuta primero los perfiles y luego la grilla si algún
 *    llamador la pidió. Un llamador solo se une a un vuelo cuya fase aún no terminó; si no,
 *    arranca uno nuevo que espera al anterior.
 *  - `plan_grid.spec === null` (el servidor no tiene secciones con límites): ni rasteriza ni
 *    hace ninguna petición más (`no_spec`). `plan_grid.ready` (ya guarda la vigente): nada (`ready`).
 *  - Grilla TODA NaN (ninguna cara cubre la rejilla): NO se sube. Es la regla de Python
 *    (`plan_surface_from_mesh` y `plan_surface_from_grid` devuelven `None` si ningún nodo es
 *    finito). El servidor no tiene un mensaje para «grilla vacía»: `PUT /plan-grid` aceptaría el
 *    TPG1 con NaN (`parse_tpg1`), pero sin grilla guardada `load_current_plan_surface` devuelve
 *    `None` y el informe sale sin relieve, que es el mismo resultado; `status.plan_grid.ready`
 *    queda en `false` y el `spec` no es `null` (se deriva de las secciones). Por eso el resultado
 *    vacío se recuerda por `sha256:grid_key` y no se vuelve a rasterizar mientras las secciones
 *    no cambien (`empty`).
 *  - `409 plan_grid_spec_mismatch` (las secciones cambiaron entre `status` y el `PUT`): se pide
 *    `status` de nuevo y se reintenta UNA vez con el `spec` nuevo; un segundo 409 es error.
 *  - No escribe en `sync` del store (ese estado es el avance de perfiles) ni invalida consultas:
 *    la grilla solo la lee el servidor al generar informes.
 *
 * `fromProcess` es por llamador (W7C-02): el vuelo guarda qué pidió cada llamador vivo y evalúa
 * «¿queda alguno con `fromProcess`?» al arrancar, de modo que abortar ese llamador lo revierte.
 */

import type { QueryClient } from '@tanstack/react-query';
import client from '../api/client';
import { PROCESS_MUTATION_KEY } from '../api/queryKeys';
import { getEngine as getDefaultEngine } from '../engine';
import {
  EngineError,
  MAX_PROFILE_BODY_MB,
  PLAN_GRID_MAX_NODES,
  type CutItem,
  type SectionWire,
  type TopoEngine,
} from '../engine/contract';
import { encodeTpf1, encodeTpg1, type Tpf1BatchMeta } from '../engine/tpf1';
import { useLocalTopo } from '../stores/localTopo';
import {
  TPF1_CONTENT_TYPE,
  TPG1_CONTENT_TYPE,
  isTopoErrorCode,
  type LocalTopoSyncState,
  type PlanGridSpecWire,
  type TopoLocalPendingResponse,
  type TopoLocalProfileRejection,
  type TopoLocalProfilesResponse,
  type TopoLocalStatusResponse,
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
export const STATUS_URL = '/topo/local/status';
export const PLAN_GRID_URL = '/topo/local/plan-grid';
const PLAN_GRID_SPEC_MISMATCH = 'plan_grid_spec_mismatch';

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

export interface TopoPlanGridResult {
  /**
   * `uploaded`: se subió una grilla. `ready`: el servidor ya tenía la vigente. `no_spec`: el
   * servidor no define rejilla (`spec: null`). `empty`: la grilla salió toda NaN y no se sube.
   * `skipped`: no corrió o se detuvo sin error (`reason`). `error`: ver `error`.
   */
  state: 'uploaded' | 'ready' | 'no_spec' | 'empty' | 'skipped' | 'error';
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

/** Mismas opciones que `ensureProfiles` (señal por llamador, `fromProcess`, `queryClient`). */
export type EnsurePlanGridOptions = EnsureProfilesOptions;

export interface TopoSync {
  ensureProfiles(options?: EnsureProfilesOptions): Promise<TopoSyncResult>;
  ensurePlanGrid(options?: EnsurePlanGridOptions): Promise<TopoPlanGridResult>;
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
  plan_grid_spec_mismatch:
    'El servidor cambió la rejilla de la grilla de planta mientras se subía. Intente de nuevo.',
  plan_grid_invalid: 'La rejilla de la grilla de planta que definió el servidor no es válida.',
  sync_failed: 'No se pudieron sincronizar los perfiles con el servidor.',
};

function messageFor(code: string): string {
  return MESSAGES[code] ?? MESSAGES.sync_failed;
}

export class SyncFailure extends Error {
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
export function describeSyncError(error: unknown): TopoSyncError {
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

export function chunk<T>(items: readonly T[], size: number): T[][] {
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
export function* encodeWithinLimit(meta: Tpf1BatchMeta, items: readonly CutItem[]): Generator<Blob> {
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
 * Estados del servidor con el pipeline ocupado: `running` (inicio atómico) y `processing`.
 */
export function isPipelineBusyStatus(status: string | undefined): boolean {
  return status === 'running' || status === 'processing';
}

/**
 * `true` si el pipeline corre: `POST /process` en curso (mutación pendiente de `useProcess`,
 * identificada por `PROCESS_MUTATION_KEY`) o `['process-status']` en `running` (estado
 * inicial atómico del servidor) o `processing`.
 * Con `fromProcess` se omite solo la mutación (la del propio llamador, ya `pending`).
 */
export function isPipelineRunning(
  qc: QueryClient,
  options: { fromProcess?: boolean } = {},
): boolean {
  const status = qc.getQueryData<{ status?: string } | undefined>(['process-status']);
  if (isPipelineBusyStatus(status?.status)) return true;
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

function asStatus(data: unknown): TopoLocalStatusResponse {
  const status = data as Partial<TopoLocalStatusResponse> | null;
  const grid = status?.plan_grid;
  if (
    !status ||
    typeof status.sha256 !== 'string' ||
    !grid ||
    typeof grid.ready !== 'boolean' ||
    (grid.spec !== null && (typeof grid.spec !== 'object' || typeof grid.spec.grid_key !== 'string'))
  ) {
    throw new SyncFailure('sync_failed');
  }
  return status as TopoLocalStatusResponse;
}

function isSpecMismatch(error: unknown): boolean {
  const detail = (error as HttpLikeError | null)?.response?.data?.detail as { code?: unknown } | undefined;
  return detail?.code === PLAN_GRID_SPEC_MISMATCH;
}

/** Lanza `plan_grid_invalid` si la rejilla del servidor no se puede rasterizar. */
function checkGridSpec(spec: PlanGridSpecWire): void {
  const { nx, ny } = spec;
  if (![spec.x0, spec.y0, spec.cell_m].every(Number.isFinite) || spec.cell_m <= 0) {
    throw new SyncFailure('plan_grid_invalid');
  }
  if (!Number.isInteger(nx) || !Number.isInteger(ny) || nx < 1 || ny < 1) {
    throw new SyncFailure('plan_grid_invalid');
  }
  const cap = Math.min(PLAN_GRID_MAX_NODES, Number.isFinite(spec.max_nodes) ? spec.max_nodes : Infinity);
  if (nx * ny > cap) throw new SyncFailure('plan_grid_invalid');
}

// ---------------------------------------------------------------------------
// Sincronizador
// ---------------------------------------------------------------------------

export function createTopoSync(deps: TopoSyncDeps = {}): TopoSync {
  const http = deps.http ?? (client as SyncHttp);
  const resolveEngine = deps.getEngine ?? getDefaultEngine;
  const store = deps.store ?? useLocalTopo;

  /** Qué pide un llamador al vuelo (`fromProcess` es por llamador: ver W7C-02). */
  interface Needs {
    profiles: boolean;
    grid: boolean;
    fromProcess: boolean;
  }
  /** `pending`: aún se pueden sumar llamadores; `running`/`finished`/`skipped`: ya se decidió. */
  type Phase = 'pending' | 'running' | 'finished' | 'skipped';
  interface FlightOutcome {
    profiles?: TopoSyncResult;
    grid?: TopoPlanGridResult;
  }
  /** Vuelo compartido por los llamadores de una misma topografía (`${handle}:${sha256}`). */
  interface Flight {
    key: string;
    handle: number;
    sha256: string;
    qc: QueryClient;
    controller: AbortController;
    /**
     * Llamadores vivos y lo que pidió cada uno. Qué fases corren y si se omite la comprobación de
     * la mutación de `useProcess` se calcula de aquí AL ARRANCAR cada fase, de modo que un
     * llamador que abortó deja de contar (W7C-02: `fromProcess` no es una marca irreversible).
     */
    callers: Map<object, Needs>;
    profilesPhase: Phase;
    gridPhase: Phase;
    promise: Promise<FlightOutcome>;
  }
  /** El vuelo más reciente (en curso o en espera de que termine el anterior). */
  let latest: Flight | null = null;
  /** `${sha256}:${grid_key}` de las grillas que salieron toda NaN (no se vuelven a rasterizar). */
  const emptyGrids = new Set<string>();

  const skipped = (reason: SyncSkipReason): TopoSyncResult => ({
    state: 'skipped',
    reason,
    stored: 0,
    rejected: [],
  });
  const gridSkipped = (reason: SyncSkipReason): TopoPlanGridResult => ({ state: 'skipped', reason });
  const skippedOutcome = (reason: SyncSkipReason): FlightOutcome => ({
    profiles: skipped(reason),
    grid: gridSkipped(reason),
  });

  const anyCaller = (flight: Flight, pick: (needs: Needs) => boolean): boolean => {
    for (const needs of flight.callers.values()) if (pick(needs)) return true;
    return false;
  };

  interface Guards {
    current: () => boolean;
    checkpoint: () => void;
    setSync: (next: LocalTopoSyncState) => void;
  }

  function guardsOf(flight: Flight): Guards {
    const { handle, sha256 } = flight;
    const { signal } = flight.controller;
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
    return { current, checkpoint, setSync };
  }

  /** Motivo por el que el vuelo ni siquiera arranca (`null` si puede correr). */
  function startSkipReason(flight: Flight): SyncSkipReason | null {
    const { qc, handle, sha256 } = flight;
    if (flight.controller.signal.aborted) return 'aborted';
    const start = store.getState();
    if (start.status !== 'ready' || start.handle === null || !start.sha256) return 'not_ready';
    if (start.handle !== handle || start.sha256 !== sha256) return 'topo_changed';
    // W7C-02: `size > 0` sobre los llamadores `fromProcess` que SIGUEN en el vuelo.
    const fromProcess = anyCaller(flight, (needs) => needs.fromProcess);
    if (isPipelineRunning(qc, { fromProcess })) return 'pipeline_running';
    return null;
  }

  async function run(flight: Flight): Promise<FlightOutcome> {
    const reason = startSkipReason(flight);
    if (reason) {
      flight.profilesPhase = 'skipped';
      flight.gridPhase = 'skipped';
      return skippedOutcome(reason);
    }
    const guards = guardsOf(flight);
    const outcome: FlightOutcome = {};

    if (anyCaller(flight, (needs) => needs.profiles)) {
      flight.profilesPhase = 'running';
      outcome.profiles = await syncProfiles(flight, guards);
      flight.profilesPhase = 'finished';
    } else {
      flight.profilesPhase = 'skipped';
    }

    if (anyCaller(flight, (needs) => needs.grid)) {
      flight.gridPhase = 'running';
      const profiles = outcome.profiles;
      outcome.grid =
        profiles?.state === 'skipped'
          ? gridSkipped(profiles.reason ?? 'aborted')
          : await syncGrid(flight, guards);
      flight.gridPhase = 'finished';
    } else {
      flight.gridPhase = 'skipped';
    }
    return outcome;
  }

  // -------------------------------------------------------------------------
  // Fase de perfiles (F4.8a)
  // -------------------------------------------------------------------------

  async function syncProfiles(flight: Flight, guards: Guards): Promise<TopoSyncResult> {
    const { qc, handle, sha256 } = flight;
    const { signal } = flight.controller;
    const { current, checkpoint, setSync } = guards;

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

  // -------------------------------------------------------------------------
  // Fase de la grilla de planta (F4.8b)
  // -------------------------------------------------------------------------

  async function fetchStatus(signal: AbortSignal, sha256: string): Promise<TopoLocalStatusResponse> {
    const response = await http.get(STATUS_URL, { signal });
    const status = asStatus(response.data);
    if (status.sha256 !== sha256) throw new SyncFailure('topo_fingerprint_mismatch');
    return status;
  }

  async function syncGrid(flight: Flight, guards: Guards): Promise<TopoPlanGridResult> {
    const { handle, sha256 } = flight;
    const { signal } = flight.controller;
    const { checkpoint } = guards;

    try {
      checkpoint();
      const engine = resolveEngine();
      let status = await fetchStatus(signal, sha256);
      checkpoint();

      // Un solo reintento ante `409 plan_grid_spec_mismatch`, con el `spec` nuevo del servidor.
      for (let attempt = 0; ; attempt++) {
        const { ready, spec } = status.plan_grid;
        if (spec === null) return { state: 'no_spec' }; // nada que rasterizar ni subir
        if (ready) return { state: 'ready' };
        const emptyKey = `${sha256}:${spec.grid_key}`;
        if (emptyGrids.has(emptyKey)) return { state: 'empty' };
        checkGridSpec(spec);

        const z = await engine.planGrid(handle, {
          x0: spec.x0,
          y0: spec.y0,
          cell_m: spec.cell_m,
          nx: spec.nx,
          ny: spec.ny,
        });
        checkpoint();
        // Toda NaN = ningún nodo cubierto: regla de Python (`plan_surface_from_*` → `None`).
        // Solo NaN cuenta como «sin cobertura»: una grilla con ±Inf (sin finitos) NO es vacía y
        // `encodeTpg1` la rechaza según C8 (error sin código de contrato → `sync_failed`).
        if (z.every(Number.isNaN)) {
          emptyGrids.add(emptyKey);
          return { state: 'empty' };
        }

        const body = encodeTpg1(
          {
            topo_sha256: sha256,
            grid_key: spec.grid_key, // literal: lo calcula SOLO el servidor (C5)
            x0: spec.x0,
            y0: spec.y0,
            cell_m: spec.cell_m,
            nx: spec.nx,
            ny: spec.ny,
          },
          z,
        );
        try {
          const response = await http.put(PLAN_GRID_URL, body, {
            headers: { 'Content-Type': TPG1_CONTENT_TYPE },
            signal,
          });
          if ((response.data as { stored?: unknown } | null)?.stored !== true) {
            throw new SyncFailure('sync_failed');
          }
          return { state: 'uploaded' };
        } catch (error) {
          if (attempt > 0 || !isSpecMismatch(error)) throw error;
        }
        checkpoint();
        status = await fetchStatus(signal, sha256);
        checkpoint();
      }
    } catch (error) {
      if (error instanceof SyncStopped) return gridSkipped(error.reason);
      if (
        signal.aborted ||
        (error instanceof EngineError && error.code === 'aborted') ||
        (error as HttpLikeError | null)?.code === 'ERR_CANCELED'
      ) {
        return gridSkipped('aborted');
      }
      return { state: 'error', error: describeSyncError(error) };
    }
  }

  // -------------------------------------------------------------------------
  // Vuelo único
  // -------------------------------------------------------------------------

  /** Crea un vuelo nuevo que espera a que termine el anterior (otra topografía u otra fase). */
  function startFlight(
    previous: Flight | null,
    key: string,
    handle: number,
    sha256: string,
    qc: QueryClient,
  ): Flight {
    const flight: Flight = {
      key,
      handle,
      sha256,
      qc,
      controller: new AbortController(),
      callers: new Map(),
      profilesPhase: 'pending',
      gridPhase: 'pending',
      // Se asigna abajo; `run` lee `flight` solo después de esperar (al menos un microtask, para
      // que el llamador que lo creó y los de su mismo turno ya estén en `callers`).
      promise: undefined as unknown as Promise<FlightOutcome>,
    };
    const begin = previous ? previous.promise.then(() => undefined, () => undefined) : Promise.resolve();
    flight.promise = begin
      .then(() => run(flight))
      .finally(() => {
        if (latest === flight) latest = null;
      });
    return flight;
  }

  /** Una fase admite más llamadores mientras no haya terminado ni se haya descartado. */
  const joinable = (phase: Phase): boolean => phase === 'pending' || phase === 'running';

  async function participate(
    what: 'profiles' | 'grid',
    options: EnsureProfilesOptions,
  ): Promise<FlightOutcome> {
    const qc = options.queryClient ?? deps.queryClient;
    if (!qc) {
      throw new Error(`${what === 'profiles' ? 'ensureProfiles' : 'ensurePlanGrid'} requires a QueryClient`);
    }
    const { signal, fromProcess = false } = options;

    if (signal?.aborted) return skippedOutcome('aborted');
    const state = store.getState();
    if (state.status !== 'ready' || state.handle === null || !state.sha256) {
      return skippedOutcome('not_ready');
    }
    // La comprobación del pipeline es por llamador: no depende del vuelo al que se una.
    if (isPipelineRunning(qc, { fromProcess })) return skippedOutcome('pipeline_running');

    const key = `${state.handle}:${state.sha256}`;
    let flight = latest;
    if (
      !flight ||
      flight.key !== key ||
      flight.controller.signal.aborted ||
      !joinable(what === 'profiles' ? flight.profilesPhase : flight.gridPhase)
    ) {
      flight = startFlight(flight, key, state.handle, state.sha256, qc);
      latest = flight;
    }

    const joined = flight;
    const caller = {};
    joined.callers.set(caller, { profiles: what === 'profiles', grid: what === 'grid', fromProcess });
    return new Promise<FlightOutcome>((resolve, reject) => {
      const onAbort = (): void => {
        if (!joined.callers.delete(caller)) return;
        // El vuelo compartido solo se aborta si ya no queda ningún llamador.
        if (joined.callers.size === 0) joined.controller.abort();
        resolve(skippedOutcome('aborted'));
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

  async function ensureProfiles(options: EnsureProfilesOptions = {}): Promise<TopoSyncResult> {
    const outcome = await participate('profiles', options);
    return outcome.profiles ?? skipped('aborted');
  }

  async function ensurePlanGrid(options: EnsurePlanGridOptions = {}): Promise<TopoPlanGridResult> {
    const outcome = await participate('grid', options);
    return outcome.grid ?? gridSkipped('aborted');
  }

  return { ensureProfiles, ensurePlanGrid };
}

// ---------------------------------------------------------------------------
// Instancia de la aplicación
// ---------------------------------------------------------------------------

let appSync: TopoSync | null = null;

/** Sincronizador único de la aplicación (un solo vuelo para todos los consumidores). */
export function getTopoSync(): TopoSync {
  return (appSync ??= createTopoSync());
}

/** `ensurePlanGrid` de la aplicación: misma instancia (y vuelo único) que `ensureProfiles`. */
export function ensurePlanGrid(
  queryClient: QueryClient,
  options: Omit<EnsurePlanGridOptions, 'queryClient'> = {},
): Promise<TopoPlanGridResult> {
  return getTopoSync().ensurePlanGrid({ ...options, queryClient });
}

/** `ensureProfiles` de la aplicación: usa el motor, el store y el cliente HTTP reales. */
export function ensureProfiles(
  queryClient: QueryClient,
  options: Omit<EnsureProfilesOptions, 'queryClient'> = {},
): Promise<TopoSyncResult> {
  return getTopoSync().ensureProfiles({ ...options, queryClient });
}
