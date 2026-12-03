import { useEffect, useMemo, useState } from 'react';
import type { ProfileData, SectionResponse, VerticesResponse } from '../../api/types';

export interface Projection {
  width: number;
  height: number;
  xMin: number;
  yMin: number;
  xMax: number;
  yMax: number;
  scale: number;
  left: number;
  top: number;
}

export function createPlanProjection(vertices: VerticesResponse, focusPoints: readonly [number, number][] = [], labelled = false, viewport = { width: 1000, height: 600 }, paddingRatio = 0.12): Projection | null {
  let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
  for (let i = 0; i < vertices.x.length; i++) {
    const x = vertices.x[i]!, y = vertices.y[i]!, z = vertices.z[i]!;
    if (![x, y, z].every(Number.isFinite)) continue;
    xMin = Math.min(xMin, x); xMax = Math.max(xMax, x);
    yMin = Math.min(yMin, y); yMax = Math.max(yMax, y);
  }
  if (!Number.isFinite(xMin) || xMax <= xMin || yMax <= yMin) return null;
  let focusXMin = Infinity, focusXMax = -Infinity, focusYMin = Infinity, focusYMax = -Infinity;
  let validFocusCount = 0;
  for (const [x, y] of focusPoints) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    validFocusCount++;
    focusXMin = Math.min(focusXMin, x); focusXMax = Math.max(focusXMax, x);
    focusYMin = Math.min(focusYMin, y); focusYMax = Math.max(focusYMax, y);
  }
  if (validFocusCount >= 2) {
    const focusWidth = focusXMax - focusXMin;
    const focusHeight = focusYMax - focusYMin;
    if (Number.isFinite(focusWidth) && Number.isFinite(focusHeight) && (focusWidth > 0 || focusHeight > 0)) {
      const padding = Math.max(10, Math.max(focusWidth, focusHeight) * paddingRatio);
      if (Number.isFinite(padding) && [focusXMin - padding, focusXMax + padding, focusYMin - padding, focusYMax + padding].every(Number.isFinite)) {
        xMin = focusXMin - padding;
        xMax = focusXMax + padding;
        yMin = focusYMin - padding;
        yMax = focusYMax + padding;
      }
    }
  }
  const width = viewport.width - (labelled ? 440 : 40);
  const height = viewport.height - (labelled ? 120 : 40);
  const xSpan = xMax - xMin, ySpan = yMax - yMin;
  if (!Number.isFinite(xSpan) || !Number.isFinite(ySpan) || xSpan <= 0 || ySpan <= 0 || width <= 0 || height <= 0) return null;
  const scale = Math.min(width / xSpan, height / ySpan);
  if (!Number.isFinite(scale) || scale <= 0) return null;
  return { ...viewport, xMin, yMin, xMax, yMax, scale, left: (viewport.width - xSpan * scale) / 2, top: (viewport.height - ySpan * scale) / 2 };

}

export function projectPlanPoint(x: number, y: number, projection: Projection): [number, number] {
  return [projection.left + (x - projection.xMin) * projection.scale, projection.top + (projection.yMax - y) * projection.scale];
}

export function surfaceFaceColor(vertices: Pick<VerticesResponse, 'x' | 'y' | 'z'>, a: number, b: number, c: number, zMin: number, zRange: number): string | null {
  const ux = vertices.x[b]! - vertices.x[a]!, uy = vertices.y[b]! - vertices.y[a]!, uz = vertices.z[b]! - vertices.z[a]!;
  const vx = vertices.x[c]! - vertices.x[a]!, vy = vertices.y[c]! - vertices.y[a]!, vz = vertices.z[c]! - vertices.z[a]!;
  const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  const length = Math.hypot(nx, ny, nz);
  if (!Number.isFinite(length) || length === 0) return null;
  const light = Math.abs((nx + 0.6 * ny + 0.8 * nz) / (length * Math.hypot(1, 0.6, 0.8)));
  const elevation = Math.min(1, Math.max(0, ((vertices.z[a]! + vertices.z[b]! + vertices.z[c]!) / 3 - zMin) / zRange));
  const relief = 0.58 + 0.62 * light;
  return `rgb(${Math.round((104 + (190 - 104) * elevation) * relief)}, ${Math.round((126 + (177 - 126) * elevation) * relief)}, ${Math.round((103 + (143 - 103) * elevation) * relief)})`;
}

