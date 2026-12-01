// @vitest-environment node
/**
 * F1.11 — paridad real: topografía de 829 677 caras y STL de diseño, wasm de producción (modo 26).
 *
 * Se salta si `TOPO_REAL_DIR` no está definida. Con ella, la carpeta debe contener:
 *   topo.stl            STL binario de la topografía real (SHA-256 d59d9b93…a75d0, 41 483 934 B)
 *   design.stl          STL binario del diseño (236 984 B)
 *   sections.json       las 92 secciones de entrada (lista `{name, origin, azimuth, …}`)
 *   oracle_real.json    + oracle_real.bin     oráculo Python de la topo (`scripts/gen_topo_local_oracles.py`
 *                       con `TOPO_REAL_DIR`): por sección `wire`, `nodes` (etapa A) y `profile` (etapa B)
 *   oracle_design.json  + oracle_design.bin   igual, para `design.stl` (script
 *                       `gen_design_oracle.py` del scratch; ver más abajo)
 * Cómo regenerar los oráculos (siempre fuera del repo, con el Python del proyecto):
 *   WT=<worktree>; PYT="env -u PYTHONPATH PYTHONPATH=$WT <repo>/.venv/bin/python"
 *   TOPO_REAL_DIR=<carpeta> TOPO_ORACLE_OUT=<carpeta> $PYT $WT/scripts/gen_topo_local_oracles.py
 *   $PYT gen_design_oracle.py <carpeta> <carpeta>      # corta design.stl con cut_section_nodes
 *                                                      # + finish_profile_from_nodes
 * (los `.bin` se leen sin copiar las 829 677 caras: solo se usan los nodos y los perfiles).
 *
 * Qué comprueba (todo con `setupEngineWorker` en proceso y `initSync` del wasm versionado):
 *  - huella de la topo por los dos caminos (`crypto.subtle` y `Sha256Stream`) = `sha256sum`;
 *  - etapa A: 92 `ok`, 0 `failed`, 4 441 nodos, |Δ| ≤ 1e-9 m frente al oráculo;
 *  - etapa B (oráculo Python sobre esos nodos): 89 válidas, 3 `ambiguous_profile_geometry`
 *    (S-19, S-53, S-80) y 9 `minor_profile_reversal_normalized`;
 *  - diseño: 92 cortes iguales al oráculo;
 *  - se informan los cortes bit a bit (con `TOPO_REQUIRE_BITWISE=1` cada prueba exige sus 92/92:
 *    topo, diseño y corte directo; esperado en el equipo de desarrollo con los oráculos SkylakeX),
 *    tiempos y memoria wasm. Cada `it` se sostiene sola: solo comparte la carga de `beforeAll`.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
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
import { initSync, type CutBatch } from '../wasm/topo_wasm.js';
import { setupEngineWorker, type WasmApi } from '../worker';

const REAL_DIR = process.env.TOPO_REAL_DIR;
const HERE = dirname(fileURLToPath(import.meta.url));
const WASM_PATH = resolve(HERE, '../wasm/topo_wasm_bg.wasm');
const EXPECTED_FILES = [
  'topo.stl',
  'design.stl',
  'sections.json',
  'oracle_real.json',
  'oracle_real.bin',
  'oracle_design.json',
  'oracle_design.bin',
] as const;

const TOPO_SHA256 = 'd59d9b93b1032fead0b6e51bfd27894ea4f0c20244ed3120aa3f49c3514a75d0';
const MAX_ABS_M = 1e-9;
/** Presupuesto del plan para parseo + fusión + 92 cortes de la topo (F0 ≈ 0,3 s). */
const BUDGET_MS = 1500;
const MIB = 2 ** 20;

interface BinRef {
  offset: number;
  dtype: string;
  shape: number[];
}
interface OracleSection {
  name: string;
  wire: SectionWire;
  nodes: { distances: BinRef; elevations: BinRef; warnings: string[] };
  profile: { distances: BinRef | null; elevations: BinRef | null; warnings: string[] } | null;
}
interface OracleIndex {
  meta: { topo_sha256?: string; design_sha256?: string; bin_sha256?: string };
  mesh?: { n_vertices: number; n_faces: number };
  sections: OracleSection[];
}
interface Oracle {
  index: OracleIndex;
  bin: Buffer;
}

type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never;
type RequestBody = WithoutId<EngineRequest>;

