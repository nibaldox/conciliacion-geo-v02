// @vitest-environment node
/**
 * F1.11 — paridad C4 completa del wasm de producción contra los oráculos sintéticos.
 *
 * Recorre el camino real del motor: `setupEngineWorker` (el despachador de `worker.ts`)
 * en proceso, con el wasm de producción instanciado por `initSync` (modo 26 fijo).
 *  - Huella del STL por los dos caminos (`crypto.subtle` y `Sha256Stream` de wasm) = `sha256sum`.
 *  - Etapa A: las 19 secciones de `oracle_small.json` (mismo estado, avisos y `n`; |Δ| ≤ 1e-9 m;
 *    cuántos cortes salen bit a bit se informa).
 *  - Etapa B: se compone con el resultado del oráculo Python (`finish_profile_from_nodes`,
 *    campo `profile` del mismo JSON): un corte válido, ambiguo (etapa B) o fallido (etapa A).
 *
 * La prueba real equivalente (topo de 829 677 caras + diseño) está en `parity.real.test.ts`.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  EngineError,
  type CutItem,
  type EngineErrorCode,
  type EngineEvent,
  type EngineRequest,
  type EngineWorkerScope,
  type LoadedTopo,
  type Progress,
  type SectionWire,
} from '../contract';
import * as wasm from '../wasm/topo_wasm.js';
import { initSync } from '../wasm/topo_wasm.js';
import { setupEngineWorker, type WasmApi } from '../worker';

const HERE = dirname(fileURLToPath(import.meta.url));
const WASM_PATH = resolve(HERE, '../wasm/topo_wasm_bg.wasm');
const FIXTURES = resolve(HERE, '../../../../tests/fixtures/topo_local');
const MAX_ABS_M = 1e-9;

interface OracleProfile {
  distances: number[] | null;
  elevations: number[] | null;
  warnings: string[];
}
interface OracleSection {
  name: string;
  case: string;
  wire: SectionWire;
  nodes: { distances: number[]; elevations: number[]; warnings: string[] };
  profile: OracleProfile | null;
}
interface Oracle {
  meta: { stl_sha256: string };
  mesh: { n_vertices: number; n_faces: number };
  sections: OracleSection[];
}

const stl = readFileSync(resolve(FIXTURES, 'pit_small.stlbin'));
const oracle = JSON.parse(readFileSync(resolve(FIXTURES, 'oracle_small.json'), 'utf8')) as Oracle;
const stlFile = () => new File([new Uint8Array(stl)], 'pit_small.stl');
let wasmMemory: WebAssembly.Memory;

beforeAll(() => {
  wasmMemory = initSync({ module: readFileSync(WASM_PATH) }).memory;
});

/** Petición sin `id` (lo asigna el arnés). */
type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never;
type RequestBody = WithoutId<EngineRequest>;

/** Worker en proceso: `setupEngineWorker` con un ámbito simulado y correlación por `id`. */
function startWorker(secure: boolean) {
  const pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  const progress: Progress[] = [];
  const scope: EngineWorkerScope = {
    isSecureContext: secure,
    onmessage: null,
    postMessage: (ev: EngineEvent) => {
      if (ev.type === 'progress') {
        progress.push(ev.progress);
        return;
      }
      const p = pending.get(ev.id);
      if (!p) return;
      pending.delete(ev.id);
      if (ev.type === 'result') p.resolve(ev.payload);
      else p.reject(new EngineError(ev.code as EngineErrorCode, ev.message));
    },
  };
  setupEngineWorker(scope, { loadWasm: () => Promise.resolve(wasm as unknown as WasmApi) });
  let nextId = 1;
  const call = <T>(req: RequestBody): Promise<T> =>
    new Promise<T>((res, rej) => {
      const id = nextId++;
      pending.set(id, { resolve: res as (v: unknown) => void, reject: rej });
      scope.onmessage?.({ data: { ...req, id } } as MessageEvent<EngineRequest>);
    });
  return { call, progress };
}