/**
 * Presupuesto de caras de la vista en planta del Dashboard con topografía local:
 * el mismo `step = 150000` que entrega el servidor. El visor 3D mantiene su
 * propio presupuesto (`LOCAL_VIEWER_MAX_FACES`, 600 000).
 */
export const PLAN_VIEW_MAX_FACES = 150_000;

/**
 * Lado mayor de la imagen de la superficie, en píxeles. Se eligió 2048 porque:
 * (1) el costo de `toBlob` (lectura del canvas + PNG) crece con los píxeles y
 * a ≈ 2000 × 1200 midió 34 ms; con ≤ 2048 × 2048 (4,2 Mpx, 16 MiB) queda bajo
 * el presupuesto de 50 ms por tarea; (2) cabe en el máximo seguro de canvas de
 * los móviles; (3) es ≈ 2× el ancho de la vista en pantalla completa (1000
 * unidades) y alcanza para el encuadre «Superficie completa». Con el encuadre
 * «Área evaluada» (un recorte de la malla) y con zoom, la imagen general se
 * amplía y se ve más suave: por eso, con zoom, se añade una imagen de DETALLE
 * del área visible con el mismo tope de píxeles (ver `planDetailRequest`).
 */
export const PLAN_RASTER_MAX_SIDE = 2048;

/** Tope de caras recorridas entre dos cesiones del hilo principal. */
export const PLAN_RASTER_FACES_PER_SLICE = 6_000;
/**
 * Además del tope de caras, cada tramo cede si pasa de este tiempo (se mide
 * cada 256 caras). 8 ms deja margen dentro de un fotograma de 16,7 ms.
 */
export const PLAN_RASTER_SLICE_MS = 8;
/**
 * Tiempo de trabajo acumulado tras el cual la cesión espera un fotograma real
 * (`requestAnimationFrame`) y no solo el siguiente mensaje: `scheduler.yield`
 * reanuda con prioridad alta y varios tramos seguidos dejaban un hueco de rAF
 * de ≈ 100 ms aunque ninguna tarea pasara de 22 ms.
 */
export const PLAN_RASTER_FRAME_EVERY_MS = 16;

/** Con zoom efectivo por debajo (o igual) a este valor basta la imagen general. */
export const PLAN_DETAIL_MIN_ZOOM = 1.5;
/** Espera tras el último zoom/desplazamiento antes de rasterizar el detalle. */
export const PLAN_DETAIL_DEBOUNCE_MS = 150;
/** Imágenes de detalle conservadas por malla (las más recientes). */
export const PLAN_DETAIL_CACHE_SIZE = 4;
/** El encuadre del detalle se redondea hacia fuera a celdas de ≈ 1/12 del lado mayor visible. */
const DETAIL_GRID_DIVISIONS = 12;
/** El detalle solo se pide si supera la imagen general en al menos este factor de píxeles por unidad. */
const DETAIL_MIN_GAIN = 1.25;

/** Imagen de la superficie de una malla, en las coordenadas de los límites de la propia malla. */
export interface MeshRaster {
  url: string;
  /** `[xMin, yMin, xMax, yMax]` que cubre la imagen (la malla completa, o el área de un detalle). */
  bounds: [number, number, number, number];
  width: number;
  height: number;
}

/** Imagen colocada en el SVG de la planta (unidades del `viewBox`). */
export interface PlanImageLayer { href: string; x: number; y: number; width: number; height: number }

/** Rectángulo (unidades del `viewBox`) fuera del cual no se dibuja: el de la proyección. */
export interface PlanImageClip { x: number; y: number; width: number; height: number }

/** Posición de la imagen general, su recorte y, si hay zoom, la imagen de detalle ya colocada. */
export interface PlanImagePlacement extends PlanImageLayer { clip: PlanImageClip; detail?: PlanImageLayer }

