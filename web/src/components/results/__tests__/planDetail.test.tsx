// @vitest-environment jsdom
/**
 * Regresiones de la planta tras a0a5e03: (1) el dibujo se recorta al rectángulo de la
 * proyección, como el lienzo de 1526a6f; (2) con zoom se genera una imagen de DETALLE
 * del área visible (con debounce, cancelación y caché); (3) el troceo usa un
 * presupuesto menor y espera fotogramas reales.
 */
import { render, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PLAN_DETAIL_CACHE_SIZE, PLAN_DETAIL_DEBOUNCE_MS, PLAN_DETAIL_MIN_ZOOM, PLAN_RASTER_FACES_PER_SLICE, PLAN_RASTER_MAX_SIDE, PLAN_RASTER_SLICE_MS,
  createMeshRaster, placeMeshRaster, planDetailRequest, useSurfaceRaster, type PlanViewFrame, type Projection,
} from '../planGeometry';
import { PlanSurfaceImage } from '../PlanSurfaceImage';

type Mesh = Parameters<typeof createMeshRaster>[0];

interface Stats { fills: number; canvases: { width: number; height: number }[]; toBlob: number; blobSizes: { width: number; height: number }[]; revoked: string[]; urls: number; points: [number, number][] }

function installFakeCanvas() {
  const stats: Stats = { fills: 0, canvases: [], toBlob: 0, blobSizes: [], revoked: [], urls: 0, points: [] };
  const context = {
    save() {}, restore() {}, beginPath() {}, rect() {}, clip() {}, closePath() {}, fillRect() {}, lineTo() {},
    moveTo(x: number, y: number) { stats.points.push([x, y]); },
    fill() { stats.fills++; },
    fillStyle: '',
  };
  const element = document.createElement.bind(document);
  const create = vi.spyOn(document, 'createElement').mockImplementation(((name: string) => {
    if (name !== 'canvas') return element(name);
    const canvas = { width: 0, height: 0, getContext: () => context, toBlob: (callback: BlobCallback) => { stats.toBlob++; stats.blobSizes.push({ width: canvas.width, height: canvas.height }); callback(new Blob(['png'])); } };
    stats.canvases.push(canvas);
    return canvas;
  }) as typeof document.createElement);
  Object.defineProperty(URL, 'createObjectURL', { value: vi.fn(() => `blob:${++stats.urls}`), configurable: true });
  Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn((url: string) => { stats.revoked.push(url); }), configurable: true });
  return { stats, restore: () => create.mockRestore() };
}

/** `faceCount` triángulos sobre un cuadrado de 4000 × 4000 (los vértices 0..3 son las esquinas). */
function squareMesh(faceCount: number, side = 4000): Mesh {
  const flatFaces = new Uint32Array(faceCount * 3);
  for (let i = 0; i < faceCount; i++) { flatFaces[3 * i] = 0; flatFaces[3 * i + 1] = 1; flatFaces[3 * i + 2] = 2; }
  return { x: Float64Array.from([0, side, 0, side]), y: Float64Array.from([0, 0, side, side]), z: Float64Array.from([0, 1, 2, 3]), flatFaces };
}

