import type { VerticesResponse } from '../../api/types';

// Índice espacial de triángulos para apoyar puntos en la superficie del visor.
// Las caras salen de `flatFaces` (3 índices por triángulo) si existe y tiene caras; si no, de `faces`.
// Las celdas se guardan en formato CSR (`cellStart` + `cellFaces`), sin una lista por celda, para que
// una malla de 600 000 caras (D-H) no cree cientos de miles de arreglos pequeños.

export type TopoHeightIndex = {
  vertices: VerticesResponse;
  flat: Uint32Array | null;
  faces: number[][];
  xmin: number;
  ymin: number;
  cellX: number;
  cellY: number;
  columns: number;
  rows: number;
  /** `cellStart[c]..cellStart[c + 1]` delimita las caras (en orden ascendente) de la celda `c` dentro de `cellFaces`. */
  cellStart: Int32Array;
  cellFaces: Int32Array;
  largeFaces: number[];
};

/** Tolerancia baricéntrica de `triangleHeightAt` (plan F4.12): cubre el redondeo de coordenadas UTM (ULP ≈ 9,3e-10 m a y ≈ 7e6). */
const BARYCENTRIC_TOLERANCE = 1e-9;
/** Tolerancia heredada de `heightAt`: se conserva exacta para que sus resultados no cambien. */
const HEIGHT_AT_TOLERANCE = 1e-10;
const MAX_CELLS_PER_FACE = 256;

export function buildTopoHeightIndex(vertices: VerticesResponse): TopoHeightIndex {
  const { x: xs, y: ys } = vertices;
  const vertexCount = xs.length;
  let xmin = Infinity, xmax = -Infinity, ymin = Infinity, ymax = -Infinity;
  for (let i = 0; i < vertexCount; i++) {
    xmin = Math.min(xmin, xs[i]!);
    xmax = Math.max(xmax, xs[i]!);
    ymin = Math.min(ymin, ys[i]!);
    ymax = Math.max(ymax, ys[i]!);
  }
  const flat = vertices.flatFaces && vertices.flatFaces.length >= 3 ? vertices.flatFaces : null;
  const faces = flat ? [] : vertices.faces ?? [];
  const faceCount = flat ? Math.floor(flat.length / 3) : faces.length;
  const dimension = Math.max(1, Math.min(512, Math.ceil(Math.sqrt(faceCount / 4))));
  const width = xmax - xmin, height = ymax - ymin;
  const columns = width > 0 ? dimension : 1;
  const rows = height > 0 ? dimension : 1;
  const cellX = width > 0 ? width / columns : 1;
  const cellY = height > 0 ? height / rows : 1;
  const cellCount = columns * rows;

  // Primera pasada: rango de celdas de cada cara y conteo por celda.
  const ranges = new Uint16Array(faceCount * 4);
  const kind = new Uint8Array(faceCount); // 0 = descartada, 1 = en celdas, 2 = grande
  const cellStart = new Int32Array(cellCount + 1);
  const largeFaces: number[] = [];
  for (let i = 0; i < faceCount; i++) {
    let a: number | undefined, b: number | undefined, c: number | undefined;
    if (flat) { a = flat[3 * i]; b = flat[3 * i + 1]; c = flat[3 * i + 2]; } else { const face = faces[i]!; a = face[0]; b = face[1]; c = face[2]; }
    if (a === undefined || b === undefined || c === undefined ||
        a < 0 || b < 0 || c < 0 || a >= vertexCount || b >= vertexCount || c >= vertexCount) continue;
    const ax = xs[a]!, bx = xs[b]!, cx = xs[c]!, ay = ys[a]!, by = ys[b]!, cy = ys[c]!;
    const x0 = Math.max(0, Math.min(columns - 1, Math.floor((Math.min(ax, bx, cx) - xmin) / cellX)));
    const x1 = Math.max(0, Math.min(columns - 1, Math.floor((Math.max(ax, bx, cx) - xmin) / cellX)));
    const y0 = Math.max(0, Math.min(rows - 1, Math.floor((Math.min(ay, by, cy) - ymin) / cellY)));
    const y1 = Math.max(0, Math.min(rows - 1, Math.floor((Math.max(ay, by, cy) - ymin) / cellY)));
    if (Number.isNaN(x0) || Number.isNaN(x1) || Number.isNaN(y0) || Number.isNaN(y1)) continue;
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > MAX_CELLS_PER_FACE) { largeFaces.push(i); kind[i] = 2; continue; }
    kind[i] = 1;
    ranges[4 * i] = x0; ranges[4 * i + 1] = x1; ranges[4 * i + 2] = y0; ranges[4 * i + 3] = y1;
    for (let row = y0; row <= y1; row++) for (let col = x0; col <= x1; col++) cellStart[row * columns + col + 1]!++;
  }
  for (let cell = 0; cell < cellCount; cell++) cellStart[cell + 1]! += cellStart[cell]!;

  // Segunda pasada: reparte las caras en orden ascendente dentro de cada celda.
  const cellFaces = new Int32Array(cellStart[cellCount]!);
  const fill = cellStart.slice(0, cellCount);
  for (let i = 0; i < faceCount; i++) {
    if (kind[i] !== 1) continue;
    const x0 = ranges[4 * i]!, x1 = ranges[4 * i + 1]!, y0 = ranges[4 * i + 2]!, y1 = ranges[4 * i + 3]!;
    for (let row = y0; row <= y1; row++) for (let col = x0; col <= x1; col++) cellFaces[fill[row * columns + col]!++] = i;
  }
  return { vertices, flat, faces, xmin, ymin, cellX, cellY, columns, rows, cellStart, cellFaces, largeFaces };
}