/** Qué dibujar: el área del mundo `bounds` en `width × height` píxeles. */
export interface RasterRequest { bounds: [number, number, number, number]; width: number; height: number }

interface RasterEntry {
  promise: Promise<MeshRaster | null>;
  /** Consumidores que pueden cancelar y siguen esperando; los que no pasan `signal` nunca se descuentan. */
  refs: number;
  cancelled: boolean;
  done: boolean;
  raster?: MeshRaster;
}
const rasterCache = new WeakMap<VerticesResponse, RasterEntry>();
const detailCache = new WeakMap<VerticesResponse, Map<string, RasterEntry>>();
const revokedRasters = new WeakSet<MeshRaster>();
const extentCache = new WeakMap<VerticesResponse, MeshExtent | null>();
// Libera la URL del blob cuando la malla se recolecta (antes se revocaba solo al desalojar de una caché de 4).
const rasterUrls = typeof FinalizationRegistry === 'function' ? new FinalizationRegistry<string>((url) => URL.revokeObjectURL(url)) : null;

const now = (): number => typeof performance !== 'undefined' ? performance.now() : Date.now();

/** Cede el hilo principal: `scheduler.yield()` si existe, si no un mensaje de `MessageChannel` o `setTimeout(0)`. */
export function yieldToMain(): Promise<void> {
  const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (typeof scheduler?.yield === 'function') return scheduler.yield();
  if (typeof MessageChannel === 'function') {
    return new Promise((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => { channel.port1.close(); channel.port2.close(); resolve(); };
      channel.port2.postMessage(null);
    });
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Cede el hilo hasta que el navegador pinte un fotograma. En una pestaña oculta
 * `requestAnimationFrame` no corre, así que un temporizador de 64 ms evita el bloqueo.
 */
export function yieldToFrame(): Promise<void> {
  if (typeof requestAnimationFrame !== 'function') return yieldToMain();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => { if (settled) return; settled = true; clearTimeout(fallback); resolve(); };
    const fallback = setTimeout(finish, 64);
    requestAnimationFrame(() => { setTimeout(finish, 0); });
  });
}

interface MeshExtent { xMin: number; yMin: number; xMax: number; yMax: number; zMin: number; zMax: number }

/** Límites finitos (x, y, z) de la malla; mismos criterios que `createPlanProjection`. */
function meshExtent(vertices: VerticesResponse): MeshExtent | null {
  const cached = extentCache.get(vertices);
  if (cached !== undefined) return cached;
  let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity, zMin = Infinity, zMax = -Infinity;
  for (let i = 0; i < vertices.x.length; i++) {
    const x = vertices.x[i]!, y = vertices.y[i]!, z = vertices.z[i]!;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    if (x < xMin) xMin = x; if (x > xMax) xMax = x;
    if (y < yMin) yMin = y; if (y > yMax) yMax = y;
    if (z < zMin) zMin = z; if (z > zMax) zMax = z;
  }
  const extent = !Number.isFinite(xMin) || xMax <= xMin || yMax <= yMin ? null : { xMin, yMin, xMax, yMax, zMin, zMax };
  extentCache.set(vertices, extent);
  return extent;
}

/**
 * Ejecuta `body(0..count-1)` en tramos: cede el hilo cada `PLAN_RASTER_FACES_PER_SLICE`
 * elementos o `PLAN_RASTER_SLICE_MS`, y espera un fotograma real cada
 * `PLAN_RASTER_FRAME_EVERY_MS` de trabajo. Devuelve `false` si se canceló mientras cedía.
 */
async function runSliced(count: number, entry: RasterEntry, body: (index: number) => void): Promise<boolean> {
  let i = 0, sinceFrame = 0;
  while (i < count) {
    if (entry.cancelled) return false;
    const first = i;
    const end = Math.min(count, i + PLAN_RASTER_FACES_PER_SLICE);
    const started = now();
    for (; i < end; i++) {
      if (((i - first) & 255) === 255 && now() - started > PLAN_RASTER_SLICE_MS) break;
      body(i);
    }
    if (i < count) {
      sinceFrame += now() - started;
      if (sinceFrame >= PLAN_RASTER_FRAME_EVERY_MS) { sinceFrame = 0; await yieldToFrame(); } else await yieldToMain();
    }
  }
  return !entry.cancelled;
}

