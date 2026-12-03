/**
 * F4.11 — estaciones intermedias del mapa de calor cortadas en el navegador.
 * Motor: `FakeEngine` (envuelto para espiar los cortes). Servidor: doble en memoria que
 * responde como `GET /topo/local/stations` y `PUT /topo/local/profiles` (F4.10a).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CUTTER_VERSION,
  EngineError,
  MAX_PROFILE_BODY_MB,
  type CutItem,
  type EngineCallOptions,
  type LoadedTopo,
  type SectionWire,
} from '../../engine/contract';
import { FakeEngine } from '../../engine/fake';
import { decodeTpf1, type DecodedTpf1 } from '../../engine/tpf1';
import { initialLocalTopoState, useLocalTopo } from '../../stores/localTopo';
import { TPF1_CONTENT_TYPE } from '../contract';
import { createHeatmapStations, STATIONS_URL } from '../heatmapStations';
import { PROFILE_BATCH_SIZE, PROFILES_URL, type SyncHttp } from '../sync';

const MAX_BODY_BYTES = MAX_PROFILE_BODY_MB * 1024 * 1024;

function wire(i: number): SectionWire {
  const key = (i + 1000).toString(16).padStart(32, '0');
  return {
    section_key: key,
    name: `E-${i}`,
    origin: [10 * i, 5 * i],
    dx: 0,
    dy: 1,
    lower: -50,
    upper: 50,
  };
}

function readBlob(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') {
    return blob.arrayBuffer().then((b) => new Uint8Array(b));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

function httpError(status: number, detail: unknown): Error {
  return Object.assign(new Error(`HTTP ${status}`), { response: { status, data: { detail } } });
}

interface PutRecord {
  contentType: string | undefined;
  size: number;
  isBlob: boolean;
  decoded: DecodedTpf1;
}

class FakeServer {
  /** Estaciones que el servidor reparte (las que ya existen no se ofrecen). */
  stations: SectionWire[];
  readonly ready = new Set<string>();
  readonly puts: PutRecord[] = [];
  readonly getParams: Array<Record<string, unknown> | undefined> = [];
  /** Claves que el PUT ya no reconoce (`unknown_section_key`). */
  unknown = new Set<string>();
  onPut: ((call: number) => unknown) | null = null;
  getError: unknown = null;
  topoSha: string;
  cutterVersion = CUTTER_VERSION;
  /** Sector que resuelve el servidor cuando el cliente no manda ninguno. */
  resolvedSector = 'Norte';

  constructor(count: number, topoSha: string) {
    this.stations = Array.from({ length: count }, (_, i) => wire(i));
    this.topoSha = topoSha;
  }

  get missing(): SectionWire[] {
    return this.stations.filter((w) => !this.ready.has(w.section_key));
  }

  readonly http: SyncHttp = {
    get: vi.fn(async (url: string, config?: { params?: Record<string, unknown> }) => {
      if (url !== STATIONS_URL) throw new Error(`unexpected GET ${url}`);
      this.getParams.push(config?.params);
      if (this.getError) throw this.getError;
      const requested = config?.params?.sector;
      return {
        data: {
          topo_sha256: this.topoSha,
          cutter_version: this.cutterVersion,
          kind: 'station',
          sector: typeof requested === 'string' ? requested : this.resolvedSector,
          longitudinal_step: config?.params?.longitudinal_step,
          sections: this.missing,
        },
      };
    }) as SyncHttp['get'],
    put: vi.fn(async (url: string, body: unknown, config?: { headers?: Record<string, string> }) => {
      if (url !== PROFILES_URL) throw new Error(`unexpected PUT ${url}`);
      const blob = body as Blob;
      const decoded = decodeTpf1(await readBlob(blob));
      this.puts.push({
        contentType: config?.headers?.['Content-Type'],
        size: blob.size,
        isBlob: body instanceof Blob,
        decoded,
      });
      const hook = this.onPut?.(this.puts.length);
      if (hook !== undefined) return hook as { data: unknown };
      const configured = new Set(this.stations.map((w) => w.section_key));
      const rejected: { section_key: string; reason: string }[] = [];
      let stored = 0;
      for (const item of decoded.items) {
        if (this.unknown.has(item.sectionKey) || !configured.has(item.sectionKey)) {
          rejected.push({ section_key: item.sectionKey, reason: 'unknown_section_key' });
        } else {
          this.ready.add(item.sectionKey);
          stored += 1;
        }
      }
      return { data: { stored, rejected } };
    }) as SyncHttp['put'],
  };
}

