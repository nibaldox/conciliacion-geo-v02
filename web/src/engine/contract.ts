/**
 * Contratos TypeScript del motor local de topografía (plan «topo local», W0.2).
 *
 * Materializa, sin lógica de motor:
 *  - C1: versiones y constantes (espejo de `api/topo_local_contract.py`).
 *  - C2: `SectionWire` (sección a cortar, servidor → navegador).
 *  - C3: cabeceras JSON de los binarios `TPF1` (perfiles) y `TPG1` (grilla de planta, C8).
 *  - C7: API `TopoEngine` y mensajes Worker ↔ cliente.
 *
 * Los contratos están congelados: un cambio exige actualizar PLAN.md §4.
 */

// ---------------------------------------------------------------------------
// C1. Versiones y constantes
// ---------------------------------------------------------------------------

export const CUTTER_VERSION = 'section-nodes.v1/mesh_plane-trimesh4.12.2/weld1e-3/round3';
export const TPF1_MAGIC = 'TPF1';
export const TPG1_MAGIC = 'TPG1';
/** Soldadura 3D (section_cutter.py). */
export const ENDPOINT_TOLERANCE_M = 1.0e-3;
/** `np.round(..., 3)` de las distancias de la etapa A. */
export const NODE_DISTANCE_DECIMALS = 3;
/** `merge_vertices` de trimesh, igual que native/src/stl.rs. */
export const MERGE_SCALE = 1.0e8;
/**
 * `DETECTION.profile_resolution`: resolución de los nodos TPF1 que el navegador
 * envía sin densificar; el servidor densifica a la resolución de la sesión.
 */
export const PROFILE_RESOLUTION_M = 0.1;
export const PLAN_GRID_MAX_NODES = 250_000;
export const MAX_PROFILE_ITEMS = 2000;
export const MAX_NODES_PER_ITEM = 200_000;
export const MAX_PROFILE_BODY_MB = 32;
/** Modo de coma flotante del motor wasm (congelado por F0). */
export const ENGINE_FP_MODE = 26 as const;

/** Tamaño de sub-lote de `cut` (C7) y de trozo de lectura del Worker. */
export const CUT_SUBBATCH_SIZE = 8;
export const READ_CHUNK_BYTES = 8 * 1024 * 1024;

export interface EngineInfo {
  kind: 'wasm';
  version: string;
  cutterVersion: string;
  fpMode: 26;
}

/**
 * Constante devuelta por `TopoEngine.info()` sin crear un Worker. Una prueba
 * de F1.9 la compara con la del wasm.
 */
export const ENGINE_INFO: EngineInfo = Object.freeze({
  kind: 'wasm',
  version: '0.1.0',
  cutterVersion: CUTTER_VERSION,
  fpMode: ENGINE_FP_MODE,
});

// ---------------------------------------------------------------------------
// C2. Sección a cortar
// ---------------------------------------------------------------------------

export interface SectionWire {
  /** 32 hex, ver `section_key` en C2. */
  section_key: string;
  /** Solo para mostrar. */
  name: string;
  /** x, y (float64). */
  origin: [number, number];
  /** `np.sin`/`np.cos` del azimut en radianes (calculados por el servidor). */
  dx: number;
  dy: number;
  /** `-length_down..length_up`, o ±length/2. */
  lower: number;
  upper: number;
}

// ---------------------------------------------------------------------------
// C3 / C8. Cabeceras de los binarios TPF1 y TPG1
// ---------------------------------------------------------------------------

/** Avisos de la etapa A que acompañan a un item `failed`. */
export const STAGE_A_FAILURE_WARNINGS = [
  'section_cut_error',
  'no_section_intersection',
  'insufficient_section_points',
  'disconnected_profile_components',
  'ambiguous_profile_geometry',
] as const;
export type StageAFailureWarning = (typeof STAGE_A_FAILURE_WARNINGS)[number];

export interface Tpf1Item {
  section_key: string;
  status: 'ok' | 'failed';
  warnings: string[];
  /** 0 si `failed`; ≥ 2 si `ok`. */
  n: number;
  /**
   * Offset en elementos f64 dentro del bloque de datos. **Debe ser 0 en los
   * ítems `failed`** (no ocupan bloque): el servidor (`parse_tpf1`) rechaza
   * cualquier otro valor.
   */
  offset: number;
}

/**
 * Orden canónico de claves de la cabecera JSON TPF1. El codificador de F1.10
 * debe construir la cabecera con `JSON.stringify` en este orden de inserción
 * para igualar byte a byte los golden (`tests/fixtures/topo_local/*.bin`) y la
 * salida de `encode_tpf1` (Python). `sector` y `longitudinal_step` solo existen
 * (y son obligatorias) si `kind = 'station'`, justo después de `kind`.
 */
export const TPF1_HEADER_KEY_ORDER = Object.freeze({
  section: Object.freeze([
    'contract',
    'kind',
    'topo_sha256',
    'cutter_version',
    'engine',
    'items',
  ] as const),
  station: Object.freeze([
    'contract',
    'kind',
    'sector',
    'longitudinal_step',
    'topo_sha256',
    'cutter_version',
    'engine',
    'items',
  ] as const),
});