async function drawRaster(vertices: VerticesResponse, entry: RasterEntry, request: RasterRequest): Promise<MeshRaster | null> {
  // Cede primero al render inicial: las líneas de sección quedan interactivas antes.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  if (entry.cancelled) return null;
  const extent = meshExtent(vertices);
  if (!extent) return null;
  const { zMin: zLow, zMax: zHigh } = extent;
  const [bx0, by0, bx1, by1] = request.bounds;
  const { width, height } = request;
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) return null;
  const scaleX = width / (bx1 - bx0), scaleY = height / (by1 - by0);
  const points = new Float64Array(vertices.x.length * 2);
  for (let i = 0; i < vertices.x.length; i++) {
    points[2 * i] = (vertices.x[i]! - bx0) * scaleX;
    points[2 * i + 1] = (by1 - vertices.y[i]!) * scaleY;
  }
  const zRange = Math.max(1, zHigh - zLow);
  const flat = vertices.flatFaces && vertices.flatFaces.length >= 3 ? vertices.flatFaces : null;
  const nested = flat ? undefined : vertices.faces;
  let completed: boolean;
  if (flat || nested?.length) {
    const vertexCount = vertices.x.length;
    const faceCount = flat ? Math.floor(flat.length / 3) : nested!.length;
    completed = await runSliced(faceCount, entry, (i) => {
      let a: number | undefined, b: number | undefined, c: number | undefined;
      if (flat) { a = flat[3 * i]; b = flat[3 * i + 1]; c = flat[3 * i + 2]; } else {
        const face = nested![i]!;
        if (face.length !== 3) return;
        a = face[0]; b = face[1]; c = face[2];
      }
      if (a === undefined || b === undefined || c === undefined || a < 0 || b < 0 || c < 0 || a >= vertexCount || b >= vertexCount || c >= vertexCount) return;
      const ax = points[2 * a]!, ay = points[2 * a + 1]!, bxp = points[2 * b]!, byp = points[2 * b + 1]!, cx = points[2 * c]!, cy = points[2 * c + 1]!;
      // Fuera del área pedida (detalle): no cuesta ni el color ni el trazo.
      if ((ax < 0 && bxp < 0 && cx < 0) || (ax > width && bxp > width && cx > width) || (ay < 0 && byp < 0 && cy < 0) || (ay > height && byp > height && cy > height)) return;
      const color = surfaceFaceColor(vertices, a, b, c, zLow, zRange);
      if (color === null) return;
      context.fillStyle = color; context.beginPath();
      context.moveTo(ax, ay); context.lineTo(bxp, byp); context.lineTo(cx, cy);
      context.closePath(); context.fill();
    });
  } else {
    context.fillStyle = 'rgb(155, 155, 155)';
    completed = await runSliced(vertices.x.length, entry, (i) => {
      if (!Number.isFinite(vertices.x[i]) || !Number.isFinite(vertices.y[i]) || !Number.isFinite(vertices.z[i])) return;
      context.fillRect(points[2 * i]!, points[2 * i + 1]!, 2, 2);
    });
  }
  if (!completed) { canvas.width = 0; canvas.height = 0; return null; } // cancelado: libera el bitmap como al terminar
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  canvas.width = 0; canvas.height = 0; // libera la memoria del bitmap
  if (!blob || entry.cancelled) return null;
  const url = URL.createObjectURL(blob);
  const raster: MeshRaster = { url, bounds: [bx0, by0, bx1, by1], width, height };
  // El objeto `raster` es el token de desregistro: `evictDetails` lo usa al revocar la URL.
  rasterUrls?.register(vertices, url, raster);
  return raster;
}

