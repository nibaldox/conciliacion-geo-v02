/**
 * Contrato del estado de la topografía local en la web (C11), DTOs de la API
 * REST (C6), códigos de error del servidor (C13) y almacén local (C10).
 * W0.2 crea el contrato; F2.4 implementa el store y F2.1–F2.3 el almacén.
 */

import type { LoadedTopo, Progress, SectionWire } from '../engine/contract';

// ---------------------------------------------------------------------------
// C11. Ids y estado
// ---------------------------------------------------------------------------

export const LOCAL_MESH_PREFIX = 'local:';
export const localMeshId = (sha: string): string => `${LOCAL_MESH_PREFIX}${sha}`;
export const isLocalMeshId = (id: string | null | undefined): id is string =>
  !!id && id.startsWith(LOCAL_MESH_PREFIX);

export type LocalTopoStatus =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'needs_reload'
  | 'mismatch'
  | 'unsupported'
  | 'error';

export type TopoMode = 'local' | 'server';

/**
 * Alias de tipo (no `interface`): un alias de objeto literal es asignable a
 * `Record<string, number>` (p. ej. `MeshInfo.bounds`) y una interfaz no (N3-02).
 */
export type TopoBounds = {
  xmin: number;
  xmax: number;
  ymin: number;
  ymax: number;
  zmin: number;
  zmax: number;
};

/** Refleja `topo_local` de C6 (`GET /session/recovery`, F3.5). */
export interface ExpectedTopo {
  sha256: string;
  filename: string;
  nVertices: number;
  nFaces: number;
  sizeBytes: number;
  bounds: TopoBounds;
}

export interface LocalTopoSyncState {
  state: 'idle' | 'cutting' | 'uploading' | 'done' | 'error';
  done: number;
  total: number;
}

/**
 * Resultado de ESTA corrida de `loadFile` (no del estado global): quien llama decide con él,
 * porque el store puede pertenecer ya a otra topografía.
 *  - `ready`: la corrida llegó a `markReady`; `info` es la del archivo cargado.
 *  - `error`: falló; `error` es el código y mensaje que dejó en el estado.
 *  - `aborted`: cancelada por la señal o por `clear()`.
 *  - `superseded`: otra operación (carga, `restore`, `verifyAndAdopt`) la desplazó.
 */
export type LoadFileResult =
  | { status: 'ready'; info: LoadedTopo }
  | { status: 'error'; error: { code: string; message: string } }
  | { status: 'aborted' }
  | { status: 'superseded' };

export type HeatmapSyncState = 'idle' | 'preparing' | 'error';

/**
 * ¿Sobrevivirá la topografía cargada a una recarga de la página? Lo fija el controlador
 * con la escritura del catálogo, que corre en segundo plano (fuera del camino crítico):
 *  - `pending`: `ready`, pero la escritura del catálogo aún no terminó. Una recarga en
 *    este momento cae en `needs_reload` (el catálogo todavía no tiene los bytes). No se avisa.
 *  - `stored`: los bytes están en un respaldo persistente (OPFS o IndexedDB).
 *  - `memory_only`: la topografía solo vive en memoria (sin OPFS ni IndexedDB, cuota o
 *    fallo de escritura): al recargar habrá que cargar el archivo de nuevo. Es el único
 *    valor que la interfaz avisa; el motivo está en `persistReason`.
 *  - `null`: sin topografía lista (`loading`, `needs_reload`, `error`, reposo…).
 */
export type TopoPersistence = 'pending' | 'stored' | 'memory_only';

/** Motivo de `memory_only`: cuota agotada o el navegador no deja guardar (también errores internos). */
export type TopoPersistReason = Extract<TopoStoreErrorCode, 'storage_quota' | 'storage_unavailable'>;

export interface LocalTopoState {
  status: LocalTopoStatus;
  sha256: string | null;
  filename: string | null;
  handle: number | null;
  info: LoadedTopo | null;
  expected: ExpectedTopo | null;
  /**
   * Archivo elegido que no coincide con `expected`: huella, nombre y el propio `File`
   * (para ofrecer «usar este archivo» sin depender del estado de la interfaz). `file` es
   * `null` cuando el `mismatch` viene de bytes alterados del catálogo: no hay archivo del
   * usuario. Solo lo fija el controlador en `mismatch` (lo limpia cualquier otra
   * transición); no cambia el significado de `sha256` (topografía cargada).
   */
  candidate?: { sha256: string; filename: string; file: File | null } | null;
  progress: Progress | null;
  error: { code: string; message: string } | null;
  sync: LocalTopoSyncState;
  /**
   * Lo crea W0.2 (tipo) y F2.4 (valor inicial `'idle'` y `setHeatmapSync`),
   * lo escribe F4.11 (`heatmapStations.ts`) y lo lee F4.9.
   */
  heatmapSync: HeatmapSyncState;
  /**
   * Estado del guardado local de la topografía `ready` (ver `TopoPersistence`). Solo vale con
   * `status === 'ready'`; cualquier otra transición lo deja en `null`. La escritura tardía
   * de una corrida desplazada o limpiada nunca lo modifica. Opcional (como `candidate`) para no
   * romper a quien construye un `LocalTopoState` a mano; el store siempre lo inicializa en `null`.
   */
  persisted?: TopoPersistence | null;
  /** Por qué `persisted` es `memory_only`; `null` en cualquier otro caso. */
  persistReason?: TopoPersistReason | null;
  /** Opción manual, persistida en localStorage `conciliacion.uploadTopoToServer`; por defecto `false`. */
  uploadToServer: boolean;
}

