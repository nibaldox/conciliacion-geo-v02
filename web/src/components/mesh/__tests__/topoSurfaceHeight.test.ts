import { describe, expect, it } from 'vitest';
import { buildTopoHeightIndex, heightAt, triangleHeightAt, type TopoHeightIndex } from '../topoSurfaceHeight';
import type { VerticesResponse } from '../../../api/types';

describe('topographic surface heights', () => {
  it('interpolates a sloping plane inside both triangles', () => {
    const index = buildTopoHeightIndex({ x: [0, 10, 0, 10], y: [0, 0, 10, 10], z: [5, 25, 35, 55], faces: [[0, 1, 2], [1, 3, 2]] });
    for (const [x, y] of [[2, 3], [8, 7], [5, 5]]) expect(heightAt(index, x!, y!)).toBeCloseTo(5 + 2 * x! + 3 * y!, 9);
  });

  it('interpolates a steep upper face rather than its nearest vertex', () => {
    const index = buildTopoHeightIndex({ x: [0, 10, 0, 10], y: [0, 0, 10, 10], z: [0, 30, 30, 60], faces: [[0, 1, 2], [1, 3, 2]] });
    expect(heightAt(index, 8, 8)).toBeCloseTo(48, 9);
  });

  it('falls back to the closest vertex outside all triangles', () => {
    const index = buildTopoHeightIndex({ x: [0, 10, 0], y: [0, 0, 10], z: [1, 2, 3], faces: [[0, 1, 2]] });
    expect(heightAt(index, 12, 0)).toBe(2);
  });

  it('uses nearest vertices when faces are absent', () => {
    const index = buildTopoHeightIndex({ x: [0, 10], y: [0, 0], z: [1, 9] });
    expect(heightAt(index, 9, 0)).toBe(9);
  });

  it('falls back to the true closest vertex without stride sampling', () => {
    const x = Array.from({ length: 150001 }, (_, i) => i);
    const index = buildTopoHeightIndex({ x, y: x.map(() => 0), z: x });
    expect(heightAt(index, 100001, 0)).toBe(100001);
  });

  it('handles shared edges, degenerate faces, and translated coordinates', () => {
    const index = buildTopoHeightIndex({ x: [1000000, 1000010, 1000000, 1000010], y: [7000000, 7000000, 7000010, 7000010], z: [0, 20, 30, 50], faces: [[0, 0, 0], [0, 1, 2], [1, 3, 2]] });
    expect(heightAt(index, 1000005, 7000005)).toBeCloseTo(25, 9);
    expect(heightAt(index, 1000010, 7000010)).toBeCloseTo(50, 9);
  });

  it('builds an index for 150000 vertices within one second', () => {
    const x: number[] = [], y: number[] = [], z: number[] = [], faces: number[][] = [];
    for (let i = 0; i < 150000; i++) { x.push(i % 500); y.push(Math.floor(i / 500)); z.push(i % 17); }
    for (let row = 0; row < 299; row++) for (let col = 0; col < 499; col++) {
      const a = row * 500 + col;
      faces.push([a, a + 1, a + 500], [a + 1, a + 501, a + 500]);
    }
    const started = performance.now();
    const index = buildTopoHeightIndex({ x, y, z, faces });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(Number.isFinite(heightAt(index, 12.2, 13.3))).toBe(true);
  });
});

// --- F4.12: flatFaces, Float64Array y triangleHeightAt ---------------------------------------

/** Malla regular de `cols x rows` celdas, dos triángulos por celda, plano z = 5 + 2x + 3y. */
function gridMesh(cols: number, rows: number, step: number, origin: [number, number] = [0, 0]) {
  const nx = cols + 1, ny = rows + 1;
  const x = new Float64Array(nx * ny), y = new Float64Array(nx * ny), z = new Float64Array(nx * ny);
  for (let r = 0; r < ny; r++) for (let c = 0; c < nx; c++) {
    const i = r * nx + c;
    x[i] = origin[0] + c * step; y[i] = origin[1] + r * step; z[i] = 5 + 2 * x[i]! + 3 * y[i]!;
  }
  const flatFaces = new Uint32Array(cols * rows * 6);
  let k = 0;
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const a = r * nx + c, b = a + 1, d = a + nx, e = d + 1;
    flatFaces[k++] = a; flatFaces[k++] = b; flatFaces[k++] = d;
    flatFaces[k++] = b; flatFaces[k++] = e; flatFaces[k++] = d;
  }
  return { x, y, z, flatFaces, nx, ny };
}