/** Proyección del encuadre «Superficie completa» de una malla de 4000 × 4000: 960 de ancho útil en 1000 × 600. */
const projection: Projection = { width: 1000, height: 600, xMin: 0, yMin: 0, xMax: 4000, yMax: 4000, scale: 560 / 4000, left: 220, top: 20 };
const frameOf = (over: Partial<PlanViewFrame> = {}): PlanViewFrame => ({ x: 400, y: 200, width: 1000 / 4, height: 600 / 4, zoom: 4, pixelsPerUnit: 1.6, ...over });

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('recorte al rectángulo de la proyección (1526a6f)', () => {
  it('placeMeshRaster entrega el mismo rectángulo que el lienzo de 1526a6f: left, top, (xMax − xMin) × scale, (yMax − yMin) × scale', async () => {
    const { restore } = installFakeCanvas();
    try {
      const raster = await createMeshRaster({ x: [1000, 5000, 1000], y: [200, 200, 2200], z: [0, 1, 2], flatFaces: new Uint32Array([0, 1, 2]) } as Mesh);
      const focused: Projection = { width: 1000, height: 600, xMin: 1500, yMin: 400, xMax: 3000, yMax: 1400, scale: 0.6, left: 50, top: 80 };
      const placed = placeMeshRaster(raster!, focused);
      expect(placed.clip).toEqual({ x: 50, y: 80, width: (3000 - 1500) * 0.6, height: (1400 - 400) * 0.6 });
      // La imagen sigue cubriendo toda la malla (sobresale del recorte), que es lo que recorta.
      expect(placed.width).toBeCloseTo(4000 * 0.6, 9);
    } finally { restore(); }
  });

  it('PlanSurfaceImage recorta la imagen al rectángulo y la desplaza respecto de su origen', () => {
    const placement = { href: 'blob:1', x: -100, y: 10, width: 800, height: 500, clip: { x: 50, y: 80, width: 900, height: 600 } };
    const { container } = render(<svg><PlanSurfaceImage placement={placement} width={1000} height={600} /></svg>);
    const clip = container.querySelector('[data-slot="plan-surface-clip"]')!;
    expect(clip.tagName.toLowerCase()).toBe('svg');
    expect(clip.getAttribute('x')).toBe('50');
    expect(clip.getAttribute('y')).toBe('80');
    expect(clip.getAttribute('width')).toBe('900');
    expect(clip.getAttribute('height')).toBe('600');
    expect(clip.getAttribute('overflow')).toBe('hidden');
    const image = clip.querySelector('image')!;
    expect(image.getAttribute('x')).toBe('-150'); // −100 − 50
    expect(image.getAttribute('y')).toBe('-70'); // 10 − 80
    expect(image.getAttribute('width')).toBe('800');
  });

  it('dibuja el detalle sobre la imagen general, ambos dentro del recorte', () => {
    const placement = { href: 'blob:1', x: 0, y: 0, width: 800, height: 500, clip: { x: 10, y: 20, width: 700, height: 400 }, detail: { href: 'blob:2', x: 100, y: 120, width: 200, height: 100 } };
    const { container } = render(<svg><PlanSurfaceImage placement={placement} width={1000} height={600} /></svg>);
    const images = [...container.querySelectorAll('[data-slot="plan-surface-clip"] image')];
    expect(images.map((image) => image.getAttribute('href'))).toEqual(['blob:1', 'blob:2']);
    expect(images[1]!.getAttribute('x')).toBe('90');
    expect(images[1]!.getAttribute('y')).toBe('100');
  });

  it('sin imagen queda transparente y sin recorte propio', () => {
    const { container } = render(<svg><PlanSurfaceImage placement={null} width={1000} height={600} /></svg>);
    const image = container.querySelector('image')!;
    expect(image.getAttribute('opacity')).toBe('0');
  });
});

