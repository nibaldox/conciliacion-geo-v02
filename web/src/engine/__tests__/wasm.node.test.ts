// @vitest-environment node
/**
 * F1.7 — paridad C4 sobre el wasm de producción (modo 26 fijo), ejecutado en Node.
 *
 * Instancia `web/src/engine/wasm/topo_wasm_bg.wasm` con `fs.readFileSync` (síncrono, sin `fetch`),
 * carga `pit_small.stlbin` troceado en 1 MiB y corta las 19 secciones del oráculo
 * (`oracle_small.json`). La puerta es `|Δ| ≤ 1e-9 m`; la igualdad bit a bit se informa.
 * Los vectores NIST de `Sha256Stream` y la huella del archivo cubren el camino sin
 * `crypto.subtle` (D-D).
 */

import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { beforeAll, describe, expect, it } from 'vitest';

import { CUTTER_VERSION, ENGINE_INFO, MAX_PROFILE_ITEMS, type SectionWire } from '../contract';
import * as wasm from '../wasm/topo_wasm.js';
import {
  type CutBatch,
  Sha256Stream,
  StlSession,
  cut_sections,
  dispose,
  info,
  initSync,
  mesh_stats,
} from '../wasm/topo_wasm.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const WASM_PATH = resolve(HERE, '../wasm/topo_wasm_bg.wasm');
const FIXTURES = resolve(HERE, '../../../../tests/fixtures/topo_local');
const MIB = 1 << 20;
// tope crudo 256 KiB; comprimido 100 KiB; 2026-12-01: 198 340 B / 82 473 B tras F4.5
const WASM_MAX_BYTES = 256 * 1024;
const WASM_MAX_GZIP_BYTES = 100 * 1024;
/** Tope del JSON de secciones en el wasm (`MAX_SECTIONS_JSON_BYTES` de `topo-wasm`). */
const MAX_SECTIONS_JSON_BYTES = 4 << 20;

interface OracleSection {
  name: string;
  wire: SectionWire;
  nodes: { distances: number[]; elevations: number[]; warnings: string[] };
}
interface Oracle {
  meta: { stl_sha256: string };
  mesh: { n_vertices: number; n_faces: number };
  sections: OracleSection[];
}
interface MetaItem {
  section_key: string;
  status: 'ok' | 'failed';
  warnings: string[];
  n: number;
  offset: number;
}

const stl = readFileSync(resolve(FIXTURES, 'pit_small.stlbin'));
const oracle = JSON.parse(readFileSync(resolve(FIXTURES, 'oracle_small.json'), 'utf8')) as Oracle;
const enc = new TextEncoder();

function sha256Chunks(chunks: Uint8Array[]): string {
  const h = new Sha256Stream();
  for (const c of chunks) h.update(c);
  return h.finalize_hex();
}

function loadHandle(data: Uint8Array, chunk: number): number {
  const s = new StlSession(data.length);
  for (let pos = 0; pos < data.length; pos += chunk) s.push(data.subarray(pos, pos + chunk));
  const handle = s.finish();
  s.free();
  return handle;
}

function errorText(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  throw new Error('se esperaba una excepción');
}

beforeAll(() => {
  initSync({ module: readFileSync(WASM_PATH) });
});

describe('artefacto wasm', () => {
  it('pesa ≤ 256 KiB crudo y ≤ 100 KiB comprimido (gzip -9)', () => {
    expect(statSync(WASM_PATH).size).toBeLessThanOrEqual(WASM_MAX_BYTES);
    expect(gzipSync(readFileSync(WASM_PATH), { level: 9 }).length).toBeLessThanOrEqual(
      WASM_MAX_GZIP_BYTES,
    );
  });

  it('info() coincide con ENGINE_INFO (modo 26 fijo, sin set_mode)', () => {
    const got = JSON.parse(info()) as Record<string, unknown>;
    expect(got).toEqual({ ...ENGINE_INFO });
    expect(got.cutterVersion).toBe(CUTTER_VERSION);
    expect(got.fpMode).toBe(26);
    expect(Object.keys(wasm).filter((k) => /mode/i.test(k))).toEqual([]);
  });
});

describe('Sha256Stream (D-D: huella sin crypto.subtle)', () => {
  it('vectores NIST', () => {
    expect(sha256Chunks([new Uint8Array(0)])).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(sha256Chunks([enc.encode('abc')])).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(
      sha256Chunks([enc.encode('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')]),
    ).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
    const block = new Uint8Array(1000).fill(0x61);
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < 1000; i++) chunks.push(block);
    expect(sha256Chunks(chunks)).toBe(
      'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0',
    );
  });

  it('da la huella de sha256sum para el STL, con trozos de 1 MiB y trozos irregulares', () => {
    const want = createHash('sha256').update(stl).digest('hex');
    expect(want).toBe(oracle.meta.stl_sha256);
    const mib: Uint8Array[] = [];
    for (let p = 0; p < stl.length; p += MIB) mib.push(stl.subarray(p, p + MIB));
    expect(sha256Chunks(mib)).toBe(want);
    const odd: Uint8Array[] = [];
    for (let p = 0, step = 1; p < stl.length; p += step, step = (step * 3 + 1) % 70_001) {
      odd.push(stl.subarray(p, p + step));
    }
    expect(sha256Chunks(odd)).toBe(want);
  });
});