class SpyEngine extends FakeEngine {
  readonly cuts: number[] = [];
  itemFactory: ((s: SectionWire) => CutItem) | null = null;

  override async cutSections(
    handle: number,
    sections: SectionWire[],
    o?: EngineCallOptions,
  ): Promise<CutItem[]> {
    this.cuts.push(sections.length);
    if (!this.itemFactory) return super.cutSections(handle, sections, o);
    return sections.map((s) => this.itemFactory!(s));
  }
}

function bigItem(s: SectionWire, nodes: number): CutItem {
  const distances = new Float64Array(nodes);
  const elevations = new Float64Array(nodes);
  for (let i = 0; i < nodes; i++) {
    distances[i] = i * 0.001;
    elevations[i] = 100 + (i % 7);
  }
  return { sectionKey: s.section_key, status: 'ok', warnings: [], distances, elevations };
}

async function openTopo(engine: SpyEngine, fill = 7): Promise<LoadedTopo> {
  const bytes = new Uint8Array(84 + 50 * 4).fill(fill);
  const info = await engine.loadStl(new File([bytes], 'topo.stl'));
  useLocalTopo.setState({
    ...initialLocalTopoState,
    status: 'ready',
    sha256: info.sha256,
    filename: 'topo.stl',
    handle: info.handle,
    info,
  });
  return info;
}

async function setup(count = 459) {
  const engine = new SpyEngine();
  const info = await openTopo(engine);
  const server = new FakeServer(count, info.sha256);
  const stations = createHeatmapStations({ http: server.http, getEngine: () => engine });
  return { engine, server, info, stations };
}

/** Registra cada valor distinto que toma `heatmapSync`. */
function watchHeatmapSync(): { seen: string[]; stop: () => void } {
  const seen: string[] = [useLocalTopo.getState().heatmapSync];
  const stop = useLocalTopo.subscribe((s, prev) => {
    if (s.heatmapSync !== prev.heatmapSync) seen.push(s.heatmapSync);
  });
  return { seen, stop };
}

beforeEach(() => {
  useLocalTopo.getState().reset();
});

afterEach(() => {
  useLocalTopo.getState().reset();
  vi.restoreAllMocks();
});