/** Un consumidor más de `entry`: cancela el trabajo cuando todos los que pueden cancelar abortan. */
function attach(entry: RasterEntry, signal: AbortSignal | undefined, onCancel: () => void): void {
  entry.refs++; // un consumidor que no puede cancelar mantiene viva la tarea
  if (!signal) return;
  signal.addEventListener('abort', () => {
    entry.refs--;
    if (entry.refs > 0 || entry.done) return;
    entry.cancelled = true;
    onCancel();
  }, { once: true });
}

/** Crea la entrada y arranca el dibujo; una entrada cancelada o fallida no se conserva. */
function startEntry(vertices: VerticesResponse, request: RasterRequest, forget: (entry: RasterEntry) => void, onDone?: (entry: RasterEntry) => void): RasterEntry {
  const created: RasterEntry = { promise: Promise.resolve(null), refs: 0, cancelled: false, done: false };
  created.promise = drawRaster(vertices, created, request).catch((): null => null).then((raster) => {
    created.done = true;
    if (raster) { created.raster = raster; onDone?.(created); } else if (created.cancelled) forget(created);
    return raster;
  });
  return created;
}

/**
 * Rasteriza UNA vez la superficie de la malla, en las coordenadas de sus propios
 * límites y a resolución fija (`PLAN_RASTER_MAX_SIDE`), sin depender del
 * encuadre: `placeMeshRaster` la coloca con cualquier proyección. El resultado
 * se comparte por objeto `vertices`. El dibujo se trocea (ver `runSliced`) y se
 * cancela cuando todos los consumidores con `signal` abortan: entonces resuelve
 * `null` y la malla vuelve a poder rasterizarse.
 */
export function createMeshRaster(vertices: VerticesResponse, signal?: AbortSignal): Promise<MeshRaster | null> {
  let entry = rasterCache.get(vertices);
  if (entry?.done) return entry.promise;
  if (signal?.aborted) return Promise.resolve(null); // ya cancelada: no suma consumidor (ni `refs`)
  if (!entry) {
    const extent = meshExtent(vertices);
    if (!extent) return Promise.resolve(null);
    const { xMin, yMin, xMax, yMax } = extent;
    const fit = PLAN_RASTER_MAX_SIDE / Math.max(xMax - xMin, yMax - yMin);
    const request: RasterRequest = { bounds: [xMin, yMin, xMax, yMax], width: Math.max(1, Math.round((xMax - xMin) * fit)), height: Math.max(1, Math.round((yMax - yMin) * fit)) };
    entry = startEntry(vertices, request, (created) => { if (rasterCache.get(vertices) === created) rasterCache.delete(vertices); });
    rasterCache.set(vertices, entry);
  }
  const shared = entry;
  attach(shared, signal, () => { if (rasterCache.get(vertices) === shared) rasterCache.delete(vertices); });
  return shared.promise;
}

const detailKey = (request: RasterRequest): string => `${request.bounds.join('|')}@${request.width}x${request.height}`;

/** Imagen de detalle ya generada para este encuadre redondeado, sin iniciar trabajo (y la marca como reciente). */
export function peekDetailRaster(vertices: VerticesResponse, request: RasterRequest): MeshRaster | null {
  const cache = detailCache.get(vertices);
  const key = detailKey(request);
  const entry = cache?.get(key);
  if (!cache || !entry?.raster || revokedRasters.has(entry.raster)) return null;
  cache.delete(key); cache.set(key, entry);
  return entry.raster;
}

function evictDetails(cache: Map<string, RasterEntry>): void {
  while (cache.size > PLAN_DETAIL_CACHE_SIZE) {
    const oldest = [...cache.entries()].find(([, entry]) => entry.done);
    if (!oldest) return;
    cache.delete(oldest[0]);
    if (oldest[1].raster) { revokedRasters.add(oldest[1].raster); rasterUrls?.unregister(oldest[1].raster); URL.revokeObjectURL(oldest[1].raster.url); }
  }
}