export const UPLOAD_TO_SERVER_STORAGE_KEY = 'conciliacion.uploadTopoToServer';

// ---------------------------------------------------------------------------
// C13. Códigos de error del servidor (cuerpo 4xx: `{"detail": {"code": ...}}`)
// ---------------------------------------------------------------------------

export const TOPO_ERROR_CODES = [
  'topo_profiles_missing',
  'topo_fingerprint_mismatch',
  'cutter_version_mismatch',
  'topo_server_mesh_exists',
  'topo_local_not_registered',
  'profile_batch_invalid',
  'profile_body_too_large',
  'plan_grid_spec_mismatch',
  'process_running',
  // 413 de PUT /topo/local (registro > 16 KiB). Texto genérico en errorKeys.ts; aquí para que
  // describeError conserve el código en lugar de reescribirlo a registration_failed.
  'register_body_too_large',
] as const;
export type TopoErrorCode = (typeof TOPO_ERROR_CODES)[number];

export const isTopoErrorCode = (code: unknown): code is TopoErrorCode =>
  typeof code === 'string' && (TOPO_ERROR_CODES as readonly string[]).includes(code);

export interface TopoErrorDetail {
  code: TopoErrorCode;
  /** Presente en `topo_profiles_missing`: nombres de las secciones sin perfil. */
  missing?: string[];
  /** `topo_profiles_missing` del mapa de calor usa `kind: 'station'`. */
  kind?: 'section' | 'station';
  [extra: string]: unknown;
}

export interface TopoErrorBody {
  detail: TopoErrorDetail;
}

// ---------------------------------------------------------------------------
// C6. DTOs de la API REST (prefijo `/api/v1`, cabecera `X-Session-ID`)
// ---------------------------------------------------------------------------

export interface EngineInfoDto {
  kind: 'wasm';
  version: string;
  fp_mode: number;
}

/** Cuerpo de `PUT /topo/local[?replace=true]`. */
export interface TopoLocalRegister {
  /** 64 hex en minúscula. */
  sha256: string;
  filename: string;
  size_bytes: number;
  n_vertices: number;
  n_faces: number;
  bounds: TopoBounds;
  engine: EngineInfoDto;
}

export interface TopoLocalRegisterResponse {
  registered: boolean;
  changed: boolean;
  invalidated: boolean;
}

/** `GET /topo/local`. */
export interface TopoLocalRecord extends TopoLocalRegister {
  registered_at?: string | null;
}

export interface TopoLocalDeleteResponse {
  deleted: boolean;
}

/** Rejilla definida por el servidor (C8). */
export interface PlanGridSpecWire {
  x0: number;
  y0: number;
  cell_m: number;
  nx: number;
  ny: number;
  /** [xmin, ymin, xmax, ymax]. */
  bounds: [number, number, number, number];
  max_nodes: number;
  /**
   * 32 hex (C5, `plan_grid_key` en `api/topo_local_contract.py`). Lo calcula
   * SOLO el servidor; el navegador la reenvía literal en la cabecera TPG1
   * (como `section_key`) y nunca la deriva: evita `crypto.subtle` en `http://`
   * y la diferencia de redondeo de `toFixed` frente a `:.6f` de Python.
   */
  grid_key: string;
}

/** `GET /topo/local/status`. */
export interface TopoLocalStatusResponse {
  sha256: string;
  filename: string;
  sections_total: number;
  sections_ready: number;
  missing: string[];
  cutter_version: string;
  plan_grid: { ready: boolean; spec: PlanGridSpecWire | null };
}

/** `GET /topo/local/pending?kind=section` y `GET /topo/local/stations`. */
export interface TopoLocalPendingResponse {
  topo_sha256: string;
  cutter_version: string;
  /** Secciones que faltan (`SectionWire` de C2). */
  sections: SectionWire[];
  kind?: 'section' | 'station';
  sector?: string;
  longitudinal_step?: number;
}

export interface TopoLocalProfileRejection {
  section_key: string;
  reason: string;
}

/** `PUT /topo/local/profiles` (cuerpo `application/vnd.conciliacion.tpf1`). */
export interface TopoLocalProfilesResponse {
  stored: number;
  rejected: TopoLocalProfileRejection[];
}

