/**
 * F4.6 — hooks de malla servidos por el motor local (`getEngine()`).
 *
 * Equivalen a los hooks de red de `api/hooks.ts` (`useMeshInfo`,
 * `useMeshVertices`, `useMeshVerticesRoi`, `useMeshContours`) y devuelven las
 * mismas formas (`MeshInfo`, `VerticesResponse`, `ContourData`). No los usa
 * ningún consumidor todavía: F4.7 cortocircuita los hooks de red hacia aquí.
 *
 * La caché de React Query se indexa por la huella SHA-256 de la topografía
 * (no por el `handle`, que cambia con cada Worker): el mismo archivo recargado
 * reutiliza el resultado. La malla de una huella es inmutable, de ahí
 * `staleTime: Infinity`.
 */

import { useEffect } from 'react';
import { useQuery, useQueryClient, type Query } from '@tanstack/react-query';
import type { ContourData, MeshInfo, VerticesResponse } from '../api/types';
import { getEngine } from '../engine';
import { useLocalTopo } from '../stores/localTopo';
import { localMeshId, type LocalTopoState } from './contract';

/**
 * Presupuesto de caras del visor en el camino local (D-H/D-I, W4-04). Con una
 * malla de ≤ 600 000 caras el motor devuelve la malla completa. Es independiente
 * del `step = 150000` del servidor, que no se reenvía aquí. F6.5a puede bajarla
 * a 300 000 si la puerta de FPS falla.
 */
export const LOCAL_VIEWER_MAX_FACES = 600_000;

/** Presupuesto por defecto del ROI (igual que `useMeshVerticesRoi`, `hooks.ts`). */
const DEFAULT_ROI_STEP = 60_000;
/** Intervalo por defecto de contornos (igual que `useMeshContours`). */
const DEFAULT_CONTOUR_INTERVAL = 15.0;
/** Cada ROI distinto retiene 0,5–1,5 MiB: se libera pronto (W8-05). */
const ROI_GC_TIME_MS = 60_000;
/** Reintento de la purga si queda una entrada ajena observada (W8C2-01). */
const PURGE_RETRY_MS = 50;

/** Prefijo común de las claves de React Query de este archivo (la purga las reconoce por él). */
const KEY_PREFIX = 'local-mesh-';

/**
 * La malla de una huella es inmutable (`staleTime: Infinity`) y un fallo del
 * motor es determinista sobre un `handle` ya liberado: no se reintenta, a
 * diferencia del `retry: 1` de red de `App.tsx` (W8-05).
 */
const ENGINE_QUERY = { staleTime: Infinity, retry: false } as const;

/**
 * Último parámetro opcional de los cuatro hooks (W8-01). Sirve a F4.7 para
 * llamarlos de forma incondicional dentro de los hooks de red: la consulta
 * queda apagada si `enabled === false` o si `meshId` (cuando se pasa, incluso
 * `null`) no es exactamente `localMeshId(huella vigente)`.
 */
export interface LocalMeshQueryOptions {
  enabled?: boolean;
  meshId?: string | null;
}

function optionsAllow(options: LocalMeshQueryOptions | undefined, sha256: string | null): boolean {
  if (options?.enabled === false) return false;
  if (options?.meshId !== undefined && (sha256 === null || options.meshId !== localMeshId(sha256))) {
    return false;
  }
  return true;
}

type FingerprintState = Pick<LocalTopoState, 'status' | 'info' | 'expected' | 'sha256'>;

/**
 * Huella vigente: la de la topo lista (`ready`; `info` manda sobre `sha256`) o,
 * en cualquier otro estado, la del registro `expected` (needs_reload, mismatch,
 * error, loading). Un `sha256` residual fuera de `ready` no cuenta, igual que en
 * `useReadyTopo` y `useLocalMeshInfo`; `candidate` tampoco.
 */
function currentFingerprint(s: FingerprintState): string | null {
  return s.status === 'ready' ? (s.info?.sha256 ?? s.sha256) : (s.expected?.sha256 ?? null);
}

/**
 * Purga única por `QueryClient` (W8C-02/03/04): descarta las entradas
 * `local-mesh-*` de huellas distintas de la vigente (cada malla de 600 000 caras
 * retiene ≈14–17 MiB). No toca las consultas con observadores activos.
 *
 * Se monta UNA vez dentro del `QueryClientProvider`, siempre (no depende de que
 * haya hooks de malla montados, así que también limpia tras `clear()` con la
 * vista ya desmontada). Se suscribe al store; los cambios de huella se
 * coalescen en un único `setTimeout(0)` que lee el estado vivo al ejecutarse:
 * así una transición rápida A→B nunca purga con una huella obsoleta y los
 * observadores de la clave nueva ya están adjuntos.
 *
 * En una transición de un solo paso (A→null sin desmontar el visor) el efecto
 * pasivo que reasigna observadores puede correr después del barrido: si tras
 * él queda una entrada de otra huella con observadores, se reintenta UNA vez a
 * los `PURGE_RETRY_MS` (W8C2-01). El presupuesto es de un reintento por cambio
 * de huella; desmontar cancela el temporizador pendiente. Solo cuentan las
 * entradas con huella de tipo texto: las de huella `null` (hooks deshabilitados
 * de F4.7, p. ej. el diseño) observadas no disparan el reintento (W9-02).
 */