function nested(flat: Uint32Array): number[][] {
  const out: number[][] = [];
  for (let i = 0; i + 2 < flat.length; i += 3) out.push([flat[i]!, flat[i + 1]!, flat[i + 2]!]);
  return out;
}

/** Envuelve un Float64Array y cuenta las lecturas por índice (para detectar barridos lineales). */
function countingArray(source: Float64Array) {
  const counter = { reads: 0 };
  const proxy = new Proxy(source, {
    get(target, property) {
      if (typeof property === 'string' && property.length > 0 && property.charCodeAt(0) >= 48 && property.charCodeAt(0) <= 57) counter.reads++;
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { proxy, counter };
}

describe('flatFaces and triangleHeightAt', () => {
  it('gives identical results for the same mesh as faces and as flatFaces', () => {
    const g = gridMesh(12, 9, 1.7, [100.3, 2000.9]);
    const asFaces: VerticesResponse = { x: Array.from(g.x), y: Array.from(g.y), z: Array.from(g.z), faces: nested(g.flatFaces) };
    const asFlat: VerticesResponse = { x: Array.from(g.x), y: Array.from(g.y), z: Array.from(g.z), flatFaces: g.flatFaces };
    const asTyped: VerticesResponse = { x: g.x, y: g.y, z: g.z, flatFaces: g.flatFaces };
    const a = buildTopoHeightIndex(asFaces), b = buildTopoHeightIndex(asFlat), c = buildTopoHeightIndex(asTyped);
    let state = 12345;
    const random = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let i = 0; i < 400; i++) {
      const x = 95 + random() * 40, y = 1995 + random() * 30; // incluye puntos fuera de la huella
      expect(heightAt(b, x, y)).toBe(heightAt(a, x, y));
      expect(heightAt(c, x, y)).toBe(heightAt(a, x, y));
      expect(triangleHeightAt(b, x, y)).toBe(triangleHeightAt(a, x, y));
      expect(triangleHeightAt(c, x, y)).toBe(triangleHeightAt(a, x, y));
    }
  });

  it('prefers flatFaces when both are present and falls back to faces when flatFaces is empty', () => {
    const x = [0, 10, 0], y = [0, 0, 10], z = [1, 2, 3];
    const both = buildTopoHeightIndex({ x, y, z, faces: [[0, 1, 2]], flatFaces: new Uint32Array([0, 1, 2]) });
    expect(triangleHeightAt(both, 2, 2)).toBeCloseTo(1 + 0.2 * 1 + 0.2 * 2, 9);
    const emptyFlat = buildTopoHeightIndex({ x, y, z, faces: [[0, 1, 2]], flatFaces: new Uint32Array(0) });
    expect(triangleHeightAt(emptyFlat, 2, 2)).not.toBeNull();
  });

  it('ignores invalid flat indices and a trailing partial triple', () => {
    const index = buildTopoHeightIndex({ x: [0, 10, 0], y: [0, 0, 10], z: [1, 2, 3], flatFaces: new Uint32Array([0, 1, 2, 0, 1, 99, 2, 1]) });
    expect(triangleHeightAt(index, 2, 2)).not.toBeNull();
    expect(triangleHeightAt(index, 9, 9)).toBeNull();
  });

  it('returns null outside the mesh where heightAt returns the closest vertex', () => {
    const mesh = { x: [0, 10, 0], y: [0, 0, 10], z: [1, 2, 3], faces: [[0, 1, 2]] };
    const index = buildTopoHeightIndex(mesh);
    expect(triangleHeightAt(index, 12, 0)).toBeNull();
    expect(heightAt(index, 12, 0)).toBe(2);
    expect(triangleHeightAt(index, 8, 8)).toBeNull(); // dentro de la caja, fuera del triángulo
    expect(triangleHeightAt(index, -1, 5)).toBeNull();
    expect(triangleHeightAt(index, Number.NaN, 5)).toBeNull();
    expect(triangleHeightAt(buildTopoHeightIndex({ x: [0, 1], y: [0, 1], z: [1, 2] }), 0.5, 0.5)).toBeNull();
  });

  it('accepts Float64Array coordinates without a linear vertex scan', () => {
    const g = gridMesh(100, 100, 1);
    const cx = countingArray(g.x), cy = countingArray(g.y), cz = countingArray(g.z);
    const index = buildTopoHeightIndex({ x: cx.proxy, y: cy.proxy, z: cz.proxy, flatFaces: g.flatFaces });
    cx.counter.reads = cy.counter.reads = cz.counter.reads = 0;
    for (const [x, y] of [[10.25, 20.5], [99.5, 0.5], [0, 0], [100, 100], [50.5, 50.5]]) {
      expect(triangleHeightAt(index, x!, y!)).toBeCloseTo(5 + 2 * x! + 3 * y!, 9);
      expect(heightAt(index, x!, y!)).toBeCloseTo(5 + 2 * x! + 3 * y!, 9);
    }
    // Un barrido lineal leería 10 201 vértices por consulta.
    expect(cx.counter.reads + cy.counter.reads + cz.counter.reads).toBeLessThan(2000);
  });

  it('covers shared edges, contour vertices and contour edges, and rejects points outside', () => {
    const g = gridMesh(40, 30, 0.37, [91000.11, 7000000.23]);
    const index = buildTopoHeightIndex({ x: g.x, y: g.y, z: g.z, flatFaces: g.flatFaces });
    const expected = (x: number, y: number) => 5 + 2 * x + 3 * y;
    const hit = (x: number, y: number) => {
      const value = triangleHeightAt(index, x, y);
      expect(value, `(${x}, ${y})`).not.toBeNull();
      expect(Math.abs(value! - expected(x, y))).toBeLessThan(1e-6);
    };
    const { nx, ny } = g;
    for (let r = 0; r < ny; r++) for (let c = 0; c < nx; c++) { // todos los vértices (contorno incluido)
      hit(g.x[r * nx + c]!, g.y[r * nx + c]!);
    }
    for (let c = 0; c < nx - 1; c++) { // puntos medios de las aristas del contorno
      hit((g.x[c]! + g.x[c + 1]!) / 2, g.y[0]!);
      hit((g.x[(ny - 1) * nx + c]! + g.x[(ny - 1) * nx + c + 1]!) / 2, g.y[(ny - 1) * nx]!);
    }
    for (let r = 0; r < ny - 1; r++) {
      hit(g.x[r * nx]!, (g.y[r * nx]! + g.y[(r + 1) * nx]!) / 2);
      hit(g.x[r * nx + nx - 1]!, (g.y[r * nx + nx - 1]! + g.y[(r + 1) * nx + nx - 1]!) / 2);
    }
    for (let r = 0; r < ny - 1; r++) for (let c = 0; c < nx - 1; c++) { // arista compartida (diagonal) y arista interior
      const a = r * nx + c, e = a + nx + 1, b = a + 1, d = a + nx;
      hit((g.x[b]! + g.x[d]!) / 2, (g.y[b]! + g.y[d]!) / 2);
      hit((g.x[a]! + g.x[b]!) / 2, (g.y[a]! + g.y[b]!) / 2);
      hit(g.x[e]!, (g.y[e]! + g.y[b]!) / 2);
    }
    const xmin = g.x[0]!, xmax = g.x[nx - 1]!, ymin = g.y[0]!, ymax = g.y[(ny - 1) * nx]!;
    for (const [x, y] of [[xmin - 0.01, ymin + 1], [xmax + 0.01, ymin + 1], [xmin + 1, ymin - 0.01], [xmin + 1, ymax + 0.01], [xmin - 5, ymax + 5]]) {
      expect(triangleHeightAt(index, x!, y!), `(${x}, ${y})`).toBeNull();
    }
  });

  it('indexes a 600000-face mesh, reports the time and keeps lookups fast and exact', () => {
    const g = gridMesh(600, 500, 0.5, [91000, 7000000]);
    expect(g.flatFaces.length / 3).toBe(600000);
    const vertices: VerticesResponse = { x: g.x, y: g.y, z: g.z, flatFaces: g.flatFaces };
    const started = performance.now();
    const index = buildTopoHeightIndex(vertices);
    const buildMs = performance.now() - started;
    const xmin = 91000, ymin = 7000000, width = 300, height = 250;
    let state = 987654321;
    const random = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
    const queryStarted = performance.now();
    for (let i = 0; i < 20000; i++) {
      const x = xmin + random() * width, y = ymin + random() * height;
      const value = triangleHeightAt(index, x, y);
      expect(value).not.toBeNull();
      if (Math.abs(value! - (5 + 2 * x + 3 * y)) > 1e-6) throw new Error(`altura incorrecta en (${x}, ${y})`);
    }
    const queryMs = performance.now() - queryStarted;
    console.info(`[F4.12] índice de 600000 caras: ${buildMs.toFixed(0)} ms; 20000 consultas: ${queryMs.toFixed(0)} ms`);
    // Bordes: esquinas, puntos medios del contorno y una arista compartida.
    for (const [x, y] of [[xmin, ymin], [xmin + width, ymin], [xmin, ymin + height], [xmin + width, ymin + height],
      [xmin + 150.25, ymin], [xmin + 150.25, ymin + height], [xmin, ymin + 125.25], [xmin + width, ymin + 125.25], [xmin + 10.25, ymin + 10.25]]) {
      const value = triangleHeightAt(index, x!, y!);
      expect(value, `(${x}, ${y})`).not.toBeNull();
      expect(Math.abs(value! - (5 + 2 * x! + 3 * y!))).toBeLessThan(1e-6);
    }
    expect(triangleHeightAt(index, xmin - 0.01, ymin + 10)).toBeNull();
    expect(triangleHeightAt(index, xmin + width + 0.01, ymin + 10)).toBeNull();
    expect(triangleHeightAt(index, xmin + 10, ymin + height + 0.01)).toBeNull();
    expect(heightAt(index, xmin + 10.1, ymin + 10.1)).toBeCloseTo(5 + 2 * (xmin + 10.1) + 3 * (ymin + 10.1), 6);
    expect(buildMs).toBeLessThan(15000); // tope holgado; el valor real se anota arriba
    expect(queryMs).toBeLessThan(15000);
  });
});

// --- H7c (W7-05): arista oblicua en UTM; triangleHeightAt con 1e-9 y heightAt heredado con 1e-10 ---

const UTM_X0 = 300000.123456789;
const UTM_Y0 = 7000000.987654321;
/** Plano de referencia: z afín en (x, y), con x ≈ 3·10⁵ m e y ≈ 7·10⁶ m. */
const utmPlane = (x: number, y: number) => 100 + 0.25 * (x - UTM_X0) - 0.5 * (y - UTM_Y0);

/** Retícula de triángulos de 0,4 m girada `theta` rad (aristas oblicuas), en coordenadas UTM. */
function obliqueUtmMesh(cols: number, rows: number, theta: number) {
  const h = 0.4;
  const ex = [h * Math.cos(theta), h * Math.sin(theta)];
  const ey = [-h * Math.sin(theta), h * Math.cos(theta)];
  const nx = cols + 1, ny = rows + 1;
  const x = new Float64Array(nx * ny), y = new Float64Array(nx * ny), z = new Float64Array(nx * ny);
  for (let r = 0; r < ny; r++) for (let c = 0; c < nx; c++) {
    const i = r * nx + c;
    x[i] = UTM_X0 + c * ex[0]! + r * ey[0]!;
    y[i] = UTM_Y0 + c * ex[1]! + r * ey[1]!;
    z[i] = utmPlane(x[i]!, y[i]!);
  }
  const flatFaces = new Uint32Array(cols * rows * 6);
  let k = 0;
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    const a = r * nx + c, b = a + 1, d = a + nx, e = d + 1;
    flatFaces.set([a, b, d, b, e, d], k);
    k += 6;
  }
  return { x, y, z, flatFaces, nx };
}

/** Aristas compartidas por dos caras (diagonales de celda y aristas internas), como pares de vértices. */
function sharedEdges(cols: number, rows: number, nx: number): [number, number][] {
  const id = (c: number, r: number) => r * nx + c;
  const edges: [number, number][] = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    edges.push([id(c + 1, r), id(c, r + 1)]); // diagonal: dentro de la celda
    if (r > 0) edges.push([id(c, r), id(c + 1, r)]); // compartida con la celda de abajo
    if (c > 0) edges.push([id(c, r), id(c, r + 1)]); // compartida con la celda de la izquierda
  }
  return edges;
}