describe('StlSession', () => {
  it('carga pit_small.stlbin en trozos de 1 MiB y entrega estadísticas', () => {
    const handle = loadHandle(stl, MIB);
    try {
      const st = mesh_stats(handle);
      expect(st).toBeInstanceOf(Float64Array);
      const [nv, nf, size, xmin, xmax, ymin, ymax, zmin, zmax] = Array.from(st);
      expect(nv).toBe(oracle.mesh.n_vertices);
      expect(nf).toBe(oracle.mesh.n_faces);
      expect(size).toBe(stl.length);
      expect(xmin).toBeLessThan(xmax);
      expect(ymin).toBeLessThan(ymax);
      expect(zmin).toBeLessThan(zmax);
    } finally {
      dispose(handle);
    }
  });

  it('trozos irregulares dan la misma malla', () => {
    const a = loadHandle(stl, MIB);
    const b = loadHandle(stl, 4097);
    try {
      expect(Array.from(mesh_stats(b))).toEqual(Array.from(mesh_stats(a)));
    } finally {
      dispose(a);
      dispose(b);
    }
  });

  it('errores tipados con el código por delante', () => {
    const ascii = enc.encode('solid x\nendsolid x\n'.repeat(10));
    const s = new StlSession(ascii.length);
    expect(errorText(() => s.push(ascii))).toMatch(/^unsupported_format: /);
    s.free();

    const half = new StlSession(stl.length);
    half.push(stl.subarray(0, 1000));
    expect(errorText(() => half.finish())).toMatch(/^invalid_stl: /);
    half.free();
  });

  it('dispose invalida el handle', () => {
    const handle = loadHandle(stl, MIB);
    dispose(handle);
    expect(errorText(() => mesh_stats(handle))).toMatch(/^internal: /);
    expect(errorText(() => cut_sections(handle, '[]'))).toMatch(/^internal: /);
    expect(() => dispose(handle)).not.toThrow();
  });
});

describe('cut_sections (paridad C4, etapa A, modo 26)', () => {
  // Patrón canónico (F1.9): `CutBatch` posee heap wasm; liberarlo siempre en `finally`.
  it('19 secciones del oráculo: mismo estado, avisos y n; |Δ| ≤ 1e-9 m', () => {
    const handle = loadHandle(stl, MIB);
    let batch: CutBatch | undefined;
    try {
      const wires = oracle.sections.map((s) => s.wire);
      batch = cut_sections(handle, JSON.stringify(wires));
      const meta = JSON.parse(batch.meta) as MetaItem[];
      const data = batch.data;
      expect(data).toBeInstanceOf(Float64Array);
      expect(meta).toHaveLength(oracle.sections.length);

      let maxAbs = 0;
      let exact = 0;
      let nodes = 0;
      let failed = 0;
      oracle.sections.forEach((want, i) => {
        const got = meta[i];
        const label = want.name;
        expect(got.section_key, label).toBe(want.wire.section_key);
        const okWant = want.nodes.warnings.length === 0;
        expect(got.status, label).toBe(okWant ? 'ok' : 'failed');
        expect(got.warnings, label).toEqual(want.nodes.warnings);
        expect(got.n, label).toBe(want.nodes.distances.length);
        if (!okWant) {
          failed++;
          expect(got.offset, label).toBe(0);
          return;
        }
        const d = data.subarray(got.offset, got.offset + got.n);
        const e = data.subarray(got.offset + got.n, got.offset + 2 * got.n);
        let bitExact = true;
        for (let k = 0; k < got.n; k++) {
          maxAbs = Math.max(
            maxAbs,
            Math.abs(d[k] - want.nodes.distances[k]),
            Math.abs(e[k] - want.nodes.elevations[k]),
          );
          bitExact &&=
            Object.is(d[k], want.nodes.distances[k]) && Object.is(e[k], want.nodes.elevations[k]);
        }
        nodes += got.n;
        if (bitExact) exact++;
      });
      expect(maxAbs).toBeLessThanOrEqual(1e-9);
      expect(failed).toBe(4); // N-01, N-02, B-01, D-01
      // Se informa (no es puerta): cortes bit a bit frente al oráculo.
      console.info(
        `C4 wasm/Node: ${exact}/${oracle.sections.length - failed} cortes ok bit a bit, ` +
          `${nodes} nodos, max|Δ| = ${maxAbs}`,
      );
    } finally {
      batch?.free();
      dispose(handle);
    }
  });

  it('lote vacío y entradas no finitas', () => {
    const handle = loadHandle(stl, MIB);
    try {
      const empty = cut_sections(handle, '[]');
      try {
        expect(JSON.parse(empty.meta)).toEqual([]);
        expect(empty.data.length).toBe(0);
      } finally {
        empty.free();
      }
      const bad = [{ ...oracle.sections[0].wire, dx: Number.NaN }]; // JSON.stringify(NaN) = null
      expect(errorText(() => cut_sections(handle, JSON.stringify(bad)))).toMatch(
        /^non_finite_coordinates: /,
      );
      expect(errorText(() => cut_sections(handle, 'no es json'))).toMatch(/^internal: /);
    } finally {
      dispose(handle);
    }
  });

  it('rechaza con too_large más de MAX_PROFILE_ITEMS ítems y JSON desmedido (C1)', () => {
    const handle = loadHandle(stl, MIB);
    try {
      const wire = oracle.sections[0].wire;
      const over = JSON.stringify(Array.from({ length: MAX_PROFILE_ITEMS + 1 }, () => wire));
      expect(over.length).toBeLessThan(MAX_SECTIONS_JSON_BYTES);
      expect(errorText(() => cut_sections(handle, over))).toMatch(/^too_large: /);
      const huge = ' '.repeat(MAX_SECTIONS_JSON_BYTES + 1);
      expect(errorText(() => cut_sections(handle, huge))).toMatch(/^too_large: /);
      // El motor sigue sano tras los rechazos.
      const ok = cut_sections(handle, JSON.stringify([wire]));
      try {
        expect(JSON.parse(ok.meta)[0].status).toBe('ok');
      } finally {
        ok.free();
      }
    } finally {
      dispose(handle);
    }
  });
});
