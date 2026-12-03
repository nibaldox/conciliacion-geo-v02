/**
 * Estaciones intermedias del mapa de calor, cortadas en el navegador (F4.11; C3, C6, C9, C11, C13).
 *
 * `ensureStations({ sector, longitudinalStep })`:
 *   `GET /topo/local/stations` → `engine.cutSections` por lotes de 16 → `encodeTpf1` kind
 *   `station` (con `sector` y `longitudinal_step` en la cabecera) → `PUT /topo/local/profiles`
 *   con `Content-Type: application/vnd.conciliacion.tpf1`. Mismo patrón que `sync.ts` (reutiliza
 *   `chunk`, `encodeWithinLimit` —partición por `MAX_PROFILE_BODY_MB`— y `describeSyncError`).
 *
 * Reglas:
 *  - `sector` puede ser `""` (sección sin sector): viaja tal cual. `null` omite el parámetro y el
 *    servidor lo resuelve; la cabecera usa siempre el `sector` y el paso que devuelve el servidor,
 *    de modo que la validación del `PUT` (`iter_heatmap_stations`) usa las mismas entradas.
 *  - Escribe `heatmapSync` en el store: `'preparing'` al empezar, `'idle'` al terminar (o al
 *    cancelar, también si el vuelo encolado se aborta antes de arrancar) y `'error'` si el ciclo falla. No toca `sync` (avance de las secciones).
 *  - Exclusión de vuelo único por `${handle}:${sha256}:${sector}:${paso}`: llamadas simultáneas
 *    iguales comparten la ejecución; otra combinación espera a que termine la anterior.
 *    Abortar la señal de un llamador resuelve SU promesa como `skipped: aborted`; el vuelo solo
 *    se aborta si todos sus llamadores abortaron.
 *  - Si la topografía cambia durante el ciclo se detiene sin escribir en el store, que ya
 *    pertenece a la operación nueva (`skipped: topo_changed`).
 *  - Rechazo parcial `unknown_section_key`: se conserva lo guardado y se pide `stations` una vez
 *    más; las claves rechazadas no se reenvían.
 *  - No corre contra el pipeline: no consulta `POST /process` (no hay perfiles de sección en juego;
 *    las estaciones nuevas no reemplazan los de sección).
 *
 * `withStations(params, fetchMap)` envuelve la petición del mapa: prepara las estaciones, pide el
 * mapa y, ante `409 topo_profiles_missing`, prepara de nuevo y reintenta UNA vez. Un segundo 409
 * deja `heatmapSync = 'error'` y propaga el error del servidor (la web lo traduce a
 * `localTopo.heatmap.missing`, ver `horizontalDeviationMessages.ts`). Sin topografía lista
 * (`not_ready`) no prepara nada y deja decidir al servidor.
 */

import client from '../api/client';
import { getEngine as getDefaultEngine } from '../engine';
import {
  EngineError,
  type CutItem,
  type SectionWire,
  type TopoEngine,
} from '../engine/contract';
import type { Tpf1BatchMeta } from '../engine/tpf1';
import { useLocalTopo } from '../stores/localTopo';
import {
  TPF1_CONTENT_TYPE,
  type TopoLocalPendingResponse,
  type TopoLocalProfileRejection,
} from './contract';
import {
  PROFILE_BATCH_SIZE,
  PROFILES_URL,
  SyncFailure,
  chunk,
  describeSyncError,
  encodeWithinLimit,
  type SyncHttp,
  type SyncRequestConfig,
  type SyncSkipReason,
  type TopoSyncError,
} from './sync';

// ---------------------------------------------------------------------------
// Constantes y tipos públicos
// ---------------------------------------------------------------------------

export const STATIONS_URL = '/topo/local/stations';

const TOPO_PROFILES_MISSING = 'topo_profiles_missing';
const UNKNOWN_SECTION_KEY = 'unknown_section_key';
/** Una pasada inicial y, solo si hubo `unknown_section_key`, una segunda con `stations` nuevo. */
const MAX_PASSES = 2;