describe('ensureStations', () => {
  it('sesión real: las 459 faltantes se cortan en lotes de 16 y se suben en un solo ciclo GET/cut/PUT', async () => {
    const { server, engine, stations, info } = await setup(459);

    const result = await stations.ensureStations({ sector: 'Norte', longitudinalStep: 2 });

    expect(result).toMatchObject({ state: 'done', stored: 459, rejected: [] });
    expect(PROFILE_BATCH_SIZE).toBe(16);
    expect(server.getParams).toHaveLength(1);
    expect(engine.cuts).toHaveLength(Math.ceil(459 / 16));
    expect(engine.cuts.slice(0, -1).every((n) => n === 16)).toBe(true);
    expect(engine.cuts.reduce((a, b) => a + b, 0)).toBe(459);
    expect(server.puts).toHaveLength(engine.cuts.length);
    expect(server.missing).toEqual([]);
    for (const put of server.puts) {
      expect(put.contentType).toBe(TPF1_CONTENT_TYPE);
      expect(put.isBlob).toBe(true);
      expect(put.decoded.header).toMatchObject({
        kind: 'station',
        sector: 'Norte',
        longitudinal_step: 2,
        topo_sha256: info.sha256,
        cutter_version: CUTTER_VERSION,
        engine: { kind: 'wasm', fp_mode: 26 },
      });
    }
    // La petición del GET lleva el sector y el paso, nunca `vertical_step`.
    expect(server.getParams[0]).toEqual({ sector: 'Norte', longitudinal_step: 2 });
  });

  it('un sector vacío viaja como "" en el GET y en la cabecera del lote', async () => {
    const { server, stations } = await setup(5);

    const result = await stations.ensureStations({ sector: '', longitudinalStep: 2.5 });

    expect(result.state).toBe('done');
    expect(server.getParams[0]).toEqual({ sector: '', longitudinal_step: 2.5 });
    expect(server.puts[0].decoded.header).toMatchObject({
      kind: 'station',
      sector: '',
      longitudinal_step: 2.5,
    });
  });

  it('sin sector no manda el parámetro y la cabecera usa el sector que resolvió el servidor', async () => {
    const { server, stations } = await setup(3);
    server.resolvedSector = 'Sur';

    await stations.ensureStations({ sector: null, longitudinalStep: 2 });

    expect(server.getParams[0]).toEqual({ longitudinal_step: 2 });
    expect(server.puts[0].decoded.header).toMatchObject({ kind: 'station', sector: 'Sur' });
  });

  it('heatmapSync recorre idle → preparing → idle en el caso feliz', async () => {
    const { stations } = await setup(20);
    const { seen, stop } = watchHeatmapSync();

    await stations.ensureStations({ sector: 'Norte', longitudinalStep: 2 });
    stop();

    expect(seen).toEqual(['idle', 'preparing', 'idle']);
  });

  it('sin estaciones pendientes no corta ni sube, y heatmapSync vuelve a idle', async () => {
    const { server, engine, stations } = await setup(4);
    for (const w of server.stations) server.ready.add(w.section_key);
    const { seen, stop } = watchHeatmapSync();

    const result = await stations.ensureStations({ sector: 'Norte', longitudinalStep: 2 });
    stop();

    expect(result.state).toBe('idle');
    expect(engine.cuts).toEqual([]);
    expect(server.puts).toEqual([]);
    expect(seen).toEqual(['idle', 'preparing', 'idle']);
  });

  it('no escribe en `sync` (el avance de las secciones) del store', async () => {
    const { stations } = await setup(20);
    const before = useLocalTopo.getState().sync;

    await stations.ensureStations({ sector: 'Norte', longitudinalStep: 2 });

    expect(useLocalTopo.getState().sync).toBe(before);
  });

  it('ninguna petición supera MAX_PROFILE_BODY_MB: divide los lotes grandes', async () => {
    const { server, engine, stations } = await setup(16);
    engine.itemFactory = (s) => bigItem(s, 150_000); // 16 × 150 000 × 16 B ≈ 38 MB

    const result = await stations.ensureStations({ sector: 'Norte', longitudinalStep: 2 });

    expect(result.state).toBe('done');
    expect(server.puts.length).toBeGreaterThan(1);
    for (const put of server.puts) expect(put.size).toBeLessThanOrEqual(MAX_BODY_BYTES);
    expect(server.missing).toEqual([]);
  });

  it('rechazo parcial unknown_section_key: guarda el resto, vuelve a pedir una vez y no reenvía la rechazada', async () => {
    const { server, stations } = await setup(20);
    const dropped = server.stations[3].section_key;
    server.unknown.add(dropped);

    const result = await stations.ensureStations({ sector: 'Norte', longitudinalStep: 2 });

    expect(result.state).toBe('done');
    expect(result.stored).toBe(19);
    expect(result.rejected).toEqual([{ section_key: dropped, reason: 'unknown_section_key' }]);
    expect(server.getParams).toHaveLength(2);
    const sent = server.puts.flatMap((p) => p.decoded.items.map((i) => i.sectionKey));
    expect(sent.filter((k) => k === dropped)).toHaveLength(1);
    expect(useLocalTopo.getState().heatmapSync).toBe('idle');
  });

  it('un rechazo con otro motivo es error y deja heatmapSync en error', async () => {
    const { server, stations } = await setup(5);
    server.onPut = () => ({
      data: { stored: 0, rejected: [{ section_key: server.stations[0].section_key, reason: 'bad_nodes' }] },
    });

    const result = await stations.ensureStations({ sector: 'Norte', longitudinalStep: 2 });

    expect(result.state).toBe('error');
    expect(result.error?.code).toBe('profile_rejected');
    expect(useLocalTopo.getState().heatmapSync).toBe('error');
  });

  it('errores de contrato del servidor detienen el ciclo con su código y heatmapSync = error', async () => {
    const { server, engine, stations } = await setup(5);
    server.getError = httpError(409, { code: 'topo_fingerprint_mismatch' });

    const result = await stations.ensureStations({ sector: 'Norte', longitudinalStep: 2 });

    expect(result.state).toBe('error');
    expect(result.error?.code).toBe('topo_fingerprint_mismatch');
    expect(result.cause).toBe(server.getError);
    expect(engine.cuts).toEqual([]);
    expect(useLocalTopo.getState().heatmapSync).toBe('error');
  });

  it('una huella o versión de cortador distintas en la respuesta detienen el ciclo', async () => {
    const a = await setup(3);
    a.server.topoSha = 'f'.repeat(64);
    const r1 = await a.stations.ensureStations({ sector: 'Norte', longitudinalStep: 2 });
    expect(r1.error?.code).toBe('topo_fingerprint_mismatch');

    const b = await setup(3);
    b.server.cutterVersion = 'otra-version';
    const r2 = await b.stations.ensureStations({ sector: 'Norte', longitudinalStep: 2 });
    expect(r2.error?.code).toBe('cutter_version_mismatch');
    expect(b.engine.cuts).toEqual([]);
  });

  it('sin topografía lista no hace nada ni toca heatmapSync (el servidor decide)', async () => {
    const { server, stations } = await setup(3);
    useLocalTopo.setState({ ...initialLocalTopoState, status: 'needs_reload' });
    const { seen, stop } = watchHeatmapSync();

    const result = await stations.ensureStations({ sector: 'Norte', longitudinalStep: 2 });
    stop();

    expect(result).toMatchObject({ state: 'skipped', reason: 'not_ready' });
    expect(server.getParams).toEqual([]);
    expect(seen).toEqual(['idle']);
  });

  it('si la topografía cambia durante el ciclo se detiene sin pisar el estado nuevo', async () => {
    const { server, engine, stations } = await setup(40);
    const original = engine.cutSections.bind(engine);
    vi.spyOn(engine, 'cutSections').mockImplementationOnce(async (h, s, o) => {
      const out = await original(h, s, o);
      // El controlador cargó otro archivo: estado de carga, heatmapSync en reposo.
      useLocalTopo.setState({ ...initialLocalTopoState, status: 'loading' });
      return out;
    });

    const result = await stations.ensureStations({ sector: 'Norte', longitudinalStep: 2 });

    expect(result).toMatchObject({ state: 'skipped', reason: 'topo_changed' });
    expect(server.puts).toEqual([]);
    expect(useLocalTopo.getState().heatmapSync).toBe('idle');
  });

  it('una señal cancelada detiene el ciclo sin error y restablece heatmapSync', async () => {
    const { server, stations } = await setup(60);
    const controller = new AbortController();
    server.onPut = () => controller.abort();

    const result = await stations.ensureStations({
      sector: 'Norte',
      longitudinalStep: 2,
      signal: controller.signal,
    });

    expect(result).toMatchObject({ state: 'skipped', reason: 'aborted' });
    expect(server.puts).toHaveLength(1);
    expect(useLocalTopo.getState().heatmapSync).toBe('idle');
  });

  it('llamadas simultáneas con los mismos parámetros comparten una sola ejecución', async () => {
    const { server, engine, stations } = await setup(20);
    const params = { sector: 'Norte', longitudinalStep: 2 };

    const [a, b] = await Promise.all([stations.ensureStations(params), stations.ensureStations(params)]);

    expect(a).toBe(b);
    expect(server.getParams).toHaveLength(1);
    expect(engine.cuts).toEqual([16, 4]);
  });

  it('parámetros distintos se encadenan y heatmapSync termina en idle', async () => {
    const { server, stations } = await setup(10);
    const { seen, stop } = watchHeatmapSync();

    const [a, b] = await Promise.all([
      stations.ensureStations({ sector: 'Norte', longitudinalStep: 2 }),
      stations.ensureStations({ sector: 'Norte', longitudinalStep: 4 }),
    ]);
    stop();

    expect(a.state).toBe('done');
    expect(b.state).toBe('idle'); // el primero ya subió todo lo que había
    expect(server.getParams).toHaveLength(2);
    expect(seen.at(-1)).toBe('idle');
    expect(seen).not.toContain('error');
  });
});

