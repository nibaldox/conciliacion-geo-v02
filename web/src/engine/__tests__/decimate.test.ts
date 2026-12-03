// @vitest-environment node
/**
 * F4.1 — decimado de malla en TypeScript puro con `meshoptimizer` (sin wasm del motor).
 *
 * Las mallas son sintéticas y deterministas (rejillas con relieve). El p95 de F4.S1
 * (0,19 m a 600 000 caras con la topo real) no se afirma aquí: se mide en F6.5a.
 * La prueba de regresión por hash fija la salida de `meshoptimizer` ~1.1.1 (F4.S1b:
 * 1.1.1 y 1.3.0 dan la misma malla bit a bit).
 */

import { createHash } from 'node:crypto';
import { MeshoptSimplifier } from 'meshoptimizer';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EngineError, type DecimatedMesh } from '../contract';
import { decimateMesh } from '../decimate';

interface Mesh {
  positions: Float64Array;
  indices: Uint32Array;
}

interface GridOptions {
  x0?: number;
  y0?: number;
  dx?: number;
  zAt?: (i: number, j: number) => number;
}

/** Rejilla nx × ny de vértices (2·(nx-1)·(ny-1) caras), `i` crece en x y `j` en y. */
function makeGrid(nx: number, ny: number, o: GridOptions = {}): Mesh {
  const { x0 = 0, y0 = 0, dx = 1, zAt = (i, j) => 0.5 * Math.sin(0.3 * i) + 0.3 * Math.cos(0.2 * j) } = o;
  const positions = new Float64Array(nx * ny * 3);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const v = (j * nx + i) * 3;
      positions[v] = x0 + i * dx;
      positions[v + 1] = y0 + j * dx;
      positions[v + 2] = zAt(i, j);
    }
  }
  const indices = new Uint32Array((nx - 1) * (ny - 1) * 6);
  let k = 0;
  for (let j = 0; j < ny - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const a = j * nx + i;
      const b = a + 1;
      const c = a + nx;
      const d = c + 1;
      indices[k++] = a;
      indices[k++] = b;
      indices[k++] = d;
      indices[k++] = a;
      indices[k++] = d;
      indices[k++] = c;
    }
  }
  return { positions, indices };
}

const nFaces = (m: DecimatedMesh) => m.faces.length / 3;

function assertWellFormed(m: DecimatedMesh): void {
  expect(m.x.length).toBe(m.y.length);
  expect(m.x.length).toBe(m.z.length);
  expect(m.faces.length % 3).toBe(0);
  for (const arr of [m.x, m.y, m.z]) {
    for (let i = 0; i < arr.length; i++) {
      if (!Number.isFinite(arr[i])) throw new Error(`coordenada no finita en ${i}`);
    }
  }
  for (let i = 0; i < m.faces.length; i++) {
    if (m.faces[i] >= m.x.length) throw new Error(`índice fuera de rango en ${i}`);
  }
}