export interface EnsureStationsParams {
  /** `""` es un sector válido (secciones sin sector); `null` deja que el servidor lo resuelva. */
  sector: string | null;
  longitudinalStep: number;
  /** Cancela solo a este llamador. */
  signal?: AbortSignal;
}

export interface EnsureStationsResult {
  /**
   * `idle`: nada pendiente. `done`: se procesaron estaciones. `skipped`: no corrió o se detuvo
   * sin error (`reason`). `error`: ver `error` y `cause`.
   */
  state: 'idle' | 'done' | 'skipped' | 'error';
  /** Perfiles que el servidor confirmó guardados. */
  stored: number;
  rejected: TopoLocalProfileRejection[];
  reason?: SyncSkipReason;
  error?: TopoSyncError;
  /** Excepción original del error (respuesta HTTP del servidor o `EngineError`). */
  cause?: unknown;
}

export interface HeatmapStations {
  ensureStations(params: EnsureStationsParams): Promise<EnsureStationsResult>;
  withStations<T>(params: EnsureStationsParams, fetchMap: () => Promise<T>): Promise<T>;
}

export interface HeatmapStationsDeps {
  http?: SyncHttp;
  getEngine?: () => TopoEngine;
  store?: typeof useLocalTopo;
}

interface HttpLikeError {
  code?: unknown;
  response?: { status?: number; data?: { detail?: unknown } };
}

class StationsStopped extends Error {
  readonly reason: SyncSkipReason;
  constructor(reason: SyncSkipReason) {
    super(reason);
    this.name = 'StationsStopped';
    this.reason = reason;
  }
}

const skipped = (reason: SyncSkipReason): EnsureStationsResult => ({
  state: 'skipped',
  reason,
  stored: 0,
  rejected: [],
});

function asStations(data: unknown): TopoLocalPendingResponse {
  const body = data as Partial<TopoLocalPendingResponse> | null;
  if (!body || !Array.isArray(body.sections) || typeof body.topo_sha256 !== 'string') {
    throw new SyncFailure('sync_failed');
  }
  return body as TopoLocalPendingResponse;
}

function asProfilesResponse(data: unknown): { stored: number; rejected: TopoLocalProfileRejection[] } {
  const body = data as { stored?: unknown; rejected?: unknown } | null;
  return {
    stored: typeof body?.stored === 'number' ? body.stored : 0,
    rejected: Array.isArray(body?.rejected) ? (body.rejected as TopoLocalProfileRejection[]) : [],
  };
}

/** `true` si el error es el 409 `topo_profiles_missing` del mapa de calor. */
function isProfilesMissing(error: unknown): boolean {
  const response = (error as HttpLikeError | null)?.response;
  const detail = response?.data?.detail as { code?: unknown } | undefined;
  return response?.status === 409 && detail?.code === TOPO_PROFILES_MISSING;
}

/** Error con la forma que `horizontalDeviationError` entiende (`response.data.detail.code`). */
function contractError(detail: TopoSyncError): Error {
  return Object.assign(new Error(detail.message), { response: { data: { detail } } });
}

function abortError(reason: SyncSkipReason): Error {
  return Object.assign(new Error(`heatmap stations ${reason}`), { name: 'AbortError' });
}

// ---------------------------------------------------------------------------
// Implementación
// ---------------------------------------------------------------------------

