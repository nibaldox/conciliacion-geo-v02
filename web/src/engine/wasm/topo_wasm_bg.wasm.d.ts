/* tslint:disable */
/* eslint-disable */
export const memory: WebAssembly.Memory;
export const __wbg_cutbatch_free: (a: number, b: number) => void;
export const __wbg_sha256stream_free: (a: number, b: number) => void;
export const __wbg_stlsession_free: (a: number, b: number) => void;
export const cut_sections: (a: number, b: number, c: number) => [number, number, number];
export const cutbatch_data: (a: number) => [number, number];
export const cutbatch_meta: (a: number) => [number, number];
export const dispose: (a: number) => void;
export const info: () => [number, number];
export const mesh_stats: (a: number) => [number, number, number, number];
export const sha256stream_finalize_hex: (a: number) => [number, number];
export const sha256stream_new: () => number;
export const sha256stream_update: (a: number, b: number, c: number) => void;
export const stlsession_finish: (a: number) => [number, number, number];
export const stlsession_new: (a: number) => [number, number, number];
export const stlsession_push: (a: number, b: number, c: number) => [number, number];
export const __wbindgen_externrefs: WebAssembly.Table;
export const __wbindgen_malloc: (a: number, b: number) => number;
export const __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
export const __wbindgen_free: (a: number, b: number, c: number) => void;
export const __externref_table_dealloc: (a: number) => void;
export const __wbindgen_start: () => void;