describe('planDetailRequest', () => {
  const overview = { bounds: [0, 0, 4000, 4000] as [number, number, number, number], width: PLAN_RASTER_MAX_SIDE };

  it('no pide detalle con zoom ≤ umbral y sí con zoom > umbral', () => {
    expect(PLAN_DETAIL_MIN_ZOOM).toBe(1.5);
    expect(planDetailRequest(projection, frameOf({ zoom: 1 }), overview)).toBeNull();
    expect(planDetailRequest(projection, frameOf({ zoom: 1.5 }), overview)).toBeNull();
    expect(planDetailRequest(projection, frameOf({ zoom: 1.6, width: 1000 / 1.6, height: 600 / 1.6, pixelsPerUnit: 4 }), overview)).not.toBeNull();
  });

  it('cubre el área visible, no sale de la malla ni pasa de PLAN_RASTER_MAX_SIDE', () => {
    const frame = frameOf({ zoom: 7.6, width: 1000 / 7.6, height: 600 / 7.6, x: 500, y: 250 });
    const request = planDetailRequest(projection, frame, overview)!;
    const [x0, y0, x1, y1] = request.bounds;
    // Área visible en coordenadas del mundo.
    const vx0 = (frame.x - projection.left) / projection.scale, vx1 = (frame.x + frame.width - projection.left) / projection.scale;
    const vy1 = 4000 - (frame.y - projection.top) / projection.scale, vy0 = 4000 - (frame.y + frame.height - projection.top) / projection.scale;
    expect(x0).toBeLessThanOrEqual(vx0); expect(x1).toBeGreaterThanOrEqual(vx1);
    expect(y0).toBeLessThanOrEqual(vy0); expect(y1).toBeGreaterThanOrEqual(vy1);
    expect(x0).toBeGreaterThanOrEqual(0); expect(y1).toBeLessThanOrEqual(4000);
    // Es un recorte pequeño de la malla (no la malla entera) y no pasa del tope.
    expect(x1 - x0).toBeLessThan(0.3 * 4000);
    expect(Math.max(request.width, request.height)).toBeLessThanOrEqual(PLAN_RASTER_MAX_SIDE);
  });

  it('con zoom máximo queda al menos tan nítido como antes (≥ 1 px/unidad) y más que la imagen general (0,5 px/unidad)', () => {
    const request = planDetailRequest(projection, frameOf({ zoom: 7.6, width: 1000 / 7.6, height: 600 / 7.6, x: 500, y: 250, pixelsPerUnit: 1.6 }), overview)!;
    const pxPerUnit = request.width / (request.bounds[2] - request.bounds[0]);
    expect(pxPerUnit).toBeGreaterThanOrEqual(1);
    expect(pxPerUnit).toBeGreaterThan(overview.width / 4000);
  });

  it('usa la resolución de pantalla × devicePixelRatio (con tope)', () => {
    const low = planDetailRequest(projection, frameOf({ zoom: 5, width: 1000 / 5, height: 600 / 5, pixelsPerUnit: 1 }), overview)!;
    const high = planDetailRequest(projection, frameOf({ zoom: 5, width: 1000 / 5, height: 600 / 5, pixelsPerUnit: 2 }), overview)!;
    expect(high.width).toBeGreaterThan(low.width * 1.5);
  });

  it('redondea el encuadre: pequeños desplazamientos dan la misma petición y uno grande, otra', () => {
    const base = planDetailRequest(projection, frameOf({ x: 500 }), overview)!;
    const nudged = planDetailRequest(projection, frameOf({ x: 500.4, y: 200.3 }), overview)!;
    expect(nudged).toEqual(base);
    const moved = planDetailRequest(projection, frameOf({ x: 600 }), overview)!;
    expect(moved.bounds).not.toEqual(base.bounds);
  });

  it('no pide detalle si el área visible queda fuera de la superficie o no mejora la imagen general', () => {
    expect(planDetailRequest(projection, frameOf({ x: 5000, y: 5000 }), overview)).toBeNull();
    // Pantalla diminuta: el detalle no superaría los 0,5 px/unidad de la imagen general.
    expect(planDetailRequest(projection, frameOf({ pixelsPerUnit: 0.2 }), overview)).toBeNull();
  });
});

