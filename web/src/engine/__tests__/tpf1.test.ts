/**
 * F1.10 — codificador de transporte TPF1 (C3) y TPG1 (C8).
 *
 * Los golden (`tests/fixtures/topo_local/`) los genera `scripts/gen_tpf1_golden.py`
 * (W0.3): el codificador debe reproducirlos byte a byte. La grilla TPG1 no tiene
 * golden; sus bytes se comparan con la salida de `encode_tpg1` de Python.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  CUTTER_VERSION,
  ENGINE_INFO,
  MAX_NODES_PER_ITEM,
  MAX_PROFILE_ITEMS,
  PLAN_GRID_MAX_NODES,
  TPF1_ENGINE_KEY_ORDER,
  TPF1_HEADER_KEY_ORDER,
  TPF1_ITEM_KEY_ORDER,
  type CutItem,
  type Tpf1EngineInfo,
  type Tpf1Header,
} from '../contract';
import { decodeTpf1, encodeTpf1, encodeTpg1, type Tpf1BatchMeta, type Tpg1Meta } from '../tpf1';

const FIXTURES = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../tests/fixtures/topo_local',
);

const SHA = 'a'.repeat(64);
const SHA_GOLDEN = '36ba20f4026c47844cfb324c6f44605819bbc5fdb128a52fef298d9f45d69629';
const ENGINE_HEADER: Tpf1EngineInfo = {
  kind: 'wasm',
  version: ENGINE_INFO.version,
  fp_mode: ENGINE_INFO.fpMode,
};

// ---------------------------------------------------------------------------
// Golden
// ---------------------------------------------------------------------------

interface GoldenItem {
  section_key: string;
  status: 'ok' | 'failed';
  warnings: string[];
  n: number;
  offset: number;
  distances: number[];
  elevations: number[];
}

interface GoldenBatch {
  kind: 'section' | 'station';
  sector?: string;
  longitudinal_step?: number;
  topo_sha256: string;
  cutter_version: string;
  engine: Tpf1EngineInfo;
  items: GoldenItem[];
  bin_sha256: string;
}

interface GoldenFile {
  contract: string;
  section: GoldenBatch;
  station: GoldenBatch;
}

const golden = JSON.parse(
  readFileSync(resolve(FIXTURES, 'tpf1_golden.json'), 'utf-8'),
) as GoldenFile;
const goldenSection = new Uint8Array(readFileSync(resolve(FIXTURES, 'tpf1_golden.bin')));
const goldenStation = new Uint8Array(readFileSync(resolve(FIXTURES, 'tpf1_station_golden.bin')));

function itemsOf(batch: GoldenBatch): CutItem[] {
  return batch.items.map((it) => ({
    sectionKey: it.section_key,
    status: it.status,
    warnings: [...it.warnings],
    distances: Float64Array.from(it.distances),
    elevations: Float64Array.from(it.elevations),
  }));
}

function metaOf(batch: GoldenBatch): Tpf1BatchMeta {
  const common = {
    topo_sha256: batch.topo_sha256,
    cutter_version: batch.cutter_version,
    engine: { kind: 'wasm', version: batch.engine.version, fp_mode: batch.engine.fp_mode },
  } as const;
  if (batch.kind === 'station') {
    if (batch.sector === undefined || batch.longitudinal_step === undefined) {
      throw new Error('golden station sin sector o longitudinal_step');
    }
    return { kind: 'station', sector: batch.sector, longitudinal_step: batch.longitudinal_step, ...common };
  }
  return { kind: 'section', ...common };
}

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

async function bytesOf(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer());
}

function headerTextOf(bytes: Uint8Array): string {
  const h = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true);
  return new TextDecoder().decode(bytes.subarray(8, 8 + h));
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function f64le(values: number[]): Uint8Array {
  const out = new Uint8Array(values.length * 8);
  const view = new DataView(out.buffer);
  values.forEach((v, i) => view.setFloat64(i * 8, v, true));
  return out;
}

/** Ensambla un cuerpo con cabecera ya tal cual (sin relleno si `header` no lo trae). */
function frameRaw(magic: string, header: string, block: Uint8Array): Uint8Array {
  const json = new TextEncoder().encode(header);
  const out = new Uint8Array(8 + json.length + block.length);
  out.set(new TextEncoder().encode(magic), 0);
  new DataView(out.buffer).setUint32(4, json.length, true);
  out.set(json, 8);
  out.set(block, 8 + json.length);
  return out;
}