describe('paridad sintética C4 con el wasm de producción (modo 26)', () => {
  it('huella por los dos caminos y malla = oráculo', async () => {
    const want = createHash('sha256').update(stl).digest('hex');
    expect(want).toBe(oracle.meta.stl_sha256);
    for (const [secure, backend] of [
      [true, 'subtle'],
      [false, 'wasm'],
    ] as const) {
      const w = startWorker(secure);
      const loaded = await w.call<LoadedTopo>({ type: 'load', file: stlFile() });
      try {
        expect(loaded.hashBackend, backend).toBe(backend);
        expect(loaded.sha256, backend).toBe(want);
        expect(loaded.sizeBytes).toBe(stl.length);
        expect(loaded.nVertices).toBe(oracle.mesh.n_vertices);
        expect(loaded.nFaces).toBe(oracle.mesh.n_faces);
      } finally {
        await w.call({ type: 'dispose', handle: loaded.handle });
      }
    }
  });

  it('19 cortes: etapa A |Δ| ≤ 1e-9 y composición con la etapa B del oráculo', async () => {
    const w = startWorker(true);
    const loaded = await w.call<LoadedTopo>({ type: 'load', file: stlFile() });
    try {
      const t0 = performance.now();
      const items = await w.call<CutItem[]>({
        type: 'cut',
        handle: loaded.handle,
        sections: oracle.sections.map((s) => s.wire),
      });
      const ms = performance.now() - t0;
      expect(items).toHaveLength(oracle.sections.length);

      // Progreso `cut` monótono, por sub-lotes de 8, terminando en el total.
      const cutDone = w.progress.filter((p) => p.phase === 'cut').map((p) => p.done);
      expect(cutDone).toEqual([8, 16, 19]);

      let maxAbs = 0;
      let exact = 0;
      let nodes = 0;
      const final = { valid: 0, minorReversal: 0, ambiguousB: 0, failedA: 0 };
      oracle.sections.forEach((want, i) => {
        const got = items[i];
        const label = want.name;
        expect(got.sectionKey, label).toBe(want.wire.section_key);
        const failedA = want.nodes.warnings.length > 0;
        expect(got.status, label).toBe(failedA ? 'failed' : 'ok');
        expect(got.warnings, label).toEqual(want.nodes.warnings);

        if (failedA) {
          expect(got.distances.length, label).toBe(0);
          expect(want.profile, label).toBeNull();
          final.failedA++;
          exact++; // mismo diagnóstico que Python
          return;
        }
        expect(got.distances.length, label).toBe(want.nodes.distances.length);
        expect(got.elevations.length, label).toBe(want.nodes.elevations.length);
        let bit = true;
        for (let k = 0; k < got.distances.length; k++) {
          maxAbs = Math.max(
            maxAbs,
            Math.abs(got.distances[k] - want.nodes.distances[k]),
            Math.abs(got.elevations[k] - want.nodes.elevations[k]),
          );
          bit &&=
            Object.is(got.distances[k], want.nodes.distances[k]) &&
            Object.is(got.elevations[k], want.nodes.elevations[k]);
        }
        nodes += got.distances.length;
        if (bit) exact++;

        // Etapa B (oráculo Python sobre estos mismos nodos).
        const b = want.profile;
        expect(b, label).not.toBeNull();
        if (b?.distances == null) {
          expect(b?.warnings, label).toEqual(['ambiguous_profile_geometry']);
          final.ambiguousB++;
          return;
        }
        // El perfil denso parte y termina en los extremos de los nodos del wasm.
        expect(b.distances[0], label).toBe(got.distances[0]);
        expect(b.distances[b.distances.length - 1], label).toBe(
          got.distances[got.distances.length - 1],
        );
        if (b.warnings.includes('minor_profile_reversal_normalized')) final.minorReversal++;
        else expect(b.warnings, label).toEqual([]);
        final.valid++;
      });

      expect(maxAbs).toBeLessThanOrEqual(MAX_ABS_M);
      expect(final).toEqual({ valid: 14, minorReversal: 2, ambiguousB: 1, failedA: 4 });
      expect(final.valid + final.ambiguousB + final.failedA).toBe(oracle.sections.length);
      if (process.env.TOPO_REQUIRE_BITWISE === '1') expect(exact).toBe(oracle.sections.length);
      console.info(
        `F1.11 sintético: ${exact}/${oracle.sections.length} cortes bit a bit, ${nodes} nodos, ` +
          `max|Δ| = ${maxAbs}; etapa B: ${final.valid} válidas (${final.minorReversal} con ` +
          `reversión menor), ${final.ambiguousB} ambiguas, ${final.failedA} fallidas en etapa A; ` +
          `corte ${ms.toFixed(1)} ms, memoria wasm ${(wasmMemory.buffer.byteLength / 2 ** 20).toFixed(1)} MiB`,
      );
    } finally {
      await w.call({ type: 'dispose', handle: loaded.handle });
    }
  });
});
