/* tslint:disable */
/* eslint-disable */

/**
 * Resultado de [`cut_sections`]: `meta` (JSON, lista de ítems `{section_key, status, warnings,
 * n, offset}`) y `data` (`Float64Array` plano: por ítem `ok`, `n` distancias y luego `n` cotas).
 */
export class CutBatch {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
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
 * `[n_vertices, n_faces, size_bytes, xmin, xmax, ymin, ymax, zmin, zmax]` de la malla.
 */
export function mesh_stats(handle: number): Float64Array;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_cutbatch_free: (a: number, b: number) => void;
    readonly __wbg_sha256stream_free: (a: number, b: number) => void;
    readonly __wbg_stlsession_free: (a: number, b: number) => void;
    readonly cut_sections: (a: number, b: number, c: number) => [number, number, number];
    readonly cutbatch_data: (a: number) => [number, number];
    readonly cutbatch_meta: (a: number) => [number, number];
    readonly dispose: (a: number) => void;
    readonly info: () => [number, number];
    readonly mesh_stats: (a: number) => [number, number, number, number];
    readonly sha256stream_finalize_hex: (a: number) => [number, number];
    readonly sha256stream_new: () => number;
    readonly sha256stream_update: (a: number, b: number, c: number) => void;
    readonly stlsession_finish: (a: number) => [number, number, number];
    readonly stlsession_new: (a: number) => [number, number, number];
    readonly stlsession_push: (a: number, b: number, c: number) => [number, number];
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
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