function padJson(text: string): string {
  return text + ' '.repeat((8 - (text.length % 8)) % 8);
}

function sectionHeader(items: unknown[]): string {
  return JSON.stringify({
    contract: 'section-nodes.v1',
    kind: 'section',
    topo_sha256: SHA,
    cutter_version: CUTTER_VERSION,
    engine: ENGINE_HEADER,
    items,
  });
}

function okItem(n: number, offset: number, key = 'b'.repeat(32)) {
  return { section_key: key, status: 'ok', warnings: [], n, offset };
}

function okCut(key: string, distances: number[], elevations: number[]): CutItem {
  return {
    sectionKey: key,
    status: 'ok',
    warnings: [],
    distances: Float64Array.from(distances),
    elevations: Float64Array.from(elevations),
  };
}

const KEY = (i: number) => i.toString(16).padStart(32, '0');

function sectionMeta(overrides: Partial<Tpf1BatchMeta> = {}): Tpf1BatchMeta {
  return {
    kind: 'section',
    topo_sha256: SHA,
    cutter_version: CUTTER_VERSION,
    engine: { kind: 'wasm', version: '0.1.0', fp_mode: 26 },
    ...overrides,
  } as Tpf1BatchMeta;
}

// ---------------------------------------------------------------------------
// Pruebas
// ---------------------------------------------------------------------------

describe('golden de transporte (W0.3)', () => {
  it('los .bin coinciden con el bin_sha256 registrado en el JSON', () => {
    expect(sha256(goldenSection)).toBe(golden.section.bin_sha256);
    expect(sha256(goldenStation)).toBe(golden.station.bin_sha256);
  });

  it('JSON y .bin comparten huella, versión del cortador y motor de ENGINE_INFO', () => {
    for (const batch of [golden.section, golden.station]) {
      expect(batch.topo_sha256).toBe(SHA_GOLDEN);
      expect(batch.cutter_version).toBe(CUTTER_VERSION);
      expect(batch.engine).toEqual(ENGINE_HEADER);
    }
  });
});

describe('encodeTpf1 reproduce los golden byte a byte', () => {
  it('lote section = tpf1_golden.bin', async () => {
    const bytes = await bytesOf(encodeTpf1(metaOf(golden.section), itemsOf(golden.section)));
    expect(bytes.byteLength).toBe(goldenSection.byteLength);
    expect(bytes).toEqual(goldenSection);
  });

  it('lote station = tpf1_station_golden.bin (sector y longitudinal_step)', async () => {
    const bytes = await bytesOf(encodeTpf1(metaOf(golden.station), itemsOf(golden.station)));
    expect(bytes.byteLength).toBe(goldenStation.byteLength);
    expect(bytes).toEqual(goldenStation);
  });

  it('la cabecera escrita usa TPF1_HEADER_KEY_ORDER y los ítems TPF1_ITEM_KEY_ORDER', async () => {
    const section = await bytesOf(encodeTpf1(metaOf(golden.section), itemsOf(golden.section)));
    const station = await bytesOf(encodeTpf1(metaOf(golden.station), itemsOf(golden.station)));

    const sectionHeaderObj = JSON.parse(headerTextOf(section)) as Record<string, unknown>;
    expect(Object.keys(sectionHeaderObj)).toEqual([...TPF1_HEADER_KEY_ORDER.section]);
    for (const item of sectionHeaderObj.items as Record<string, unknown>[]) {
      expect(Object.keys(item)).toEqual([...TPF1_ITEM_KEY_ORDER]);
    }

    const stationHeaderObj = JSON.parse(headerTextOf(station)) as Record<string, unknown>;
    expect(Object.keys(stationHeaderObj)).toEqual([...TPF1_HEADER_KEY_ORDER.station]);
  });

  it('(W0C-01) escribe las claves de engine en el orden de TPF1_ENGINE_KEY_ORDER', async () => {
    // Objeto con el orden de inserción invertido a propósito: la cabecera no debe depender de él.
    const meta = sectionMeta({
      engine: { fp_mode: 26, version: '0.1.0', kind: 'wasm' },
    });
    const bytes = await bytesOf(encodeTpf1(meta, []));
    const text = headerTextOf(bytes);

    const header = JSON.parse(text) as Tpf1Header;
    expect(Object.keys(header.engine)).toEqual([...TPF1_ENGINE_KEY_ORDER]);
    expect(text).toContain('"engine":{"kind":"wasm","version":"0.1.0","fp_mode":26}');
  });
});

