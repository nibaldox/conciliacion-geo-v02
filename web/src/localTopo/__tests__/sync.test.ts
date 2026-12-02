/**
 * F4.8a — sincronización de perfiles de sección con el servidor.
 * Motor: `FakeEngine` (envuelto para espiar los cortes). Servidor: doble en
 * memoria que decodifica el TPF1 recibido (`decodeTpf1`) y responde como
 * `api/routers/topo_local*.py` (`pending`, `profiles`, 409/413/422).
 */

import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { AxiosHeaders, AxiosRequestConfig } from 'axios';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import client from '../../api/client';
import { PROCESS_MUTATION_KEY, useProcess } from '../../api/hooks';
import {
  CUT_SUBBATCH_SIZE,
  CUTTER_VERSION,
  MAX_PROFILE_BODY_MB,
  type CutItem,
  type EngineCallOptions,
  type LoadedTopo,
  type SectionWire,
} from '../../engine/contract';
import { setEngine } from '../../engine';
import { FakeEngine } from '../../engine/fake';
import { decodeTpf1 } from '../../engine/tpf1';
import { useSession } from '../../stores/session';
import { initialLocalTopoState, useLocalTopo } from '../../stores/localTopo';
import { TPF1_CONTENT_TYPE, localMeshId, type TopoLocalPendingResponse } from '../contract';
import {
  PROFILE_BATCH_SIZE,
  SYNC_INVALIDATED_QUERY_KEYS,
  createTopoSync,
  type SyncHttp,
  type SyncRequestConfig,
  type TopoSyncResult,
} from '../sync';
import { useTopoSync, type EnsureProfilesFn } from '../useTopoSync';

// ---------------------------------------------------------------------------
// Dobles
// ---------------------------------------------------------------------------

const MAX_BODY_BYTES = MAX_PROFILE_BODY_MB * 1024 * 1024;

function wire(i: number): SectionWire {
  const key = i.toString(16).padStart(32, '0');
  return {
    section_key: key,
    name: `S-${String(i + 1).padStart(2, '0')}`,
    origin: [10 * i, 5 * i],
    dx: 0,
    dy: 1,
    lower: -50,
    upper: 50,
  };
}

