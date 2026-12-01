import { test, expect, type Browser, type BrowserContext, type Locator, type Page, type TestInfo } from '@playwright/test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * F6.2 — topografía local de punta a punta con los datos reales (design.stl, topo.stl, sections.json).
 *
 * Qué NO hace: aserciones de rendimiento (eso es F6.5a) ni toca 5173/8000. Cada prueba abre
 * sesiones nuevas (contexto de navegador propio) y no depende del orden de las demás.
 *
 * La pasada en contexto no seguro se hace con `LOCAL_TOPO_BASE_URL=http://<IP local>:8710`:
 * las expectativas de almacenamiento (OPFS o IndexedDB) y de huella se deciden con el
 * `isSecureContext` real de la página.
 */

const DATA_DIR = process.env.TOPO_REAL_DIR
  ?? '/home/xodla/archivos/12_WindSurf/46-conciliacion-geo-v02/.sandbox/local-topo/probes/M3-factibilidad/data';
const PROBES_F6 = '/home/xodla/archivos/12_WindSurf/46-conciliacion-geo-v02/.sandbox/local-topo/probes/F6';
const SCREENS_DIR = process.env.LOCAL_TOPO_SCREENS_DIR ?? path.join(PROBES_F6, 'screens');
const RESULTS_DIR = process.env.LOCAL_TOPO_RESULTS_DIR ?? path.join(PROBES_F6, 'results');

const DESIGN_STL = path.join(DATA_DIR, 'design.stl');
const TOPO_STL = path.join(DATA_DIR, 'topo.stl');
const SECTIONS_JSON = path.join(DATA_DIR, 'sections.json');

const SESSION_KEY = 'conciliacion.sessionId';
const OPFS_DIR = 'conciliacion-topo';
const IDB_NAME = 'conciliacion-local-topo';

const MB = 1_000_000;
/** Plan F6.2: la grilla pesa ≤ 1,2 MB y todo lo enviado por la topografía ≤ 3 MB. */
const MAX_BODY_BYTES = 1.2 * MB;
const MAX_TOTAL_TOPO_BYTES = 3 * MB;

const TOPO_BYTES = fs.statSync(TOPO_STL).size;
const DESIGN_BYTES = fs.statSync(DESIGN_STL).size;
const sha256File = (file: string): string => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const TOPO_SHA = sha256File(TOPO_STL);
const DESIGN_SHA = sha256File(DESIGN_STL);
const short = (sha: string): string => sha.slice(0, 12);
const sections = JSON.parse(fs.readFileSync(SECTIONS_JSON, 'utf8')) as Array<Record<string, unknown>>;

// ─── Sonda de red ──────────────────────────────────────────────────────────────

interface SentBody {
  method: string;
  path: string;
  /** Bytes del cuerpo tal como lo entrega la página a XHR/fetch (sin cabeceras). -1 si no se pudo medir. */
  bytes: number;
  files?: Array<{ field: string; name: string; size: number }>;
}
interface WireRequest { method: string; path: string; bodySize: number | null }

/**
 * Mide los cuerpos que la página envía (parche de XHR/fetch, igual en Chrome y Firefox) y,
 * como contraste independiente, `request.sizes().requestBodySize` de Playwright.
 */
class NetProbe {
  readonly bodies: SentBody[] = [];
  readonly wire: WireRequest[] = [];
  readonly consoleErrors: string[] = [];
  /** `false` si el navegador no puede crear WebGL (p. ej. Firefox de Playwright sin pantalla): el visor 3D no dibuja. */
  webgl = true;