describe('heatmapSync con vuelos encolados (W10-02)', () => {
  it('un vuelo encolado que se aborta antes de arrancar deja heatmapSync en idle', async () => {
    const { engine, stations } = await setup(20);
    const original = engine.cutSections.bind(engine);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inCut!: () => void;
    const cutting = new Promise<void>((resolve) => {
      inCut = resolve;
    });
    vi.spyOn(engine, 'cutSections').mockImplementationOnce(async (h, s, o) => {
      inCut();
      await gate;
      return original(h, s, o);
    });
    const { seen, stop } = watchHeatmapSync();

    const first = stations.ensureStations({ sector: 'Norte', longitudinalStep: 2 });
    await cutting; // vuelo 1 en curso
    const controller = new AbortController();
    const second = stations.ensureStations({
      sector: 'Norte',
      longitudinalStep: 4,
      signal: controller.signal,
    });
    controller.abort(); // vuelo 2 encolado y abortado antes de arrancar
    release();
    const [a, b] = await Promise.all([first, second]);
    await new Promise((r) => setTimeout(r, 0));
    stop();

    expect(a.state).toBe('done');
    expect(b).toMatchObject({ state: 'skipped', reason: 'aborted' });
    expect(useLocalTopo.getState().heatmapSync).toBe('idle');
    expect(seen).not.toContain('error');
  });

  it('un vuelo abortado no pisa el estado de un vuelo más nuevo que sigue vivo', async () => {
    const { engine, stations } = await setup(20);
    const original = engine.cutSections.bind(engine);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inCut!: () => void;
    const cutting = new Promise<void>((resolve) => {
      inCut = resolve;
    });
    vi.spyOn(engine, 'cutSections').mockImplementationOnce(async (h, s, o) => {
      inCut();
      await gate;
      return original(h, s, o);
    });

    const first = stations.ensureStations({ sector: 'Norte', longitudinalStep: 2 });
    await cutting;
    const controller = new AbortController();
    const second = stations.ensureStations({
      sector: 'Norte',
      longitudinalStep: 4,
      signal: controller.signal,
    });
    controller.abort();
    // Vuelo 3 más nuevo: él es quien escribe el estado final.
    const third = stations.ensureStations({ sector: 'Sur', longitudinalStep: 4 });
    const { seen, stop } = watchHeatmapSync();
    release();
    await Promise.all([first, second, third]);
    stop();

    expect(useLocalTopo.getState().heatmapSync).toBe('idle');
    expect(seen).not.toContain('error');
  });

  it('el segundo 409 mientras otro vuelo prepara no escribe error', async () => {
    const { stations } = await setup(20);
    const second = httpError(409, { code: 'topo_profiles_missing', kind: 'station' });
    let other: Promise<unknown> | null = null;
    const fetchMap = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(httpError(409, { code: 'topo_profiles_missing' }))
      .mockImplementationOnce(async () => {
        // Otra consulta empieza a preparar justo antes de que llegue el segundo 409.
        other = stations.ensureStations({ sector: 'Sur', longitudinalStep: 4 });
        throw second;
      });
    const { seen, stop } = watchHeatmapSync();

    await expect(
      stations.withStations({ sector: 'Norte', longitudinalStep: 2 }, fetchMap),
    ).rejects.toBe(second);
    await other;
    stop();

    expect(seen).not.toContain('error');
    expect(useLocalTopo.getState().heatmapSync).toBe('idle');
  });

  it('el segundo 409 con la señal del llamador abortada no escribe error', async () => {
    const { stations } = await setup(20);
    const controller = new AbortController();
    const second = httpError(409, { code: 'topo_profiles_missing', kind: 'station' });
    const fetchMap = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(httpError(409, { code: 'topo_profiles_missing' }))
      .mockImplementationOnce(async () => {
        controller.abort();
        throw second;
      });
    const { seen, stop } = watchHeatmapSync();

    await expect(
      stations.withStations(
        { sector: 'Norte', longitudinalStep: 2, signal: controller.signal },
        fetchMap,
      ),
    ).rejects.toBe(second);
    stop();

    expect(seen).not.toContain('error');
    expect(useLocalTopo.getState().heatmapSync).toBe('idle');
  });
});