/**
 * Imagen de DETALLE de un área de la malla (las mismas caras, filtradas por su
 * caja) a la resolución pedida. Se comparte y se cachea por encuadre redondeado
 * (las `PLAN_DETAIL_CACHE_SIZE` más recientes por malla, con su URL revocada al
 * desalojarlas), y se cancela como `createMeshRaster`.
 */
export function createDetailRaster(vertices: VerticesResponse, request: RasterRequest, signal?: AbortSignal): Promise<MeshRaster | null> {
  let cache = detailCache.get(vertices);
  if (!cache) { cache = new Map(); detailCache.set(vertices, cache); }
  const store = cache;
  const key = detailKey(request);
  let entry = store.get(key);
  if (entry?.done && entry.raster && !revokedRasters.has(entry.raster)) { peekDetailRaster(vertices, request); return entry.promise; }
  if (signal?.aborted) return Promise.resolve(null); // ya cancelado: no suma consumidor (ni `refs`)
  if (!entry) {
    entry = startEntry(vertices, request, (created) => { if (store.get(key) === created) store.delete(key); }, () => evictDetails(store));
    store.set(key, entry);
  }
  const shared = entry;
  attach(shared, signal, () => { if (store.get(key) === shared) store.delete(key); });
  return shared.promise;
}

/** Coloca una imagen (general o de detalle) en el SVG de la planta con la proyección vigente. */
function placeLayer(raster: MeshRaster, projection: Projection): PlanImageLayer {
  const [xMin, yMin, xMax, yMax] = raster.bounds;
  return {
    href: raster.url,
    x: projection.left + (xMin - projection.xMin) * projection.scale,
    y: projection.top + (projection.yMax - yMax) * projection.scale,
    width: (xMax - xMin) * projection.scale,
    height: (yMax - yMin) * projection.scale,
  };
}

/** Rectángulo de la proyección: el mismo recorte que aplicaba el lienzo de `1526a6f`. */
export function planClipRect(projection: Projection): PlanImageClip {
  return { x: projection.left, y: projection.top, width: (projection.xMax - projection.xMin) * projection.scale, height: (projection.yMax - projection.yMin) * projection.scale };
}

/** Coloca la imagen de la malla en el SVG de la planta con la proyección vigente, con su recorte. */
export function placeMeshRaster(raster: MeshRaster, projection: Projection): PlanImagePlacement {
  return { ...placeLayer(raster, projection), clip: planClipRect(projection) };
}

/**
 * Encuadre de la planta con zoom: el `viewBox` visible y `pixelsPerUnit`, los píxeles de
 * pantalla (× `devicePixelRatio`) por unidad del `viewBox` SIN zoom; con zoom, `pixelsPerUnit × zoom`.
 */
export interface PlanViewFrame { x: number; y: number; width: number; height: number; zoom: number; pixelsPerUnit: number }

/** Tamaño del panel en píxeles CSS y encuadre `{x, y, zoom}` del `viewBox` de 1000 × 600. */
export interface PlanPanelView { x: number; y: number; zoom: number; panelWidth: number; panelHeight: number; devicePixelRatio?: number }

/**
 * Lo que de verdad se ve del plano. El `<svg>` usa `preserveAspectRatio="xMidYMid meet"`:
 * si el panel no tiene la proporción 5:3 del `viewBox`, se ven unidades FUERA del
 * `viewBox` (arriba y abajo, o a los lados), centradas en él. El área visible es
 * `panelWidth/s × panelHeight/s` con `s = min(panelWidth/vw, panelHeight/vh)`.
 */
export function planVisibleFrame(view: PlanPanelView): PlanViewFrame | null {
  const { x, y, zoom, panelWidth, panelHeight } = view;
  if (!(zoom > 0) || !(panelWidth > 0) || !(panelHeight > 0)) return null;
  const vw = 1000 / zoom, vh = 600 / zoom;
  const s = Math.min(panelWidth / vw, panelHeight / vh);
  const width = panelWidth / s, height = panelHeight / s;
  return { x: x - (width - vw) / 2, y: y - (height - vh) / 2, width, height, zoom, pixelsPerUnit: Math.min(panelWidth / 1000, panelHeight / 600) * (view.devicePixelRatio || 1) };
}