/** Mínimo de (u, v, 1 - u - v) de (x, y) respecto del triángulo (a, b, d); negativo = fuera. */
function barycentricFloor(g: { x: Float64Array; y: Float64Array }, a: number, b: number, d: number, x: number, y: number): number {
  const ax = g.x[a]!, ay = g.y[a]!;
  const bx = g.x[b]! - ax, by = g.y[b]! - ay, cx = g.x[d]! - ax, cy = g.y[d]! - ay;
  const den = bx * cy - by * cx;
  const dx = x - ax, dy = y - ay;
  const u = (dx * cy - dy * cx) / den, v = (bx * dy - by * dx) / den;
  return Math.min(u, v, 1 - u - v);
}

/**
 * Punto del contorno inferior, desplazado en pasos de un ULP (2^-34 en x, 2^-30 en y, por la magnitud UTM)
 * hacia fuera de la malla, con violación baricéntrica en (1e-10, 1e-9]: la tolerancia previa lo rechazaba.
 */
function contourPointAtRoundingLimit(g: { x: Float64Array; y: Float64Array; nx: number }, cols: number): [number, number] | null {
  for (let c = 0; c < cols; c++) {
    const a = c, b = c + 1, d = g.nx + c;
    for (const t of [0.5, 0.3, 0.7]) {
      const x0 = g.x[a]! + t * (g.x[b]! - g.x[a]!), y0 = g.y[a]! + t * (g.y[b]! - g.y[a]!);
      for (let kx = -4; kx <= 4; kx++) for (let ky = -4; ky <= 4; ky++) {
        const x = x0 + kx * 2 ** -34, y = y0 + ky * 2 ** -30;
        const floor = barycentricFloor(g, a, b, d, x, y);
        if (floor < -1e-10 && floor > -1e-9) return [x, y];
      }
    }
  }
  return null;
}