function startWorker(secure: boolean) {
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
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

describe.skipIf(!REAL_DIR)('paridad real (TOPO_REAL_DIR): wasm de producción, modo 26', () => {
  const dir = REAL_DIR ?? '';
  let memory: WebAssembly.Memory;
  let sections: { name: string }[];
  let wires: SectionWire[];
  let topoOracle: Oracle;
  let designOracle: Oracle;
  let topoBytes: Buffer;
  let designBytes: Buffer;

  /** Lee un arreglo f64 del `.bin` (copia: el offset del Buffer puede no estar alineado). */
  const f64 = (o: Oracle, ref: BinRef): Float64Array => {
    const n = ref.shape.reduce((a, b) => a * b, 1);
    const start = o.bin.byteOffset + ref.offset;
    return new Float64Array(o.bin.buffer.slice(start, start + 8 * n));
  };
  const readOracle = (name: string): Oracle => ({
    index: JSON.parse(readFileSync(resolve(dir, `${name}.json`), 'utf8')) as OracleIndex,
    bin: readFileSync(resolve(dir, `${name}.bin`)),
  });
  const memMiB = () => memory.buffer.byteLength / MIB;

  /** Compara cortes con el oráculo: puerta |Δ| ≤ 1e-9; informa los bit a bit. */
  function compare(items: CutItem[], oracle: Oracle, label: string) {
    expect(items).toHaveLength(oracle.index.sections.length);
    let maxAbs = 0;
    let exact = 0;
    let nodes = 0;
    let okCount = 0;
    let failed = 0;
    oracle.index.sections.forEach((want, i) => {
      const got = items[i];
      const tag = `${label} ${want.name}`;
      expect(got.sectionKey, tag).toBe(want.wire.section_key);
      const failedA = want.nodes.warnings.length > 0;
      expect(got.status, tag).toBe(failedA ? 'failed' : 'ok');
      expect(got.warnings, tag).toEqual(want.nodes.warnings);
      if (failedA) {
        failed++;
        exact++;
        return;
      }
      okCount++;
      const wd = f64(oracle, want.nodes.distances);
      const we = f64(oracle, want.nodes.elevations);
      expect(got.distances.length, tag).toBe(wd.length);
      expect(got.elevations.length, tag).toBe(we.length);
      let bit = true;
      for (let k = 0; k < wd.length; k++) {
        maxAbs = Math.max(
          maxAbs,
          Math.abs(got.distances[k] - wd[k]),
          Math.abs(got.elevations[k] - we[k]),
        );
        bit &&= Object.is(got.distances[k], wd[k]) && Object.is(got.elevations[k], we[k]);
      }
      nodes += wd.length;
      if (bit) exact++;
    });
    return { maxAbs, exact, nodes, okCount, failed };
  }

  beforeAll(() => {
    const missing = EXPECTED_FILES.filter((f) => !existsSync(resolve(dir, f)));
    if (missing.length) {
      throw new Error(`TOPO_REAL_DIR=${dir}: faltan ${missing.join(', ')} (ver cabecera del archivo)`);
    }
    memory = initSync({ module: readFileSync(WASM_PATH) }).memory;
    topoBytes = readFileSync(resolve(dir, 'topo.stl'));
    designBytes = readFileSync(resolve(dir, 'design.stl'));
    sections = JSON.parse(readFileSync(resolve(dir, 'sections.json'), 'utf8')) as { name: string }[];
    topoOracle = readOracle('oracle_real');
    designOracle = readOracle('oracle_design');
    wires = topoOracle.index.sections.map((s) => s.wire);
  });

  it('insumos: huella de sha256sum, 92 secciones y oráculos coherentes', () => {
    const sha = createHash('sha256').update(topoBytes).digest('hex');
    expect(sha.startsWith('d59d9b93')).toBe(true);
    expect(sha.endsWith('a75d0')).toBe(true);
    expect(sha).toBe(TOPO_SHA256);
    expect(statSync(resolve(dir, 'topo.stl')).size).toBe(topoBytes.length);
    expect(topoOracle.index.meta.topo_sha256).toBe(TOPO_SHA256);
    expect(designOracle.index.meta.design_sha256).toBe(
      createHash('sha256').update(designBytes).digest('hex'),
    );
    // Cada .bin de oráculo debe ser el que declara su meta (los nodos y perfiles salen de ahí).
    for (const [name, oracle] of [['oracle_real', topoOracle], ['oracle_design', designOracle]] as const) {
      expect(oracle.index.meta.bin_sha256, name).toMatch(/^[0-9a-f]{64}$/);
      expect(createHash('sha256').update(readFileSync(resolve(dir, `${name}.bin`))).digest('hex'), name)
        .toBe(oracle.index.meta.bin_sha256);
    }
    expect(sections).toHaveLength(92);
    expect(topoOracle.index.sections).toHaveLength(92);
    expect(designOracle.index.sections.map((s) => s.wire)).toEqual(wires);
  });

  it('topo: huella por los dos caminos, 92 cortes etapa A y composición con etapa B', async () => {
    const topoFile = () => new File([new Uint8Array(topoBytes)], 'topo.stl');

    // Camino 1: crypto.subtle (contexto seguro).
    const w1 = startWorker(true);
    const t0 = performance.now();
    const loaded = await w1.call<LoadedTopo>({ type: 'load', file: topoFile() });
    const tLoad = performance.now() - t0;
    let items: CutItem[];
    let tCut: number;
    let memAfterCut: number;
    try {
      expect(loaded.hashBackend).toBe('subtle');
      expect(loaded.sha256).toBe(TOPO_SHA256);
      expect(loaded.sizeBytes).toBe(topoBytes.length);
      expect(loaded.nVertices).toBe(topoOracle.index.mesh?.n_vertices);
      expect(loaded.nFaces).toBe(topoOracle.index.mesh?.n_faces);
      expect(loaded.nFaces).toBe(829_677);

      const t1 = performance.now();
      items = await w1.call<CutItem[]>({ type: 'cut', handle: loaded.handle, sections: wires });
      tCut = performance.now() - t1;
      memAfterCut = memMiB();
      const cutDone = w1.progress.filter((p) => p.phase === 'cut').map((p) => p.done);
      expect(cutDone.at(-1)).toBe(92);
      expect(cutDone).toEqual([...cutDone].sort((a, b) => a - b));
    } finally {
      await w1.call({ type: 'dispose', handle: loaded.handle });
    }

    // Etapa A: 92 ok, 0 failed, 4 441 nodos; |Δ| ≤ 1e-9 frente al oráculo.
    const stage = compare(items, topoOracle, 'topo');
    expect(stage.okCount).toBe(92);
    expect(stage.failed).toBe(0);
    expect(items.filter((i) => i.status === 'failed')).toHaveLength(0);
    expect(stage.nodes).toBe(4441);
    expect(items.reduce((a, i) => a + i.distances.length, 0)).toBe(4441);
    expect(stage.maxAbs).toBeLessThanOrEqual(MAX_ABS_M);
    if (process.env.TOPO_REQUIRE_BITWISE === '1') expect(stage.exact, 'topo: cortes bit a bit').toBe(92);

    // Etapa B: composición con finish_profile_from_nodes (oráculo Python).
    const ambiguous: string[] = [];
    let valid = 0;
    let minor = 0;
    let profilePoints = 0;
    topoOracle.index.sections.forEach((want, i) => {
      const b = want.profile;
      expect(b, want.name).not.toBeNull();
      if (b?.distances == null) {
        expect(b?.warnings, want.name).toEqual(['ambiguous_profile_geometry']);
        ambiguous.push(want.name);
        return;
      }
      const d = f64(topoOracle, b.distances);
      expect(d[0], want.name).toBe(items[i].distances[0]);
      expect(d[d.length - 1], want.name).toBe(items[i].distances[items[i].distances.length - 1]);
      if (b.warnings.includes('minor_profile_reversal_normalized')) minor++;
      else expect(b.warnings, want.name).toEqual([]);
      profilePoints += d.length;
      valid++;
    });
    expect(valid).toBe(89);
    expect(ambiguous).toEqual(['S-19', 'S-53', 'S-80']);
    expect(minor).toBe(9);
    expect(profilePoints).toBe(28_948);

    // Camino 2: Sha256Stream del wasm (contexto no seguro); misma malla y mismos cortes.
    const w2 = startWorker(false);
    const t2 = performance.now();
    const loaded2 = await w2.call<LoadedTopo>({ type: 'load', file: topoFile() });
    const tLoadWasm = performance.now() - t2;
    try {
      expect(loaded2.hashBackend).toBe('wasm');
      expect(loaded2.sha256).toBe(TOPO_SHA256);
      expect({ ...loaded2, handle: 0 }).toEqual({ ...loaded, handle: 0, hashBackend: 'wasm' });
      const again = await w2.call<CutItem[]>({
        type: 'cut',
        handle: loaded2.handle,
        sections: wires,
      });
      expect(compare(again, topoOracle, 'topo/wasm-hash').exact).toBe(stage.exact);
    } finally {
      await w2.call({ type: 'dispose', handle: loaded2.handle });
    }

    // Presupuesto del plan: parseo + fusión + 92 cortes (incluye la huella por subtle).
    expect(tLoad + tCut).toBeLessThanOrEqual(BUDGET_MS);

    console.info(
      `F1.11 topo real: huella OK por subtle y Sha256Stream; etapa A ${stage.okCount} ok / ` +
        `${stage.failed} failed, ${stage.nodes} nodos, ${stage.exact}/92 cortes bit a bit, ` +
        `max|Δ| = ${stage.maxAbs}; etapa B ${valid} válidas, ${ambiguous.length} ambiguas ` +
        `(${ambiguous.join(', ')}), ${minor} reversiones menores, ${profilePoints} puntos. ` +
        `Tiempos: carga+parseo+fusión+huella ${tLoad.toFixed(0)} ms, 92 cortes ${tCut.toFixed(0)} ms ` +
        `(total ${(tLoad + tCut).toFixed(0)} ms; presupuesto ${BUDGET_MS} ms), carga con Sha256Stream ` +
        `${tLoadWasm.toFixed(0)} ms. Memoria wasm tras cortar: ${memAfterCut.toFixed(1)} MiB.`,
    );
  });

  it('topo: corte directo del wasm en un solo lote (CutBatch liberado) = oráculo', async () => {
    const w = startWorker(true);
    const loaded = await w.call<LoadedTopo>({
      type: 'load',
      file: new File([new Uint8Array(topoBytes)], 'topo.stl'),
    });
    let batch: CutBatch | undefined;
    try {
      const t0 = performance.now();
      batch = wasm.cut_sections(loaded.handle, JSON.stringify(wires));
      const ms = performance.now() - t0;
      const meta = JSON.parse(batch.meta) as {
        section_key: string;
        status: 'ok' | 'failed';
        warnings: string[];
        n: number;
        offset: number;
      }[];
      const data = batch.data;
      const items: CutItem[] = meta.map((m) => ({
        sectionKey: m.section_key,
        status: m.status,
        warnings: m.warnings,
        distances: data.slice(m.offset, m.offset + m.n),
        elevations: data.slice(m.offset + m.n, m.offset + 2 * m.n),
      }));
      const r = compare(items, topoOracle, 'topo/directo');
      expect(r.nodes).toBe(4441);
      expect(r.maxAbs).toBeLessThanOrEqual(MAX_ABS_M);
      if (process.env.TOPO_REQUIRE_BITWISE === '1') expect(r.exact, 'corte directo: bit a bit').toBe(92);
      console.info(`F1.11 corte directo (92 en un lote): ${ms.toFixed(0)} ms, ${r.exact}/92 bit a bit`);
    } finally {
      batch?.free();
      await w.call({ type: 'dispose', handle: loaded.handle });
    }
  });

  it('diseño: 92 cortes iguales al oráculo', async () => {
    const w = startWorker(true);
    const t0 = performance.now();
    const loaded = await w.call<LoadedTopo>({
      type: 'load',
      file: new File([new Uint8Array(designBytes)], 'design.stl'),
    });
    let items: CutItem[];
    let tCut: number;
    try {
      expect(loaded.sha256).toBe(designOracle.index.meta.design_sha256);
      const t1 = performance.now();
      items = await w.call<CutItem[]>({ type: 'cut', handle: loaded.handle, sections: wires });
      tCut = performance.now() - t1;
    } finally {
      await w.call({ type: 'dispose', handle: loaded.handle });
    }
    const tTotal = performance.now() - t0;
    const r = compare(items, designOracle, 'diseño');
    expect(r.maxAbs).toBeLessThanOrEqual(MAX_ABS_M);

    // Etapa B del diseño: extremos del perfil denso = extremos de los nodos del wasm.
    let designValid = 0;
    designOracle.index.sections.forEach((want, i) => {
      const b = want.profile;
      if (b?.distances == null) return;
      const d = f64(designOracle, b.distances);
      expect(d[0], want.name).toBe(items[i].distances[0]);
      expect(d[d.length - 1], want.name).toBe(items[i].distances[items[i].distances.length - 1]);
      designValid++;
    });

    if (process.env.TOPO_REQUIRE_BITWISE === '1') expect(r.exact, 'diseño: bit a bit').toBe(92);
    console.info(
      `F1.11 diseño: ${r.okCount} ok / ${r.failed} failed, ${r.nodes} nodos, ${r.exact}/92 bit a bit, ` +
        `max|Δ| = ${r.maxAbs}, ${designValid} perfiles válidos; carga+cortes ${tTotal.toFixed(0)} ms ` +
        `(cortes ${tCut.toFixed(0)} ms). Memoria wasm final: ${memMiB().toFixed(1)} MiB (${memory.buffer.byteLength} B).`,
    );
  });
});