/** `PUT /topo/local/plan-grid` (cuerpo `application/vnd.conciliacion.tpg1`). */
export interface TopoLocalPlanGridResponse {
  stored: boolean;
}

export const TPF1_CONTENT_TYPE = 'application/vnd.conciliacion.tpf1';
export const TPG1_CONTENT_TYPE = 'application/vnd.conciliacion.tpg1';

/** Campo `topo_local` de `GET /session/recovery` (`null` en sesiones heredadas). */
export interface SessionTopoLocal {
  sha256: string;
  filename: string;
  n_vertices: number;
  n_faces: number;
  size_bytes: number;
  bounds: TopoBounds;
  sections_ready: number;
  sections_total: number;
}

// ---------------------------------------------------------------------------
// C10. Almacenamiento local (OPFS / IndexedDB / memoria)
// ---------------------------------------------------------------------------
//
// Dos piezas separadas (R4 W0-02):
//  - `TopoStore`: almacén binario por huella (OPFS `<sha256>.stl` o `blobs` de
//    IndexedDB). No conoce metadatos, cuota ni orden de uso (F2.1, F2.2).
//  - `TopoCatalog`: metadatos (almacén `topos` de IndexedDB), cuota, LRU y
//    persistencia; delega los bytes en un `TopoStore` (F2.3).

export type TopoStoreBackend = 'opfs' | 'indexeddb' | 'memory';

/** Registro del almacén `topos` de IndexedDB (clave `sha256`), propiedad del catálogo. */
export interface TopoStoreEntry {
  sha256: string;
  filename: string;
  size_bytes: number;
  n_vertices: number;
  n_faces: number;
  bounds: TopoBounds;
  saved_at: string;
  last_used_at: string;
  backend: TopoStoreBackend;
}

export type TopoStoreErrorCode = 'storage_quota' | 'storage_unavailable' | 'internal';

export class TopoStoreError extends Error {
  readonly code: TopoStoreErrorCode;
  constructor(code: TopoStoreErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'TopoStoreError';
    this.code = code;
  }
}

/** Máximo de topografías conservadas por el catálogo (decisión del coordinador). */
export const TOPO_STORE_MAX_ENTRIES = 3;

/** Almacén binario puro por huella SHA-256 (64 hex). */
export interface TopoStore {
  readonly backend: TopoStoreBackend;
  /** `false` si el entorno no ofrece este respaldo (p. ej. OPFS sin contexto seguro). */
  isSupported(): boolean;
  /** Guarda una copia de los bytes bajo `sha256`; reemplaza la existente. Sin archivos parciales si falla. */
  put(sha256: string, file: File): Promise<void>;
  /** Devuelve los bytes como `File` (con `filename`, o un nombre por defecto), o `null` si no existe. */
  readFile(sha256: string, filename?: string): Promise<File | null>;
  remove(sha256: string): Promise<void>;
  has(sha256: string): Promise<boolean>;
  /** Huellas guardadas. */
  keys(): Promise<string[]>;
}

/** Catálogo de topografías: metadatos, cuota y expulsión LRU sobre un `TopoStore`. */
export interface TopoCatalog {
  readonly backend: TopoStoreBackend;
  /** Entradas conocidas, la de uso más reciente primero. */
  list(): Promise<TopoStoreEntry[]>;
  get(sha256: string): Promise<TopoStoreEntry | null>;
  /**
   * Verifica la cuota (≥ 1,2 × tamaño libres), guarda bytes y metadato y
   * expulsa por último uso hasta `TOPO_STORE_MAX_ENTRIES` sin expulsar
   * `pinSha256` (huella de la sesión activa). Lanza
   * `TopoStoreError('storage_quota')` si no cabe; la topo sigue en memoria.
   */
  save(
    file: File,
    meta: Omit<TopoStoreEntry, 'saved_at' | 'last_used_at' | 'backend'>,
    pinSha256?: string | null,
  ): Promise<TopoStoreEntry>;
  /** Lee los bytes guardados como `File`, o `null` si solo hay metadatos o nada. */
  restore(sha256: string): Promise<File | null>;
  markUsed(sha256: string): Promise<void>;
  /** Expulsa por último uso hasta `keep` entradas (sin tocar `pin`); devuelve las huellas expulsadas. */
  evict(keep?: number, pin?: string | null): Promise<string[]>;
  remove(sha256: string): Promise<void>;
  /** `navigator.storage.persist()`; `false` si no está disponible o se deniega. */
  requestPersistence(): Promise<boolean>;
}

// ---------------------------------------------------------------------------
// C10. Huella corta para mostrar (dashboard y barra lateral)
// ---------------------------------------------------------------------------

/** Caracteres de la huella SHA-256 que se muestran (`short = sha.slice(0, 12)`, C10). */
export const SHORT_FINGERPRINT_LENGTH = 12;

export const shortFingerprint = (sha: string): string => sha.slice(0, SHORT_FINGERPRINT_LENGTH);