/** Copia de la búsqueda previa a H7c (tolerancia 1e-10 en `heightAt`, respaldo al vértice más cercano). */
function legacyHeightAt(index: TopoHeightIndex, x: number, y: number): number {
  const { vertices, xmin, ymin, cellX, cellY, columns, rows, cellStart, cellFaces, largeFaces, flat } = index;
  const faceVertices = (f: number): [number, number, number] => (flat
    ? [flat[3 * f]!, flat[3 * f + 1]!, flat[3 * f + 2]!]
    : [index.faces[f]![0]!, index.faces[f]![1]!, index.faces[f]![2]!]);
  const inside = (f: number): number | null => {
    const [a, b, c] = faceVertices(f);
    const ax = vertices.x[a]!, ay = vertices.y[a]!;
    const bx = vertices.x[b]! - ax, by = vertices.y[b]! - ay, cx = vertices.x[c]! - ax, cy = vertices.y[c]! - ay;
    const den = bx * cy - by * cx;
    if (den === 0) return null;
    const dx = x - ax, dy = y - ay;
    const u = (dx * cy - dy * cx) / den, v = (bx * dy - by * dx) / den;
    if (u < -1e-10 || v < -1e-10 || u + v > 1 + 1e-10) return null;
    return vertices.z[a]! * (1 - u - v) + vertices.z[b]! * u + vertices.z[c]! * v;
  };
  let chosen = Infinity;
  let height: number | null = null;
  const col = Math.floor((x - xmin) / cellX), row = Math.floor((y - ymin) / cellY);
  if (col >= 0 && col <= columns && row >= 0 && row <= rows) {
    const cell = Math.min(row, rows - 1) * columns + Math.min(col, columns - 1);
    for (let k = cellStart[cell]!; k < cellStart[cell + 1]! && height === null; k++) {
      const value = inside(cellFaces[k]!);
      if (value !== null) { chosen = cellFaces[k]!; height = value; }
    }
  }
  for (const f of largeFaces) {
    if (f >= chosen) break;
    const value = inside(f);
    if (value !== null) { chosen = f; height = value; break; }
  }
  if (height !== null) return height;
  let best = Infinity, nearest = 0;
  for (let i = 0; i < vertices.x.length; i++) {
    const distance = (vertices.x[i]! - x) ** 2 + (vertices.y[i]! - y) ** 2;
    if (distance < best) { best = distance; nearest = vertices.z[i]!; }
  }
  return nearest;
}