/** Intersección triángulo–rectángulo cerrado, independiente de la implementación. */
function triangleTouchesBox(t: [number, number][], box: [number, number, number, number]): boolean {
  const [xmin, ymin, xmax, ymax] = box;
  const inBox = ([x, y]: [number, number]) => x >= xmin && x <= xmax && y >= ymin && y <= ymax;
  if (t.some(inBox)) return true;
  const cross = (o: [number, number], a: [number, number], b: [number, number]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const corners: [number, number][] = [[xmin, ymin], [xmax, ymin], [xmax, ymax], [xmin, ymax]];
  const inTri = (p: [number, number]) => {
    const d = [cross(t[0], t[1], p), cross(t[1], t[2], p), cross(t[2], t[0], p)];
    return d.every((v) => v >= 0) || d.every((v) => v <= 0);
  };
  if (corners.some(inTri)) return true;
  const segs = (a: [number, number], b: [number, number], c: [number, number], d: [number, number]) => {
    const d1 = cross(c, d, a);
    const d2 = cross(c, d, b);
    const d3 = cross(a, b, c);
    const d4 = cross(a, b, d);
    return d1 * d2 <= 0 && d3 * d4 <= 0 && !(d1 === 0 && d2 === 0);
  };
  for (let e = 0; e < 3; e++) {
    for (let c = 0; c < 4; c++) {
      if (segs(t[e], t[(e + 1) % 3], corners[c], corners[(c + 1) % 4])) return true;
    }
  }
  return false;
}

function facesOf(m: Mesh): [number, number][][] {
  const out: [number, number][][] = [];
  for (let f = 0; f < m.indices.length; f += 3) {
    out.push([0, 1, 2].map((k) => {
      const v = m.indices[f + k] * 3;
      return [m.positions[v], m.positions[v + 1]] as [number, number];
    }));
  }
  return out;
}

function decimatedFaces(m: DecimatedMesh): [number, number][][] {
  const out: [number, number][][] = [];
  for (let f = 0; f < m.faces.length; f += 3) {
    out.push([0, 1, 2].map((k) => [m.x[m.faces[f + k]], m.y[m.faces[f + k]]] as [number, number]));
  }
  return out;
}

function sha256OfMesh(m: DecimatedMesh): string {
  const n = m.x.length;
  const buf = new ArrayBuffer(n * 3 * 8 + m.faces.length * 4);
  const dv = new DataView(buf);
  let off = 0;
  for (let i = 0; i < n; i++) {
    dv.setFloat64(off, m.x[i], true);
    dv.setFloat64(off + 8, m.y[i], true);
    dv.setFloat64(off + 16, m.z[i], true);
    off += 24;
  }
  for (let i = 0; i < m.faces.length; i++) {
    dv.setUint32(off, m.faces[i], true);
    off += 4;
  }
  return createHash('sha256').update(new Uint8Array(buf)).digest('hex');
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('decimateMesh', () => {
  it('devuelve ≤ maxFaces caras, índices válidos y sin NaN (40 000 caras → 10 000)', async () => {
    const mesh = makeGrid(142, 142); // 39 762 caras
    expect(mesh.indices.length / 3).toBeGreaterThan(39_000);
    const out = await decimateMesh(mesh, { maxFaces: 10_000 });
    assertWellFormed(out);
    expect(nFaces(out)).toBeGreaterThan(0);
    expect(nFaces(out)).toBeLessThanOrEqual(10_000);
    expect(out.x).toBeInstanceOf(Float64Array);
    expect(out.faces).toBeInstanceOf(Uint32Array);
  });

  it('con malla ≤ maxFaces devuelve la misma geometría (sin simplificar)', async () => {
    const mesh = makeGrid(20, 20, { x0: 91_000.5, y0: 20_000.25 });
    const nf = mesh.indices.length / 3;
    const out = await decimateMesh(mesh, { maxFaces: nf });
    assertWellFormed(out);
    expect(nFaces(out)).toBe(nf);
    expect(out.x.length).toBe(mesh.positions.length / 3);
    for (let i = 0; i < out.x.length; i++) {
      expect(out.x[i]).toBe(mesh.positions[3 * i]);
      expect(out.y[i]).toBe(mesh.positions[3 * i + 1]);
      expect(out.z[i]).toBe(mesh.positions[3 * i + 2]);
    }
    expect(Array.from(out.faces)).toEqual(Array.from(mesh.indices));
  });

  it('no modifica los buffers de entrada', async () => {
    const mesh = makeGrid(60, 60);
    const p = mesh.positions.slice();
    const ix = mesh.indices.slice();
    await decimateMesh(mesh, { maxFaces: 1_000 });
    expect(mesh.positions).toEqual(p);
    expect(mesh.indices).toEqual(ix);
  });

  it('compacta los vértices que no usa ninguna cara', async () => {
    const mesh = makeGrid(5, 5);
    const extra = new Float64Array(mesh.positions.length + 6);
    extra.set(mesh.positions);
    extra.set([1e6, 1e6, 5, 2e6, 2e6, 7], mesh.positions.length);
    const out = await decimateMesh({ positions: extra, indices: mesh.indices }, { maxFaces: 100 });
    expect(out.x.length).toBe(25);
    assertWellFormed(out);
  });

  it('mallas con origen lejano: las posiciones se conservan (error ≤ 1 mm)', async () => {
    for (const [x0, y0] of [[91_000, 20_000], [91_000, 10_000_000]]) {
      const mesh = makeGrid(120, 120, { x0, y0 });
      const out = await decimateMesh(mesh, { maxFaces: 3_000 });
      assertWellFormed(out);
      expect(nFaces(out)).toBeLessThanOrEqual(3_000);
      const zByXy = new Map<string, number>();
      for (let v = 0; v < mesh.positions.length; v += 3) {
        zByXy.set(`${mesh.positions[v]},${mesh.positions[v + 1]}`, mesh.positions[v + 2]);
      }
      for (let i = 0; i < out.x.length; i++) {
        const z = zByXy.get(`${out.x[i]},${out.y[i]}`);
        expect(z).toBeDefined();
        expect(Math.abs(out.z[i] - (z as number))).toBeLessThanOrEqual(1e-3);
      }
    }
  });

  it('el recentrado hace que el origen no cambie la simplificación', async () => {
    // Traslaciones enteras (exactas en f64): sin recentrar, f32 a y ≈ 1·10⁷ m
    // (resolución ≈ 1 m) deformaría la malla y los índices serían distintos.
    const near = makeGrid(120, 120, { x0: 0, y0: 0 });
    const far = makeGrid(120, 120, { x0: 91_000, y0: 10_000_000 });
    const a = await decimateMesh(near, { maxFaces: 3_000 });
    const b = await decimateMesh(far, { maxFaces: 3_000 });
    expect(nFaces(b)).toBe(nFaces(a));
    expect(Array.from(b.faces)).toEqual(Array.from(a.faces));
    for (let i = 0; i < a.x.length; i++) {
      expect(b.x[i] - 91_000).toBe(a.x[i]);
      expect(b.y[i] - 10_000_000).toBe(a.y[i]);
      expect(b.z[i]).toBe(a.z[i]);
    }
  });

  describe('roi', () => {
    const mesh = makeGrid(60, 60, { x0: 91_000, y0: 20_000 });
    const all = facesOf(mesh);

    it('conserva exactamente las caras que intersecan la caja (sin simplificar si caben)', async () => {
      const roi: [number, number, number, number] = [91_010.5, 20_010.5, 91_020.25, 20_018.75];
      const expected = all.filter((t) => triangleTouchesBox(t, roi)).length;
      expect(expected).toBeGreaterThan(0);
      expect(expected).toBeLessThan(all.length);
      const out = await decimateMesh(mesh, { maxFaces: 100_000, roi });
      assertWellFormed(out);
      expect(nFaces(out)).toBe(expected);
      for (const t of decimatedFaces(out)) expect(triangleTouchesBox(t, roi)).toBe(true);
      // Las caras no se parten: cada vértice de salida existe en la entrada.
      const keys = new Set<string>();
      for (let v = 0; v < mesh.positions.length; v += 3) keys.add(`${mesh.positions[v]},${mesh.positions[v + 1]}`);
      for (let i = 0; i < out.x.length; i++) expect(keys.has(`${out.x[i]},${out.y[i]}`)).toBe(true);
    });

    it('con roi y más caras que maxFaces simplifica solo la parte dentro de la caja', async () => {
      const roi: [number, number, number, number] = [91_005, 20_005, 91_050, 20_050];
      const inside = all.filter((t) => triangleTouchesBox(t, roi)).length;
      const maxFaces = Math.floor(inside / 3);
      const out = await decimateMesh(mesh, { maxFaces, roi });
      assertWellFormed(out);
      expect(nFaces(out)).toBeGreaterThan(0);
      expect(nFaces(out)).toBeLessThanOrEqual(maxFaces);
      // Tras simplificar, una cara nueva puede salirse de la caja, pero sus vértices
      // son siempre vértices de caras que intersecaban el ROI.
      const allowed = new Set<string>();
      for (const t of all.filter((f) => triangleTouchesBox(f, roi))) for (const [x, y] of t) allowed.add(`${x},${y}`);
      for (let i = 0; i < out.x.length; i++) expect(allowed.has(`${out.x[i]},${out.y[i]}`)).toBe(true);
    });

    it('un roi sin caras devuelve una malla vacía válida', async () => {
      const out = await decimateMesh(mesh, { maxFaces: 1_000, roi: [0, 0, 10, 10] });
      expect(out.x.length).toBe(0);
      expect(out.y.length).toBe(0);
      expect(out.z.length).toBe(0);
      expect(out.faces.length).toBe(0);
      const inverted = await decimateMesh(mesh, { maxFaces: 1_000, roi: [91_020, 20_020, 91_010, 20_010] });
      expect(inverted.faces.length).toBe(0);
    });

    it('un roi no finito lanza EngineError', async () => {
      await expect(decimateMesh(mesh, { maxFaces: 1_000, roi: [0, 0, Number.NaN, 1] })).rejects.toMatchObject({
        name: 'EngineError',
        code: 'internal',
      });
    });
  });

  describe('entradas inválidas', () => {
    const base = () => makeGrid(5, 5);

    it('coordenadas no finitas → non_finite_coordinates', async () => {
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const m = base();
        m.positions[7] = bad;
        const err = await decimateMesh(m, { maxFaces: 10 }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(EngineError);
        expect((err as EngineError).code).toBe('non_finite_coordinates');
      }
    });

    it('índices fuera de rango o buffers mal formados → invalid_stl', async () => {
      const m = base();
      m.indices[4] = 25;
      await expect(decimateMesh(m, { maxFaces: 10 })).rejects.toMatchObject({ code: 'invalid_stl' });
      const odd = base();
      await expect(
        decimateMesh({ positions: odd.positions.subarray(0, 74), indices: odd.indices }, { maxFaces: 10 }),
      ).rejects.toMatchObject({ code: 'invalid_stl' });
      await expect(
        decimateMesh({ positions: odd.positions, indices: odd.indices.subarray(0, 10) }, { maxFaces: 10 }),
      ).rejects.toMatchObject({ code: 'invalid_stl' });
    });

    it('maxFaces < 1 o NaN → internal', async () => {
      for (const maxFaces of [0, -5, 0.5, Number.NaN]) {
        const err = await decimateMesh(base(), { maxFaces }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(EngineError);
        expect((err as EngineError).code).toBe('internal');
      }
    });

    it('una malla vacía devuelve una malla vacía', async () => {
      const out = await decimateMesh({ positions: new Float64Array(0), indices: new Uint32Array(0) }, { maxFaces: 10 });
      expect(out.x.length + out.faces.length).toBe(0);
    });
  });

  describe('garantía ≤ maxFaces', () => {
    it('si simplify deja de más, recurre a simplifySloppy', async () => {
      const mesh = makeGrid(60, 60);
      const real = MeshoptSimplifier.simplify.bind(MeshoptSimplifier);
      vi.spyOn(MeshoptSimplifier, 'simplify').mockImplementation((idx, pos, stride) => real(idx, pos, stride, idx.length, 1e9, ['ErrorAbsolute']));
      const sloppy = vi.spyOn(MeshoptSimplifier, 'simplifySloppy');
      const out = await decimateMesh(mesh, { maxFaces: 500 });
      expect(sloppy).toHaveBeenCalledTimes(1);
      assertWellFormed(out);
      expect(nFaces(out)).toBeLessThanOrEqual(500);
    });

    it('si ni simplifySloppy basta, lanza EngineError internal', async () => {
      const mesh = makeGrid(60, 60);
      const real = MeshoptSimplifier.simplify.bind(MeshoptSimplifier);
      vi.spyOn(MeshoptSimplifier, 'simplify').mockImplementation((idx, pos, stride) => real(idx, pos, stride, idx.length, 1e9, ['ErrorAbsolute']));
      vi.spyOn(MeshoptSimplifier, 'simplifySloppy').mockImplementation((idx) => [idx.slice(), 0]);
      await expect(decimateMesh(mesh, { maxFaces: 500 })).rejects.toMatchObject({ code: 'internal' });
    });
  });

  it('informa (sin aserción estricta) los puntos de borde sin triángulo tras simplificar sin LockBorder', async () => {
    const n = 143;
    const mesh = makeGrid(n, n);
    const out = await decimateMesh(mesh, { maxFaces: 5_000 });
    const tris = decimatedFaces(out);
    const side = n - 1;
    const pts: [number, number][] = [];
    for (let k = 0; k < 100; k++) {
      const t = (k + 0.37) / 100 * side;
      pts.push([t, 0], [side, t], [side - t, side], [0, side - t]);
    }
    const inside = (p: [number, number], t: [number, number][]) => {
      const cr = (a: [number, number], b: [number, number]) => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
      const d = [cr(t[0], t[1]), cr(t[1], t[2]), cr(t[2], t[0])];
      return d.every((v) => v >= -1e-9) || d.every((v) => v <= 1e-9);
    };
    let uncovered = 0;
    for (const p of pts) if (!tris.some((t) => inside(p, t))) uncovered++;
    console.info(`[F4.1] puntos de borde sin triángulo: ${uncovered} de ${pts.length} (${nFaces(out)} caras)`);
    expect(uncovered).toBeGreaterThanOrEqual(0);
  });

  it('regresión de versión: hash de la malla simplificada de una malla fija (meshoptimizer ~1.1.1)', async () => {
    // Malla fija: rejilla 40×40 (3 042 caras), z = 0,5·sin(0,3·i) + 0,3·cos(0,2·j), origen lejano.
    const mesh = makeGrid(40, 40, { x0: 91_000, y0: 20_000 });
    expect(mesh.indices.length / 3).toBe(3_042);
    const out = await decimateMesh(mesh, { maxFaces: 1_000 });
    assertWellFormed(out);
    expect(nFaces(out)).toBeLessThanOrEqual(1_000);
    // Si cambia la versión transitiva de meshoptimizer o su salida, esta constante falla:
    // revisar el cambio antes de aceptarlo.
    expect(sha256OfMesh(out)).toBe('f72cf5b835c6348472e64ff4797b2bf799c9559cc2e1ad55f4c299a47738ad0b');
  });
});