function wires(n: number): SectionWire[] {
  return Array.from({ length: n }, (_, i) => wire(i));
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

interface PutRecord {
  contentType: string | undefined;
  size: number;
  keys: string[];
  isBlob: boolean;
}

function httpError(status: number, detail: unknown): Error {
  return Object.assign(new Error(`HTTP ${status}`), { response: { status, data: { detail } } });
}

type PutHook = (call: number) => unknown | void;

class FakeServer {
  /** Secciones configuradas (las que `pending` ofrece si faltan). */
  configured: SectionWire[];
  readonly ready = new Set<string>();
  readonly puts: PutRecord[] = [];
  pendingCalls = 0;
  /** Claves que el servidor ya no reconoce (`unknown_section_key`). */
  unknown = new Set<string>();
  /** Si se define, lanza ese error en el PUT número `call` (1-based) o devuelve una respuesta. */
  onPut: PutHook | null = null;
  pendingError: unknown = null;
  topoSha: string;
  cutterVersion = CUTTER_VERSION;

  constructor(
    count: number,
    topoSha: string,
  ) {
    this.configured = wires(count);
    this.topoSha = topoSha;
  }

  /** Lo que el servidor guarda: `sections_ready` de `GET /topo/local/status`. */
  get sectionsReady(): number {
    return this.configured.filter((w) => this.ready.has(w.section_key)).length;
  }

  readonly http: SyncHttp = {
    get: vi.fn(async (url: string) => {
      if (url !== '/topo/local/pending') throw new Error(`unexpected GET ${url}`);
      this.pendingCalls += 1;
      if (this.pendingError) throw this.pendingError;
      const sections = this.configured.filter((w) => !this.ready.has(w.section_key));
      const data: TopoLocalPendingResponse = {
        topo_sha256: this.topoSha,
        cutter_version: this.cutterVersion,
        sections,
      };
      return { data };
    }) as SyncHttp['get'],
    put: vi.fn(async (url: string, body: unknown, config?: { headers?: Record<string, string> }) => {
      if (url !== '/topo/local/profiles') throw new Error(`unexpected PUT ${url}`);
      const blob = body as Blob;
      const decoded = decodeTpf1(await readBlob(blob));
      const keys = decoded.items.map((i) => i.sectionKey);
      this.puts.push({
        contentType: config?.headers?.['Content-Type'],
        size: blob.size,
        keys,
        isBlob: body instanceof Blob,
      });
      const hook = this.onPut?.(this.puts.length);
      if (hook !== undefined) return hook as { data: unknown };
      const configured = new Set(this.configured.map((w) => w.section_key));
      const rejected: { section_key: string; reason: string }[] = [];
      let stored = 0;
      for (const key of keys) {
        if (this.unknown.has(key) || !configured.has(key)) {
          rejected.push({ section_key: key, reason: 'unknown_section_key' });
        } else {
          this.ready.add(key);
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

function newQueryClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
}

interface Setup {
  engine: SpyEngine;
  server: FakeServer;
  qc: QueryClient;
  invalidate: MockInstance<QueryClient['invalidateQueries']>;
  info: LoadedTopo;
  sync: ReturnType<typeof createTopoSync>;
}

async function setup(count = 92): Promise<Setup> {
  const engine = new SpyEngine();
  const info = await openTopo(engine);
  const server = new FakeServer(count, info.sha256);
  const qc = newQueryClient();
  const invalidate = vi.spyOn(qc, 'invalidateQueries');
  const sync = createTopoSync({ http: server.http, getEngine: () => engine, queryClient: qc });
  return { engine, server, qc, invalidate, info, sync };
}

beforeEach(() => {
  useLocalTopo.getState().reset();
  useSession.getState().reset();
});

afterEach(() => {
  useLocalTopo.getState().reset();
  useSession.getState().reset();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// ensureProfiles
// ---------------------------------------------------------------------------

describe('ensureProfiles', () => {
  it('sube las 92 pendientes en un PUT por lote de 16 y deja sections_ready en 92', async () => {
    const { server, engine, sync, invalidate } = await setup(92);

    const result = await sync.ensureProfiles();

    expect(result).toMatchObject({ state: 'done', stored: 92, rejected: [] });
    expect(PROFILE_BATCH_SIZE).toBe(16);
    expect(engine.cuts).toEqual([16, 16, 16, 16, 16, 12]);
    expect(server.puts.map((p) => p.keys.length)).toEqual([16, 16, 16, 16, 16, 12]);
    expect(server.sectionsReady).toBe(92);
    expect(server.pendingCalls).toBe(1);
    expect(useLocalTopo.getState().sync).toEqual({ state: 'done', done: 92, total: 92 });
    const keys = invalidate.mock.calls.map(([filters]) => filters?.queryKey);
    expect(keys).toEqual(SYNC_INVALIDATED_QUERY_KEYS.map((k) => [...k]));
    expect(SYNC_INVALIDATED_QUERY_KEYS).toEqual([
      ['profile'],
      ['export-levels'],
      ['process-status'],
      ['results'],
    ]);
  });

  it('envía cada PUT como Blob con el Content-Type binario TPF1', async () => {
    const { server, sync } = await setup(3);

    await sync.ensureProfiles();

    expect(server.puts).toHaveLength(1);
    expect(server.puts[0].contentType).toBe(TPF1_CONTENT_TYPE);
    expect(server.puts[0].contentType).toBe('application/vnd.conciliacion.tpf1');
    expect(server.puts[0].isBlob).toBe(true);
  });

  it('el lote lleva la huella, la versión del cortador y el motor en la cabecera', async () => {
    const { server, sync, info } = await setup(2);
    let header: unknown = null;
    vi.mocked(server.http.put).mockImplementationOnce(async (_url, body) => {
      const decoded = decodeTpf1(await readBlob(body as Blob));
      header = decoded.header;
      return { data: { stored: 2, rejected: [] } };
    });

    await sync.ensureProfiles();

    expect(header).toMatchObject({
      kind: 'section',
      topo_sha256: info.sha256,
      cutter_version: CUTTER_VERSION,
      engine: { kind: 'wasm', fp_mode: 26 },
    });
  });

  it('sin pendientes no corta, no sube, no invalida ni toca el estado', async () => {
    const { server, engine, sync, invalidate } = await setup(5);
    for (const w of server.configured) server.ready.add(w.section_key);

    const result = await sync.ensureProfiles();

    expect(result.state).toBe('idle');
    expect(server.pendingCalls).toBe(1);
    expect(engine.cuts).toEqual([]);
    expect(server.puts).toEqual([]);
    expect(invalidate).not.toHaveBeenCalled();
    expect(useLocalTopo.getState().sync).toEqual({ state: 'idle', done: 0, total: 0 });
  });

  it('dos llamadas simultáneas comparten una sola ejecución', async () => {
    const { server, engine, sync } = await setup(20);

    const [a, b] = await Promise.all([sync.ensureProfiles(), sync.ensureProfiles()]);

    expect(a).toBe(b);
    expect(server.pendingCalls).toBe(1);
    expect(engine.cuts).toEqual([16, 4]);
    expect(server.puts).toHaveLength(2);
    // Terminada la primera, una llamada nueva vuelve a consultar.
    const again = await sync.ensureProfiles();
    expect(again.state).toBe('idle');
    expect(server.pendingCalls).toBe(2);
  });

  /** Bloquea el próximo `GET pending` hasta `release()`; `entered` resuelve al llegar. */
  function gatePending(server: FakeServer): { release: () => void; entered: Promise<void> } {
    let release!: () => void;
    let enter!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const entered = new Promise<void>((resolve) => (enter = resolve));
    const original = server.http.get as unknown as (...a: unknown[]) => Promise<{ data: unknown }>;
    vi.mocked(server.http.get).mockImplementationOnce((async (...args: unknown[]) => {
      enter();
      await gate;
      return original(...args);
    }) as SyncHttp['get']);
    return { release, entered };
  }

  it('otra topografía no recibe topo_changed del vuelo viejo: espera y arranca uno nuevo (W7-02)', async () => {
    const { server, engine, sync } = await setup(4);
    const keyA = `${useLocalTopo.getState().handle}:${useLocalTopo.getState().sha256}`;
    const { release, entered } = gatePending(server);

    const first = sync.ensureProfiles();
    await entered;

    const infoB = await openTopo(engine, 9);
    const keyB = `${infoB.handle}:${infoB.sha256}`;
    expect(keyB).not.toBe(keyA);
    server.topoSha = infoB.sha256;
    let secondSettled = false;
    const second = sync.ensureProfiles().then((r) => {
      secondSettled = true;
      return r;
    });
    const third = sync.ensureProfiles(); // misma topografía B: comparte el vuelo nuevo

    await Promise.resolve();
    expect(secondSettled).toBe(false);
    expect(server.pendingCalls).toBe(0); // el vuelo viejo sigue retenido y el nuevo espera
    release();

    const [a, b, c] = await Promise.all([first, second, third]);
    expect(a).toMatchObject({ state: 'skipped', reason: 'topo_changed' });
    expect(b).toMatchObject({ state: 'done', stored: 4 });
    expect(c).toBe(b);
    expect(server.pendingCalls).toBe(2); // uno del viejo (retenido) y uno del nuevo
    expect(server.sectionsReady).toBe(4);
    expect(useLocalTopo.getState().sync).toEqual({ state: 'done', done: 4, total: 4 });
  });

  it('abortar la señal de un llamador resuelve solo su promesa; el vuelo compartido sigue (W7-02)', async () => {
    const { server, sync } = await setup(20);
    const { release, entered } = gatePending(server);
    const aborter = new AbortController();

    const a = sync.ensureProfiles({ signal: aborter.signal });
    const b = sync.ensureProfiles();
    await entered;
    aborter.abort();

    // La promesa del que abortó se resuelve sin esperar al vuelo (aún retenido).
    await expect(a).resolves.toMatchObject({ state: 'skipped', reason: 'aborted' });
    release();
    await expect(b).resolves.toMatchObject({ state: 'done', stored: 20 });
    expect(server.sectionsReady).toBe(20);
  });

  it('el vuelo compartido solo se aborta cuando todos sus llamadores abortaron (W7-02)', async () => {
    const { server, sync } = await setup(40);
    const c1 = new AbortController();
    const c2 = new AbortController();
    server.onPut = () => {
      c1.abort();
      c2.abort();
    };

    const [a, b] = await Promise.all([
      sync.ensureProfiles({ signal: c1.signal }),
      sync.ensureProfiles({ signal: c2.signal }),
    ]);

    expect(a).toMatchObject({ state: 'skipped', reason: 'aborted' });
    expect(b).toMatchObject({ state: 'skipped', reason: 'aborted' });
    expect(server.puts).toHaveLength(1); // el vuelo se detuvo tras el primer lote
    expect(useLocalTopo.getState().sync.state).toBe('idle');
  });

  it('una señal ya cancelada no se une ni arranca un vuelo (W7-02)', async () => {
    const { server, sync } = await setup(4);
    const controller = new AbortController();
    controller.abort();

    const result = await sync.ensureProfiles({ signal: controller.signal });

    expect(result).toMatchObject({ state: 'skipped', reason: 'aborted' });
    expect(server.pendingCalls).toBe(0);
  });

  it('no hace nada mientras el pipeline procesa (process-status o mutación de useProcess en curso)', async () => {
    const { server, sync, qc } = await setup(4);
    qc.setQueryData(['process-status'], { status: 'processing' });

    const viaStatus = await sync.ensureProfiles();
    expect(viaStatus).toMatchObject({ state: 'skipped', reason: 'pipeline_running' });

    qc.setQueryData(['process-status'], { status: 'idle' });
    // Sin `face_threshold` a propósito: lo que cuenta es la clave de la mutación.
    const mutation = qc
      .getMutationCache()
      .build(qc, { mutationKey: PROCESS_MUTATION_KEY, mutationFn: () => new Promise<never>(() => {}) });
    void mutation.execute({ resolution: 0.1, berm_threshold: 20 });
    await waitFor(() => expect(mutation.state.status).toBe('pending'));

    const viaMutation = await sync.ensureProfiles();
    expect(viaMutation).toMatchObject({ state: 'skipped', reason: 'pipeline_running' });
    expect(server.pendingCalls).toBe(0);
    expect(server.puts).toEqual([]);
  });

  it('F68A-05: process-status en running (inicio atómico del servidor) también cuenta como pipeline ocupado', async () => {
    const { server, sync, qc } = await setup(4);
    qc.setQueryData(['process-status'], { status: 'running' });

    expect(await sync.ensureProfiles()).toMatchObject({ state: 'skipped', reason: 'pipeline_running' });
    expect(await sync.ensureProfiles({ fromProcess: true })).toMatchObject({
      state: 'skipped',
      reason: 'pipeline_running',
    });
    expect(server.pendingCalls).toBe(0);
    expect(server.puts).toEqual([]);

    qc.setQueryData(['process-status'], { status: 'complete' });
    expect(await sync.ensureProfiles()).toMatchObject({ state: 'done', stored: 4 });
  });

  it('fromProcess omite solo la comprobación de la mutación de useProcess (W7-01)', async () => {
    const { server, sync, qc } = await setup(4);
    const mutation = qc
      .getMutationCache()
      .build(qc, { mutationKey: PROCESS_MUTATION_KEY, mutationFn: () => new Promise<never>(() => {}) });
    void mutation.execute({ resolution: 0.1, berm_threshold: 20 });
    await waitFor(() => expect(mutation.state.status).toBe('pending'));

    const without = await sync.ensureProfiles();
    expect(without).toMatchObject({ state: 'skipped', reason: 'pipeline_running' });
    expect(server.pendingCalls).toBe(0);

    const withFlag = await sync.ensureProfiles({ fromProcess: true });
    expect(withFlag).toMatchObject({ state: 'done', stored: 4 });
    expect(server.sectionsReady).toBe(4);

    // La señal de process-status se mantiene aunque venga de useProcess.
    qc.setQueryData(['process-status'], { status: 'processing' });
    const processing = await sync.ensureProfiles({ fromProcess: true });
    expect(processing).toMatchObject({ state: 'skipped', reason: 'pipeline_running' });
  });

  /** Vuelo viejo (topo A) retenido + vuelo B en cola con un llamador normal; mutación de useProcess pendiente. */
  async function queuedFlightBehindPendingMutation(count: number) {
    const ctx = await setup(count);
    const { release, entered } = gatePending(ctx.server);
    const first = ctx.sync.ensureProfiles(); // topo A: retenido en `pending`
    await entered;
    const infoB = await openTopo(ctx.engine, 9);
    ctx.server.topoSha = infoB.sha256;
    const normal = ctx.sync.ensureProfiles(); // vuelo B en cola, sin fromProcess
    const mutation = ctx.qc
      .getMutationCache()
      .build(ctx.qc, { mutationKey: PROCESS_MUTATION_KEY, mutationFn: () => new Promise<never>(() => {}) });
    void mutation.execute({ resolution: 0.1, berm_threshold: 20 });
    await waitFor(() => expect(mutation.state.status).toBe('pending'));
    return { ...ctx, release, first, normal };
  }

  it('fromProcess se revierte si su único llamador aborta antes de que arranque el vuelo en cola (W7C-02)', async () => {
    const { server, sync, release, first, normal } = await queuedFlightBehindPendingMutation(4);
    const aborter = new AbortController();
    const viaProcess = sync.ensureProfiles({ fromProcess: true, signal: aborter.signal });
    aborter.abort();
    await expect(viaProcess).resolves.toMatchObject({ state: 'skipped', reason: 'aborted' });

    release();
    await first;
    // Solo queda el llamador normal: el vuelo B debe volver a comprobar la mutación pendiente.
    await expect(normal).resolves.toMatchObject({ state: 'skipped', reason: 'pipeline_running' });
    expect(server.pendingCalls).toBe(1); // solo el del vuelo viejo
    expect(server.puts).toEqual([]);
  });

  it('fromProcess se mantiene mientras quede algún llamador fromProcess en el vuelo en cola (W7C-02)', async () => {
    const { server, sync, release, first, normal } = await queuedFlightBehindPendingMutation(4);
    const aborter = new AbortController();
    const keeper = sync.ensureProfiles({ fromProcess: true });
    const leaver = sync.ensureProfiles({ fromProcess: true, signal: aborter.signal });
    aborter.abort();
    await expect(leaver).resolves.toMatchObject({ state: 'skipped', reason: 'aborted' });

    release();
    await first;
    const [a, b] = await Promise.all([normal, keeper]);
    expect(a).toMatchObject({ state: 'done', stored: 4 });
    expect(b).toBe(a);
    expect(server.sectionsReady).toBe(4);
  });

  it('una mutationFn con PROCESS_MUTATION_KEY puede sincronizar con fromProcess antes del POST', async () => {
    const { server, sync, qc } = await setup(3);
    const order: string[] = [];
    const mutation = qc.getMutationCache().build(qc, {
      mutationKey: PROCESS_MUTATION_KEY,
      mutationFn: async () => {
        const result = await sync.ensureProfiles({ fromProcess: true });
        order.push(`sync:${result.state}`);
        order.push('post');
        return result;
      },
    });

    await mutation.execute({ resolution: 0.1, berm_threshold: 20 });

    expect(order).toEqual(['sync:done', 'post']);
    expect(server.sectionsReady).toBe(3);
  });

  it('una mutación con face_threshold pero otra clave no bloquea la sincronización', async () => {
    const { server, sync, qc } = await setup(2);
    const mutation = qc
      .getMutationCache()
      .build(qc, { mutationKey: ['other-process'], mutationFn: () => new Promise<never>(() => {}) });
    void mutation.execute({ resolution: 0.1, face_threshold: 70, berm_threshold: 20 });
    await waitFor(() => expect(mutation.state.status).toBe('pending'));

    const result = await sync.ensureProfiles();

    expect(result.state).toBe('done');
    expect(server.sectionsReady).toBe(2);
  });

  it('la mutación real de useProcess lleva PROCESS_MUTATION_KEY y bloquea la sincronización', async () => {
    const { server, sync, qc } = await setup(2);
    vi.spyOn(client, 'post').mockReturnValue(new Promise<never>(() => {}));
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: qc }, children);
    const { result } = renderHook(() => useProcess(), { wrapper });

    act(() => {
      result.current.mutate({ resolution: 0.1, face_threshold: 70, berm_threshold: 20 });
    });
    await waitFor(() => expect(qc.isMutating({ mutationKey: PROCESS_MUTATION_KEY })).toBe(1));

    const viaHook = await sync.ensureProfiles();
    expect(viaHook).toMatchObject({ state: 'skipped', reason: 'pipeline_running' });
    expect(server.pendingCalls).toBe(0);
  });

  it('integración: useProcess real + ensureProfiles real con local:<sha> no se autobloquea (W9-04)', async () => {
    const engine = new SpyEngine();
    const info = await openTopo(engine);
    setEngine(engine);
    try {
      const server = new FakeServer(3, info.sha256);
      useSession.getState().setTopoMeshId(localMeshId(info.sha256));
      const get = vi.spyOn(client, 'get').mockImplementation(((url: string, config?: SyncRequestConfig) =>
        server.http.get(url, config)) as never);
      const put = vi.spyOn(client, 'put').mockImplementation(((url: string, body: unknown, config?: SyncRequestConfig) =>
        server.http.put(url, body, config)) as never);
      const post = vi.spyOn(client, 'post').mockResolvedValue({ data: { status: 'processing' } });
      const qc = newQueryClient();
      const wrapper = ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: qc }, children);
      const { result } = renderHook(() => useProcess(), { wrapper });

      await act(async () => {
        await result.current.mutateAsync({ resolution: 0.1, face_threshold: 70, berm_threshold: 20 });
      });

      expect(get).toHaveBeenCalledWith('/topo/local/pending', expect.anything());
      expect(put).toHaveBeenCalled();
      expect(server.sectionsReady).toBe(3);
      expect(post).toHaveBeenCalledTimes(1);
      expect(post.mock.invocationCallOrder[0]).toBeGreaterThan(put.mock.invocationCallOrder[0]);
    } finally {
      setEngine(null);
    }
  });

  it('otras mutaciones pendientes no bloquean la sincronización', async () => {
    const { server, sync, qc } = await setup(2);
    const mutation = qc
      .getMutationCache()
      .build(qc, { mutationFn: () => new Promise<never>(() => {}) });
    void mutation.execute({ name: 'S-01' });
    await waitFor(() => expect(mutation.state.status).toBe('pending'));

    const result = await sync.ensureProfiles();

    expect(result.state).toBe('done');
    expect(server.sectionsReady).toBe(2);
  });

  it('sin topografía lista no consulta al servidor', async () => {
    const { server, sync } = await setup(3);
    useLocalTopo.setState({ ...initialLocalTopoState, status: 'needs_reload' });

    const result = await sync.ensureProfiles();

    expect(result).toMatchObject({ state: 'skipped', reason: 'not_ready' });
    expect(server.pendingCalls).toBe(0);
  });

  it('409 topo_fingerprint_mismatch en el PUT detiene la sincronización y marca error', async () => {
    const { server, sync, invalidate } = await setup(40);
    server.onPut = () => {
      throw httpError(409, { code: 'topo_fingerprint_mismatch' });
    };

    const result = await sync.ensureProfiles();

    expect(result.state).toBe('error');
    expect(result.error?.code).toBe('topo_fingerprint_mismatch');
    expect(server.puts).toHaveLength(1);
    expect(useLocalTopo.getState().sync.state).toBe('error');
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('una huella de pendientes distinta de la local detiene antes de cortar', async () => {
    const { server, engine, sync } = await setup(6);
    server.topoSha = 'f'.repeat(64);

    const result = await sync.ensureProfiles();

    expect(result.error?.code).toBe('topo_fingerprint_mismatch');
    expect(engine.cuts).toEqual([]);
    expect(server.puts).toEqual([]);
    expect(useLocalTopo.getState().sync.state).toBe('error');
  });

  it('otra versión del cortador detiene antes de cortar', async () => {
    const { server, engine, sync } = await setup(6);
    server.cutterVersion = 'section-nodes.v2/otro';

    const result = await sync.ensureProfiles();

    expect(result.error?.code).toBe('cutter_version_mismatch');
    expect(engine.cuts).toEqual([]);
    expect(useLocalTopo.getState().sync.state).toBe('error');
  });

  it.each([
    [409, 'cutter_version_mismatch'],
    [413, 'profile_body_too_large'],
    [422, 'profile_batch_invalid'],
    [404, 'topo_local_not_registered'],
  ])('HTTP %i %s en el PUT se informa con ese código', async (status, code) => {
    const { server, sync } = await setup(10);
    server.onPut = () => {
      throw httpError(status, { code });
    };

    const result = await sync.ensureProfiles();

    expect(result.state).toBe('error');
    expect(result.error?.code).toBe(code);
    expect(result.error?.message).toBeTruthy();
    expect(server.puts).toHaveLength(1);
  });

  it('404 topo_local_not_registered en pending marca error sin cortar', async () => {
    const { server, engine, sync } = await setup(10);
    server.pendingError = httpError(404, { code: 'topo_local_not_registered' });

    const result = await sync.ensureProfiles();

    expect(result.error?.code).toBe('topo_local_not_registered');
    expect(engine.cuts).toEqual([]);
  });

  it('un fallo de red es un error genérico y no deja la sincronización colgada', async () => {
    const { server, sync } = await setup(10);
    server.onPut = () => {
      throw new Error('Network Error');
    };

    const result = await sync.ensureProfiles();

    expect(result.error?.code).toBe('sync_failed');
    expect(useLocalTopo.getState().sync.state).toBe('error');
    // Se puede reintentar.
    server.onPut = null;
    const retry = await sync.ensureProfiles();
    expect(retry.state).toBe('done');
    expect(server.sectionsReady).toBe(10);
  });

  it('un error en el lote N conserva lo ya guardado e invalida las consultas', async () => {
    const { server, sync, invalidate } = await setup(40);
    server.onPut = (call) => {
      if (call === 2) throw httpError(422, { code: 'profile_batch_invalid' });
    };

    const result = await sync.ensureProfiles();

    expect(result.error?.code).toBe('profile_batch_invalid');
    expect(result.stored).toBe(16);
    expect(server.sectionsReady).toBe(16);
    expect(invalidate).toHaveBeenCalledTimes(SYNC_INVALIDATED_QUERY_KEYS.length);
  });

  it('ninguna petición supera MAX_PROFILE_BODY_MB: divide los lotes grandes', async () => {
    const { server, engine, sync } = await setup(16);
    // 16 ítems × 150 000 nodos × 16 B ≈ 38 MB > 32 MB.
    engine.itemFactory = (s) => bigItem(s, 150_000);

    const result = await sync.ensureProfiles();

    expect(result.state).toBe('done');
    expect(server.sectionsReady).toBe(16);
    expect(server.puts.length).toBeGreaterThan(1);
    for (const put of server.puts) expect(put.size).toBeLessThanOrEqual(MAX_BODY_BYTES);
    expect(server.puts.flatMap((p) => p.keys).sort()).toEqual(
      server.configured.map((w) => w.section_key).sort(),
    );
  });

  it('rechazo parcial unknown_section_key: guarda el resto y vuelve a pedir pendientes', async () => {
    const { server, sync } = await setup(20);
    const dropped = server.configured[3].section_key;
    server.unknown.add(dropped);
    server.onPut = (call) => {
      // Tras el primer PUT el usuario quitó esa sección: ya no está configurada.
      if (call === 1) server.configured = server.configured.filter((w) => w.section_key !== dropped);
    };

    const result = await sync.ensureProfiles();

    expect(result.state).toBe('done');
    expect(result.stored).toBe(19);
    expect(result.rejected).toEqual([{ section_key: dropped, reason: 'unknown_section_key' }]);
    expect(server.sectionsReady).toBe(19);
    expect(server.pendingCalls).toBe(2);
    expect(useLocalTopo.getState().sync.state).toBe('done');
  });

  it('un rechazo persistente no entra en bucle: a lo sumo dos consultas de pendientes', async () => {
    const { server, sync } = await setup(5);
    const stubborn = server.configured[0].section_key;
    server.unknown.add(stubborn); // `pending` lo sigue ofreciendo y el PUT lo sigue rechazando

    const result = await sync.ensureProfiles();

    expect(result.rejected.map((r) => r.section_key)).toEqual([stubborn]);
    expect(server.pendingCalls).toBe(2);
    expect(server.puts.length).toBeLessThanOrEqual(2);
    expect(result.state).toBe('done');
  });

  it('un rechazo con otro motivo se trata como error', async () => {
    const { server, sync } = await setup(5);
    server.onPut = () => ({
      data: { stored: 0, rejected: [{ section_key: server.configured[0].section_key, reason: 'bad_nodes' }] },
    });

    const result = await sync.ensureProfiles();

    expect(result.state).toBe('error');
    expect(result.error?.code).toBe('profile_rejected');
  });

  it('si la topografía cambia durante la sincronización se detiene sin pisar el estado nuevo', async () => {
    const { server, engine, sync } = await setup(40);
    const original = engine.cutSections.bind(engine);
    vi.spyOn(engine, 'cutSections').mockImplementationOnce(async (h, s, o) => {
      const out = await original(h, s, o);
      // El controlador cargó otro archivo: estado de carga con sync en reposo.
      useLocalTopo.setState({ ...initialLocalTopoState, status: 'loading' });
      return out;
    });

    const result = await sync.ensureProfiles();

    expect(result).toMatchObject({ state: 'skipped', reason: 'topo_changed' });
    expect(server.puts).toEqual([]);
    expect(useLocalTopo.getState().sync).toEqual({ state: 'idle', done: 0, total: 0 });
  });

  it('una señal cancelada detiene la sincronización sin error', async () => {
    const { server, sync } = await setup(40);
    const controller = new AbortController();
    server.onPut = () => controller.abort();

    const result = await sync.ensureProfiles({ signal: controller.signal });

    expect(result).toMatchObject({ state: 'skipped', reason: 'aborted' });
    expect(server.puts).toHaveLength(1);
    expect(useLocalTopo.getState().sync.state).toBe('idle');
  });

  it('el estado sync recorre cutting → uploading → done con el avance en secciones', async () => {
    const { sync } = await setup(20);
    const seen: string[] = [];
    const unsubscribe = useLocalTopo.subscribe((s, prev) => {
      if (s.sync !== prev.sync) seen.push(`${s.sync.state}:${s.sync.done}/${s.sync.total}`);
    });

    await sync.ensureProfiles();
    unsubscribe();

    expect(seen).toContain('cutting:0/20');
    expect(seen).toContain('uploading:0/20');
    expect(seen).toContain('cutting:16/20');
    expect(seen.at(-1)).toBe('done:20/20');
  });

  it('el cliente axios real envía el Content-Type binario y no application/json', async () => {
    const engine = new SpyEngine();
    const info = await openTopo(engine);
    const server = new FakeServer(2, info.sha256);
    const seen: { url?: string; contentType?: unknown; data?: unknown }[] = [];
    const adapter = vi.fn(async (config: AxiosRequestConfig & { headers: AxiosHeaders }) => {
      seen.push({ url: config.url, contentType: config.headers.get('Content-Type'), data: config.data });
      const url = config.url ?? '';
      const data = url === '/topo/local/pending' ? (await server.http.get(url)).data : { stored: 2, rejected: [] };
      return { data, status: 200, statusText: 'OK', headers: {}, config, request: {} };
    });
    const originalAdapter = client.defaults.adapter;
    client.defaults.adapter = adapter as never;
    const sync = createTopoSync({ http: client, getEngine: () => engine, queryClient: newQueryClient() });

    let result: TopoSyncResult;
    try {
      result = await sync.ensureProfiles();
    } finally {
      client.defaults.adapter = originalAdapter;
    }

    expect(result.state).toBe('done');
    const put = seen.find((c) => c.url === '/topo/local/profiles');
    expect(put?.contentType).toBe(TPF1_CONTENT_TYPE);
    expect(put?.data).toBeInstanceOf(Blob);
  });

  it('usa sub-lotes de corte compatibles con el motor', () => {
    expect(PROFILE_BATCH_SIZE % CUT_SUBBATCH_SIZE).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// useTopoSync
// ---------------------------------------------------------------------------

describe('useTopoSync', () => {
  const idle: TopoSyncResult = { state: 'idle', stored: 0, rejected: [] };

  function wrapperFor(qc: QueryClient) {
    return function Wrapper({ children }: { children: ReactNode }) {
      return createElement(QueryClientProvider, { client: qc }, children);
    };
  }

  const sectionRow = (id: string, azimuth = 0) => ({
    id,
    name: `S-${id}`,
    origin: [0, 0] as [number, number],
    azimuth,
    length: 100,
    sector: '',
  });

  /** `true` si alguna consulta con esa clave raíz ya tiene datos (`sections` lleva más segmentos). */
  const hasData = (qc: QueryClient, root: string): boolean =>
    qc.getQueriesData({ queryKey: [root] }).some(([, data]) => data !== undefined);

  let sections: ReturnType<typeof sectionRow>[];
  let processStatus: { status: string };
  let statusGate: Promise<void>;

  beforeEach(() => {
    sections = [sectionRow('0'), sectionRow('1')];
    processStatus = { status: 'idle' };
    statusGate = Promise.resolve();
    vi.spyOn(client, 'get').mockImplementation(async (url: string) => {
      if (url === '/sections') return { data: sections };
      if (url === '/process/status') {
        await statusGate;
        return { data: processStatus };
      }
      throw new Error(`unexpected GET ${url}`);
    });
  });

  function ready(): void {
    useLocalTopo.setState({
      ...initialLocalTopoState,
      status: 'ready',
      sha256: 'a'.repeat(64),
      handle: 1,
    });
  }

  it('sincroniza una vez cuando hay topografía lista y secciones', async () => {
    const ensure = vi.fn<EnsureProfilesFn>(async () => idle);
    ready();
    const qc = newQueryClient();

    renderHook(() => useTopoSync({ ensure }), { wrapper: wrapperFor(qc) });

    await waitFor(() => expect(ensure).toHaveBeenCalledTimes(1));
    expect(ensure.mock.calls[0][0]).toBe(qc);
  });

  it('no sincroniza sin topografía lista ni en demostración', async () => {
    const ensure = vi.fn<EnsureProfilesFn>(async () => idle);
    const qc = newQueryClient();

    const { rerender } = renderHook(() => useTopoSync({ ensure }), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(client.get).toHaveBeenCalled());
    expect(ensure).not.toHaveBeenCalled(); // idle

    act(() => useSession.setState({ demoMode: true }));
    act(() => ready());
    rerender();
    expect(ensure).not.toHaveBeenCalled(); // demostración
  });

  it('no sincroniza mientras no haya secciones', async () => {
    const ensure = vi.fn<EnsureProfilesFn>(async () => idle);
    sections = [];
    ready();
    const qc = newQueryClient();

    renderHook(() => useTopoSync({ ensure }), { wrapper: wrapperFor(qc) });

    await waitFor(() => expect(client.get).toHaveBeenCalledWith('/sections'));
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['sections'] });
    });
    expect(ensure).not.toHaveBeenCalled();
  });

  it('vuelve a sincronizar cuando cambian las secciones', async () => {
    const ensure = vi.fn<EnsureProfilesFn>(async () => idle);
    ready();
    const qc = newQueryClient();
    renderHook(() => useTopoSync({ ensure }), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(ensure).toHaveBeenCalledTimes(1));

    sections = [sectionRow('0'), sectionRow('1', 45)];
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['sections'] });
    });

    await waitFor(() => expect(ensure).toHaveBeenCalledTimes(2));
  });

  it('no repite si las secciones se refrescan sin cambios', async () => {
    const ensure = vi.fn<EnsureProfilesFn>(async () => idle);
    ready();
    const qc = newQueryClient();
    renderHook(() => useTopoSync({ ensure }), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(ensure).toHaveBeenCalledTimes(1));

    sections = sections.map((s) => ({ ...s }));
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['sections'] });
    });

    expect(ensure).toHaveBeenCalledTimes(1);
  });

  it('espera a que termine el pipeline y sincroniza después', async () => {
    const ensure = vi.fn<EnsureProfilesFn>(async () => idle);
    ready();
    processStatus = { status: 'processing' };
    const qc = newQueryClient();
    renderHook(() => useTopoSync({ ensure }), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(client.get).toHaveBeenCalledWith('/process/status'));
    expect(ensure).not.toHaveBeenCalled();

    processStatus = { status: 'complete' };
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['process-status'] });
    });

    await waitFor(() => expect(ensure).toHaveBeenCalledTimes(1));
  });

  it('F68A-05: no sincroniza con el pipeline en running y sí al terminar', async () => {
    const ensure = vi.fn<EnsureProfilesFn>(async () => idle);
    ready();
    processStatus = { status: 'running' };
    const qc = newQueryClient();
    renderHook(() => useTopoSync({ ensure }), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(hasData(qc, 'process-status')).toBe(true));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(ensure).not.toHaveBeenCalled();

    processStatus = { status: 'complete' };
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['process-status'] });
    });
    await waitFor(() => expect(ensure).toHaveBeenCalledTimes(1));
  });

  it('no sincroniza hasta conocer el estado del proceso aunque /sections ya resolvió (W7-03)', async () => {
    const ensure = vi.fn<EnsureProfilesFn>(async () => idle);
    let openStatus!: () => void;
    statusGate = new Promise<void>((resolve) => (openStatus = resolve));
    processStatus = { status: 'processing' };
    ready();
    const qc = newQueryClient();
    renderHook(() => useTopoSync({ ensure }), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(hasData(qc, 'sections')).toBe(true));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(ensure).not.toHaveBeenCalled(); // /sections listo, estado desconocido

    await act(async () => {
      openStatus();
    });
    await waitFor(() => expect(hasData(qc, 'process-status')).toBe(true));
    expect(ensure).not.toHaveBeenCalled(); // conocido y es `processing`
  });

  it('la transición undefined → idle del estado no repite la sincronización (W7-03)', async () => {
    const qc = newQueryClient();
    const server = new FakeServer(4, 'a'.repeat(64));
    const engine = new SpyEngine();
    const realSync = createTopoSync({ http: server.http, getEngine: () => engine, queryClient: qc });
    const ensure = vi.fn<EnsureProfilesFn>((client) => realSync.ensureProfiles({ queryClient: client }));
    let openStatus!: () => void;
    statusGate = new Promise<void>((resolve) => (openStatus = resolve));
    const info = await openTopo(engine);
    server.topoSha = info.sha256;
    renderHook(() => useTopoSync({ ensure }), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(hasData(qc, 'sections')).toBe(true));
    expect(ensure).not.toHaveBeenCalled();

    await act(async () => {
      openStatus(); // undefined → idle
    });
    await waitFor(() => expect(ensure).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(useLocalTopo.getState().sync.state).toBe('done'));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(ensure).toHaveBeenCalledTimes(1);
    expect(server.pendingCalls).toBe(1);
  });

  it('la transición complete → idle del estado no repite la sincronización (W7-03)', async () => {
    const ensure = vi.fn<EnsureProfilesFn>(async () => idle);
    processStatus = { status: 'complete' };
    ready();
    const qc = newQueryClient();
    renderHook(() => useTopoSync({ ensure }), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(ensure).toHaveBeenCalledTimes(1));

    processStatus = { status: 'idle' };
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['process-status'] });
    });
    await waitFor(() =>
      expect(qc.getQueryData<{ status: string }>(['process-status'])?.status).toBe('idle'),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(ensure).toHaveBeenCalledTimes(1);
  });

  it('si las secciones cambian durante una sincronización en vuelo, repite al terminar', async () => {
    let release: (() => void) | null = null;
    const ensure = vi
      .fn<EnsureProfilesFn>()
      .mockImplementationOnce(
        () =>
          new Promise<TopoSyncResult>((resolve) => {
            release = () => resolve(idle);
          }),
      )
      .mockResolvedValue(idle);
    ready();
    const qc = newQueryClient();
    renderHook(() => useTopoSync({ ensure }), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(ensure).toHaveBeenCalledTimes(1));

    sections = [sectionRow('0'), sectionRow('1', 90)];
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['sections'] });
    });
    await act(async () => {
      release?.();
    });

    await waitFor(() => expect(ensure).toHaveBeenCalledTimes(2));
  });

  it('expone el error de la última sincronización y permite reintentar', async () => {
    const failure: TopoSyncResult = {
      state: 'error',
      stored: 0,
      rejected: [],
      error: { code: 'topo_fingerprint_mismatch', message: 'x' },
    };
    const ensure = vi
      .fn<EnsureProfilesFn>()
      .mockResolvedValueOnce(failure)
      .mockResolvedValue({ state: 'done', stored: 2, rejected: [] });
    ready();
    const qc = newQueryClient();
    const { result } = renderHook(() => useTopoSync({ ensure }), { wrapper: wrapperFor(qc) });
    await waitFor(() => expect(result.current.error?.code).toBe('topo_fingerprint_mismatch'));

    await act(async () => {
      await result.current.retry();
    });

    expect(ensure).toHaveBeenCalledTimes(2);
    expect(result.current.error).toBeNull();
  });
});