const SHARED_T = [0.5, 0.1, 0.25, 0.75, 0.9];

describe('oblique UTM edges (H7c)', () => {
  it('triangleHeightAt never returns null on oblique shared edges in UTM coordinates', () => {
    const cols = 30, rows = 25;
    const g = obliqueUtmMesh(cols, rows, 0.6);
    const index = buildTopoHeightIndex({ x: g.x, y: g.y, z: g.z, flatFaces: g.flatFaces });
    let probes = 0;
    for (const [p, q] of sharedEdges(cols, rows, g.nx)) for (const t of SHARED_T) {
      const x = g.x[p]! + t * (g.x[q]! - g.x[p]!), y = g.y[p]! + t * (g.y[q]! - g.y[p]!);
      const value = triangleHeightAt(index, x, y);
      expect(value, `arista ${p}-${q}, t=${t}`).not.toBeNull();
      expect(Math.abs(value! - utmPlane(x, y))).toBeLessThan(1e-6);
      probes++;
    }
    expect(probes).toBeGreaterThan(5000);
  });

  it('keeps a contour point at the rounding limit inside its face (tolerance 1e-9)', () => {
    const cols = 30, rows = 25;
    const g = obliqueUtmMesh(cols, rows, 0.6);
    const index = buildTopoHeightIndex({ x: g.x, y: g.y, z: g.z, flatFaces: g.flatFaces });
    const point = contourPointAtRoundingLimit(g, cols);
    expect(point, 'punto del contorno con violación en (1e-10, 1e-9]').not.toBeNull();
    const [x, y] = point!;
    const value = triangleHeightAt(index, x, y);
    expect(value).not.toBeNull();
    expect(Math.abs(value! - utmPlane(x, y))).toBeLessThan(1e-6);
    expect(heightAt(index, x, y)).toBe(legacyHeightAt(index, x, y));
  });

  it('keeps heightAt identical to the previous 1e-10 search on edges, contour, outside and random points', () => {
    const cols = 30, rows = 25;
    const g = obliqueUtmMesh(cols, rows, 0.6);
    const index = buildTopoHeightIndex({ x: g.x, y: g.y, z: g.z, flatFaces: g.flatFaces });
    const probes: [number, number][] = [];
    for (const [p, q] of sharedEdges(cols, rows, g.nx)) for (const t of SHARED_T) {
      probes.push([g.x[p]! + t * (g.x[q]! - g.x[p]!), g.y[p]! + t * (g.y[q]! - g.y[p]!)]);
    }
    const contour = contourPointAtRoundingLimit(g, cols);
    if (contour) probes.push(contour);
    const xmin = UTM_X0, ymin = UTM_Y0;
    probes.push([xmin - 0.2, ymin + 0.5], [xmin + 5, ymin - 0.2], [xmin - 3, ymin - 3], [xmin + 100, ymin + 100]);
    let state = 424242;
    const random = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let i = 0; i < 400; i++) probes.push([xmin - 1 + random() * 12, ymin - 1 + random() * 12]);
    for (const [x, y] of probes) expect(heightAt(index, x, y), `(${x}, ${y})`).toBe(legacyHeightAt(index, x, y));
  });
});