  static async attach(context: BrowserContext): Promise<NetProbe> {
    const probe = new NetProbe();
    await context.exposeFunction('__lt_record', (entry: SentBody) => { probe.bodies.push(entry); });
    await context.addInitScript(() => {
      const w = window as unknown as { __lt_record?: (entry: unknown) => void };
      const describe = (body: unknown): { bytes: number; files?: Array<{ field: string; name: string; size: number }> } => {
        if (body === null || body === undefined) return { bytes: 0 };
        if (typeof body === 'string') return { bytes: new TextEncoder().encode(body).length };
        if (body instanceof Blob) return { bytes: body.size };
        if (body instanceof ArrayBuffer) return { bytes: body.byteLength };
        if (ArrayBuffer.isView(body)) return { bytes: body.byteLength };
        if (body instanceof URLSearchParams) return { bytes: new TextEncoder().encode(body.toString()).length };
        if (body instanceof FormData) {
          const files: Array<{ field: string; name: string; size: number }> = [];
          let bytes = 0;
          body.forEach((value, field) => {
            if (typeof value === 'string') bytes += new TextEncoder().encode(value).length;
            else { files.push({ field, name: value.name, size: value.size }); bytes += value.size; }
          });
          return { bytes, files };
        }
        return { bytes: -1 };
      };
      const record = (method: string, url: string, body: unknown) => {
        try {
          const p = new URL(url, location.href);
          void w.__lt_record?.({ method: method.toUpperCase(), path: p.pathname, ...describe(body) });
        } catch { /* la sonda nunca rompe la app */ }
      };
      const open = XMLHttpRequest.prototype.open;
      const send = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.open = function (this: XMLHttpRequest & { __lt?: [string, string] }, method: string, url: string | URL, ...rest: unknown[]) {
        this.__lt = [method, String(url)];
        return (open as (...args: unknown[]) => void).call(this, method, url, ...rest);
      } as typeof XMLHttpRequest.prototype.open;
      XMLHttpRequest.prototype.send = function (this: XMLHttpRequest & { __lt?: [string, string] }, body?: Document | XMLHttpRequestBodyInit | null) {
        if (this.__lt) record(this.__lt[0], this.__lt[1], body);
        return send.call(this, body);
      };
      const nativeFetch = window.fetch.bind(window);
      window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
        const url = input instanceof Request ? input.url : String(input);
        if (method.toUpperCase() !== 'GET') record(method, url, init?.body ?? null);
        return nativeFetch(input, init);
      };
    });
    const watch = (page: Page) => {
      page.on('requestfinished', async (request) => {
        if (!['PUT', 'POST'].includes(request.method())) return;
        let bodySize: number | null = null;
        try { bodySize = (await request.sizes()).requestBodySize; } catch { /* sin dato */ }
        try {
          // Chromium informa 0 en `sizes()` para cuerpos binarios: se contrasta con la cabecera Content-Length.
          const length = Number((await request.allHeaders())['content-length']);
          if (Number.isFinite(length) && length > (bodySize ?? 0)) bodySize = length;
        } catch { /* sin dato */ }
        probe.wire.push({ method: request.method(), path: new URL(request.url()).pathname, bodySize });
      });
      page.on('console', (message) => {
        if (message.type() !== 'error') return;
        const text = message.text();
        // `/session/list` responde 404 por diseño cuando la lista de sesiones está deshabilitada.
        if (/Failed to load resource/.test(text) && /404/.test(text)) return;
        probe.consoleErrors.push(text);
      });
      page.on('pageerror', (error) => { probe.consoleErrors.push(`pageerror: ${error.message}`); });
    };
    context.pages().forEach(watch);
    context.on('page', watch);
    return probe;
  }

  /** Errores de consola/página; los de WebGL se descartan cuando el navegador no tiene WebGL (límite del entorno, no de la app). */
  errors(): string[] {
    return this.webgl ? this.consoleErrors : this.consoleErrors.filter((e) => !/WebGL/i.test(e));
  }

  async detectWebgl(page: Page): Promise<void> {
    this.webgl = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      return Boolean(canvas.getContext('webgl2') ?? canvas.getContext('webgl'));
    });
  }

  topo(): SentBody[] {
    return this.bodies.filter((b) => ['PUT', 'POST'].includes(b.method) && /\/topo\/local(\/|$)/.test(b.path));
  }
  uploads(): SentBody[] {
    return this.bodies.filter((b) => b.method === 'POST' && /\/meshes\/upload$/.test(b.path));
  }
  summary() {
    const topo = this.topo();
    const biggest = topo.reduce<SentBody | null>((acc, b) => (acc === null || b.bytes > acc.bytes ? b : acc), null);
    const byPath = new Map<string, { count: number; total: number; max: number }>();
    for (const b of topo) {
      const key = `${b.method} ${b.path.replace(/^\/api\/v1/, '')}`;
      const cur = byPath.get(key) ?? { count: 0, total: 0, max: 0 };
      cur.count += 1; cur.total += b.bytes; cur.max = Math.max(cur.max, b.bytes);
      byPath.set(key, cur);
    }
    return {
      topo_requests: topo.length,
      topo_total_bytes: topo.reduce((sum, b) => sum + b.bytes, 0),
      largest_topo_body: biggest ? { path: biggest.path, bytes: biggest.bytes } : null,
      by_endpoint: Object.fromEntries(byPath),
      uploads: this.uploads().map((b) => ({ path: b.path, bytes: b.bytes, files: b.files })),
      wire_topo_total: this.wire.filter((r) => /\/topo\/local(\/|$)/.test(r.path)).reduce((s, r) => s + (r.bodySize ?? 0), 0),
      wire_topo_max: Math.max(0, ...this.wire.filter((r) => /\/topo\/local(\/|$)/.test(r.path)).map((r) => r.bodySize ?? 0)),
    };
  }
}

// ─── Registro de aserciones (tabla aserción × navegador) ───────────────────────

type Status = 'PASS' | 'FAIL' | 'NO MEDIDO';
interface Row { id: string; label: string; status: Status; detail?: string }

class Recorder {
  readonly rows: Row[] = [];
  private readonly failures: string[] = [];
  constructor(private readonly testInfo: TestInfo, private readonly testName: string, private readonly secure: boolean) {}

  /** Aserción blanda: queda registrada y la prueba sigue; al final falla si alguna falló. */
  async check(id: string, label: string, fn: () => Promise<string | void> | string | void): Promise<void> {
    try {
      const detail = await fn();
      this.rows.push({ id, label, status: 'PASS', detail: detail || undefined });
    } catch (error) {
      const message = error instanceof Error ? error.message.split('\n').slice(0, 12).join(' ⏎ ') : String(error);
      this.rows.push({ id, label, status: 'FAIL', detail: message });
      this.failures.push(`[${id}] ${label}: ${message}`);
    }
  }

  skip(id: string, label: string, detail: string): void {
    this.rows.push({ id, label, status: 'NO MEDIDO', detail });
  }

  finish(extra: Record<string, unknown> = {}): void {
    const project = this.testInfo.project.name;
    const mode = this.secure ? 'secure' : 'insecure';
    fs.mkdirSync(RESULTS_DIR, { recursive: true });
    const file = path.join(RESULTS_DIR, `${project}-${mode}.json`);
    let current: Record<string, unknown> = {};
    try { current = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>; } catch { /* primera escritura */ }
    current[this.testName] = { rows: this.rows, ...extra, at: new Date().toISOString() };
    fs.writeFileSync(file, JSON.stringify(current, null, 2));
    if (this.failures.length > 0) throw new Error(`${this.failures.length} aserción(es) fallidas:\n${this.failures.join('\n')}`);
  }
}

// ─── Utilidades de la aplicación ───────────────────────────────────────────────

const designZone = (page: Page) => page.locator('[data-slot="mesh-upload-zone"]').nth(0);
const topoZone = (page: Page) => page.locator('[data-slot="mesh-upload-zone"]').nth(1);

/** Con las dos superficies cargadas el paso 1 se pliega y su subtítulo lo dice (las zonas salen del DOM). */
async function expectBothSurfacesLoaded(page: Page): Promise<void> {
  await expect(page.getByText('Diseño y topografía cargados').first()).toBeVisible();
}