describe('detalle: debounce, cancelación y caché', () => {
  const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('sin zoom solo se rasteriza la imagen general', async () => {
    const { stats, restore } = installFakeCanvas();
    try {
      const mesh = squareMesh(20);
      const { result } = renderHook(() => useSurfaceRaster(mesh, projection, frameOf({ zoom: 1 })));
      await vi.waitFor(() => expect(result.current).not.toBeNull());
      await settle(PLAN_DETAIL_DEBOUNCE_MS + 60);
      expect(stats.canvases).toHaveLength(1);
      expect(result.current!.detail).toBeUndefined();
    } finally { restore(); }
  });

  it('con zoom pide el detalle solo tras el debounce, con la imagen general mientras tanto', async () => {
    const { stats, restore } = installFakeCanvas();
    try {
      const mesh = squareMesh(20);
      const frame = frameOf();
      const { result } = renderHook(() => useSurfaceRaster(mesh, projection, frame));
      await vi.waitFor(() => expect(result.current).not.toBeNull());
      const overview = result.current!;
      await settle(PLAN_DETAIL_DEBOUNCE_MS - 70);
      expect(stats.canvases).toHaveLength(1);
      expect(result.current!.detail).toBeUndefined();
      expect(result.current!.href).toBe(overview.href);
      await vi.waitFor(() => expect(result.current!.detail).toBeDefined());
      expect(stats.canvases).toHaveLength(2);
      expect(result.current!.href).toBe(overview.href);
      const request = planDetailRequest(projection, frame, { bounds: [0, 0, 4000, 4000], width: PLAN_RASTER_MAX_SIDE })!;
      expect(stats.blobSizes[1]).toEqual({ width: request.width, height: request.height });
    } finally { restore(); }
  });

  it('el detalle filtra las caras por la caja del área visible', async () => {
    const { stats, restore } = installFakeCanvas();
    try {
      // Dos triángulos: uno en la esquina (0..100) y otro lejos (3900..4000).
      const mesh: Mesh = {
        x: Float64Array.from([0, 100, 0, 3900, 4000, 3900]), y: Float64Array.from([0, 0, 100, 3900, 3900, 4000]), z: Float64Array.from([0, 1, 2, 3, 4, 5]),
        flatFaces: new Uint32Array([0, 1, 2, 3, 4, 5]),
      };
      const raster = await createMeshRaster(mesh);
      expect(raster).not.toBeNull();
      const fillsAfterOverview = stats.fills;
      expect(fillsAfterOverview).toBe(2);
      const { result } = renderHook(() => useSurfaceRaster(mesh, projection, frameOf({ x: 220 + 560 * 0.005, y: 20 + 560 * 0.93, zoom: 7.6, width: 1000 / 7.6, height: 600 / 7.6 })));
      await vi.waitFor(() => expect(result.current?.detail).toBeDefined());
      expect(stats.fills - fillsAfterOverview).toBe(1);
    } finally { restore(); }
  });

  it('cancela el dibujo del detalle al cambiar el encuadre', async () => {
    const { stats, restore } = installFakeCanvas();
    try {
      const mesh = squareMesh(10 * PLAN_RASTER_FACES_PER_SLICE);
      const first = frameOf({ x: 300 });
      const second = frameOf({ x: 450 });
      // Se espera a la imagen general con el hilo cooperando; después se frena el detalle en su primera cesión.
      const { result, rerender } = renderHook(({ frame }) => useSurfaceRaster(mesh, projection, frame), { initialProps: { frame: first } });
      await vi.waitFor(() => expect(result.current).not.toBeNull(), { timeout: 5000 });
      let yields = 0;
      let fillsAtSwitch = -1;
      vi.stubGlobal('scheduler', { yield: () => { if (++yields === 2) { fillsAtSwitch = stats.fills; rerender({ frame: second }); } return Promise.resolve(); } });
      await vi.waitFor(() => expect(fillsAtSwitch).toBeGreaterThan(0), { timeout: 5000 });
      await settle(40);
      // Tras el cambio no sigue dibujando el encuadre anterior: a lo sumo el tramo en curso.
      expect(stats.fills - fillsAtSwitch).toBeLessThanOrEqual(PLAN_RASTER_FACES_PER_SLICE);
      expect(stats.toBlob).toBe(1); // solo la imagen general
    } finally { restore(); }
  }, 15000);

  it('cachea por encuadre redondeado: volver a un encuadre ya dibujado no rasteriza de nuevo', async () => {
    const { stats, restore } = installFakeCanvas();
    try {
      const mesh = squareMesh(30);
      const a = frameOf({ x: 300 }), b = frameOf({ x: 450 });
      const { result, rerender } = renderHook(({ frame }) => useSurfaceRaster(mesh, projection, frame), { initialProps: { frame: a } });
      await vi.waitFor(() => expect(result.current?.detail).toBeDefined());
      const detailA = result.current!.detail!.href;
      rerender({ frame: b });
      await vi.waitFor(() => expect(result.current!.detail!.href).not.toBe(detailA));
      expect(stats.canvases).toHaveLength(3); // general + A + B
      rerender({ frame: frameOf({ x: 300.2 }) }); // redondea al mismo encuadre que A
      expect(result.current!.detail!.href).toBe(detailA);
      await settle(PLAN_DETAIL_DEBOUNCE_MS + 60);
      expect(stats.canvases).toHaveLength(3);
    } finally { restore(); }
  });

  it('desaloja los detalles más antiguos y revoca su URL', async () => {
    const { stats, restore } = installFakeCanvas();
    try {
      const mesh = squareMesh(5);
      const { result, rerender } = renderHook(({ frame }) => useSurfaceRaster(mesh, projection, frame), { initialProps: { frame: frameOf({ x: 230 }) } });
      await vi.waitFor(() => expect(result.current?.detail).toBeDefined());
      const seen = new Set<string>([result.current!.detail!.href]);
      for (let i = 1; i <= PLAN_DETAIL_CACHE_SIZE + 1; i++) {
        const previous = result.current!.detail!.href;
        rerender({ frame: frameOf({ x: 230 + 50 * i }) });
        await vi.waitFor(() => expect(result.current!.detail!.href).not.toBe(previous));
        seen.add(result.current!.detail!.href);
      }
      expect(seen.size).toBe(PLAN_DETAIL_CACHE_SIZE + 2);
      expect(stats.revoked.length).toBeGreaterThanOrEqual(1);
      expect(stats.revoked).not.toContain(result.current!.detail!.href);
    } finally { restore(); }
  }, 15000);

  it('al bajar el zoom por debajo del umbral deja solo la imagen general', async () => {
    const { restore } = installFakeCanvas();
    try {
      const mesh = squareMesh(5);
      const { result, rerender } = renderHook(({ frame }) => useSurfaceRaster(mesh, projection, frame), { initialProps: { frame: frameOf() } });
      await vi.waitFor(() => expect(result.current?.detail).toBeDefined());
      rerender({ frame: frameOf({ zoom: 1, x: 0, y: 0, width: 1000, height: 600 }) });
      expect(result.current).not.toBeNull();
      expect(result.current!.detail).toBeUndefined();
    } finally { restore(); }
  });
});