describe('decodeTpf1', () => {
  it('recupera nodos, avisos, claves y offsets de los golden', () => {
    const section = decodeTpf1(goldenSection);
    expect(section.header.kind).toBe('section');
    expect(section.items).toEqual(itemsOf(golden.section));
    expect(section.header.items.map((it) => it.offset)).toEqual([0, 12, 0]);

    const station = decodeTpf1(goldenStation);
    expect(station.header.kind).toBe('station');
    expect(station.header.sector).toBe('Sector Ñ-1');
    expect(station.header.longitudinal_step).toBe(2);
    expect(station.items).toEqual(itemsOf(golden.station));
  });

  it('round-trip de un lote con avisos y un ítem failed', async () => {
    const items: CutItem[] = [
      okCut(KEY(1), [-30, 0, 12.5], [3100, 3101.5, 3099.25]),
      { sectionKey: KEY(2), status: 'failed', warnings: ['ambiguous_profile_geometry'], distances: new Float64Array(0), elevations: new Float64Array(0) },
      okCut(KEY(3), [0, 1], [-0, 1e-9]),
    ];
    const bytes = await bytesOf(encodeTpf1(sectionMeta(), items));
    expect(decodeTpf1(bytes).items).toEqual(items);
  });

  it('lote vacío: cabecera con items [] y sin bloque', async () => {
    const bytes = await bytesOf(encodeTpf1(sectionMeta(), []));
    const decoded = decodeTpf1(bytes);
    expect(decoded.items).toEqual([]);
    expect(decoded.header.items).toEqual([]);
    expect(bytes.byteLength % 8).toBe(0);
  });

  it('rechaza magia incorrecta', () => {
    const bad = goldenSection.slice();
    bad[0] = 0x58; // 'X'
    expect(() => decodeTpf1(bad)).toThrow(/bad magic/);
  });

  it('rechaza cabecera sin relleno de 8 B', () => {
    const header = sectionHeader([]);
    expect(header.length % 8).not.toBe(0); // precondición del caso
    expect(() => decodeTpf1(frameRaw('TPF1', header, new Uint8Array(0)))).toThrow(/not padded/);
  });

  it('rechaza un ítem ok cuyo offset + 2n sale del bloque', () => {
    const body = frameRaw('TPF1', padJson(sectionHeader([okItem(3, 0)])), f64le([1, 2, 3, 4]));
    expect(() => decodeTpf1(body)).toThrow(/outside the f64 block/);
  });

  it('rechaza un ítem ok con n = 1', () => {
    const body = frameRaw('TPF1', padJson(sectionHeader([okItem(1, 0)])), f64le([1, 2]));
    expect(() => decodeTpf1(body)).toThrow(/n >= 2/);
  });

  it('rechaza nodos no finitos en la carga', () => {
    const body = frameRaw('TPF1', padJson(sectionHeader([okItem(2, 0)])), f64le([0, NaN, 1, 2]));
    expect(() => decodeTpf1(body)).toThrow(/finite/);
  });

  it('rechaza un bloque cuyo tamaño no es múltiplo de 8', () => {
    const body = frameRaw('TPF1', padJson(sectionHeader([])), new Uint8Array(3));
    expect(() => decodeTpf1(body)).toThrow(/multiple of 8/);
  });

  it('rechaza un ítem failed con offset distinto de 0', () => {
    const failed = { section_key: KEY(7), status: 'failed', warnings: [], n: 0, offset: 4 };
    const body = frameRaw('TPF1', padJson(sectionHeader([failed])), new Uint8Array(0));
    expect(() => decodeTpf1(body)).toThrow(/n = 0 and offset = 0/);
  });
});

