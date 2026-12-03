/**
 * W0.2 — contratos TypeScript del motor local (C1, C2, C3, C6, C7, C11, C13).
 * Se prueban las constantes congeladas, los helpers de id local, que
 * `FakeEngine` cumple `TopoEngine` (carga, corte, cancelación) y que
 * `getEngine()` / `setEngine()` intercambian el respaldo.
 */

import { afterEach, describe, expect, it } from 'vitest';
import type { MeshInfo } from '../../api/types';
import {
  LOCAL_MESH_PREFIX,
  TOPO_ERROR_CODES,
  TOPO_STORE_MAX_ENTRIES,
  TopoStoreError,
  isLocalMeshId,
  isTopoErrorCode,
  localMeshId,
  type LocalTopoState,
  type PlanGridSpecWire,
  type TopoBounds,
  type TopoCatalog,
  type TopoLocalRegister,
  type TopoLocalStatusResponse,
  type TopoStore,
  type TopoStoreEntry,
} from '../../localTopo/contract';
import {
  CUTTER_VERSION,
  ENDPOINT_TOLERANCE_M,
  ENGINE_FP_MODE,
  ENGINE_INFO,
  EngineError,
  MAX_NODES_PER_ITEM,
  MAX_PROFILE_BODY_MB,
  MAX_PROFILE_ITEMS,
  MERGE_SCALE,
  NODE_DISTANCE_DECIMALS,
  PLAN_GRID_MAX_NODES,
  PROFILE_RESOLUTION_M,
  TPF1_HEADER_KEY_ORDER,
  TPF1_ITEM_KEY_ORDER,
  TPF1_MAGIC,
  TPG1_MAGIC,
  type CutItem,
  type EngineEvent,
  type EngineRequest,
  type Progress,
  type SectionWire,
  type TopoEngine,
  type Tpf1Header,
  type Tpf1Item,
  type Tpg1Header,
} from '../contract';
import { FakeEngine } from '../fake';
import { getEngine, setEngine } from '../index';

const SHA = 'a'.repeat(64);

function makeFile(name = 'topo.stl', bytes = 84 + 50 * 12, fill = 0): File {
  return new File([new Uint8Array(bytes).fill(fill)], name);
}

function makeSections(n: number): SectionWire[] {
  return Array.from({ length: n }, (_, i) => ({
    section_key: i.toString(16).padStart(32, '0'),
    name: `S-${i + 1}`,
    origin: [1000 + i * 10, 2000] as [number, number],
    dx: 1,
    dy: 0,
    lower: -20,
    upper: 20,
  }));
}

afterEach(() => {
  setEngine(null);
});

