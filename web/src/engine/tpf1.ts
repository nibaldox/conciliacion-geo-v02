/**
 * Codificador y decodificador de transporte del motor local de topografía.
 *
 *  - TPF1 (C3): nodos crudos de la etapa A por sección o por estación.
 *  - TPG1 (C8): grilla de planta en f32.
 *
 * Espejo de `api/topo_local_contract.py` (`encode_tpf1`, `parse_tpf1`,
 * `encode_tpg1`): los golden de `tests/fixtures/topo_local/` se reproducen byte a byte.
 * Las reglas semánticas de C3 son las de `validate_batch`. En lotes `station`,
 * `sector` es texto obligatorio que puede ser `""` (sección sin sector) y
 * `longitudinal_step` es finito y positivo. En lotes `section` no aparece ninguno de los dos.
 *
 * Formato (little-endian):
 *   0   4 B  "TPF1" | "TPG1"
 *   4   4 B  u32 H = largo de la cabecera JSON
 *   8   H B  cabecera JSON UTF-8, rellena con 0x20 hasta H % 8 == 0
 *   8+H ...  TPF1: f64; por cada ítem ok, n distancias y luego n cotas
 *            TPG1: f32, ny*nx, fila = y creciente
 *
 * La cabecera usa `JSON.stringify` sin espacios y con las claves en el orden canónico
 * (`TPF1_HEADER_KEY_ORDER`, `TPF1_ITEM_KEY_ORDER`, `TPF1_ENGINE_KEY_ORDER`), que no
 * depende del orden de inserción del objeto de entrada. Los números de la cabecera
 * salen en la forma corta de JavaScript, igual que `json.dumps` de Python para los
 * valores de C3 (enteros y decimales normales).
 */

import {
  MAX_NODES_PER_ITEM,
  MAX_PROFILE_ITEMS,
  PLAN_GRID_MAX_NODES,
  STAGE_A_FAILURE_WARNINGS,
  TPF1_ENGINE_KEY_ORDER,
  TPF1_HEADER_KEY_ORDER,
  TPF1_ITEM_KEY_ORDER,
  TPF1_MAGIC,
  TPG1_MAGIC,
  type CutItem,
  type Tpf1EngineInfo,
  type Tpf1Header,
  type Tpf1Item,
  type Tpg1Header,
} from './contract';

const TPF1_CONTRACT: Tpf1Header['contract'] = 'section-nodes.v1';
const TPG1_CONTRACT: Tpg1Header['contract'] = 'plan-grid.v1';
/**
 * MIME del `Blob` de cada binario (C6). `contract.ts` no exporta constantes de MIME,
 * así que se usan los literales del contrato.
 */
const TPF1_MIME = 'application/vnd.conciliacion.tpf1';
const TPG1_MIME = 'application/vnd.conciliacion.tpg1';
/** Orden de claves de la cabecera TPG1 (el de `encode_tpg1` de Python). */
const TPG1_HEADER_KEY_ORDER = [
  'contract',
  'topo_sha256',
  'grid_key',
  'x0',
  'y0',
  'cell_m',
  'nx',
  'ny',
] as const;

const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const PREAMBLE_BYTES = 8;
const STAGE_A_FAILURE_SET = new Set<string>(STAGE_A_FAILURE_WARNINGS);

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** Metadatos de un lote TPF1: la cabecera sin `contract` ni `items` (C3). */
export type Tpf1BatchMeta = DistributiveOmit<Tpf1Header, 'contract' | 'items'>;

/** Metadatos de una grilla TPG1: la cabecera sin `contract` (C8). */
export type Tpg1Meta = Omit<Tpg1Header, 'contract'>;

export interface DecodedTpf1 {
  header: Tpf1Header;
  items: CutItem[];
}

// ---------------------------------------------------------------------------
// Codificación
// ---------------------------------------------------------------------------

/** Copia las claves de `values` en el orden de `order`. */
function inOrder<T extends object>(order: readonly (keyof T & string)[], values: T): T {
  const out = {} as T;
  for (const key of order) out[key] = values[key];
  return out;
}

/** Prefijo de 8 bytes, cabecera rellenada con espacios y cuerpo binario, en un `Blob` con su MIME. */
function frame(magic: string, mime: string, headerJson: string, body: ArrayBuffer): Blob {
  const json = new TextEncoder().encode(headerJson);
  const header = new Uint8Array(json.length + ((8 - (json.length % 8)) % 8)).fill(0x20);
  header.set(json, 0);
  const preamble = new Uint8Array(PREAMBLE_BYTES);
  for (let i = 0; i < 4; i++) preamble[i] = magic.charCodeAt(i);
  new DataView(preamble.buffer).setUint32(4, header.length, true);
  return new Blob([preamble, header, body], { type: mime });
}