describe('withStations (un reintento ante 409 topo_profiles_missing)', () => {
  const missing409 = () => httpError(409, { code: 'topo_profiles_missing', kind: 'station', missing: ['x'] });

  it('caso feliz: prepara las estaciones y pide el mapa una sola vez', async () => {
    const { server, stations } = await setup(20);
    const fetchMap = vi.fn(async () => 'mapa');
    const { seen, stop } = watchHeatmapSync();

    const map = await stations.withStations({ sector: 'Norte', longitudinalStep: 2 }, fetchMap);
    stop();

    expect(map).toBe('mapa');
    expect(fetchMap).toHaveBeenCalledTimes(1);
    expect(server.missing).toEqual([]);
    expect(seen).toEqual(['idle', 'preparing', 'idle']);
  });

  it('el primer 409 topo_profiles_missing prepara de nuevo y reintenta; el segundo intento sirve', async () => {
    const { server, stations } = await setup(20);
    const fetchMap = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(missing409())
      .mockResolvedValueOnce('mapa');
    const { seen, stop } = watchHeatmapSync();

    const map = await stations.withStations({ sector: 'Norte', longitudinalStep: 2 }, fetchMap);
    stop();

    expect(map).toBe('mapa');
    expect(fetchMap).toHaveBeenCalledTimes(2);
    expect(server.getParams).toHaveLength(2);
    expect(seen).toEqual(['idle', 'preparing', 'idle', 'preparing', 'idle']);
  });

  it('el segundo 409 propaga el error original y deja heatmapSync en error', async () => {
    const { stations } = await setup(20);
    const second = missing409();
    const fetchMap = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(missing409())
      .mockRejectedValueOnce(second);
    const { seen, stop } = watchHeatmapSync();

    await expect(
      stations.withStations({ sector: 'Norte', longitudinalStep: 2 }, fetchMap),
    ).rejects.toBe(second);
    stop();

    expect(fetchMap).toHaveBeenCalledTimes(2);
    expect(seen).toEqual(['idle', 'preparing', 'idle', 'preparing', 'idle', 'error']);
  });

  it('otro error del mapa no reintenta ni marca error', async () => {
    const { stations } = await setup(5);
    const failure = httpError(500, 'boom');
    const fetchMap = vi.fn(async () => {
      throw failure;
    });

    await expect(
      stations.withStations({ sector: 'Norte', longitudinalStep: 2 }, fetchMap),
    ).rejects.toBe(failure);
    expect(fetchMap).toHaveBeenCalledTimes(1);
    expect(useLocalTopo.getState().heatmapSync).toBe('idle');
  });

  it('un 409 con otro código no reintenta', async () => {
    const { stations } = await setup(5);
    const failure = httpError(409, { code: 'topo_fingerprint_mismatch' });
    const fetchMap = vi.fn(async () => {
      throw failure;
    });

    await expect(
      stations.withStations({ sector: 'Norte', longitudinalStep: 2 }, fetchMap),
    ).rejects.toBe(failure);
    expect(fetchMap).toHaveBeenCalledTimes(1);
  });

  it('si preparar las estaciones falla, no pide el mapa y propaga el error del servidor', async () => {
    const { server, stations } = await setup(5);
    server.getError = httpError(413, 'too many cuts');
    const fetchMap = vi.fn(async () => 'mapa');

    await expect(
      stations.withStations({ sector: 'Norte', longitudinalStep: 2 }, fetchMap),
    ).rejects.toBe(server.getError);
    expect(fetchMap).not.toHaveBeenCalled();
    expect(useLocalTopo.getState().heatmapSync).toBe('error');
  });

  it('un fallo del motor (sin respuesta HTTP) se propaga con su código en detail', async () => {
    const { engine, stations } = await setup(5);
    vi.spyOn(engine, 'cutSections').mockRejectedValue(new EngineError('out_of_memory'));
    const fetchMap = vi.fn(async () => 'mapa');

    const error = await stations
      .withStations({ sector: 'Norte', longitudinalStep: 2 }, fetchMap)
      .catch((e: unknown) => e);

    expect(fetchMap).not.toHaveBeenCalled();
    expect(error).toMatchObject({ response: { data: { detail: { code: 'out_of_memory' } } } });
    expect(useLocalTopo.getState().heatmapSync).toBe('error');
  });

  it('sin topografía lista (not_ready) pide el mapa igual: el servidor responde 409 y se traduce', async () => {
    const { server, stations } = await setup(5);
    useLocalTopo.setState({ ...initialLocalTopoState, status: 'needs_reload' });
    const second = missing409();
    const fetchMap = vi.fn(async () => {
      throw second;
    });

    await expect(
      stations.withStations({ sector: 'Norte', longitudinalStep: 2 }, fetchMap),
    ).rejects.toBe(second);
    expect(fetchMap).toHaveBeenCalledTimes(2);
    expect(server.getParams).toEqual([]);
  });

  it('si la topografía cambia durante la preparación no pide el mapa (consulta obsoleta)', async () => {
    const { engine, stations } = await setup(40);
    const original = engine.cutSections.bind(engine);
    vi.spyOn(engine, 'cutSections').mockImplementationOnce(async (h, s, o) => {
      const out = await original(h, s, o);
      useLocalTopo.setState({ ...initialLocalTopoState, status: 'loading' });
      return out;
    });
    const fetchMap = vi.fn(async () => 'mapa');

    await expect(
      stations.withStations({ sector: 'Norte', longitudinalStep: 2 }, fetchMap),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMap).not.toHaveBeenCalled();
  });
});