export function useLocalMeshCachePurgeMount(): void {
  const qc = useQueryClient();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    // Reintento ya usado para el cambio de huella en curso.
    let retried = false;
    /** Descarta las entradas ajenas sin observadores; `true` si queda alguna observada. */
    const sweep = (): boolean => {
      const active = currentFingerprint(useLocalTopo.getState());
      const isStale = (query: Query) => {
        const [prefix, sha] = query.queryKey;
        return typeof prefix === 'string' && prefix.startsWith(KEY_PREFIX) && sha !== active;
      };
      qc.removeQueries({
        predicate: (query) => isStale(query) && query.getObserversCount() === 0,
      });
      return qc.getQueryCache().findAll({
        predicate: (query) => isStale(query) && typeof query.queryKey[1] === 'string' && query.getObserversCount() > 0,
      }).length > 0;
    };
    const run = () => {
      timer = null;
      if (sweep() && !retried) {
        retried = true;
        timer = setTimeout(run, PURGE_RETRY_MS);
      }
    };
    const schedule = () => {
      retried = false;
      if (timer === null) timer = setTimeout(run, 0);
    };
    const unsubscribe = useLocalTopo.subscribe((state, prev) => {
      if (currentFingerprint(state) !== currentFingerprint(prev)) schedule();
    });
    schedule();
    return () => {
      unsubscribe();
      if (timer !== null) clearTimeout(timer);
      timer = null;
    };
  }, [qc]);
}

/** Montaje de `useLocalMeshCachePurgeMount` para `App.tsx` (renderiza `null`). */
export function LocalMeshCachePurge(): null {
  useLocalMeshCachePurgeMount();
  return null;
}

/** Huella y handle de la topografía lista en memoria; `null` si no hay motor listo. */
function useReadyTopo(): { sha256: string; handle: number } | null {
  const sha256 = useLocalTopo((s) => (s.status === 'ready' ? (s.info?.sha256 ?? s.sha256) : null));
  const handle = useLocalTopo((s) => (s.status === 'ready' ? s.handle : null));
  return sha256 !== null && handle !== null ? { sha256, handle } : null;
}

/**
 * `useReadyTopo` filtrado por las opciones: con `enabled === false` o un `meshId`
 * ajeno devuelve `null`, y la clave de la consulta usa huella `null` (nunca lee
 * la caché de la huella vigente).
 */
function useAllowedTopo(options: LocalMeshQueryOptions | undefined): { sha256: string; handle: number } | null {
  const topo = useReadyTopo();
  return topo !== null && optionsAllow(options, topo.sha256) ? topo : null;
}

/**
 * `MeshInfo` de la topografía local. Con el Worker en memoria (`ready` + `info`)
 * sale del motor; en cualquier otro estado con registro (`expected`:
 * needs_reload, mismatch, error, loading durante la restauración) se sintetiza
 * desde `expected` para que Dashboard y MeshUpload no queden en blanco.
 */
export function useLocalMeshInfo(options?: LocalMeshQueryOptions) {
  const status = useLocalTopo((s) => s.status);
  const info = useLocalTopo((s) => s.info);
  const expected = useLocalTopo((s) => s.expected);
  const storeFilename = useLocalTopo((s) => s.filename);

  let source: 'engine' | 'expected' | null = null;
  let sha256: string | null = null;
  let filename = '';
  if (status === 'ready' && info) {
    source = 'engine';
    sha256 = info.sha256;
    filename = storeFilename ?? expected?.filename ?? '';
  } else if (expected) {
    source = 'expected';
    sha256 = expected.sha256;
    filename = expected.filename;
  }

  // Si las opciones no permiten la consulta, la clave pasa a huella `null`: con
  // `enabled: false` React Query v5 aún serviría los datos cacheados de la clave.
  const allowed = source !== null && optionsAllow(options, sha256);
  if (!allowed) {
    source = null;
    sha256 = null;
  }

  return useQuery({
    queryKey: [`${KEY_PREFIX}info`, sha256, source, filename],
    queryFn: (): MeshInfo => {
      if (source === 'engine' && info) {
        return {
          id: localMeshId(info.sha256),
          type: 'topo',
          n_vertices: info.nVertices,
          n_faces: info.nFaces,
          bounds: info.bounds,
          filename,
          uploaded_at: '',
        };
      }
      // `enabled` garantiza `expected` en este camino.
      const e = expected!;
      return {
        id: localMeshId(e.sha256),
        type: 'topo',
        n_vertices: e.nVertices,
        n_faces: e.nFaces,
        bounds: e.bounds,
        filename: e.filename,
        uploaded_at: '',
      };
    },
    enabled: allowed,
    ...ENGINE_QUERY,
  });
}