/** Margen del detalle alrededor del área visible, como fracción de cada lado (cubre el redondeo y desplazamientos mínimos). */
const DETAIL_MARGIN = 0.04;

/**
 * Qué detalle hace falta para el encuadre, o `null` si basta la imagen general:
 * zoom ≤ `PLAN_DETAIL_MIN_ZOOM`, área visible fuera de la malla, o porque no
 * superaría a la imagen general. El área visible se redondea hacia fuera a una
 * cuadrícula (y la resolución a pasos de 2^¼), de modo que desplazamientos
 * pequeños repiten la misma petición y la caché la reutiliza. La resolución es
 * la de pantalla × `devicePixelRatio`, con tope de `PLAN_RASTER_MAX_SIDE` px.
 */
export function planDetailRequest(projection: Projection, frame: PlanViewFrame, overview?: Pick<MeshRaster, 'bounds' | 'width'>): RasterRequest | null {
  if (!(frame.zoom > PLAN_DETAIL_MIN_ZOOM) || !(frame.pixelsPerUnit > 0) || !(projection.scale > 0)) return null;
  const clip = planClipRect(projection);
  const mx = frame.width * DETAIL_MARGIN, my = frame.height * DETAIL_MARGIN;
  const ux0 = Math.max(frame.x - mx, clip.x), ux1 = Math.min(frame.x + frame.width + mx, clip.x + clip.width);
  const uy0 = Math.max(frame.y - my, clip.y), uy1 = Math.min(frame.y + frame.height + my, clip.y + clip.height);
  if (ux1 <= ux0 || uy1 <= uy0) return null;
  let x0 = projection.xMin + (ux0 - projection.left) / projection.scale, x1 = projection.xMin + (ux1 - projection.left) / projection.scale;
  let y1 = projection.yMax - (uy0 - projection.top) / projection.scale, y0 = projection.yMax - (uy1 - projection.top) / projection.scale;
  if (overview) {
    x0 = Math.max(x0, overview.bounds[0]); y0 = Math.max(y0, overview.bounds[1]);
    x1 = Math.min(x1, overview.bounds[2]); y1 = Math.min(y1, overview.bounds[3]);
    if (x1 <= x0 || y1 <= y0) return null;
  }
  const step = 2 ** Math.floor(Math.log2(Math.max(x1 - x0, y1 - y0) / DETAIL_GRID_DIVISIONS));
  if (!(step > 0) || !Number.isFinite(step)) return null;
  x0 = Math.floor(x0 / step) * step; x1 = Math.ceil(x1 / step) * step;
  y0 = Math.floor(y0 / step) * step; y1 = Math.ceil(y1 / step) * step;
  if (overview) {
    x0 = Math.max(x0, overview.bounds[0]); y0 = Math.max(y0, overview.bounds[1]);
    x1 = Math.min(x1, overview.bounds[2]); y1 = Math.min(y1, overview.bounds[3]);
  }
  let perUnit = 2 ** (Math.ceil(Math.log2(frame.pixelsPerUnit * frame.zoom * projection.scale) * 4) / 4);
  perUnit = Math.min(perUnit, PLAN_RASTER_MAX_SIDE / Math.max(x1 - x0, y1 - y0));
  if (overview && perUnit < DETAIL_MIN_GAIN * overview.width / (overview.bounds[2] - overview.bounds[0])) return null;
  return { bounds: [x0, y0, x1, y1], width: Math.max(1, Math.round((x1 - x0) * perUnit)), height: Math.max(1, Math.round((y1 - y0) * perUnit)) };
}

/** Imagen de la superficie de `vertices`; `null` mientras se dibuja o si no hay malla. Cancela al desmontar o cambiar la malla. */
export function useMeshRaster(vertices: VerticesResponse | undefined): MeshRaster | null {
  const [result, setResult] = useState<{ vertices: VerticesResponse; raster: MeshRaster }>();
  useEffect(() => {
    if (!vertices) return;
    const controller = new AbortController();
    void createMeshRaster(vertices, controller.signal).then((raster) => { if (raster && !controller.signal.aborted) setResult({ vertices, raster }); });
    return () => controller.abort();
  }, [vertices]);
  return result && result.vertices === vertices ? result.raster : null;
}