export function createHeatmapStations(deps: HeatmapStationsDeps = {}): HeatmapStations {
  const http = deps.http ?? (client as SyncHttp);
  const resolveEngine = deps.getEngine ?? getDefaultEngine;
  const store = deps.store ?? useLocalTopo;

  interface Flight {
    key: string;
    handle: number;
    sha256: string;
    params: { sector: string | null; longitudinalStep: number };
    controller: AbortController;
    callers: Set<object>;
    promise: Promise<EnsureStationsResult>;
  }
  /** El vuelo más reciente (en curso o en espera de que termine el anterior). */
  let latest: Flight | null = null;

  async function cycle(flight: Flight): Promise<EnsureStationsResult> {
    const { handle, sha256, params } = flight;
    const { signal } = flight.controller;
    const current = (): boolean => {
      const s = store.getState();
      return s.status === 'ready' && s.handle === handle && s.sha256 === sha256;
    };
    const checkpoint = (): void => {
      if (signal.aborted) throw new StationsStopped('aborted');
      if (!current()) throw new StationsStopped('topo_changed');
    };
    /** Un vuelo más nuevo ya espera: él escribirá el estado. */
    const superseded = (): boolean => latest !== flight;
    const finish = (heatmapSync: 'idle' | 'error'): void => {
      if (current() && !superseded()) store.getState().setHeatmapSync(heatmapSync);
    };

    if (signal.aborted) {
      // Encolado y abortado antes de arrancar: el vuelo anterior no escribió `idle` porque este
      // lo reemplazaba, así que lo restablece él (salvo que ya haya otro más nuevo).
      finish('idle');
      return skipped('aborted');
    }
    const start = store.getState();
    if (start.status !== 'ready' || start.handle === null || !start.sha256) return skipped('not_ready');
    if (start.handle !== handle || start.sha256 !== sha256) return skipped('topo_changed');
    start.setHeatmapSync('preparing');

    let stored = 0;
    let processed = 0;
    const rejected = new Map<string, TopoLocalProfileRejection>();
    const config: SyncRequestConfig = { signal };

    try {
      const engine = resolveEngine();
      const engineInfo = await engine.info();
      checkpoint();

      for (let pass = 1; pass <= MAX_PASSES; pass++) {
        const query: Record<string, unknown> = {};
        if (params.sector !== null) query.sector = params.sector;
        query.longitudinal_step = params.longitudinalStep;
        const response = await http.get(STATIONS_URL, { ...config, params: query });
        checkpoint();
        const pending = asStations(response.data);
        if (pending.topo_sha256 !== sha256) throw new SyncFailure('topo_fingerprint_mismatch');
        if (pending.cutter_version !== engineInfo.cutterVersion) {
          throw new SyncFailure('cutter_version_mismatch');
        }

        // Las rechazadas en la pasada anterior no se reenvían (evita el bucle).
        const sections: SectionWire[] = pending.sections.filter((s) => !rejected.has(s.section_key));
        if (sections.length === 0) break;

        // La cabecera lleva lo que el servidor resolvió: el `PUT` valida con esas mismas entradas.
        const meta: Tpf1BatchMeta = {
          kind: 'station',
          sector: pending.sector ?? params.sector ?? '',
          longitudinal_step: pending.longitudinal_step ?? params.longitudinalStep,
          topo_sha256: sha256,
          cutter_version: pending.cutter_version,
          engine: { kind: 'wasm', version: engineInfo.version, fp_mode: engineInfo.fpMode },
        };

        let newRejections = 0;
        for (const batch of chunk(sections, PROFILE_BATCH_SIZE)) {
          const items: CutItem[] = await engine.cutSections(handle, batch, { signal });
          checkpoint();
          for (const body of encodeWithinLimit(meta, items)) {
            const put = await http.put(PROFILES_URL, body, {
              headers: { 'Content-Type': TPF1_CONTENT_TYPE },
              signal,
            });
            const result = asProfilesResponse(put.data);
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

      finish('idle');
      return {
        state: processed === 0 ? 'idle' : 'done',
        stored,
        rejected: [...rejected.values()],
      };
    } catch (error) {
      if (error instanceof StationsStopped) {
        // `topo_changed`: el store ya es de otra operación y no se toca.
        if (error.reason === 'aborted') finish('idle');
        return { ...skipped(error.reason), stored, rejected: [...rejected.values()] };
      }
      if (
        signal.aborted ||
        (error instanceof EngineError && error.code === 'aborted') ||
        (error as HttpLikeError | null)?.code === 'ERR_CANCELED'
      ) {
        finish('idle');
        return { ...skipped('aborted'), stored, rejected: [...rejected.values()] };
      }
      finish('error');
      return {
        state: 'error',
        stored,
        rejected: [...rejected.values()],
        error: describeSyncError(error),
        cause: error,
      };
    }
  }

  function startFlight(
    previous: Flight | null,
    key: string,
    handle: number,
    sha256: string,
    params: Flight['params'],
  ): Flight {
    const flight: Flight = {
      key,
      handle,
      sha256,
      params,
      controller: new AbortController(),
      callers: new Set(),
      promise: undefined as unknown as Promise<EnsureStationsResult>,
    };
    const begin = previous ? previous.promise.then(() => undefined, () => undefined) : Promise.resolve();
    flight.promise = begin
      .then(() => cycle(flight))
      .finally(() => {
        if (latest === flight) latest = null;
      });
    return flight;
  }

  async function ensureStations(params: EnsureStationsParams): Promise<EnsureStationsResult> {
    const { signal } = params;
    if (signal?.aborted) return skipped('aborted');
    const state = store.getState();
    if (state.status !== 'ready' || state.handle === null || !state.sha256) {
      return skipped('not_ready');
    }

    const key = `${state.handle}:${state.sha256}:${params.sector === null ? '\u0000' : params.sector}:${params.longitudinalStep}`;
    let flight = latest;
    if (!flight || flight.key !== key || flight.controller.signal.aborted) {
      flight = startFlight(flight, key, state.handle, state.sha256, {
        sector: params.sector,
        longitudinalStep: params.longitudinalStep,
      });
      latest = flight;
    }

    const joined = flight;
    const caller = {};
    joined.callers.add(caller);
    return new Promise<EnsureStationsResult>((resolve, reject) => {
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

  /** Prepara las estaciones; lanza si el ciclo falló o la consulta quedó obsoleta. */
  async function prepare(params: EnsureStationsParams): Promise<void> {
    const result = await ensureStations(params);
    if (result.state === 'error') {
      // Un error HTTP del servidor se propaga tal cual (la web lo traduce por su `detail`).
      const cause = result.cause as HttpLikeError | undefined;
      if (cause?.response) throw cause;
      throw contractError(result.error ?? describeSyncError(result.cause));
    }
    // `not_ready` no bloquea: el servidor decide y responde 409 `topo_profiles_missing`.
    if (result.state === 'skipped' && result.reason !== 'not_ready') throw abortError(result.reason!);
  }

  async function withStations<T>(params: EnsureStationsParams, fetchMap: () => Promise<T>): Promise<T> {
    const sha256 = store.getState().sha256;
    await prepare(params);
    try {
      return await fetchMap();
    } catch (first) {
      if (!isProfilesMissing(first)) throw first;
      // Faltaban estaciones (otra pestaña, otra sesión o cambió la configuración): una vez más.
      await prepare(params);
      try {
        return await fetchMap();
      } catch (second) {
        const s = store.getState();
        // Sin vuelo vivo (otro puede estar preparando y escribe él el estado) y con el llamador
        // aún interesado (su señal no está abortada).
        if (
          isProfilesMissing(second) &&
          latest === null &&
          !params.signal?.aborted &&
          s.status === 'ready' &&
          s.sha256 === sha256
        ) {
          s.setHeatmapSync('error');
        }
        throw second;
      }
    }
  }

  return { ensureStations, withStations };
}

// ---------------------------------------------------------------------------
// Instancia de la aplicación
// ---------------------------------------------------------------------------

let appStations: HeatmapStations | null = null;

/** Instancia única de la aplicación (motor, store y cliente HTTP reales). */
export function getHeatmapStations(): HeatmapStations {
  return (appStations ??= createHeatmapStations());
}

export function ensureStations(params: EnsureStationsParams): Promise<EnsureStationsResult> {
  return getHeatmapStations().ensureStations(params);
}

/** Pide el mapa de calor con la topografía local preparando antes sus estaciones. */
export function withHeatmapStations<T>(
  params: EnsureStationsParams,
  fetchMap: () => Promise<T>,
): Promise<T> {
  return getHeatmapStations().withStations(params, fetchMap);
}