function allFinite(values: Float64Array): boolean {
  for (const v of values) if (!Number.isFinite(v)) return false;
  return true;
}

function checkEngine(engine: Tpf1EngineInfo): void {
  if (engine.kind !== 'wasm') throw new Error("TPF1: engine.kind must be 'wasm'");
  if (typeof engine.version !== 'string' || engine.version === '') {
    throw new Error('TPF1: engine.version must be a non-empty string');
  }
  if (!Number.isInteger(engine.fp_mode)) throw new Error('TPF1: engine.fp_mode must be an integer');
}

function checkBatchMeta(meta: Tpf1BatchMeta): void {
  if (meta.kind !== 'section' && meta.kind !== 'station') {
    throw new Error("TPF1: kind must be 'section' or 'station'");
  }
  if (!HEX64.test(meta.topo_sha256)) {
    throw new Error('TPF1: topo_sha256 must be 64 lowercase hex chars');
  }
  if (typeof meta.cutter_version !== 'string' || meta.cutter_version === '') {
    throw new Error('TPF1: cutter_version must be a non-empty string');
  }
  if (meta.kind === 'station') {
    // Texto obligatorio; `""` es válido (sección sin sector), igual que `validate_batch`.
    if (typeof meta.sector !== 'string') {
      throw new Error('TPF1: station batch requires a sector (text, may be empty)');
    }
    if (!Number.isFinite(meta.longitudinal_step) || meta.longitudinal_step <= 0) {
      throw new Error('TPF1: station batch requires a finite positive longitudinal_step');
    }
  } else if (meta.sector !== undefined || meta.longitudinal_step !== undefined) {
    throw new Error('TPF1: section batch must not carry sector or longitudinal_step');
  }
  checkEngine(meta.engine);
}

function checkItem(item: CutItem, seen: Set<string>): void {
  if (!HEX32.test(item.sectionKey)) {
    throw new Error('TPF1: section_key must be 32 lowercase hex chars');
  }
  if (seen.has(item.sectionKey)) throw new Error(`TPF1: duplicate section_key ${item.sectionKey}`);
  seen.add(item.sectionKey);
  if (!item.warnings.every((w) => typeof w === 'string')) {
    throw new Error('TPF1: warnings must be a list of strings');
  }
  if (item.status === 'failed') {
    if (item.distances.length !== 0 || item.elevations.length !== 0) {
      throw new Error('TPF1: failed item must have n = 0');
    }
    if (!item.warnings.every((w) => STAGE_A_FAILURE_SET.has(w))) {
      throw new Error('TPF1: failed item carries a warning that is not a stage A failure');
    }
    return;
  }
  if (item.status !== 'ok') throw new Error("TPF1: status must be 'ok' or 'failed'");
  if (item.distances.length !== item.elevations.length) {
    throw new Error('TPF1: distances and elevations must have equal length');
  }
  const n = item.distances.length;
  if (n < 2) throw new Error('TPF1: ok item needs n >= 2');
  if (n > MAX_NODES_PER_ITEM) {
    throw new Error(`TPF1: item has too many nodes (max ${MAX_NODES_PER_ITEM})`);
  }
  if (!allFinite(item.distances) || !allFinite(item.elevations)) {
    throw new Error('TPF1: nodes must be finite');
  }
}

/**
 * Codifica un lote `section` o `station` (C3). Los offsets se asignan en orden; los
 * ítems `failed` escriben `n = 0` y `offset = 0`. No redondea: las distancias ya vienen
 * de la etapa A con `np.round(..., 3)`.
 */
export function encodeTpf1(meta: Tpf1BatchMeta, items: readonly CutItem[]): Blob {
  checkBatchMeta(meta);
  if (items.length > MAX_PROFILE_ITEMS) {
    throw new Error(`TPF1: too many items (max ${MAX_PROFILE_ITEMS})`);
  }

  const seen = new Set<string>();
  const entries: Tpf1Item[] = [];
  let blockF64 = 0;
  for (const item of items) {
    checkItem(item, seen);
    const ok = item.status === 'ok';
    const n = ok ? item.distances.length : 0;
    entries.push(
      inOrder<Tpf1Item>(TPF1_ITEM_KEY_ORDER, {
        section_key: item.sectionKey,
        status: item.status,
        warnings: [...item.warnings],
        n,
        offset: ok ? blockF64 : 0,
      }),
    );
    if (ok) blockF64 += 2 * n;
  }

  const block = new ArrayBuffer(blockF64 * 8);
  const view = new DataView(block);
  let at = 0;
  for (const item of items) {
    if (item.status !== 'ok') continue;
    for (const v of item.distances) {
      view.setFloat64(at, v, true);
      at += 8;
    }
    for (const v of item.elevations) {
      view.setFloat64(at, v, true);
      at += 8;
    }
  }

  const header = inOrder<Record<string, unknown>>(TPF1_HEADER_KEY_ORDER[meta.kind], {
    contract: TPF1_CONTRACT,
    kind: meta.kind,
    sector: meta.sector,
    longitudinal_step: meta.longitudinal_step,
    topo_sha256: meta.topo_sha256,
    cutter_version: meta.cutter_version,
    engine: inOrder<Tpf1EngineInfo>(TPF1_ENGINE_KEY_ORDER, meta.engine),
    items: entries,
  });
  return frame(TPF1_MAGIC, TPF1_MIME, JSON.stringify(header), block);
}