/** Superficie ya cargada: la zona muestra el nombre y el botón «Reemplazar» (durante la carga muestra «Leyendo archivo…»). */
async function expectSurfaceLoaded(zone: Locator, filename: string): Promise<void> {
  await expect(zone.getByRole('button', { name: 'Reemplazar' })).toBeVisible();
  await expect(zone).toContainText(filename);
}

async function isSecure(page: Page): Promise<boolean> {
  return page.evaluate(() => window.isSecureContext);
}

async function sessionId(page: Page): Promise<string> {
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), SESSION_KEY), { message: 'la app debe fijar el id de sesión' }).toBeTruthy();
  return (await page.evaluate((key) => localStorage.getItem(key), SESSION_KEY))!;
}

async function screenshot(page: Page, testInfo: TestInfo, name: string, secure: boolean): Promise<void> {
  fs.mkdirSync(SCREENS_DIR, { recursive: true });
  const suffix = secure ? '' : '-insecure';
  await page.screenshot({ path: path.join(SCREENS_DIR, `${name}-${testInfo.project.name}${suffix}.png`) });
}

/** Sesión nueva con diseño (sube al servidor) y topografía (local) cargados desde la interfaz. */
async function loadSurfaces(page: Page): Promise<string> {
  await page.goto('/');
  await expect(designZone(page)).toBeVisible();
  const sid = await sessionId(page);
  await designZone(page).locator('input[type="file"]').setInputFiles(DESIGN_STL);
  await expectSurfaceLoaded(designZone(page), 'design.stl');
  await topoZone(page).locator('input[type="file"]').setInputFiles(TOPO_STL);
  await expectBothSurfacesLoaded(page);
  return sid;
}

type TopoMode = 'local' | 'server';

/**
 * Sesión nueva con `sections.json`, diseño y topografía cargados desde la interfaz y el pipeline ejecutado.
 * `local`: la topo se procesa en el navegador. `server`: flujo heredado (interruptor «Subir la topografía al
 * servidor»), la topo sube completa a `/meshes/upload`.
 */
async function buildProcessedSession(page: Page, mode: TopoMode): Promise<{ sid: string; resultCount: number; evaluatedSections: number }> {
  await page.goto('/');
  await expect(designZone(page)).toBeVisible();
  const sid = await sessionId(page);
  const imported = await page.request.post('/api/v1/sections/manual', { headers: { 'x-session-id': sid }, data: sections });
  expect(imported.status(), 'POST /sections/manual con sections.json').toBe(200);
  await designZone(page).locator('input[type="file"]').setInputFiles(DESIGN_STL);
  await expect(designZone(page)).toContainText('design.stl');
  if (mode === 'server') {
    await page.getByRole('switch', { name: 'Subir la topografía al servidor (opcional)' }).check();
    await topoZone(page).locator('input[type="file"]').setInputFiles(TOPO_STL);
    // Con el interruptor encendido el envío es directo: `needsManualUploadConfirmation` (routing.ts) solo pide
    // confirmación para DXF/OBJ/PLY con el interruptor apagado (docs/TOPO_LOCAL.md dice lo contrario).
  } else {
    await topoZone(page).locator('input[type="file"]').setInputFiles(TOPO_STL);
  }
  await expectBothSurfacesLoaded(page);
  await expect(page.getByText(`${sections.length} secciones definidas`).first()).toBeVisible();
  if (!(await page.getByRole('button', { name: 'Iniciar Procesamiento' }).isVisible())) {
    await page.locator('#workflow-step-process').click();
  }
  await page.getByRole('button', { name: 'Iniciar Procesamiento' }).click();
  await expect(page.locator('#workflow-step-process').locator('..')).toContainText('Análisis completo');
  const response = await page.request.get('/api/v1/process/results', { headers: { 'x-session-id': sid } });
  const rows = (await response.json()) as Array<{ section?: string }>;
  return { sid, resultCount: rows.length, evaluatedSections: new Set(rows.map((row) => row.section)).size };
}

/** «Otro equipo»: contexto sin almacenamiento y la misma sesión abierta (como `openSession`, que fija el id). */
async function openInNewContext(browser: Browser, testInfo: TestInfo, sid: string) {
  const viewport = { width: 1600, height: 1000 };
  const contextB = await browser.newContext({ baseURL: String(testInfo.project.use.baseURL), viewport });
  const probeB = await NetProbe.attach(contextB);
  await contextB.addInitScript(({ key, value }) => {
    try {
      if (!localStorage.getItem(key)) localStorage.setItem(key, value);
    } catch { /* documento sin origen (about:blank): nada que sembrar */ }
  }, { key: SESSION_KEY, value: sid });
  const pageB = await contextB.newPage();
  // Cuerpo real de GET /process/results que recibe esta página.
  const resultRows: number[] = [];
  pageB.on('response', (response) => {
    if (response.request().method() !== 'GET' || !/\/api\/v1\/process\/results(\?|$)/.test(response.url())) return;
    void response.json().then((body: unknown) => { if (Array.isArray(body)) resultRows.push(body.length); }).catch(() => undefined);
  });
  await pageB.goto('/');
  await probeB.detectWebgl(pageB);
  return { contextB, pageB, probeB, resultRows };
}

/** Lo que ve la persona en la barra lateral y la cabecera: secciones, paso Procesar e insignia de estado. */
async function expectSessionRestoredInUi(page: Page, expectedSections: number, evaluatedSections: number): Promise<string> {
  await expect(page.locator('#workflow-step-sections')).toContainText(`${expectedSections} secciones definidas`);
  await expect(page.locator('#workflow-step-process')).toContainText('Análisis completo');
  const status = page.locator('[data-slot="project-status"]');
  await expect(status).toHaveAttribute('data-status', 'complete');
  // La insignia necesita las secciones y los resultados ya cargados: se espera el texto definitivo (sin carreras).
  const missing = expectedSections - evaluatedSections;
  const label = missing > 0 ? `Completo (${missing} sin perfil)` : 'Análisis completo';
  await expect(status).toHaveText(label);
  return label;
}