/** Altura del triángulo `faceIndex` en (x, y), o `null` si el punto no lo cubre (o el triángulo es degenerado). */
function faceHeight(index: TopoHeightIndex, faceIndex: number, x: number, y: number, tolerance: number): number | null {
  const { vertices, flat } = index;
  let a: number, b: number, c: number;
  if (flat) { a = flat[3 * faceIndex]!; b = flat[3 * faceIndex + 1]!; c = flat[3 * faceIndex + 2]!; } else { const face = index.faces[faceIndex]!; a = face[0]!; b = face[1]!; c = face[2]!; }
  const xs = vertices.x, ys = vertices.y, zs = vertices.z;
  const ax = xs[a]!, ay = ys[a]!;
  const bx = xs[b]! - ax, by = ys[b]! - ay;
  const cx = xs[c]! - ax, cy = ys[c]! - ay;
  const denominator = bx * cy - by * cx;
  if (denominator === 0) return null;
  const dx = x - ax, dy = y - ay;
  const u = (dx * cy - dy * cx) / denominator;
  const v = (bx * dy - by * dx) / denominator;
  if (u >= -tolerance && v >= -tolerance && u + v <= 1 + tolerance) {
    return zs[a]! * (1 - u - v) + zs[b]! * u + zs[c]! * v;
  }
  return null;
}

/** Búsqueda compartida por `triangleHeightAt` y `heightAt`: la cara de menor índice que cubre el punto con `tolerance`. */
function locateHeight(index: TopoHeightIndex, x: number, y: number, tolerance: number): number | null {
  const { xmin, ymin, cellX, cellY, columns, rows, cellStart, cellFaces, largeFaces } = index;
  const col = Math.floor((x - xmin) / cellX), row = Math.floor((y - ymin) / cellY);
  let chosen = Infinity;
  let height: number | null = null;
  if (col >= 0 && col <= columns && row >= 0 && row <= rows) {
    const cell = Math.min(row, rows - 1) * columns + Math.min(col, columns - 1);
    for (let k = cellStart[cell]!, end = cellStart[cell + 1]!; k < end; k++) {
      const faceIndex = cellFaces[k]!;
      const value = faceHeight(index, faceIndex, x, y, tolerance);
      if (value !== null) { chosen = faceIndex; height = value; break; }
    }
  }
  for (let k = 0; k < largeFaces.length; k++) {
    const faceIndex = largeFaces[k]!;
    if (faceIndex >= chosen) break;
    const value = faceHeight(index, faceIndex, x, y, tolerance);
    if (value !== null) { chosen = faceIndex; height = value; break; }
  }
  return height;
}

/**
 * Altura de la superficie en (x, y) interpolada en el triángulo que lo cubre (el de menor índice si hay
 * varios), o `null` si ningún triángulo lo cubre. Usa la tolerancia baricéntrica 1e-9 del plan.
 * Es solo apoyo visual sobre la malla del visor.
 */
export function triangleHeightAt(index: TopoHeightIndex, x: number, y: number): number | null {
  return locateHeight(index, x, y, BARYCENTRIC_TOLERANCE);
}

/** Altura de la superficie en (x, y): `triangleHeightAt` con la tolerancia heredada 1e-10 o, fuera de los triángulos, el vértice más cercano. */
export function heightAt(index: TopoHeightIndex, x: number, y: number): number {
  const height = locateHeight(index, x, y, HEIGHT_AT_TOLERANCE);
  if (height !== null) return height;
  const { vertices } = index;
  let best = Infinity, nearest = 0;
  for (let i = 0; i < vertices.x.length; i++) {
    const distance = (vertices.x[i]! - x) ** 2 + (vertices.y[i]! - y) ** 2;
    if (distance < best) { best = distance; nearest = vertices.z[i]!; }
  }
  return nearest;
}