/** Codifica una grilla de planta TPG1 (C8). `NaN` = sin cobertura; `±Inf` se rechaza. */
export function encodeTpg1(meta: Tpg1Meta, z: Float32Array): Blob {
  if (!HEX64.test(meta.topo_sha256)) {
    throw new Error('TPG1: topo_sha256 must be 64 lowercase hex chars');
  }
  if (typeof meta.grid_key !== 'string' || meta.grid_key === '') {
    throw new Error('TPG1: grid_key must be a non-empty string');
  }
  for (const name of ['x0', 'y0', 'cell_m'] as const) {
    if (!Number.isFinite(meta[name])) throw new Error(`TPG1: ${name} must be a finite number`);
  }
  if (meta.cell_m <= 0) throw new Error('TPG1: cell_m must be positive');
  if (!Number.isInteger(meta.nx) || !Number.isInteger(meta.ny) || meta.nx < 1 || meta.ny < 1) {
    throw new Error('TPG1: nx and ny must be positive integers');
  }
  const nodes = meta.nx * meta.ny;
  if (nodes > PLAN_GRID_MAX_NODES) {
    throw new Error(`TPG1: grid exceeds ${PLAN_GRID_MAX_NODES} nodes`);
  }
  if (z.length !== nodes) throw new Error('TPG1: z length must equal nx*ny');
  for (const v of z) {
    if (v === Infinity || v === -Infinity) {
      throw new Error('TPG1: grid contains +/-Inf (only NaN is allowed)');
    }
  }

  const header = inOrder<Record<string, unknown>>(TPG1_HEADER_KEY_ORDER, {
    contract: TPG1_CONTRACT,
    topo_sha256: meta.topo_sha256,
    grid_key: meta.grid_key,
    x0: meta.x0,
    y0: meta.y0,
    cell_m: meta.cell_m,
    nx: meta.nx,
    ny: meta.ny,
  });
  const body = new ArrayBuffer(nodes * 4);
  const view = new DataView(body);
  z.forEach((v, i) => view.setFloat32(i * 4, v, true));
  return frame(TPG1_MAGIC, TPG1_MIME, JSON.stringify(header), body);
}

// ---------------------------------------------------------------------------
// Decodificación (pruebas)
// ---------------------------------------------------------------------------

function checkKeySet(obj: Record<string, unknown>, expected: readonly string[], where: string): void {
  const missing = expected.filter((k) => !(k in obj));
  if (missing.length > 0) throw new Error(`${where}: missing ${missing.join(', ')}`);
  const extra = Object.keys(obj).filter((k) => !expected.includes(k));
  if (extra.length > 0) throw new Error(`${where}: unknown fields ${extra.join(', ')}`);
}