/** Registro de la topografía en el servidor; `null` mientras no exista (404). */
async function registeredTopo(page: Page, sid: string): Promise<Record<string, unknown> | null> {
  const response = await page.request.get('/api/v1/topo/local', { headers: { 'x-session-id': sid } });
  if (response.status() === 404) return null;
  expect(response.status()).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

/** Dónde guarda este navegador los bytes de la topografía (OPFS o IndexedDB). */
async function inspectStorage(page: Page) {
  return page.evaluate(async ({ opfsDir, idbName }) => {
    const secure = window.isSecureContext;
    const storage = (navigator as Navigator & { storage?: StorageManager }).storage;
    const opfsAvailable = typeof storage?.getDirectory === 'function';
    let opfsBytes = 0;
    let opfsFiles = 0;
    if (opfsAvailable) {
      try {
        const root = await storage!.getDirectory();
        const dir = await root.getDirectoryHandle(opfsDir);
        const entries = (dir as unknown as { entries(): AsyncIterable<[string, FileSystemFileHandle]> }).entries();
        for await (const [, handle] of entries) {
          const file = await handle.getFile();
          opfsFiles += 1;
          opfsBytes += file.size;
        }
      } catch { /* sin directorio todavía */ }
    }
    const idb = await new Promise<{ stores: string[]; blobCount: number; blobBytes: number; topos: unknown[] } | null>((resolve) => {
      const request = indexedDB.open(idbName);
      request.onerror = () => resolve(null);
      request.onsuccess = () => {
        const db = request.result;
        const stores = Array.from(db.objectStoreNames);
        const out = { stores, blobCount: 0, blobBytes: 0, topos: [] as unknown[] };
        if (!stores.includes('blobs')) { db.close(); resolve(out); return; }
        const tx = db.transaction(stores.includes('topos') ? ['blobs', 'topos'] : ['blobs'], 'readonly');
        const blobs = tx.objectStore('blobs').getAll();
        blobs.onsuccess = () => {
          for (const value of blobs.result as unknown[]) {
            out.blobCount += 1;
            if (value instanceof Blob) out.blobBytes += value.size;
            else if (value instanceof ArrayBuffer) out.blobBytes += value.byteLength;
            else if (ArrayBuffer.isView(value)) out.blobBytes += value.byteLength;
            else if (value && typeof value === 'object') {
              // Entrada con trozos: suma los campos de bytes que reconozca.
              for (const inner of Object.values(value as Record<string, unknown>)) {
                if (inner instanceof Blob) out.blobBytes += inner.size;
                else if (inner instanceof ArrayBuffer) out.blobBytes += inner.byteLength;
                else if (ArrayBuffer.isView(inner)) out.blobBytes += inner.byteLength;
              }
            }
          }
        };
        if (stores.includes('topos')) {
          const topos = tx.objectStore('topos').getAll();
          topos.onsuccess = () => { out.topos = topos.result as unknown[]; };
        }
        tx.oncomplete = () => { db.close(); resolve(out); };
        tx.onerror = () => { db.close(); resolve(out); };
      };
    });
    return { secure, opfsAvailable, opfsFiles, opfsBytes, idb };
  }, { opfsDir: OPFS_DIR, idbName: IDB_NAME });
}

/** Lee los 84 bytes de cabecera + n triángulos del STL binario de diseño y los escribe como STL ASCII. */
function writeAsciiStl(dir: string, triangles = 120): string {
  const buffer = fs.readFileSync(DESIGN_STL);
  const total = buffer.readUInt32LE(80);
  const count = Math.min(triangles, total);
  const lines = ['solid f6_ascii_sample'];
  for (let i = 0; i < count; i += 1) {
    const base = 84 + i * 50;
    const f = (offset: number) => buffer.readFloatLE(base + offset).toString();
    lines.push(`  facet normal ${f(0)} ${f(4)} ${f(8)}`, '    outer loop');
    for (let v = 0; v < 3; v += 1) lines.push(`      vertex ${f(12 + v * 12)} ${f(16 + v * 12)} ${f(20 + v * 12)}`);
    lines.push('    endloop', '  endfacet');
  }
  lines.push('endsolid f6_ascii_sample');
  const file = path.join(dir, 'topo-ascii.stl');
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

/** Chip del paso 1 (existe sin haber procesado): `local` si el navegador tiene la topografía, `needs_reload` si no. */
async function expectSidebarChip(page: Page, state: 'local' | 'needs_reload'): Promise<void> {
  const chip = page.locator('[data-slot="topo-local-chip"]');
  const header = page.locator('#workflow-step-surfaces');
  await expect(header).toBeVisible();
  if ((await header.getAttribute('aria-expanded')) !== 'true') await header.click();
  await expect(chip).toHaveAttribute('data-state', state);
  await expect(chip).toContainText(state === 'local' ? 'Topografía procesada en este equipo' : 'Topografía pendiente de cargar en este equipo');
}

async function openTab(page: Page, name: RegExp | string): Promise<void> {
  await page.getByRole('tab', { name }).click();
}

// ─── Pruebas ───────────────────────────────────────────────────────────────────

test.describe('Topografía local: extremo a extremo con datos reales', () => {
  test('flujo completo: carga, secciones, pipeline, dashboard, perfiles, 3D, mapa de calor, red y recarga', async ({ page, context }, testInfo) => {
    const probe = await NetProbe.attach(context);
    await page.goto('/');
    const secure = await isSecure(page);
    await probe.detectWebgl(page);
    const rec = new Recorder(testInfo, 'flujo-completo', secure);
    if (!probe.webgl) rec.skip('W1', 'visor 3D: dibujado en pantalla (WebGL)', 'este navegador sin pantalla no crea WebGL; se mide solo el texto/estado del visor y las respuestas de red, no los píxeles');

    // 1) Diseño (sube al servidor) y topografía (local, por la zona del paso 1).
    await expect(designZone(page)).toBeVisible();
    const sid = await sessionId(page);

    // 2) sections.json: la interfaz solo importa CSV/TXT/DXF; el JSON entra por el endpoint del servidor
    //    (mismo cuerpo que POST /sections/manual) antes de cargar las mallas, para que la interfaz lo lea.
    const imported = await page.request.post('/api/v1/sections/manual', { headers: { 'x-session-id': sid }, data: sections });
    expect(imported.status(), 'POST /sections/manual con sections.json').toBe(200);

    await designZone(page).locator('input[type="file"]').setInputFiles(DESIGN_STL);
    await expectSurfaceLoaded(designZone(page), 'design.stl');
    await topoZone(page).locator('input[type="file"]').setInputFiles(TOPO_STL);
    await expectBothSurfacesLoaded(page);
    await expect(page.getByText(`${sections.length} secciones definidas`).first()).toBeVisible();

    // 3) Pipeline.
    if (!(await page.getByRole('button', { name: 'Iniciar Procesamiento' }).isVisible())) {
      await page.locator('#workflow-step-process').click();
    }
    await page.getByRole('button', { name: 'Iniciar Procesamiento' }).click();
    await expect(page.locator('#workflow-step-process').locator('..')).toContainText('Análisis completo');

    const resultsResponse = await page.request.get('/api/v1/process/results', { headers: { 'x-session-id': sid } });
    const results = (await resultsResponse.json()) as unknown[];
    await rec.check('P1', 'pipeline: resultados en el servidor (>0 filas)', () => {
      expect(Array.isArray(results) && results.length).toBeGreaterThan(0);
      return `${results.length} filas`;
    });

    // 4) Dashboard con el chip.
    await openTab(page, /Dashboard/);
    const chip = page.locator('[data-slot="dashboard-topo-source"]');
    await rec.check('D1', 'dashboard: chip «Topografía procesada en este equipo» (modo local)', async () => {
      await expect(chip).toHaveAttribute('data-mode', 'local');
      await expect(chip).toContainText('Topografía procesada en este equipo');
      await expect(chip).toContainText(`Huella ${short(TOPO_SHA)}`);
    });
    await expect(page.locator('[data-slot="dashboard-context-bar"]')).toBeVisible();
    await screenshot(page, testInfo, 'dashboard-chip', secure);

    // 5) Perfiles: abre una sección y comprueba que la topografía tiene puntos.
    await openTab(page, 'Perfiles');
    const firstProfile = page.locator('button').filter({ has: page.locator('.js-plotly-plot') }).first();
    await expect(firstProfile).toBeVisible();
    await firstProfile.click();
    const chart = page.locator('[data-slot="profile-chart"] .js-plotly-plot');
    await expect(chart).toBeVisible();
    await rec.check('F1', 'perfiles: la sección abierta dibuja diseño y topografía con puntos', async () => {
      await expect.poll(() => chart.evaluate((element) => {
        const plot = element as HTMLElement & { _fullData?: Array<{ name?: string; x?: unknown[] }> };
        const trace = (name: string) => (plot._fullData ?? []).find((t) => t.name === name)?.x?.length ?? 0;
        return Math.min(trace('Diseño'), trace('Topografía'));
      })).toBeGreaterThan(5);
    });
    await screenshot(page, testInfo, 'profile-section', secure);

    // 6) Visor 3D con la malla simplificada generada en el navegador.
    await openTab(page, /Vista 3D/);
    await expect(page.locator('canvas').first()).toBeVisible();
    await rec.check('V1', '3D: visor con la malla simplificada local («generada en este equipo»)', async () => {
      await expect(page.getByText(/Vista simplificada de \d+ caras generada en este equipo/)).toBeVisible();
    });
    await page.waitForTimeout(2_000);
    await screenshot(page, testInfo, 'viewer-3d', secure);

    // 7) Mapa de calor horizontal (estaciones calculadas en el navegador).
    const heatmapResponse = page.waitForResponse((r) => /\/meshes\/[^/]+\/horizontal-deviation/.test(r.url()) && r.request().method() !== 'OPTIONS');
    // El asa de redimensionado del panel tapa el borde del checkbox: se pulsa su etiqueta, como haría una persona.
    await page.getByText('Mapa de calor horizontal', { exact: true }).click();
    const heatmap = await heatmapResponse;
    await rec.check('H1', 'mapa de calor: el servidor responde 200 con celdas medidas', async () => {
      expect(heatmap.status()).toBe(200);
      const body = (await heatmap.json()) as { cells?: unknown[]; summary?: { measured?: number; total?: number } };
      expect(body.cells?.length ?? 0).toBeGreaterThan(0);
      expect(body.summary?.measured ?? 0).toBeGreaterThan(0);
      return `${body.summary?.measured}/${body.summary?.total} celdas medidas`;
    });
    await expect(page.getByTestId('horizontal-deviation-toggle')).toBeChecked();
    await expect(page.getByText('Preparando las estaciones del mapa de calor…')).toHaveCount(0);
    // Vista en planta para que el mapa de calor quede a la vista en la captura.
    await page.getByRole('button', { name: 'Planta', exact: true }).click().catch(() => undefined);
    await page.waitForTimeout(2_500);
    await screenshot(page, testInfo, 'heatmap', secure);
    // Acercamiento a la franja de secciones (solo para la revisión visual; sin aserciones: la cámara es dependiente del visor).
    try {
      const pivot = page.getByRole('button', { name: 'Fijar pivote' });
      const zoom = async (steps: number) => {
        await page.mouse.move(800, 500);
        for (let i = 0; i < steps; i += 1) { await page.mouse.wheel(0, -300); await page.waitForTimeout(100); }
        await page.waitForTimeout(1_000);
      };
      await pivot.click();
      await page.mouse.click(1130, 730);
      await zoom(14);
      await pivot.click();
      await page.mouse.click(1045, 625);
      await zoom(30);
      await screenshot(page, testInfo, 'heatmap-zoom', secure);
    } catch (error) {
      testInfo.annotations.push({ type: 'heatmap-zoom', description: `captura de acercamiento omitida: ${String(error).slice(0, 120)}` });
    }

    // 8) Exportar Word: sube la grilla de planta (relieve del informe) y descarga el .docx.
    await openTab(page, 'Exportar');
    const downloadPromise = page.waitForEvent('download', { timeout: 300_000 });
    await page.getByRole('button', { name: 'Exportar Word' }).click();
    const download = await downloadPromise;
    await rec.check('E1', 'exportar Word: descarga un .docx no vacío (sube antes la grilla de planta)', async () => {
      expect(download.suggestedFilename()).toMatch(/\.docx$/);
      const file = await download.path();
      expect(fs.statSync(file).size).toBeGreaterThan(10_000);
      expect(probe.topo().some((b) => /\/topo\/local\/plan-grid$/.test(b.path))).toBe(true);
    });

    // 9) Red: lo enviado por la topografía.
    const net = probe.summary();
    await rec.check('N1', 'red: ninguna petición a /meshes/upload con el STL de topo (solo design.stl)', () => {
      const uploads = probe.uploads();
      expect(uploads.length, 'POST /meshes/upload').toBe(1);
      expect(uploads[0]!.files?.map((f) => f.name)).toEqual(['design.stl']);
      for (const u of uploads) {
        expect(u.bytes).toBeLessThan(TOPO_BYTES / 2);
        expect(u.files?.every((f) => f.size < TOPO_BYTES / 2)).toBe(true);
      }
      expect(probe.wire.filter((r) => /\/meshes\/upload$/.test(r.path) && (r.bodySize ?? 0) > TOPO_BYTES / 2)).toHaveLength(0);
      return `uploads: ${JSON.stringify(net.uploads)}`;
    });
    await rec.check('N2', 'red: el mayor cuerpo de /topo/local/* ≤ 1,2 MB', () => {
      expect(net.topo_requests).toBeGreaterThan(0);
      expect(net.largest_topo_body!.bytes).toBeLessThanOrEqual(MAX_BODY_BYTES);
      expect(net.wire_topo_max).toBeLessThanOrEqual(MAX_BODY_BYTES);
      return `mayor: ${net.largest_topo_body!.bytes} B en ${net.largest_topo_body!.path} (Playwright: ${net.wire_topo_max} B)`;
    });
    await rec.check('N3', 'red: el mayor cuerpo enviado por la topografía es la grilla (PUT /topo/local/plan-grid)', () => {
      expect(net.largest_topo_body!.path).toMatch(/\/topo\/local\/plan-grid$/);
    });
    await rec.check('N4', 'red: total enviado por la topografía ≤ 3 MB', () => {
      expect(net.topo_total_bytes).toBeLessThanOrEqual(MAX_TOTAL_TOPO_BYTES);
      expect(net.wire_topo_total).toBeLessThanOrEqual(MAX_TOTAL_TOPO_BYTES);
      return `total: ${net.topo_total_bytes} B en ${net.topo_requests} peticiones (Playwright: ${net.wire_topo_total} B)`;
    });

    // 10) Huella y almacenamiento.
    const registered = await registeredTopo(page, sid);
    const storage = await inspectStorage(page);
    await rec.check('S1', 'huella registrada en el servidor = SHA-256 del archivo (d59d9b93…a75d0)', () => {
      expect(JSON.stringify(registered)).toContain(TOPO_SHA);
      expect(TOPO_SHA.startsWith('d59d9b93') && TOPO_SHA.endsWith('a75d0')).toBe(true);
    });
    await rec.check('S2', secure ? 'almacén: OPFS (contexto seguro)' : 'almacén: IndexedDB (contexto no seguro)', () => {
      if (secure) {
        expect(storage.opfsAvailable).toBe(true);
        expect(storage.opfsBytes).toBe(TOPO_BYTES);
        expect(storage.idb?.blobCount ?? 0).toBe(0);
      } else {
        expect(storage.secure).toBe(false);
        expect(storage.opfsAvailable).toBe(false);
        expect(storage.idb?.blobCount).toBe(1);
        expect(storage.idb?.blobBytes).toBe(TOPO_BYTES);
      }
    });

    // 11) Recarga: la topografía se restaura sin pedir archivo.
    const uploadsBeforeReload = probe.uploads().length;
    await page.reload();
    await openTab(page, /Dashboard/);
    await rec.check('R1', 'recarga: la topografía se restaura sin pedir archivo (sin aviso, chip local, sin nueva subida)', async () => {
      await expect(page.locator('[data-slot="dashboard-topo-source"]')).toHaveAttribute('data-mode', 'local');
      await expect(page.locator('[data-slot="local-topo-gate"]')).toHaveCount(0);
      await expect(page.getByText('Esta sesión usa una topografía que no está en este navegador')).toHaveCount(0);
      expect(probe.uploads().length).toBe(uploadsBeforeReload);
      expect(probe.topo().filter((b) => b.bytes > MAX_BODY_BYTES)).toHaveLength(0);
    });

    await rec.check('C1', 'sin errores de consola ni excepciones en la página', () => {
      expect(probe.errors().join(' | ')).toBe('');
    });

    rec.finish({ net: probe.summary(), registered, storage, secure });
  });

  test('contexto nuevo: aviso de recarga, mismatch y resolución; la sesión (92 secciones, 226 resultados) no desaparece', async ({ page, context, browser }, testInfo) => {
    const probeA = await NetProbe.attach(context);
    const { sid, resultCount, evaluatedSections } = await buildProcessedSession(page, 'local');
    const secure = await isSecure(page);
    await probeA.detectWebgl(page);
    const rec = new Recorder(testInfo, 'contexto-nuevo', secure);
    // Espera a que el registro de la huella esté en el servidor antes de abrir el otro contexto.
    await expect.poll(async () => JSON.stringify(await registeredTopo(page, sid))).toContain(TOPO_SHA);
    await rec.check('A0', 'sesión de origen: 92 secciones y resultados en el servidor', () => {
      expect(resultCount).toBeGreaterThan(0);
      return `${resultCount} resultados en ${evaluatedSections} de ${sections.length} secciones`;
    });

    const { contextB, pageB, probeB, resultRows } = await openInNewContext(browser, testInfo, sid);
    try {
      const secureB = await isSecure(pageB);
      const gate = pageB.locator('[data-slot="local-topo-gate"]');

      await rec.check('A1', 'contexto nuevo: aparece el aviso de recarga (needs_reload) con nombre y huella', async () => {
        await expect(gate).toBeVisible();
        await expect(gate).toHaveAttribute('data-state', 'needs_reload');
        await expect(gate).toContainText('Esta sesión usa una topografía que no está en este navegador');
        await expect(gate).toContainText('topo.stl');
        await expect(gate).toContainText(short(TOPO_SHA));
      });
      await rec.check('A1b', 'con el aviso abierto la sesión sigue visible: 92 secciones, paso Procesar y estado «Completo»', async () => {
        const label = await expectSessionRestoredInUi(pageB, sections.length, evaluatedSections);
        await expectSidebarChip(pageB, 'needs_reload');
        return `insignia: «${label}»`;
      });
      await screenshot(pageB, testInfo, 'reload-notice', secureB);

      await rec.check('A2', 'archivo con otra huella (design.stl): estado mismatch con huellas obtenida y esperada', async () => {
        await gate.locator('input[type="file"]').setInputFiles(DESIGN_STL);
        await expect(gate).toHaveAttribute('data-state', 'mismatch');
        await expect(gate).toContainText('El archivo no coincide con la topografía de la sesión');
        await expect(gate).toContainText(short(DESIGN_SHA));
        await expect(gate).toContainText(short(TOPO_SHA));
      });
      await rec.check('A2b', 'con mismatch la sesión sigue visible (secciones y estado «Completo»)', async () => {
        await expectSessionRestoredInUi(pageB, sections.length, evaluatedSections);
      });
      await screenshot(pageB, testInfo, 'reload-mismatch', secureB);

      await rec.check('A3', 'archivo con la huella correcta (topo.stl): el aviso se resuelve y el chip del paso 1 pasa a local', async () => {
        await gate.locator('input[type="file"]').setInputFiles(TOPO_STL);
        await expect(gate).toHaveCount(0);
        await expectSidebarChip(pageB, 'local');
      });
      await rec.check('A5', 'resuelto el aviso: 92 secciones, paso Procesar e insignia «Completo»', async () => {
        const label = await expectSessionRestoredInUi(pageB, sections.length, evaluatedSections);
        return `insignia: «${label}»`;
      });
      await openTab(pageB, /Dashboard/);
      await rec.check('A6', 'resuelto el aviso: dashboard con los resultados del servidor, cobertura y chip «Topografía procesada en este equipo»', async () => {
        await expect(pageB.locator('[data-slot="dashboard-topo-source"]')).toHaveAttribute('data-mode', 'local');
        await expect(pageB.locator('[data-slot="dashboard-topo-source"]')).toContainText('Topografía procesada en este equipo');
        await expect(pageB.locator('[data-slot="dashboard-coverage-count"]')).toContainText(`de ${sections.length} secciones`);
        await expect.poll(() => resultRows.at(-1) ?? 0).toBe(resultCount);
        return `GET /process/results → ${resultRows.at(-1)} filas (origen: ${resultCount})`;
      });
      await screenshot(pageB, testInfo, 'reload-resolved', secureB);
      await rec.check('A4', 'el STL de topo no viajó al servidor en el contexto nuevo', () => {
        expect(probeB.uploads()).toHaveLength(0);
        expect(probeB.topo().filter((b) => b.bytes > MAX_BODY_BYTES)).toHaveLength(0);
        expect(probeB.wire.filter((r) => (r.bodySize ?? 0) > TOPO_BYTES / 2)).toHaveLength(0);
      });
      await rec.check('C1', 'sin errores de consola ni excepciones en la página', () => {
        expect(probeB.errors().join(' | '), 'contexto nuevo').toBe('');
        expect(probeA.errors().join(' | '), 'contexto original').toBe('');
      });
    } finally {
      await contextB.close();
    }
    rec.finish({ secure, resultCount });
  });

  test('flujo heredado (topo SUBIDA al servidor): la misma sesión abierta en un contexto nuevo muestra secciones y resultados', async ({ page, context, browser }, testInfo) => {
    const probeA = await NetProbe.attach(context);
    const { sid, resultCount, evaluatedSections } = await buildProcessedSession(page, 'server');
    const secure = await isSecure(page);
    const rec = new Recorder(testInfo, 'heredado-contexto-nuevo', secure);
    await rec.check('L0', 'sesión heredada: la topo sube completa a /meshes/upload y no hay registro local', async () => {
      const uploads = probeA.uploads();
      expect(uploads.map((u) => u.files?.[0]?.name).sort()).toEqual(['design.stl', 'topo.stl']);
      expect(uploads.find((u) => u.files?.[0]?.name === 'topo.stl')!.bytes).toBeGreaterThan(TOPO_BYTES);
      expect(await registeredTopo(page, sid)).toBeNull();
      expect(resultCount).toBeGreaterThan(0);
      return `${resultCount} resultados en ${evaluatedSections} de ${sections.length} secciones`;
    });

    const { contextB, pageB, resultRows } = await openInNewContext(browser, testInfo, sid);
    try {
      await rec.check('L1', 'contexto nuevo: sin aviso de recarga; 92 secciones, paso Procesar y «Completo»', async () => {
        const label = await expectSessionRestoredInUi(pageB, sections.length, evaluatedSections);
        await expect(pageB.locator('[data-slot="local-topo-gate"]')).toHaveCount(0);
        return `insignia: «${label}»`;
      });
      await openTab(pageB, /Dashboard/);
      await rec.check('L2', 'dashboard heredado: resultados del servidor y chip «Topografía guardada en el servidor»', async () => {
        await expect(pageB.locator('[data-slot="dashboard-topo-source"]')).toHaveAttribute('data-mode', 'server');
        await expect(pageB.locator('[data-slot="dashboard-topo-source"]')).toContainText('Topografía guardada en el servidor');
        await expect(pageB.locator('[data-slot="dashboard-coverage-count"]')).toContainText(`de ${sections.length} secciones`);
        await expect.poll(() => resultRows.at(-1) ?? 0).toBe(resultCount);
        return `GET /process/results → ${resultRows.at(-1)} filas`;
      });
      await screenshot(pageB, testInfo, 'legacy-new-context', secure);
    } finally {
      await contextB.close();
    }
    rec.finish({ secure, resultCount });
  });

  test('huella y almacén según el contexto (OPFS si es seguro, IndexedDB si no); la huella es la de sha256sum', async ({ page, context }, testInfo) => {
    const probe = await NetProbe.attach(context);
    const sid = await loadSurfaces(page);
    const secure = await isSecure(page);
    await probe.detectWebgl(page);
    const rec = new Recorder(testInfo, 'huella-almacen', secure);
    await expect.poll(async () => JSON.stringify(await registeredTopo(page, sid))).toContain(TOPO_SHA);
    const registered = await registeredTopo(page, sid);
    const storage = await inspectStorage(page);
    const subtle = await page.evaluate(() => typeof crypto.subtle !== 'undefined');

    await rec.check('S0', secure ? 'contexto seguro: crypto.subtle disponible (huella por Web Crypto)' : 'contexto no seguro: sin crypto.subtle ni OPFS (huella por sha2 en wasm)', () => {
      expect(subtle).toBe(secure);
    });
    await rec.check('S1', `huella igual a sha256sum (${short(TOPO_SHA)}…${TOPO_SHA.slice(-5)}) sea cual sea el camino (${secure ? 'crypto.subtle' : 'sha2 en wasm'})`, () => {
      expect(TOPO_SHA).toMatch(/^d59d9b93.*a75d0$/);
      expect(JSON.stringify(registered)).toContain(TOPO_SHA);
      return `contexto ${secure ? 'seguro' : 'no seguro'}`;
    });
    await rec.check('S2', secure ? 'catálogo en OPFS (contexto seguro)' : 'catálogo en IndexedDB (contexto no seguro, sin OPFS)', () => {
      if (secure) {
        expect(storage.opfsAvailable).toBe(true);
        expect(storage.opfsFiles).toBe(1);
        expect(storage.opfsBytes).toBe(TOPO_BYTES);
      } else {
        expect(storage.secure).toBe(false);
        expect(storage.opfsAvailable).toBe(false);
        expect(storage.idb?.stores).toEqual(expect.arrayContaining(['blobs', 'topos']));
        expect(storage.idb?.blobCount).toBe(1);
        expect(storage.idb?.blobBytes).toBe(TOPO_BYTES);
      }
      expect((storage.idb?.topos.length ?? 0)).toBe(1);
      return JSON.stringify({ opfsFiles: storage.opfsFiles, opfsBytes: storage.opfsBytes, blobCount: storage.idb?.blobCount, blobBytes: storage.idb?.blobBytes });
    });
    await rec.check('S3', 'tras recargar, la copia guardada se restaura (chip local) también desde ese almacén', async () => {
      await page.reload();
      await expectSidebarChip(page, 'local');
      await expect(page.locator('[data-slot="local-topo-gate"]')).toHaveCount(0);
    });
    await rec.check('C1', 'sin errores de consola ni excepciones en la página', () => {
      expect(probe.errors().join(' | ')).toBe('');
    });
    rec.finish({ secure, fingerprint: TOPO_SHA, registered, storage, net: probe.summary() });
  });

  test('STL ASCII: el motor local lo rechaza y la app ofrece la subida manual (con confirmación)', async ({ page, context }, testInfo) => {
    const probe = await NetProbe.attach(context);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'f6-ascii-'));
    try {
      const asciiFile = writeAsciiStl(tmp);
      await page.goto('/');
      const secure = await isSecure(page);
      await probe.detectWebgl(page);
      const rec = new Recorder(testInfo, 'stl-ascii', secure);
      await expect(topoZone(page)).toBeVisible();

      await topoZone(page).locator('input[type="file"]').setInputFiles(asciiFile);
      const offer = page.getByRole('alert').filter({ hasText: 'Este formato no se procesa en el navegador' });
      await rec.check('M1', 'STL ASCII: aviso de formato no procesable y botón «Subir al servidor»', async () => {
        await expect(offer).toBeVisible();
        await expect(offer.getByRole('button', { name: 'Subir al servidor' })).toBeVisible();
        expect(probe.uploads()).toHaveLength(0);
      });
      await rec.check('M2', 'la subida manual pide confirmación y, al confirmar, el archivo ASCII sube a /meshes/upload', async () => {
        await offer.getByRole('button', { name: 'Subir al servidor' }).click();
        const confirm = page.getByRole('group', { name: '¿Enviar la topografía completa al servidor?' });
        await expect(confirm).toBeVisible();
        expect(probe.uploads()).toHaveLength(0);
        await confirm.getByRole('button', { name: 'Confirmar' }).click();
        await expect(topoZone(page)).toContainText('topo-ascii.stl');
        const uploads = probe.uploads();
        expect(uploads).toHaveLength(1);
        expect(uploads[0]!.files?.map((f) => f.name)).toEqual(['topo-ascii.stl']);
      });
      await rec.check('C1', 'sin errores de consola ni excepciones en la página', () => {
        expect(probe.errors().join(' | ')).toBe('');
      });
      rec.finish({ secure });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