describe('presupuesto del troceo', () => {
  it('el presupuesto de tiempo por tramo es de 4–12 ms y el de caras es menor que el anterior (12 000)', () => {
    expect(PLAN_RASTER_SLICE_MS).toBeGreaterThanOrEqual(4);
    expect(PLAN_RASTER_SLICE_MS).toBeLessThanOrEqual(12);
    expect(PLAN_RASTER_FACES_PER_SLICE).toBeLessThan(12_000);
  });

  it('cada tramo cede al pasar PLAN_RASTER_SLICE_MS aunque no llegue al tope de caras', async () => {
    const { stats, restore } = installFakeCanvas();
    // Reloj falso: cada lectura avanza 2 ms.
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (clock += 2));
    const marks: number[] = [];
    vi.stubGlobal('requestAnimationFrame', undefined);
    vi.stubGlobal('scheduler', { yield: () => { marks.push(stats.fills); return Promise.resolve(); } });
    try {
      const faces = 4 * PLAN_RASTER_FACES_PER_SLICE;
      await createMeshRaster(squareMesh(faces, 1234));
      expect(stats.fills).toBe(faces);
      const drawn = [...marks, stats.fills].map((n, i, all) => n - (all[i - 1] ?? 0));
      expect(Math.max(...drawn)).toBeLessThan(PLAN_RASTER_FACES_PER_SLICE);
      expect(Math.max(...drawn)).toBeLessThanOrEqual(256 * (PLAN_RASTER_SLICE_MS / 2 + 2));
    } finally { restore(); }
  });

  it('tras ≈ un fotograma de trabajo acumulado espera un requestAnimationFrame real', async () => {
    const { stats, restore } = installFakeCanvas();
    let clock = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => (clock += 2));
    const raf = vi.fn((callback: FrameRequestCallback) => setTimeout(() => callback(0), 0) as unknown as number);
    vi.stubGlobal('requestAnimationFrame', raf);
    vi.stubGlobal('scheduler', { yield: () => Promise.resolve() });
    try {
      await createMeshRaster(squareMesh(3 * PLAN_RASTER_FACES_PER_SLICE, 777));
      expect(stats.fills).toBe(3 * PLAN_RASTER_FACES_PER_SLICE);
      expect(raf.mock.calls.length).toBeGreaterThanOrEqual(1);
    } finally { restore(); }
  });

  it('sin trabajo medible no espera fotogramas', async () => {
    const { restore } = installFakeCanvas();
    const raf = vi.fn();
    vi.stubGlobal('requestAnimationFrame', raf);
    vi.stubGlobal('scheduler', { yield: () => Promise.resolve() });
    vi.spyOn(performance, 'now').mockReturnValue(5);
    try {
      await createMeshRaster(squareMesh(3 * PLAN_RASTER_FACES_PER_SLICE, 555));
      expect(raf).not.toHaveBeenCalled();
    } finally { restore(); }
  });
});