function readFrame(bytes: Uint8Array, view: DataView, magic: string): { header: Record<string, unknown>; start: number } {
  if (bytes.byteLength < PREAMBLE_BYTES) {
    throw new Error(`${magic}: body shorter than the 8-byte preamble`);
  }
  for (let i = 0; i < 4; i++) {
    if (bytes[i] !== magic.charCodeAt(i)) throw new Error(`${magic}: bad magic`);
  }
  const h = view.getUint32(4, true);
  if (h === 0) throw new Error(`${magic}: empty header`);
  if (h % 8 !== 0) throw new Error(`${magic}: header is not padded to 8 bytes`);
  if (PREAMBLE_BYTES + h > bytes.byteLength) throw new Error(`${magic}: header length exceeds body`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(8, 8 + h)));
  } catch {
    throw new Error(`${magic}: header is not valid JSON`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${magic}: header must be a JSON object`);
  }
  return { header: parsed as Record<string, unknown>, start: PREAMBLE_BYTES + h };
}

/** Valida y decodifica un cuerpo TPF1 (mismas reglas que `parse_tpf1`, sin identidad). */
export function decodeTpf1(input: ArrayBuffer | Uint8Array): DecodedTpf1 {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const { header, start } = readFrame(bytes, view, TPF1_MAGIC);

  const kind = header.kind;
  if (kind !== 'section' && kind !== 'station') {
    throw new Error("TPF1: kind must be 'section' or 'station'");
  }
  checkKeySet(header, TPF1_HEADER_KEY_ORDER[kind], 'TPF1 header');
  if (header.contract !== TPF1_CONTRACT) {
    throw new Error(`TPF1: unsupported contract ${String(header.contract)}`);
  }
  if (typeof header.topo_sha256 !== 'string' || !HEX64.test(header.topo_sha256)) {
    throw new Error('TPF1: topo_sha256 must be 64 lowercase hex chars');
  }
  if (typeof header.cutter_version !== 'string' || header.cutter_version === '') {
    throw new Error('TPF1: cutter_version must be a non-empty string');
  }
  if (kind === 'station') {
    // Mismo criterio que en `checkBatchMeta`: texto obligatorio, `""` permitido.
    if (typeof header.sector !== 'string') {
      throw new Error('TPF1: station batch requires a sector (text, may be empty)');
    }
    if (
      typeof header.longitudinal_step !== 'number' ||
      !Number.isFinite(header.longitudinal_step) ||
      header.longitudinal_step <= 0
    ) {
      throw new Error('TPF1: station batch requires a finite positive longitudinal_step');
    }
  }
  const engine = header.engine;
  if (typeof engine !== 'object' || engine === null || Array.isArray(engine)) {
    throw new Error('TPF1: header.engine must be an object');
  }
  checkKeySet(engine as Record<string, unknown>, TPF1_ENGINE_KEY_ORDER, 'TPF1 engine');
  checkEngine(engine as Tpf1EngineInfo);

  const rawItems = header.items;
  if (!Array.isArray(rawItems)) throw new Error('TPF1: header.items must be a list');
  if (rawItems.length > MAX_PROFILE_ITEMS) {
    throw new Error(`TPF1: too many items (max ${MAX_PROFILE_ITEMS})`);
  }
  const blockBytes = bytes.byteLength - start;
  if (blockBytes % 8 !== 0) throw new Error('TPF1: f64 block size is not a multiple of 8 bytes');
  const blockF64 = blockBytes / 8;

  const seen = new Set<string>();
  const items: CutItem[] = [];
  for (const raw of rawItems) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new Error('TPF1: each item must be an object');
    }
    const item = raw as Record<string, unknown>;
    checkKeySet(item, TPF1_ITEM_KEY_ORDER, 'TPF1 item');
    const { section_key: key, status, warnings, n, offset } = item;
    if (typeof key !== 'string' || !HEX32.test(key)) {
      throw new Error('TPF1: section_key must be 32 lowercase hex chars');
    }
    if (seen.has(key)) throw new Error(`TPF1: duplicate section_key ${key}`);
    seen.add(key);
    if (!Array.isArray(warnings) || !warnings.every((w) => typeof w === 'string')) {
      throw new Error('TPF1: item warnings must be a list of strings');
    }
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) {
      throw new Error('TPF1: item n must be a non-negative integer');
    }
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
      throw new Error('TPF1: item offset must be a non-negative integer');
    }

    if (status === 'ok') {
      if (n < 2) throw new Error('TPF1: ok item needs n >= 2');
      if (n > MAX_NODES_PER_ITEM) {
        throw new Error(`TPF1: item has too many nodes (max ${MAX_NODES_PER_ITEM})`);
      }
      if (offset + 2 * n > blockF64) {
        throw new Error('TPF1: item offset + 2n falls outside the f64 block');
      }
      const distances = new Float64Array(n);
      const elevations = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        distances[i] = view.getFloat64(start + 8 * (offset + i), true);
        elevations[i] = view.getFloat64(start + 8 * (offset + n + i), true);
      }
      if (!allFinite(distances) || !allFinite(elevations)) throw new Error('TPF1: nodes must be finite');
      items.push({ sectionKey: key, status: 'ok', warnings: warnings as string[], distances, elevations });
    } else if (status === 'failed') {
      if (n !== 0 || offset !== 0) {
        throw new Error('TPF1: failed item must have n = 0 and offset = 0');
      }
      if (!(warnings as string[]).every((w) => STAGE_A_FAILURE_SET.has(w))) {
        throw new Error('TPF1: failed item carries a warning that is not a stage A failure');
      }
      items.push({
        sectionKey: key,
        status: 'failed',
        warnings: warnings as string[],
        distances: new Float64Array(0),
        elevations: new Float64Array(0),
      });
    } else {
      throw new Error("TPF1: status must be 'ok' or 'failed'");
    }
  }

  return { header: header as unknown as Tpf1Header, items };
}
