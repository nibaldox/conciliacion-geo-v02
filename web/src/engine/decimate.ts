/**
 * F4.1 — decimado de la malla de la topografía en TypeScript puro.
 *
 * Función pura sobre los buffers de la malla completa (posiciones `f64` xyz
 * intercaladas e índices `u32`, 3 por cara). Usa `meshoptimizer` (`~1.1.1`,
 * WASM propio de la librería); no depende del wasm del motor, de `File` ni del
 * Worker. El presupuesto del visor (`LOCAL_VIEWER_MAX_FACES`) lo pasa el
 * llamador en `maxFaces`.
 *
 * Reglas (PLAN §7 F4.1, medidas en F4.S1/F4.S1b):
 * 1. Con `roi` se conservan primero las caras que intersecan la caja
 *    (cerrada, en el plano xy); ninguna cara se parte.
 * 2. Si las caras restantes caben en `maxFaces`, se devuelven sin simplificar
 *    (error 0), con los vértices no usados descartados y el orden conservado.
 * 3. Si no, `simplify` con `ErrorAbsolute` y **sin** `LockBorder`.
 * 4. Recentrado antes de `f32`: se resta el mínimo del bbox de los vértices
 *    usados. `simplify` no mueve vértices, así que las posiciones de salida se
 *    copian de los `f64` originales (sin pérdida).
 * 5. Nunca devuelve más de `maxFaces` caras: si `simplify` se queda corto se
 *    aplica `simplifySloppy` y, si aun así excede, se lanza `EngineError('internal')`.
 * 6. Entradas no finitas, índices fuera de rango o `maxFaces < 1` lanzan
 *    `EngineError`; la salida nunca lleva `NaN`.
 */

import { MeshoptSimplifier } from 'meshoptimizer';

import { EngineError, type DecimatedMesh } from './contract';

export interface DecimateInput {
  /** xyz intercalado, en las unidades de la malla (metros). */
  positions: Float64Array;
  /** 3 índices por cara. */
  indices: Uint32Array;
}

export interface DecimateOptions {
  /** Máximo de caras de la salida (≥ 1). */
  maxFaces: number;
  /** `[xmin, ymin, xmax, ymax]`; si `xmin > xmax` o `ymin > ymax` la caja está vacía. */
  roi?: [number, number, number, number];
}

const UNUSED = 0xffffffff;
/** Con `ErrorAbsolute` este valor equivale a «sin límite de error»: manda el conteo objetivo. */
const TARGET_ERROR = 1e9;

function validate(mesh: DecimateInput, o: DecimateOptions): void {
  if (typeof o.maxFaces !== 'number' || Number.isNaN(o.maxFaces) || o.maxFaces < 1) {
    throw new EngineError('internal', `maxFaces inválido: ${String(o.maxFaces)}`);
  }
  if (o.roi !== undefined && (o.roi.length !== 4 || !o.roi.every((v) => typeof v === 'number' && Number.isFinite(v)))) {
    throw new EngineError('internal', 'roi inválido: se esperan 4 números finitos');
  }
  const { positions, indices } = mesh;
  if (positions.length % 3 !== 0) throw new EngineError('invalid_stl', 'positions no es múltiplo de 3');
  if (indices.length % 3 !== 0) throw new EngineError('invalid_stl', 'indices no es múltiplo de 3');
  for (let i = 0; i < positions.length; i++) {
    if (!Number.isFinite(positions[i])) {
      throw new EngineError('non_finite_coordinates', `coordenada no finita en la posición ${i}`);
    }
  }
  const nv = positions.length / 3;
  for (let i = 0; i < indices.length; i++) {
    if (indices[i] >= nv) throw new EngineError('invalid_stl', `índice ${indices[i]} fuera de rango (${nv} vértices)`);
  }
}

/** ¿El triángulo (en xy) interseca la caja cerrada? Test de ejes separadores. */
function triangleIntersectsBox(
  ax: number, ay: number, bx: number, by: number, cx: number, cy: number,
  xmin: number, ymin: number, xmax: number, ymax: number,
): boolean {
  if (Math.max(ax, bx, cx) < xmin || Math.min(ax, bx, cx) > xmax) return false;
  if (Math.max(ay, by, cy) < ymin || Math.min(ay, by, cy) > ymax) return false;
  // Normales de las tres aristas del triángulo contra las cuatro esquinas de la caja.
  const tx = [ax, bx, cx];
  const ty = [ay, by, cy];
  for (let e = 0; e < 3; e++) {
    const f = (e + 1) % 3;
    const nx = -(ty[f] - ty[e]);
    const ny = tx[f] - tx[e];
    if (nx === 0 && ny === 0) continue; // arista degenerada
    const t0 = nx * tx[e] + ny * ty[e];
    const t1 = nx * tx[(e + 2) % 3] + ny * ty[(e + 2) % 3];
    const tMin = Math.min(t0, t1);
    const tMax = Math.max(t0, t1);
    const p0 = nx * xmin + ny * ymin;
    const p1 = nx * xmax + ny * ymin;
    const p2 = nx * xmax + ny * ymax;
    const p3 = nx * xmin + ny * ymax;
    if (Math.min(p0, p1, p2, p3) > tMax || Math.max(p0, p1, p2, p3) < tMin) return false;
  }
  return true;
}