describe('encodeTpf1 valida el contrato C3', () => {
  const ok = (key = KEY(1)) => okCut(key, [0, 1], [2, 3]);

  it('rechaza station sin sector', () => {
    const meta = { ...sectionMeta(), kind: 'station', longitudinal_step: 2 } as unknown as Tpf1BatchMeta;
    expect(() => encodeTpf1(meta, [ok()])).toThrow(/sector/);
  });

  it('rechaza station con longitudinal_step no positivo', () => {
    const meta = { ...sectionMeta(), kind: 'station', sector: 'S', longitudinal_step: 0 } as unknown as Tpf1BatchMeta;
    expect(() => encodeTpf1(meta, [ok()])).toThrow(/longitudinal_step/);
  });

  it('rechaza section con sector o longitudinal_step', () => {
    const meta = { ...sectionMeta(), sector: 'S' } as unknown as Tpf1BatchMeta;
    expect(() => encodeTpf1(meta, [ok()])).toThrow(/sector/);
  });

  it('rechaza topo_sha256 que no son 64 hex', () => {
    expect(() => encodeTpf1(sectionMeta({ topo_sha256: 'ABC' }), [ok()])).toThrow(/topo_sha256/);
  });

  it('rechaza un motor que no es wasm', () => {
    const meta = sectionMeta({ engine: { kind: 'js', version: '0.1.0', fp_mode: 26 } as unknown as Tpf1EngineInfo });
    expect(() => encodeTpf1(meta, [ok()])).toThrow(/engine/);
  });

  it('rechaza un ítem failed con nodos', () => {
    const item = { sectionKey: KEY(1), status: 'failed', warnings: [], distances: new Float64Array([0, 1]), elevations: new Float64Array([0, 1]) } as CutItem;
    expect(() => encodeTpf1(sectionMeta(), [item])).toThrow(/n = 0/);
  });

  it('rechaza un ítem failed con un aviso que no es de la etapa A', () => {
    const item = { sectionKey: KEY(1), status: 'failed', warnings: ['minor_profile_reversal_normalized'], distances: new Float64Array(0), elevations: new Float64Array(0) } as CutItem;
    expect(() => encodeTpf1(sectionMeta(), [item])).toThrow(/stage A/);
  });

  it('rechaza un ítem ok con n < 2', () => {
    expect(() => encodeTpf1(sectionMeta(), [okCut(KEY(1), [0], [1])])).toThrow(/n >= 2/);
  });

  it('rechaza un ítem ok con nodos no finitos', () => {
    expect(() => encodeTpf1(sectionMeta(), [okCut(KEY(1), [0, NaN], [1, 2])])).toThrow(/finite/);
    expect(() => encodeTpf1(sectionMeta(), [okCut(KEY(1), [0, 1], [1, Infinity])])).toThrow(/finite/);
  });

  it('rechaza un ítem ok con más de MAX_NODES_PER_ITEM nodos', () => {
    const big = new Float64Array(MAX_NODES_PER_ITEM + 1);
    expect(() => encodeTpf1(sectionMeta(), [okCut(KEY(1), Array.from(big), Array.from(big))])).toThrow(/too many nodes/);
  });

  it('rechaza section_key mal formada y duplicada', () => {
    expect(() => encodeTpf1(sectionMeta(), [ok('ABC')])).toThrow(/section_key/);
    expect(() => encodeTpf1(sectionMeta(), [ok(KEY(1)), ok(KEY(1))])).toThrow(/duplicate/);
  });

  it('rechaza más de MAX_PROFILE_ITEMS ítems', () => {
    const items = Array.from({ length: MAX_PROFILE_ITEMS + 1 }, (_, i) => ({
      sectionKey: KEY(i),
      status: 'failed' as const,
      warnings: [],
      distances: new Float64Array(0),
      elevations: new Float64Array(0),
    }));
    expect(() => encodeTpf1(sectionMeta(), items)).toThrow(/too many items/);
  });
});