describe('constantes C1', () => {
  it('replica los literales congelados', () => {
    expect(CUTTER_VERSION).toBe('section-nodes.v1/mesh_plane-trimesh4.12.2/weld1e-3/round3');
    expect(TPF1_MAGIC).toBe('TPF1');
    expect(TPG1_MAGIC).toBe('TPG1');
    expect(ENDPOINT_TOLERANCE_M).toBe(1.0e-3);
    expect(NODE_DISTANCE_DECIMALS).toBe(3);
    expect(MERGE_SCALE).toBe(1.0e8);
    expect(PROFILE_RESOLUTION_M).toBe(0.1);
    expect(PLAN_GRID_MAX_NODES).toBe(250_000);
    expect(MAX_PROFILE_ITEMS).toBe(2000);
    expect(MAX_NODES_PER_ITEM).toBe(200_000);
    expect(MAX_PROFILE_BODY_MB).toBe(32);
    expect(ENGINE_FP_MODE).toBe(26);
  });

  it('ENGINE_INFO es wasm, modo 26 y usa CUTTER_VERSION', () => {
    expect(ENGINE_INFO.kind).toBe('wasm');
    expect(ENGINE_INFO.fpMode).toBe(26);
    expect(ENGINE_INFO.cutterVersion).toBe(CUTTER_VERSION);
    expect(ENGINE_INFO.version).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe('ids locales (C11)', () => {
  it('reconoce y construye ids locales', () => {
    expect(LOCAL_MESH_PREFIX).toBe('local:');
    expect(isLocalMeshId('local:abc')).toBe(true);
    expect(isLocalMeshId('uuid')).toBe(false);
    expect(isLocalMeshId(null)).toBe(false);
    expect(isLocalMeshId(undefined)).toBe(false);
    expect(isLocalMeshId('')).toBe(false);
    expect(localMeshId(SHA)).toBe(`local:${SHA}`);
    expect(isLocalMeshId(localMeshId(SHA))).toBe(true);
  });

  it('expone los códigos C13 completos', () => {
    expect([...TOPO_ERROR_CODES].sort()).toEqual(
      [
        'topo_profiles_missing',
        'topo_fingerprint_mismatch',
        'cutter_version_mismatch',
        'topo_server_mesh_exists',
        'topo_local_not_registered',
        'profile_batch_invalid',
        'profile_body_too_large',
        'plan_grid_spec_mismatch',
        'process_running',
        'register_body_too_large',
      ].sort(),
    );
  });
});

describe('tipos (N3-02: TopoBounds es alias de tipo)', () => {
  it('TopoBounds es asignable a MeshInfo.bounds y expected lo usa completo', () => {
    const bounds: TopoBounds = { xmin: 0, xmax: 1, ymin: 0, ymax: 1, zmin: 0, zmax: 1 };
    const info: Pick<MeshInfo, 'bounds'> = { bounds }; // falla en tsc si fuera `interface`
    expect(info.bounds.xmax).toBe(1);

    const reg: TopoLocalRegister = {
      sha256: SHA,
      filename: 'topo.stl',
      size_bytes: 1,
      n_vertices: 3,
      n_faces: 1,
      bounds,
      engine: { kind: 'wasm', version: ENGINE_INFO.version, fp_mode: 26 },
    };
    const state: LocalTopoState = {
      status: 'idle',
      sha256: null,
      filename: null,
      handle: null,
      info: null,
      expected: {
        sha256: reg.sha256,
        filename: reg.filename,
        nVertices: reg.n_vertices,
        nFaces: reg.n_faces,
        sizeBytes: reg.size_bytes,
        bounds: reg.bounds,
      },
      progress: null,
      error: null,
      sync: { state: 'idle', done: 0, total: 0 },
      heatmapSync: 'idle',
      uploadToServer: false,
    };
    expect(state.expected?.nVertices).toBe(3);
    expect(state.heatmapSync).toBe('idle');
  });

  it('las cabeceras TPF1/TPG1 y los mensajes del Worker son construibles', () => {
    const h: Tpf1Header = {
      contract: 'section-nodes.v1',
      kind: 'station',
      sector: 'A',
      longitudinal_step: 2.0,
      topo_sha256: SHA,
      cutter_version: CUTTER_VERSION,
      engine: { kind: 'wasm', version: '0.1.0', fp_mode: 26 },
      items: [{ section_key: 'b'.repeat(32), status: 'ok', warnings: [], n: 96, offset: 0 }],
    };
    const g: Tpg1Header = {
      contract: 'plan-grid.v1',
      topo_sha256: SHA,
      grid_key: 'c'.repeat(32),
      x0: 0,
      y0: 0,
      cell_m: 0.77,
      nx: 2,
      ny: 2,
    };
    const req: EngineRequest = { id: 1, type: 'cancel', target: 7 };
    const ev: EngineEvent = { id: 1, type: 'error', code: 'aborted', message: 'x' };
    expect(h.items[0].n).toBe(96);
    expect(g.contract).toBe('plan-grid.v1');
    expect(req.type).toBe('cancel');
    expect(ev.type).toBe('error');
  });
});

describe('FakeEngine cumple TopoEngine', () => {
  it('info() devuelve ENGINE_INFO sin cargar nada', async () => {
    const e: TopoEngine = new FakeEngine();
    expect(await e.info()).toEqual(ENGINE_INFO);
  });

  it('loadStl devuelve un LoadedTopo coherente y reporta progreso', async () => {
    const e: TopoEngine = new FakeEngine();
    const phases: Progress['phase'][] = [];
    const topo = await e.loadStl(makeFile(), { onProgress: (p) => phases.push(p.phase) });
    expect(topo.handle).toBeGreaterThan(0);
    expect(topo.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(topo.sizeBytes).toBe(84 + 50 * 12);
    expect(topo.nFaces).toBeGreaterThan(0);
    expect(topo.nVertices).toBeGreaterThan(0);
    expect(topo.bounds.xmax).toBeGreaterThan(topo.bounds.xmin);
    expect(topo.bounds.ymax).toBeGreaterThan(topo.bounds.ymin);
    expect(phases).toContain('parse');
  });

  it('la huella depende de los bytes (no del nombre) y es estable (W0-08)', async () => {
    const e = new FakeEngine();
    const a = await e.loadStl(makeFile('a.stl', 184, 1));
    const b = await e.loadStl(makeFile('a.stl', 184, 2)); // mismo nombre y tamaño
    const a2 = await e.loadStl(makeFile('a.stl', 184, 1));
    const renamed = await e.loadStl(makeFile('otro.stl', 184, 1)); // mismo contenido
    expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(a.sha256).not.toBe(b.sha256);
    expect(a.sha256).toBe(a2.sha256);
    expect(a.sha256).toBe(renamed.sha256);
    expect(a.handle).not.toBe(a2.handle);
  });

  it('un solo byte distinto en medio del archivo cambia la huella', async () => {
    const e = new FakeEngine();
    const bytes = new Uint8Array(84 + 50 * 12);
    const base = await e.loadStl(new File([bytes], 'topo.stl'));
    const tweaked = bytes.slice();
    tweaked[300] = 7;
    const other = await e.loadStl(new File([tweaked], 'topo.stl'));
    expect(other.sha256).not.toBe(base.sha256);
  });

  it('rechaza formatos no soportados y archivos truncados con EngineError', async () => {
    const e = new FakeEngine();
    await expect(e.loadStl(makeFile('topo.dxf'))).rejects.toMatchObject({
      name: 'EngineError',
      code: 'unsupported_format',
    });
    await expect(e.loadStl(makeFile('topo.stl', 10))).rejects.toMatchObject({
      code: 'invalid_stl',
    });
    await expect(e.loadStl(makeFile('topo.stl', 10))).rejects.toBeInstanceOf(EngineError);
  });

  it('cutSections devuelve un CutItem por sección con nodos ordenados', async () => {
    const e = new FakeEngine();
    const topo = await e.loadStl(makeFile());
    const sections = makeSections(3);
    const items: CutItem[] = await e.cutSections(topo.handle, sections);
    expect(items.map((i) => i.sectionKey)).toEqual(sections.map((s) => s.section_key));
    for (const it of items) {
      expect(it.status).toBe('ok');
      expect(it.warnings).toEqual([]);
      expect(it.distances).toBeInstanceOf(Float64Array);
      expect(it.elevations.length).toBe(it.distances.length);
      expect(it.distances.length).toBeGreaterThanOrEqual(2);
      for (let k = 1; k < it.distances.length; k++) {
        expect(it.distances[k]).toBeGreaterThan(it.distances[k - 1]);
      }
    }
  });

  it('cutSections reporta progreso en sub-lotes de 8', async () => {
    const e = new FakeEngine();
    const topo = await e.loadStl(makeFile());
    const seen: Progress[] = [];
    await e.cutSections(topo.handle, makeSections(20), { onProgress: (p) => seen.push(p) });
    expect(seen.every((p) => p.phase === 'cut' && p.total === 20)).toBe(true);
    expect(seen.map((p) => p.done)).toEqual([8, 16, 20]);
  });

  it('cancela con AbortSignal: ya abortada y a mitad del corte', async () => {
    const e = new FakeEngine();
    const topo = await e.loadStl(makeFile());

    const pre = new AbortController();
    pre.abort();
    await expect(
      e.cutSections(topo.handle, makeSections(3), { signal: pre.signal }),
    ).rejects.toMatchObject({ code: 'aborted' });
    await expect(e.loadStl(makeFile(), { signal: pre.signal })).rejects.toMatchObject({
      code: 'aborted',
    });

    const mid = new AbortController();
    const seen: number[] = [];
    await expect(
      e.cutSections(topo.handle, makeSections(40), {
        signal: mid.signal,
        onProgress: (p) => {
          seen.push(p.done);
          if (p.done >= 16) mid.abort();
        },
      }),
    ).rejects.toMatchObject({ code: 'aborted' });
    // se atiende al terminar el sub-lote en curso: no llega a 40
    expect(Math.max(...seen)).toBeLessThan(40);
  });

  it('un handle liberado o desconocido da engine_unavailable', async () => {
    const e = new FakeEngine();
    const topo = await e.loadStl(makeFile());
    await e.dispose(topo.handle);
    await expect(e.cutSections(topo.handle, makeSections(1))).rejects.toMatchObject({
      code: 'engine_unavailable',
    });
    await expect(e.dispose(topo.handle)).resolves.toBeUndefined();
  });

  it('decimate, contours y planGrid devuelven formas válidas', async () => {
    const e = new FakeEngine();
    const topo = await e.loadStl(makeFile());
    const mesh = await e.decimate(topo.handle, { maxFaces: 1000 });
    expect(mesh.faces.length % 3).toBe(0);
    expect(mesh.x.length).toBe(mesh.y.length);
    expect(mesh.x.length).toBe(mesh.z.length);
    const cs = await e.contours(topo.handle, { interval: 1 });
    expect(cs.interval).toBe(1);
    expect(cs.elevation_max).toBeGreaterThanOrEqual(cs.elevation_min);
    const grid = await e.planGrid(topo.handle, { x0: 0, y0: 0, cell_m: 1, nx: 4, ny: 3 });
    expect(grid).toBeInstanceOf(Float32Array);
    expect(grid.length).toBe(12);
  });
});

describe('getEngine / setEngine', () => {
  it('el respaldo inicial es el motor del cliente (no FakeEngine) y es estable', async () => {
    const e = getEngine();
    expect(e).not.toBeInstanceOf(FakeEngine);
    // info() no crea Worker: comprobación observable sin efectos laterales
    expect(await e.info()).toEqual(ENGINE_INFO);
    expect(getEngine()).toBe(e);
  });

  it('setEngine(fake) hace que getEngine() devuelva ese fake; setEngine(null) restablece el respaldo', async () => {
    const custom: TopoEngine = new FakeEngine();
    setEngine(custom);
    expect(getEngine()).toBe(custom);
    setEngine(null);
    expect(getEngine()).not.toBe(custom);
    expect(getEngine()).not.toBeInstanceOf(FakeEngine);
    expect(await getEngine().info()).toEqual(ENGINE_INFO);
  });
});

describe('isTopoErrorCode (C13, W0-08)', () => {
  it('acepta cada código declarado', () => {
    for (const code of TOPO_ERROR_CODES) expect(isTopoErrorCode(code)).toBe(true);
  });

  it('rechaza cualquier otro valor', () => {
    for (const bad of ['', 'internal', 'TOPO_PROFILES_MISSING', 'topo_profiles_missing ', 'toString', '__proto__']) {
      expect(isTopoErrorCode(bad)).toBe(false);
    }
    for (const bad of [null, undefined, 0, 1, {}, [], ['topo_profiles_missing'], true]) {
      expect(isTopoErrorCode(bad)).toBe(false);
    }
  });
});

describe('TopoStoreError (C10, W0-08)', () => {
  it('conserva código, nombre y mensaje', () => {
    const err = new TopoStoreError('storage_quota', 'sin espacio');
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(TopoStoreError);
    expect(err.name).toBe('TopoStoreError');
    expect(err.code).toBe('storage_quota');
    expect(err.message).toBe('sin espacio');
  });

  it('usa el código como mensaje por defecto', () => {
    const err = new TopoStoreError('storage_unavailable');
    expect(err.message).toBe('storage_unavailable');
    expect(new TopoStoreError('internal').code).toBe('internal');
  });
});

describe('cabecera TPF1: orden canónico de claves (W0-04)', () => {
  it('section: contract, kind, topo_sha256, cutter_version, engine, items', () => {
    expect([...TPF1_HEADER_KEY_ORDER.section]).toEqual([
      'contract',
      'kind',
      'topo_sha256',
      'cutter_version',
      'engine',
      'items',
    ]);
  });

  it('station: sector y longitudinal_step van justo después de kind', () => {
    expect([...TPF1_HEADER_KEY_ORDER.station]).toEqual([
      'contract',
      'kind',
      'sector',
      'longitudinal_step',
      'topo_sha256',
      'cutter_version',
      'engine',
      'items',
    ]);
  });

  it('el orden de los ítems es fijo', () => {
    expect([...TPF1_ITEM_KEY_ORDER]).toEqual(['section_key', 'status', 'warnings', 'n', 'offset']);
  });

  it('JSON.stringify de una cabecera construida en ese orden lo respeta', () => {
    const h: Tpf1Header = {
      contract: 'section-nodes.v1',
      kind: 'station',
      sector: 'A',
      longitudinal_step: 2,
      topo_sha256: SHA,
      cutter_version: CUTTER_VERSION,
      engine: { kind: 'wasm', version: '0.1.0', fp_mode: 26 },
      items: [],
    };
    expect(Object.keys(JSON.parse(JSON.stringify(h)))).toEqual([...TPF1_HEADER_KEY_ORDER.station]);
  });

  it('un ítem failed lleva n = 0 y offset = 0', () => {
    const failed: Tpf1Item = {
      section_key: 'd'.repeat(32),
      status: 'failed',
      warnings: ['no_section_intersection'],
      n: 0,
      offset: 0,
    };
    expect(Object.keys(failed)).toEqual([...TPF1_ITEM_KEY_ORDER]);
    expect(failed.n).toBe(0);
    expect(failed.offset).toBe(0);
  });
});

describe('PlanGridSpecWire.grid_key (W0-01)', () => {
  it('lo emite el servidor y viaja en status.plan_grid.spec', () => {
    const spec: PlanGridSpecWire = {
      x0: 0,
      y0: 0,
      cell_m: 0.77,
      nx: 2,
      ny: 2,
      bounds: [0, 0, 1.54, 1.54],
      max_nodes: PLAN_GRID_MAX_NODES,
      grid_key: 'c'.repeat(32),
    };
    const status: TopoLocalStatusResponse = {
      sha256: SHA,
      filename: 'topo.stl',
      sections_total: 1,
      sections_ready: 0,
      missing: [],
      cutter_version: CUTTER_VERSION,
      plan_grid: { ready: false, spec },
    };
    const header: Tpg1Header = {
      contract: 'plan-grid.v1',
      topo_sha256: status.sha256,
      grid_key: status.plan_grid.spec!.grid_key, // reenvío literal, sin calcularlo
      x0: spec.x0,
      y0: spec.y0,
      cell_m: spec.cell_m,
      nx: spec.nx,
      ny: spec.ny,
    };
    expect(header.grid_key).toBe(spec.grid_key);
  });
});

describe('TopoStore (binario por huella) y TopoCatalog (metadatos) están separados (W0-02)', () => {
  function memoryStore(): TopoStore {
    const blobs = new Map<string, File>();
    return {
      backend: 'memory',
      isSupported: () => true,
      async put(sha256, file) {
        blobs.set(sha256, file);
      },
      async readFile(sha256, filename) {
        const f = blobs.get(sha256);
        return f ? new File([f], filename ?? f.name) : null;
      },
      async remove(sha256) {
        blobs.delete(sha256);
      },
      async has(sha256) {
        return blobs.has(sha256);
      },
      async keys() {
        return [...blobs.keys()];
      },
    };
  }

  it('el almacén solo guarda y lee bytes por huella', async () => {
    const store = memoryStore();
    expect(store.backend).toBe('memory');
    expect(store.isSupported()).toBe(true);
    await store.put(SHA, makeFile('topo.stl', 10, 3));
    expect(await store.has(SHA)).toBe(true);
    expect(await store.keys()).toEqual([SHA]);
    const back = await store.readFile(SHA, 'copia.stl');
    expect(back?.name).toBe('copia.stl');
    expect(back?.size).toBe(10);
    await store.remove(SHA);
    expect(await store.readFile(SHA)).toBeNull();
    // @ts-expect-error el almacén no gestiona metadatos ni cuota (eso es del catálogo)
    void store.list;
  });

  it('el catálogo expone metadatos, cuota y LRU y es asignable', () => {
    const entry: TopoStoreEntry = {
      sha256: SHA,
      filename: 'topo.stl',
      size_bytes: 1,
      n_vertices: 3,
      n_faces: 1,
      bounds: { xmin: 0, xmax: 1, ymin: 0, ymax: 1, zmin: 0, zmax: 1 },
      saved_at: '2026-01-01T00:00:00Z',
      last_used_at: '2026-01-01T00:00:00Z',
      backend: 'memory',
    };
    const catalog: TopoCatalog = {
      backend: 'memory',
      list: async () => [entry],
      get: async () => entry,
      save: async () => entry,
      restore: async () => null,
      markUsed: async () => undefined,
      evict: async () => [],
      remove: async () => undefined,
      requestPersistence: async () => false,
    };
    expect(Object.keys(catalog).sort()).toEqual(
      ['backend', 'evict', 'get', 'list', 'markUsed', 'remove', 'requestPersistence', 'restore', 'save'].sort(),
    );
    expect(TOPO_STORE_MAX_ENTRIES).toBe(3);
  });
});