/**
 * Imagen de detalle del encuadre `request` (`null` si no hace falta). Espera
 * `PLAN_DETAIL_DEBOUNCE_MS` tras el último cambio de encuadre redondeado, cancela
 * el dibujo pendiente cuando el encuadre cambia y reutiliza la caché. Mientras
 * llega el siguiente detalle conserva el anterior, que sigue bien georreferenciado.
 */
function useDetailRaster(vertices: VerticesResponse | undefined, request: RasterRequest | null): MeshRaster | null {
  const [result, setResult] = useState<{ vertices: VerticesResponse; raster: MeshRaster }>();
  const key = request ? detailKey(request) : null;
  // La petición solo cambia con su clave redondeada: un desplazamiento pequeño no cancela ni reinicia nada.
  const stable = useMemo(() => request, [key]);
  useEffect(() => {
    if (!vertices || !stable) return;
    const cached = peekDetailRaster(vertices, stable);
    if (cached) { setResult({ vertices, raster: cached }); return; }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void createDetailRaster(vertices, stable, controller.signal).then((raster) => { if (raster && !controller.signal.aborted) setResult({ vertices, raster }); });
    }, PLAN_DETAIL_DEBOUNCE_MS);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [vertices, stable]);
  if (!stable || !vertices) return null;
  const shown = peekDetailRaster(vertices, stable) ?? (result?.vertices === vertices ? result.raster : null);
  return shown && !revokedRasters.has(shown) ? shown : null;
}

/**
 * Imagen ya colocada para la proyección vigente. Cambiar el encuadre no vuelve a
 * rasterizar la imagen general; con `frame` (zoom > `PLAN_DETAIL_MIN_ZOOM`) añade
 * una imagen de detalle del área visible.
 */
export function useSurfaceRaster(vertices: VerticesResponse | undefined, projection: Projection | null, frame?: PlanViewFrame | null): PlanImagePlacement | null {
  const raster = useMeshRaster(vertices);
  const request = useMemo(() => projection && frame && raster ? planDetailRequest(projection, frame, raster) : null, [projection, frame, raster]);
  const detail = useDetailRaster(vertices, request);
  return useMemo(() => {
    if (!raster || !projection) return null;
    const placement = placeMeshRaster(raster, projection);
    return detail ? { ...placement, detail: placeLayer(detail, projection) } : placement;
  }, [raster, projection, detail]);
}

export function sectionPlanPoints(section: SectionResponse, profile?: ProfileData): [number, number][] {
  if (!profile?.topo) return [];
  const angle = section.azimuth * Math.PI / 180;
  const points: [number, number][] = [];
  for (let i = 0; i < profile.topo.distances.length; i++) {
    const distance = profile.topo.distances[i]!;
    if (!Number.isFinite(distance) || !Number.isFinite(profile.topo.elevations[i])) continue;
    points.push([section.origin[0] + Math.sin(angle) * distance, section.origin[1] + Math.cos(angle) * distance]);
  }
  return points;
}

export function planBounds(points: readonly [number, number][]): [number, number, number, number] | null {
  let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
  for (const [x, y] of points) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    xMin = Math.min(xMin, x); xMax = Math.max(xMax, x);
    yMin = Math.min(yMin, y); yMax = Math.max(yMax, y);
  }
  return Number.isFinite(xMin) ? [xMin, yMin, xMax, yMax] : null;
}

export function expandPlanBounds(bounds: readonly [number, number, number, number], paddingRatio: number): [number, number, number, number] {
  const [xMin, yMin, xMax, yMax] = bounds;
  const padding = Math.max(10, Math.max(xMax - xMin, yMax - yMin) * paddingRatio);
  return [xMin - padding, yMin - padding, xMax + padding, yMax + padding];
}