// Valores de la grilla de prueba. La salida esperada es la de Python:
// `api.topo_local_contract.encode_tpg1` con los mismos datos (ver F1.10 en PLAN.md).
const GRID_META: Tpg1Meta = {
  topo_sha256: SHA_GOLDEN,
  grid_key: '0123456789abcdef0123456789abcdef',
  x0: 1000,
  y0: 2000.5,
  cell_m: 0.5,
  nx: 3,
  ny: 2,
};
const GRID_Z = Float32Array.of(1.5, NaN, 3.25, 4, 5.125, NaN); // fila = y creciente
const GRID_HEADER_PY =
  '{"contract":"plan-grid.v1","topo_sha256":"36ba20f4026c47844cfb324c6f44605819bbc5fdb128a52fef298d9f45d69629","grid_key":"0123456789abcdef0123456789abcdef","x0":1000,"y0":2000.5,"cell_m":0.5,"nx":3,"ny":2}     ';
const GRID_PAYLOAD_HEX = '0000c03f0000c07f00005040000080400000a4400000c07f';

describe('encodeTpg1 (C8)', () => {
  it('cabecera y payload iguales a encode_tpg1 de Python', async () => {
    const bytes = await bytesOf(encodeTpg1(GRID_META, GRID_Z));
    expect(new TextDecoder().decode(bytes.subarray(0, 4))).toBe('TPG1');
    expect(new DataView(bytes.buffer, bytes.byteOffset).getUint32(4, true)).toBe(208);
    expect(headerTextOf(bytes)).toBe(GRID_HEADER_PY);
    expect(hex(bytes.subarray(8 + 208))).toBe(GRID_PAYLOAD_HEX);
  });

  it('acepta NaN (sin cobertura) y rechaza ±Inf', () => {
    expect(() => encodeTpg1(GRID_META, GRID_Z)).not.toThrow();
    const meta: Tpg1Meta = { ...GRID_META, nx: 1, ny: 1 };
    expect(() => encodeTpg1(meta, Float32Array.of(Infinity))).toThrow(/Inf/);
    expect(() => encodeTpg1(meta, Float32Array.of(-Infinity))).toThrow(/Inf/);
  });

  it('rechaza una longitud de z distinta de nx*ny', () => {
    expect(() => encodeTpg1(GRID_META, Float32Array.of(1, 2))).toThrow(/nx\*ny/);
  });

  it('rechaza más de PLAN_GRID_MAX_NODES nodos', () => {
    const meta: Tpg1Meta = { ...GRID_META, nx: 500, ny: 501 };
    expect(500 * 501).toBeGreaterThan(PLAN_GRID_MAX_NODES);
    expect(() => encodeTpg1(meta, new Float32Array(500 * 501))).toThrow(/PLAN_GRID_MAX_NODES|nodes/);
  });

  it('rechaza grid_key vacía y cell_m no positivo', () => {
    expect(() => encodeTpg1({ ...GRID_META, grid_key: '' }, GRID_Z)).toThrow(/grid_key/);
    expect(() => encodeTpg1({ ...GRID_META, cell_m: 0 }, GRID_Z)).toThrow(/cell_m/);
  });
});

// ---------------------------------------------------------------------------
// Lote station con sector vacío (W4-01): `validate_batch` acepta `sector: ""`.
// ---------------------------------------------------------------------------

