/* tslint:disable */
/* eslint-disable */

/**
 * Resultado de [`contours`]: `meta` (JSON `{bounds, elevation_min, elevation_max, interval,
 * levels: [{elevation, lengths: [n_puntos por polilínea]}]}`) y `data` (`Float64Array` con los
 * puntos `x, y` de todas las polilíneas, en el orden de `levels`/`lengths`).
 */
export class ContourBatch {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Entrega `data` sin duplicarla en memoria lineal (`std::mem::take`): el lote queda con
     * `data` vacío, de modo que una segunda llamada devuelve `Float64Array(0)`.
     */
    take_data(): Float64Array;
    /**
     * Copia de `data` (el lote conserva la suya). Preferir [`take_data`](Self::take_data).
     */
    readonly data: Float64Array;
    readonly meta: string;
}

/**
 * Resultado de [`cut_sections`]: `meta` (JSON, lista de ítems `{section_key, status, warnings,
 * n, offset}`) y `data` (`Float64Array` plano: por ítem `ok`, `n` distancias y luego `n` cotas).
 */
export class CutBatch {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Entrega `data` sin duplicarla en memoria lineal (`std::mem::take`): el lote queda con
     * `data` vacío, de modo que una segunda llamada devuelve `Float64Array(0)`.
     */
    take_data(): Float64Array;
    /**
     * Copia de `data` (el lote conserva la suya). Preferir [`take_data`](Self::take_data).
     */
    readonly data: Float64Array;
    readonly meta: string;
}

/**
 * SHA-256 incremental (crate `sha2`); la huella es la de `sha256sum`.
 */
export class Sha256Stream {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * 64 caracteres hexadecimales en minúscula. Consume el objeto.
     */
    finalize_hex(): string;
    constructor();
    update(data: Uint8Array | number[]): void;
}

/**
 * Parseo de un STL binario por trozos. `finish()` registra la malla y devuelve su handle.
 */
export class StlSession {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Cierra el parseo y devuelve el handle de la malla (consulte [`mesh_stats`]).
     */
    finish(): number;
    /**
     * `total_size`: tamaño en bytes del archivo completo (`File.size`).
     */
    constructor(total_size: number);
    /**
     * Incorpora el siguiente trozo (cualquier tamaño). Tras un error, la sesión queda inservible.
     */
    push(data: Uint8Array | number[]): void;
}

/**
 * Curvas de nivel cada `interval` m de la malla `handle` (modo 26; núcleo 2, sin curvas abiertas).
 */
export function contours(handle: number, interval: number): ContourBatch;

/**
 * Corta `json_sections` (lista JSON de `SectionWire`) con la malla `handle` (etapa A, modo 26).
 */
export function cut_sections(handle: number, json_sections: string): CutBatch;

/**
 * Libera la malla. Idempotente. (La memoria lineal de wasm no se devuelve: C7 termina el Worker.)
 */
export function dispose(handle: number): void;

/**
 * JSON `{kind, version, cutterVersion, fpMode}`: la misma forma que `ENGINE_INFO` (C7).
 */
export function info(): string;

/**
 * Índices de las caras de la malla completa: 3 por cara (copia fuera de la memoria wasm).
 */
export function mesh_indices(handle: number): Uint32Array;

/**
 * Vértices de la malla completa: `x, y, z` intercalados (copia fuera de la memoria wasm).
 */
export function mesh_positions(handle: number): Float64Array;

/**
 * `[n_vertices, n_faces, size_bytes, xmin, xmax, ymin, ymax, zmin, zmax]` de la malla.
 */
export function mesh_stats(handle: number): Float64Array;

/**
 * Grilla de planta `ny × nx` (fila = `y` creciente, `NaN` sin cobertura; toda `NaN` se devuelve
 * tal cual). `bounds` se deriva de la rejilla con margen de una celda.
 */
export function plan_grid(handle: number, x0: number, y0: number, cell_m: number, nx: number, ny: number): Float32Array;

/**
 * Lee y borra la bandera de fallo de asignación (la reserva que devolvió nulo). Seguro de llamar
 * tras un `unreachable`: no reserva memoria. Un fallo que el motor maneja (`try_reserve`) también
 * la levanta; por eso el Worker la consume tras cada error y solo la usa si el error fue un abort.
 */
export function take_alloc_failure(): boolean;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_contourbatch_free: (a: number, b: number) => void;
    readonly __wbg_cutbatch_free: (a: number, b: number) => void;
    readonly __wbg_sha256stream_free: (a: number, b: number) => void;
    readonly __wbg_stlsession_free: (a: number, b: number) => void;
    readonly contourbatch_data: (a: number) => [number, number, number, number];
    readonly contourbatch_meta: (a: number) => [number, number];
    readonly contourbatch_take_data: (a: number) => [number, number];
    readonly contours: (a: number, b: number) => [number, number, number];
    readonly cut_sections: (a: number, b: number, c: number) => [number, number, number];
    readonly cutbatch_data: (a: number) => [number, number, number, number];
    readonly cutbatch_meta: (a: number) => [number, number];
    readonly cutbatch_take_data: (a: number) => [number, number];
    readonly dispose: (a: number) => void;
    readonly info: () => [number, number];
    readonly mesh_indices: (a: number) => [number, number, number, number];
    readonly mesh_positions: (a: number) => [number, number, number, number];
    readonly mesh_stats: (a: number) => [number, number, number, number];
    readonly plan_grid: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number, number, number];
    readonly sha256stream_finalize_hex: (a: number) => [number, number];
    readonly sha256stream_new: () => number;
    readonly sha256stream_update: (a: number, b: number, c: number) => void;
    readonly stlsession_finish: (a: number) => [number, number, number];
    readonly stlsession_new: (a: number) => [number, number, number];
    readonly stlsession_push: (a: number, b: number, c: number) => [number, number];
    readonly take_alloc_failure: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