/** Orden canónico de claves de cada ítem de la cabecera TPF1. */
export const TPF1_ITEM_KEY_ORDER = Object.freeze([
  'section_key',
  'status',
  'warnings',
  'n',
  'offset',
] as const);

/** Orden canónico de claves de `engine` en la cabecera TPF1. */
export const TPF1_ENGINE_KEY_ORDER = Object.freeze(['kind', 'version', 'fp_mode'] as const);

export interface Tpf1EngineInfo {
  kind: 'wasm';
  version: string;
  fp_mode: number;
}

/** Las claves se serializan en el orden de `TPF1_HEADER_KEY_ORDER`. */
interface Tpf1HeaderBase {
  contract: 'section-nodes.v1';
  topo_sha256: string;
  cutter_version: string;
  engine: Tpf1EngineInfo;
  items: Tpf1Item[];
}

/** `sector` y `longitudinal_step` solo existen (y son obligatorios) si `kind = 'station'`. */
export type Tpf1Header =
  | (Tpf1HeaderBase & { kind: 'section'; sector?: undefined; longitudinal_step?: undefined })
  | (Tpf1HeaderBase & { kind: 'station'; sector: string; longitudinal_step: number });

export interface Tpg1Header {
  contract: 'plan-grid.v1';
  topo_sha256: string;
  grid_key: string;
  x0: number;
  y0: number;
  cell_m: number;
  nx: number;
  ny: number;
}

// ---------------------------------------------------------------------------
// C7. API del motor
// ---------------------------------------------------------------------------

export type EngineErrorCode =
  | 'unsupported_format'
  | 'invalid_stl'
  | 'non_finite_coordinates'
  | 'too_large'
  | 'out_of_memory'
  | 'aborted'
  | 'engine_unavailable'
  | 'internal';

/** Error con código estable; lo lanzan el motor real, el Worker y `FakeEngine`. */
export class EngineError extends Error {
  readonly code: EngineErrorCode;
  constructor(code: EngineErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'EngineError';
    this.code = code;
  }
}

export interface Progress {
  phase: 'read' | 'parse' | 'hash' | 'cut' | 'decimate' | 'contours' | 'grid';
  done: number;
  total: number;
}

export interface LoadedTopo {
  handle: number;
  sha256: string;
  hashBackend: 'subtle' | 'wasm';
  sizeBytes: number;
  nVertices: number;
  nFaces: number;
  bounds: { xmin: number; xmax: number; ymin: number; ymax: number; zmin: number; zmax: number };
}

export interface CutItem {
  sectionKey: string;
  status: 'ok' | 'failed';
  warnings: string[];
  distances: Float64Array;
  elevations: Float64Array;
}

export interface DecimatedMesh {
  x: Float64Array;
  y: Float64Array;
  z: Float64Array;
  /** 3 índices por cara. */
  faces: Uint32Array;
}

export interface ContourSet {
  bounds: Record<string, number>;
  elevation_min: number;
  elevation_max: number;
  interval: number;
  lines: { elevation: number; segments: [number, number][][] }[];
}

export interface PlanGridSpec {
  x0: number;
  y0: number;
  cell_m: number;
  nx: number;
  ny: number;
}

export interface EngineCallOptions {
  signal?: AbortSignal;
  onProgress?: (p: Progress) => void;
}

export interface TopoEngine {
  info(): Promise<EngineInfo>;
  loadStl(file: File, o?: EngineCallOptions): Promise<LoadedTopo>;
  cutSections(handle: number, sections: SectionWire[], o?: EngineCallOptions): Promise<CutItem[]>;
  decimate(
    handle: number,
    o: { maxFaces: number; roi?: [number, number, number, number] },
  ): Promise<DecimatedMesh>;
  contours(handle: number, o: { interval: number }): Promise<ContourSet>;
  planGrid(handle: number, spec: PlanGridSpec): Promise<Float32Array>;
  /** Termina el Worker asociado (`worker.terminate()`) y libera la memoria wasm. */
  dispose(handle: number): Promise<void>;
}

// Mensajes (`id` correlaciona petición y respuesta; los typed arrays van en la
// lista de transferencia).
export type EngineRequest =
  | { id: number; type: 'load'; file: File }
  | { id: number; type: 'cut'; handle: number; sections: SectionWire[] }
  | {
      id: number;
      type: 'decimate';
      handle: number;
      maxFaces: number;
      roi?: [number, number, number, number];
    }
  | { id: number; type: 'contours'; handle: number; interval: number }
  | { id: number; type: 'planGrid'; handle: number; spec: PlanGridSpec }
  | { id: number; type: 'dispose'; handle: number }
  | { id: number; type: 'cancel'; target: number };

export type EngineEvent =
  | { id: number; type: 'progress'; progress: Progress }
  | { id: number; type: 'result'; payload: unknown }
  | { id: number; type: 'error'; code: EngineErrorCode; message: string };

/**
 * Interfaz mínima del ámbito global del Worker: `tsconfig.app.json` solo
 * incluye `DOM`, sin `/// <reference lib="webworker" />`.
 */
export interface EngineWorkerScope {
  postMessage(message: EngineEvent, transfer?: Transferable[]): void;
  onmessage: ((ev: MessageEvent<EngineRequest>) => void) | null;
  readonly isSecureContext: boolean;
}