function selectFacesInRoi(mesh: DecimateInput, roi: [number, number, number, number]): Uint32Array {
  const [xmin, ymin, xmax, ymax] = roi;
  if (xmin > xmax || ymin > ymax) return new Uint32Array(0);
  const { positions: p, indices: ix } = mesh;
  const kept = new Uint32Array(ix.length);
  let n = 0;
  for (let f = 0; f < ix.length; f += 3) {
    const a = ix[f] * 3;
    const b = ix[f + 1] * 3;
    const c = ix[f + 2] * 3;
    if (triangleIntersectsBox(p[a], p[a + 1], p[b], p[b + 1], p[c], p[c + 1], xmin, ymin, xmax, ymax)) {
      kept[n++] = ix[f];
      kept[n++] = ix[f + 1];
      kept[n++] = ix[f + 2];
    }
  }
  return kept.slice(0, n);
}

/** Descarta los vértices no usados por `indices`, conservando su orden relativo. */
function compactUsed(positions: Float64Array, indices: Uint32Array): { positions: Float64Array; indices: Uint32Array } {
  const nv = positions.length / 3;
  const remap = new Uint32Array(nv).fill(UNUSED);
  for (let i = 0; i < indices.length; i++) remap[indices[i]] = 0;
  let nu = 0;
  for (let v = 0; v < nv; v++) if (remap[v] === 0) remap[v] = nu++;
  const outP = new Float64Array(nu * 3);
  for (let v = 0; v < nv; v++) {
    const k = remap[v];
    if (k === UNUSED) continue;
    outP[3 * k] = positions[3 * v];
    outP[3 * k + 1] = positions[3 * v + 1];
    outP[3 * k + 2] = positions[3 * v + 2];
  }
  const outI = new Uint32Array(indices.length);
  for (let i = 0; i < indices.length; i++) outI[i] = remap[indices[i]];
  return { positions: outP, indices: outI };
}

function toDecimated(positions: Float64Array, indices: Uint32Array): DecimatedMesh {
  const n = positions.length / 3;
  const x = new Float64Array(n);
  const y = new Float64Array(n);
  const z = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    x[i] = positions[3 * i];
    y[i] = positions[3 * i + 1];
    z[i] = positions[3 * i + 2];
  }
  return { x, y, z, faces: indices };
}

/**
 * Decimado de la malla con un máximo de `maxFaces` caras (opcionalmente dentro
 * de un ROI). Es asíncrona solo porque espera `MeshoptSimplifier.ready`.
 */
export async function decimateMesh(mesh: DecimateInput, o: DecimateOptions): Promise<DecimatedMesh> {
  validate(mesh, o);
  const maxFaces = Math.floor(o.maxFaces);

  const selected = o.roi ? selectFacesInRoi(mesh, o.roi) : mesh.indices;
  const compact = compactUsed(mesh.positions, selected);
  const nFaces = compact.indices.length / 3;
  if (nFaces <= maxFaces) return toDecimated(compact.positions, compact.indices);

  await MeshoptSimplifier.ready;
  if (!MeshoptSimplifier.supported) throw new EngineError('engine_unavailable', 'meshoptimizer no está disponible');

  // Recentrado antes de f32: a 9·10⁴ m el f32 resuelve ≈8 mm y con norte de 10⁷ m ≈1 m.
  const { positions: pos, indices: idx } = compact;
  const nu = pos.length / 3;
  const origin = [Infinity, Infinity, Infinity];
  for (let i = 0; i < nu; i++) {
    for (let a = 0; a < 3; a++) if (pos[3 * i + a] < origin[a]) origin[a] = pos[3 * i + a];
  }
  const p32 = new Float32Array(pos.length);
  for (let i = 0; i < nu; i++) {
    for (let a = 0; a < 3; a++) {
      const v = pos[3 * i + a] - origin[a];
      p32[3 * i + a] = v;
      if (!Number.isFinite(p32[3 * i + a])) {
        throw new EngineError('non_finite_coordinates', 'la extensión de la malla no cabe en f32');
      }
    }
  }

  let [simplified] = MeshoptSimplifier.simplify(idx, p32, 3, maxFaces * 3, TARGET_ERROR, ['ErrorAbsolute']);
  if (simplified.length / 3 > maxFaces) {
    [simplified] = MeshoptSimplifier.simplifySloppy(idx, p32, 3, null, maxFaces * 3, 1.0);
    if (simplified.length / 3 > maxFaces) {
      throw new EngineError('internal', `la simplificación dejó ${simplified.length / 3} caras (máximo ${maxFaces})`);
    }
  }
  if (simplified.length === 0) return toDecimated(new Float64Array(0), new Uint32Array(0));

  // `compactMesh` reescribe `simplified` in situ con índices nuevos y devuelve antiguo → nuevo.
  const [remap, nOut] = MeshoptSimplifier.compactMesh(simplified);
  const outP = new Float64Array(nOut * 3);
  for (let i = 0; i < remap.length; i++) {
    const k = remap[i];
    if (k === UNUSED || k >= nOut) continue;
    outP[3 * k] = pos[3 * i];
    outP[3 * k + 1] = pos[3 * i + 1];
    outP[3 * k + 2] = pos[3 * i + 2];
  }
  return toDecimated(outP, simplified);
}