/** Cabecera station cruda y sin ítems; `sector` no se escribe si es `undefined`. */
function stationHeader(sector: unknown): string {
  return padJson(
    JSON.stringify({
      contract: 'section-nodes.v1',
      kind: 'station',
      ...(sector === undefined ? {} : { sector }),
      longitudinal_step: 2,
      topo_sha256: SHA,
      cutter_version: CUTTER_VERSION,
      engine: ENGINE_HEADER,
      items: [],
    }),
  );
}

function stationMeta(overrides: Record<string, unknown> = {}): Tpf1BatchMeta {
  return {
    ...sectionMeta(),
    kind: 'station',
    sector: '',
    longitudinal_step: 2,
    ...overrides,
  } as unknown as Tpf1BatchMeta;
}

describe('lote station con sector vacío (W4-01)', () => {
  it('round-trip: codifica y decodifica sector "" sin alterar ítems', async () => {
    const items: CutItem[] = [
      okCut(KEY(1), [0, 2, 4], [3100, 3101.5, 3099.25]),
      {
        sectionKey: KEY(2),
        status: 'failed',
        warnings: ['ambiguous_profile_geometry'],
        distances: new Float64Array(0),
        elevations: new Float64Array(0),
      },
      okCut(KEY(3), [0, 1], [-0, 1e-9]),
    ];
    const bytes = await bytesOf(encodeTpf1(stationMeta(), items));
    expect(headerTextOf(bytes)).toContain('"sector":""');
    const decoded = decodeTpf1(bytes);
    expect(decoded.header.kind).toBe('station');
    expect(decoded.header.sector).toBe('');
    expect(decoded.header.longitudinal_step).toBe(2);
    expect(decoded.items).toEqual(items);
  });

  it('decodifica una cabecera station con sector "" y sin ítems', () => {
    const decoded = decodeTpf1(frameRaw('TPF1', stationHeader(''), new Uint8Array(0)));
    expect(decoded.header.sector).toBe('');
    expect(decoded.items).toEqual([]);
  });

  it('rechaza sector ausente o no texto al codificar', () => {
    const ok = okCut(KEY(1), [0, 1], [2, 3]);
    expect(() => encodeTpf1(stationMeta({ sector: undefined }), [ok])).toThrow(/sector/);
    for (const bad of [null, 5, ['A'], { name: 'A' }]) {
      expect(() => encodeTpf1(stationMeta({ sector: bad }), [ok])).toThrow(/sector/);
    }
  });

  it('rechaza sector ausente o no texto al decodificar', () => {
    expect(() => decodeTpf1(frameRaw('TPF1', stationHeader(undefined), new Uint8Array(0)))).toThrow(
      /sector/,
    );
    for (const bad of [null, 5, ['A']]) {
      expect(() => decodeTpf1(frameRaw('TPF1', stationHeader(bad), new Uint8Array(0)))).toThrow(
        /sector/,
      );
    }
  });

  it('el golden station sigue decodificando igual (sector no vacío)', () => {
    const station = decodeTpf1(goldenStation);
    expect(station.header.sector).toBe(golden.station.sector);
    expect(station.header.longitudinal_step).toBe(golden.station.longitudinal_step);
    expect(station.items).toEqual(itemsOf(golden.station));
    const section = decodeTpf1(goldenSection);
    expect(section.header.kind).toBe('section');
    expect(section.items).toEqual(itemsOf(golden.section));
  });
});

describe('tipo MIME del Blob (C6)', () => {
  it('encodeTpf1 devuelve application/vnd.conciliacion.tpf1 en lote section y station', () => {
    expect(encodeTpf1(metaOf(golden.section), itemsOf(golden.section)).type).toBe(
      'application/vnd.conciliacion.tpf1',
    );
    expect(encodeTpf1(metaOf(golden.station), itemsOf(golden.station)).type).toBe(
      'application/vnd.conciliacion.tpf1',
    );
  });

  it('encodeTpg1 devuelve application/vnd.conciliacion.tpg1', () => {
    expect(encodeTpg1(GRID_META, GRID_Z).type).toBe('application/vnd.conciliacion.tpg1');
  });
});