/** `DecimatedMesh` → `VerticesResponse`: sin copiar y sin construir `faces` por cara. */
function toVerticesResponse(mesh: {
  x: Float64Array;
  y: Float64Array;
  z: Float64Array;
  faces: Uint32Array;
}): VerticesResponse {
  return { x: mesh.x, y: mesh.y, z: mesh.z, flatFaces: mesh.faces };
}

/** Opciones de `useLocalMeshVertices`: las comunes más un presupuesto de caras. */
export interface LocalMeshVerticesOptions extends LocalMeshQueryOptions {
  /**
   * Presupuesto de caras de esta consulta; forma parte de la clave de React
   * Query, así que cada presupuesto tiene su propia malla en caché. Por defecto
   * (o si no es un entero positivo) `LOCAL_VIEWER_MAX_FACES`, el del visor 3D.
   * La vista en planta del Dashboard pide 150 000, como el `step` del servidor.
   */
  maxFaces?: number;
}

function resolveMaxFaces(maxFaces: number | undefined): number {
  return typeof maxFaces === 'number' && Number.isFinite(maxFaces) && maxFaces >= 1
    ? Math.floor(maxFaces)
    : LOCAL_VIEWER_MAX_FACES;
}

/**
 * Malla del visor: completa si tiene ≤ `maxFaces` caras (por defecto
 * `LOCAL_VIEWER_MAX_FACES`), si no simplificada. Sin `maxFaces` el presupuesto
 * es siempre el del visor local.
 */
export function useLocalMeshVertices(options?: LocalMeshVerticesOptions) {
  const topo = useAllowedTopo(options);
  const maxFaces = resolveMaxFaces(options?.maxFaces);
  return useQuery({
    queryKey: [`${KEY_PREFIX}vertices`, topo?.sha256 ?? null, maxFaces],
    queryFn: async (): Promise<VerticesResponse> =>
      toVerticesResponse(await getEngine().decimate(topo!.handle, { maxFaces })),
    enabled: topo !== null,
    ...ENGINE_QUERY,
    // Los buffers grandes no se recorren ni se comparan (W8-05).
    structuralSharing: false,
  });
}

/**
 * Malla dentro de un ROI `[xmin, ymin, xmax, ymax]`. Conserva el `step`
 * recibido como presupuesto de caras (no usa `LOCAL_VIEWER_MAX_FACES`) y el
 * redondeo a 2 decimales del ROI en la clave, como `useMeshVerticesRoi`.
 */
export function useLocalMeshVerticesRoi(
  bounds: readonly [number, number, number, number] | null,
  step = DEFAULT_ROI_STEP,
  options?: LocalMeshQueryOptions,
) {
  const topo = useAllowedTopo(options);
  const roi: [number, number, number, number] | undefined = bounds
    ? [
        Math.round(bounds[0] * 100) / 100,
        Math.round(bounds[1] * 100) / 100,
        Math.round(bounds[2] * 100) / 100,
        Math.round(bounds[3] * 100) / 100,
      ]
    : undefined;
  return useQuery({
    queryKey: [`${KEY_PREFIX}vertices-roi`, topo?.sha256 ?? null, roi, step],
    queryFn: async (): Promise<VerticesResponse> =>
      toVerticesResponse(await getEngine().decimate(topo!.handle, { maxFaces: step, roi: roi! })),
    enabled:
      topo !== null &&
      !!roi &&
      roi.every(Number.isFinite) &&
      roi[0] < roi[2] &&
      roi[1] < roi[3],
    ...ENGINE_QUERY,
    structuralSharing: false,
    gcTime: ROI_GC_TIME_MS,
  });
}

/**
 * Curvas de nivel. `resolution > 1` aplica el mismo `stride` por punto que
 * `useMeshContours` (el motor no tiene parámetro de resolución).
 */
export function useLocalMeshContours(
  interval = DEFAULT_CONTOUR_INTERVAL,
  resolution = 1,
  options?: LocalMeshQueryOptions,
) {
  const topo = useAllowedTopo(options);
  return useQuery({
    queryKey: [`${KEY_PREFIX}contours`, topo?.sha256 ?? null, interval, resolution],
    queryFn: async (): Promise<ContourData> => {
      const data: ContourData = await getEngine().contours(topo!.handle, { interval });
      if (resolution <= 1) return data;
      return {
        ...data,
        lines: data.lines.map((line) => ({
          ...line,
          segments: line.segments.map((segment) => segment.filter((_, i) => i % resolution === 0)),
        })),
      };
    },
    enabled: topo !== null,
    ...ENGINE_QUERY,
  });
}
