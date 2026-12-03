/**
 * F2.3 — catálogo de topografías (`TopoCatalog`, contrato C10).
 *
 * Sin dependencias nuevas: un doble mínimo de IndexedDB (`FakeIdbFactory`, con
 * `getAll` para el almacén `topos`), un `TopoStore` en memoria para los
 * respaldos OPFS/IDB y un `StorageManager` simulado para `estimate()`/`persist()`.
 */

import { describe, expect, it, vi, type Mock } from 'vitest';
import {
  TOPO_STORE_MAX_ENTRIES,
  TopoStoreError,
  type TopoBounds,
  type TopoCatalog,
  type TopoStore,
  type TopoStoreBackend,
  type TopoStoreEntry,
} from '../../contract';
import { LOCAL_TOPO_DB_NAME, TOPOS_STORE, createIdbTopoStore } from '../idb';
import { createTopoCatalog, type CatalogStorageManager } from '../catalog';

// ---------------------------------------------------------------------------
// Doble mínimo de IndexedDB
// ---------------------------------------------------------------------------

type Handler = ((event?: unknown) => void) | null;

interface FakeStoreData {
  keyPath: string | null;
  data: Map<string, unknown>;
}

const domError = (name: string, message = name): Error => {
  const error = new Error(message);
  error.name = name;
  return error;
};

class FakeRequest<T> {
  result!: T;
  error: Error | null = null;
  onsuccess: Handler = null;
  onerror: Handler = null;
  onupgradeneeded: Handler = null;
  transaction: { abort(): void } | null = null;
}

class FakeTransaction {
  error: Error | null = null;
  oncomplete: Handler = null;
  onerror: Handler = null;
  onabort: Handler = null;
  private readonly undo: Array<() => void> = [];
  private pending = 0;
  private finished = false;

  constructor(
    private readonly factory: FakeIdbFactory,
    private readonly stores: Map<string, FakeStoreData>,
    readonly mode: 'readonly' | 'readwrite',
  ) {
    queueMicrotask(() => this.settle());
  }

  objectStore(name: string): FakeObjectStore {
    const store = this.stores.get(name);
    if (!store) throw domError('NotFoundError');
    return new FakeObjectStore(this, store, name);
  }

  enqueue<T>(
    storeName: string,
    run: (record: (undo: () => void) => void) => T,
  ): FakeRequest<T> {
    const request = new FakeRequest<T>();
    this.pending += 1;
    setTimeout(() => {
      if (this.finished) return;
      try {
        const injected = this.factory.consumeFailure(this.mode, storeName);
        if (injected) throw injected;
        request.result = run((undo) => this.undo.push(undo));
        this.pending -= 1;
        request.onsuccess?.({ target: request });
        this.settle();
      } catch (error) {
        request.error = error as Error;
        this.pending -= 1;
        request.onerror?.({ target: request });
        this.abort(error as Error);
      }
    }, 0);
    return request;
  }

  abort(error: Error | null = null): void {
    if (this.finished) return;
    this.finished = true;
    this.error = error;
    for (const undo of this.undo.reverse()) undo();
    setTimeout(() => this.onabort?.({ target: this }), 0);
  }

  private settle(): void {
    if (this.finished || this.pending > 0) return;
    setTimeout(() => {
      if (this.finished || this.pending > 0) return;
      this.finished = true;
      this.oncomplete?.({ target: this });
    }, 0);
  }
}

class FakeObjectStore {
  constructor(
    private readonly tx: FakeTransaction,
    private readonly store: FakeStoreData,
    private readonly name: string,
  ) {}

  put(value: unknown, key?: string): FakeRequest<string> {
    if (this.tx.mode !== 'readwrite') throw domError('ReadOnlyError');
    const resolved = this.store.keyPath
      ? String((value as Record<string, unknown>)[this.store.keyPath])
      : key;
    if (resolved === undefined) throw domError('DataError');
    return this.tx.enqueue(this.name, (record) => {
      const had = this.store.data.has(resolved);
      const previous = this.store.data.get(resolved);
      this.store.data.set(resolved, value);
      record(() => {
        if (had) this.store.data.set(resolved, previous);
        else this.store.data.delete(resolved);
      });
      return resolved;
    });
  }

  get(key: string): FakeRequest<unknown> {
    return this.tx.enqueue(this.name, () => this.store.data.get(key));
  }

  getAll(): FakeRequest<unknown[]> {
    return this.tx.enqueue(this.name, () => [...this.store.data.values()]);
  }

  count(key: string): FakeRequest<number> {
    return this.tx.enqueue(this.name, () => (this.store.data.has(key) ? 1 : 0));
  }

  getAllKeys(): FakeRequest<string[]> {
    return this.tx.enqueue(this.name, () => [...this.store.data.keys()]);
  }

  delete(key: string): FakeRequest<undefined> {
    if (this.tx.mode !== 'readwrite') throw domError('ReadOnlyError');
    return this.tx.enqueue(this.name, (record) => {
      const had = this.store.data.has(key);
      const previous = this.store.data.get(key);
      this.store.data.delete(key);
      record(() => {
        if (had) this.store.data.set(key, previous);
      });
      return undefined;
    });
  }
}

class FakeDatabase {
  onversionchange: Handler = null;
  onclose: Handler = null;

  constructor(
    private readonly factory: FakeIdbFactory,
    private readonly stores: Map<string, FakeStoreData>,
  ) {}

  get objectStoreNames(): { contains(name: string): boolean } {
    return { contains: (name) => this.stores.has(name) };
  }

  createObjectStore(name: string, options?: { keyPath?: string }): void {
    this.stores.set(name, { keyPath: options?.keyPath ?? null, data: new Map() });
  }

  transaction(_names: string | string[], mode: 'readonly' | 'readwrite' = 'readonly'): FakeTransaction {
    return new FakeTransaction(this.factory, this.stores, mode);
  }

  close(): void {
    /* sin estado */
  }
}

class FakeIdbFactory {
  readonly stores = new Map<string, FakeStoreData>();
  private created = false;
  openCalls = 0;
  /** Error que hará fallar la próxima operación de escritura sobre el almacén indicado. */
  failNext: { mode: 'readonly' | 'readwrite'; store: string; error: Error } | null = null;

  consumeFailure(mode: 'readonly' | 'readwrite', store: string): Error | null {
    if (this.failNext && this.failNext.mode === mode && this.failNext.store === store) {
      const { error } = this.failNext;
      this.failNext = null;
      return error;
    }
    return null;
  }

  open(_name: string, _version?: number): FakeRequest<FakeDatabase> {
    this.openCalls += 1;
    const request = new FakeRequest<FakeDatabase>();
    setTimeout(() => {
      const db = new FakeDatabase(this, this.stores);
      request.result = db;
      if (!this.created) {
        this.created = true;
        request.onupgradeneeded?.({ target: request });
      }
      request.onsuccess?.({ target: request });
    }, 0);
    return request;
  }

  asFactory(): IDBFactory {
    return this as unknown as IDBFactory;
  }

  stored(storeName: string): Map<string, unknown> | undefined {
    return this.stores.get(storeName)?.data;
  }
}

// ---------------------------------------------------------------------------
// Dobles de TopoStore y StorageManager
// ---------------------------------------------------------------------------

class FakeBlobStore implements TopoStore {
  readonly files = new Map<string, Uint8Array>();
  putError: Error | null = null;
  putCalls = 0;
  removeCalls: string[] = [];

  constructor(
    readonly backend: TopoStoreBackend,
    private supported = true,
  ) {}

  isSupported(): boolean {
    return this.supported;
  }

  async put(sha256: string, file: File): Promise<void> {
    this.putCalls += 1;
    if (this.putError) throw this.putError;
    this.files.set(sha256, new Uint8Array(await file.arrayBuffer()));
  }

  async readFile(sha256: string, filename?: string): Promise<File | null> {
    const bytes = this.files.get(sha256);
    if (!bytes) return null;
    return new File([bytes as BlobPart], filename ?? `${sha256}.stl`);
  }

  async remove(sha256: string): Promise<void> {
    this.removeCalls.push(sha256);
    this.files.delete(sha256);
  }

  async has(sha256: string): Promise<boolean> {
    return this.files.has(sha256);
  }

  async keys(): Promise<string[]> {
    return [...this.files.keys()];
  }
}

interface FakeStorage extends CatalogStorageManager {
  estimate: Mock<() => Promise<{ quota: number; usage: number }>>;
  persist: Mock<() => Promise<boolean>>;
}

const makeStorage = (quota: number, usage = 0, persisted = true): FakeStorage => ({
  estimate: vi.fn(async () => ({ quota, usage })),
  persist: vi.fn(async () => persisted),
});

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

const sha = (char: string): string => char.repeat(64);
const SHA_A = sha('a');
const SHA_B = sha('b');
const SHA_C = sha('c');
const SHA_D = sha('d');
const SHA_E = sha('e');

const BOUNDS: TopoBounds = { xmin: 0, xmax: 10, ymin: 0, ymax: 20, zmin: 1, zmax: 5 };

const makeFile = (size: number, name = 'topo.stl', seed = 1): File => {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) bytes[i] = (i * 31 + seed) & 0xff;
  return new File([bytes as BlobPart], name, { type: 'application/sla' });
};

const makeMeta = (sha256: string, size = 8, filename = `${sha256.slice(0, 4)}.stl`) => ({
  sha256,
  filename,
  size_bytes: size,
  n_vertices: 100,
  n_faces: 200,
  bounds: BOUNDS,
});

/** Reloj estrictamente creciente de 1 s por llamada (ISO 8601 al comparar). */
function clock(startMs = Date.UTC(2026, 0, 1)): () => number {
  let current = startMs - 1000;
  return () => {
    current += 1000;
    return current;
  };
}

interface Rig {
  catalog: TopoCatalog;
  idb: FakeIdbFactory;
  opfs: FakeBlobStore;
  idbStore: FakeBlobStore;
  storage: FakeStorage;
}

function rig(options: { opfs?: boolean; quota?: number; usage?: number } = {}): Rig {
  const idb = new FakeIdbFactory();
  const opfs = new FakeBlobStore('opfs', options.opfs ?? true);
  const idbStore = new FakeBlobStore('indexeddb', true);
  const storage = makeStorage(options.quota ?? 1_000_000, options.usage ?? 0);
  const catalog = createTopoCatalog({
    opfs,
    idb: idbStore,
    indexedDB: idb.asFactory(),
    storage,
    now: clock(),
  });
  return { catalog, idb, opfs, idbStore, storage };
}

const shas = (entries: TopoStoreEntry[]): string[] => entries.map((e) => e.sha256);

/**
 * Huella `SHA_A` guardada por un catálogo con IndexedDB como respaldo (sin OPFS)
 * y un catálogo posterior con OPFS sobre la misma base: el cambio de respaldo.
 */
async function rigWithPreviousIdbCopy() {
  const idb = new FakeIdbFactory();
  const idbStore = new FakeBlobStore('indexeddb');
  const opfs = new FakeBlobStore('opfs');
  const storage = makeStorage(1_000_000);
  const previous = createTopoCatalog({
    opfs: new FakeBlobStore('opfs', false),
    idb: idbStore,
    indexedDB: idb.asFactory(),
    storage,
    now: clock(),
  });
  await previous.save(makeFile(8, 'viejo.stl', 5), makeMeta(SHA_A, 8, 'viejo.stl'));
  const catalog = createTopoCatalog({
    opfs,
    idb: idbStore,
    indexedDB: idb.asFactory(),
    storage,
    now: clock(Date.UTC(2026, 0, 2)),
  });
  expect(catalog.backend).toBe('opfs');
  return { idb, idbStore, opfs, previous, catalog };
}

// ---------------------------------------------------------------------------
// Pruebas
// ---------------------------------------------------------------------------

describe('TopoCatalog — selección de respaldo', () => {
  it('usa OPFS si está disponible', () => {
    expect(rig().catalog.backend).toBe('opfs');
  });

  it('usa IndexedDB si OPFS no es compatible', () => {
    expect(rig({ opfs: false }).catalog.backend).toBe('indexeddb');
  });

  it('sin OPFS ni IndexedDB usa memoria', async () => {
    const catalog = createTopoCatalog({
      opfs: new FakeBlobStore('opfs', false),
      idb: new FakeBlobStore('indexeddb', false),
      indexedDB: null,
      storage: makeStorage(1_000_000),
      now: clock(),
    });
    expect(catalog.backend).toBe('memory');
    const entry = await catalog.save(makeFile(8), makeMeta(SHA_A));
    expect(entry.backend).toBe('memory');
    expect((await catalog.restore(SHA_A))?.size).toBe(8);
    expect(shas(await catalog.list())).toEqual([SHA_A]);
  });

  it('sin IndexedDB no hay dónde guardar los metadatos: memoria aunque exista OPFS', () => {
    const catalog = createTopoCatalog({
      opfs: new FakeBlobStore('opfs', true),
      idb: new FakeBlobStore('indexeddb', true),
      indexedDB: null,
      storage: null,
    });
    expect(catalog.backend).toBe('memory');
  });
});

describe('TopoCatalog — guardar y restaurar', () => {
  it('guarda bytes y metadatos con sello de tiempo y respaldo', async () => {
    const { catalog, idb, opfs } = rig();
    const entry = await catalog.save(makeFile(16, 'pit.stl'), makeMeta(SHA_A, 16, 'pit.stl'));

    expect(entry).toMatchObject({
      sha256: SHA_A,
      filename: 'pit.stl',
      size_bytes: 16,
      n_vertices: 100,
      n_faces: 200,
      bounds: BOUNDS,
      backend: 'opfs',
    });
    expect(entry.saved_at).toBe('2026-01-01T00:00:00.000Z');
    expect(entry.last_used_at).toBe(entry.saved_at);
    expect(opfs.files.has(SHA_A)).toBe(true);
    expect(idb.stored(TOPOS_STORE)?.get(SHA_A)).toEqual(entry);
    expect(await catalog.get(SHA_A)).toEqual(entry);
  });

  it('restore devuelve los bytes con el nombre original', async () => {
    const { catalog } = rig();
    const original = makeFile(32, 'pit.stl', 7);
    await catalog.save(original, makeMeta(SHA_A, 32, 'pit.stl'));

    const restored = await catalog.restore(SHA_A);
    expect(restored?.name).toBe('pit.stl');
    expect(new Uint8Array(await restored!.arrayBuffer())).toEqual(
      new Uint8Array(await original.arrayBuffer()),
    );
  });

  it('restore devuelve null si no existe o si solo hay metadatos', async () => {
    const { catalog, opfs } = rig();
    expect(await catalog.restore(SHA_A)).toBeNull();
    await catalog.save(makeFile(8), makeMeta(SHA_A));
    opfs.files.delete(SHA_A);
    expect(await catalog.restore(SHA_A)).toBeNull();
    expect(await catalog.get(SHA_A)).not.toBeNull();
  });

  it('restore devuelve null si la huella no está en el catálogo, aunque queden bytes sueltos', async () => {
    const { catalog, opfs, idbStore } = rig();
    opfs.files.set(SHA_A, new Uint8Array([1, 2, 3]));
    idbStore.files.set(SHA_A, new Uint8Array([1, 2, 3]));
    expect(await catalog.restore(SHA_A)).toBeNull();
  });

  it('el catálogo persiste: una instancia nueva sobre la misma base ve las entradas', async () => {
    const { catalog, idb, opfs, storage } = rig();
    await catalog.save(makeFile(8), makeMeta(SHA_A));
    const again = createTopoCatalog({
      opfs,
      idb: new FakeBlobStore('indexeddb'),
      indexedDB: idb.asFactory(),
      storage,
    });
    expect(shas(await again.list())).toEqual([SHA_A]);
    expect((await again.restore(SHA_A))?.size).toBe(8);
  });

  it('funciona de punta a punta con el almacén IndexedDB real (sin OPFS)', async () => {
    const idb = new FakeIdbFactory();
    const catalog = createTopoCatalog({
      opfs: new FakeBlobStore('opfs', false),
      idb: createIdbTopoStore({ indexedDB: idb.asFactory() }),
      indexedDB: idb.asFactory(),
      storage: makeStorage(1_000_000),
      now: clock(),
    });
    expect(catalog.backend).toBe('indexeddb');
    await catalog.save(makeFile(24, 'x.stl', 3), makeMeta(SHA_A, 24, 'x.stl'));
    expect(idb.stored('blobs')?.has(SHA_A)).toBe(true);
    expect(idb.stored(TOPOS_STORE)?.has(SHA_A)).toBe(true);
    expect((await catalog.restore(SHA_A))?.name).toBe('x.stl');
    await catalog.remove(SHA_A);
    expect(idb.stored('blobs')?.has(SHA_A)).toBe(false);
    expect(await catalog.list()).toEqual([]);
    expect(LOCAL_TOPO_DB_NAME).toBe('conciliacion-local-topo');
  });

  it('volver a guardar la misma huella la reemplaza sin duplicar', async () => {
    const { catalog } = rig();
    await catalog.save(makeFile(8), makeMeta(SHA_A, 8, 'viejo.stl'));
    await catalog.save(makeFile(8), makeMeta(SHA_A, 8, 'nuevo.stl'));
    const list = await catalog.list();
    expect(list).toHaveLength(1);
    expect(list[0].filename).toBe('nuevo.stl');
  });

  it('si fallan los metadatos revierte los bytes recién guardados', async () => {
    const { catalog, idb, opfs } = rig();
    idb.failNext = { mode: 'readwrite', store: TOPOS_STORE, error: domError('UnknownError') };
    await expect(catalog.save(makeFile(8), makeMeta(SHA_A))).rejects.toBeInstanceOf(TopoStoreError);
    expect(opfs.files.has(SHA_A)).toBe(false);
    expect(await catalog.list()).toEqual([]);
  });

  it('si fallan los metadatos al re-guardar una huella existente conserva sus bytes previos', async () => {
    const { catalog, idb, opfs } = rig();
    await catalog.save(makeFile(8, 'viejo.stl', 5), makeMeta(SHA_A, 8, 'viejo.stl'));
    const previousBytes = new Uint8Array(opfs.files.get(SHA_A)!);

    idb.failNext = { mode: 'readwrite', store: TOPOS_STORE, error: domError('UnknownError') };
    // Misma huella ⇒ mismo contenido: el seed 5 reproduce los mismos bytes.
    await expect(
      catalog.save(makeFile(8, 'nuevo.stl', 5), makeMeta(SHA_A, 8, 'nuevo.stl')),
    ).rejects.toBeInstanceOf(TopoStoreError);

    expect(opfs.files.get(SHA_A)).toEqual(previousBytes);
    expect((await catalog.get(SHA_A))?.filename).toBe('viejo.stl');
    expect((await catalog.restore(SHA_A))?.name).toBe('viejo.stl');
  });

  it('al re-guardar con otro respaldo borra la copia anterior', async () => {
    const { catalog, idbStore, opfs } = await rigWithPreviousIdbCopy();

    await catalog.save(makeFile(8, 'nuevo.stl', 5), makeMeta(SHA_A, 8, 'nuevo.stl'));

    expect(idbStore.files.has(SHA_A)).toBe(false);
    expect(opfs.files.has(SHA_A)).toBe(true);
    expect(await catalog.get(SHA_A)).toMatchObject({ backend: 'opfs', filename: 'nuevo.stl' });
    expect((await catalog.restore(SHA_A))?.name).toBe('nuevo.stl');
  });

  it('si fallan los metadatos al cambiar de respaldo conserva la copia anterior y descarta la nueva', async () => {
    const { catalog, idb, idbStore, opfs, previous } = await rigWithPreviousIdbCopy();

    idb.failNext = { mode: 'readwrite', store: TOPOS_STORE, error: domError('UnknownError') };
    await expect(
      catalog.save(makeFile(8, 'nuevo.stl', 5), makeMeta(SHA_A, 8, 'nuevo.stl')),
    ).rejects.toBeInstanceOf(TopoStoreError);

    expect(idbStore.files.has(SHA_A)).toBe(true);
    expect(opfs.files.has(SHA_A)).toBe(false);
    expect(await previous.get(SHA_A)).toMatchObject({ backend: 'indexeddb', filename: 'viejo.stl' });
    expect((await previous.restore(SHA_A))?.name).toBe('viejo.stl');
  });

  it('si no se puede borrar la copia anterior, el guardado sigue siendo válido', async () => {
    const { catalog, idbStore, opfs } = await rigWithPreviousIdbCopy();
    idbStore.remove = async () => {
      throw new TopoStoreError('internal', 'bloqueado');
    };

    await expect(
      catalog.save(makeFile(8, 'nuevo.stl', 5), makeMeta(SHA_A, 8, 'nuevo.stl')),
    ).resolves.toMatchObject({ backend: 'opfs' });
    expect(opfs.files.has(SHA_A)).toBe(true);
  });

  it('propaga el error del almacén sin dejar metadatos', async () => {
    const { catalog, idb, opfs } = rig();
    opfs.putError = new TopoStoreError('storage_unavailable', 'no hay OPFS');
    await expect(catalog.save(makeFile(8), makeMeta(SHA_A))).rejects.toMatchObject({
      code: 'storage_unavailable',
    });
    expect(idb.stored(TOPOS_STORE)?.size ?? 0).toBe(0);
  });
});

describe('TopoCatalog — expulsión (N=3)', () => {
  it('el máximo es 3', () => {
    expect(TOPO_STORE_MAX_ENTRIES).toBe(3);
  });

  it('con 4 topografías expulsa la menos reciente', async () => {
    const { catalog, opfs } = rig();
    for (const s of [SHA_A, SHA_B, SHA_C, SHA_D]) await catalog.save(makeFile(8), makeMeta(s));

    expect(shas(await catalog.list())).toEqual([SHA_D, SHA_C, SHA_B]);
    expect(opfs.files.has(SHA_A)).toBe(false);
    expect(await catalog.get(SHA_A)).toBeNull();
    expect(await catalog.restore(SHA_A)).toBeNull();
  });

  it('nunca expulsa la huella fijada, aunque sea la más antigua', async () => {
    const { catalog, opfs } = rig();
    await catalog.save(makeFile(8), makeMeta(SHA_A));
    await catalog.save(makeFile(8), makeMeta(SHA_B));
    await catalog.save(makeFile(8), makeMeta(SHA_C));
    await catalog.save(makeFile(8), makeMeta(SHA_D), SHA_A);

    expect(shas(await catalog.list()).sort()).toEqual([SHA_A, SHA_C, SHA_D].sort());
    expect(opfs.files.has(SHA_A)).toBe(true);
    expect(opfs.files.has(SHA_B)).toBe(false);
  });

  it('markUsed protege contra la expulsión y reordena la lista', async () => {
    const { catalog } = rig();
    await catalog.save(makeFile(8), makeMeta(SHA_A));
    await catalog.save(makeFile(8), makeMeta(SHA_B));
    await catalog.save(makeFile(8), makeMeta(SHA_C));
    await catalog.markUsed(SHA_A);
    expect(shas(await catalog.list())).toEqual([SHA_A, SHA_C, SHA_B]);

    await catalog.save(makeFile(8), makeMeta(SHA_D));
    expect(shas(await catalog.list())).toEqual([SHA_D, SHA_A, SHA_C]);
  });

  it('markUsed sobre una huella desconocida no hace nada', async () => {
    const { catalog } = rig();
    await expect(catalog.markUsed(SHA_A)).resolves.toBeUndefined();
    expect(await catalog.list()).toEqual([]);
  });

  it('guardados concurrentes quedan serializados y respetan el máximo', async () => {
    const { catalog } = rig();
    await Promise.all(
      [SHA_A, SHA_B, SHA_C, SHA_D, SHA_E].map((s) => catalog.save(makeFile(8), makeMeta(s))),
    );
    expect(await catalog.list()).toHaveLength(3);
  });

  it('con un reloj que no avanza el orden sigue siendo estable (el último guardado es el más reciente)', async () => {
    const idb = new FakeIdbFactory();
    const catalog = createTopoCatalog({
      opfs: new FakeBlobStore('opfs'),
      idb: new FakeBlobStore('indexeddb'),
      indexedDB: idb.asFactory(),
      storage: null,
      now: () => 1_700_000_000_000,
    });
    for (const s of [SHA_A, SHA_B, SHA_C, SHA_D]) await catalog.save(makeFile(8), makeMeta(s));
    expect(shas(await catalog.list())).toEqual([SHA_D, SHA_C, SHA_B]);
  });

  it('evict(keep, pin) devuelve las huellas expulsadas y respeta el fijado', async () => {
    const { catalog, opfs } = rig();
    for (const s of [SHA_A, SHA_B, SHA_C]) await catalog.save(makeFile(8), makeMeta(s));

    expect(await catalog.evict(1, SHA_A)).toEqual([SHA_B, SHA_C]);
    expect(shas(await catalog.list())).toEqual([SHA_A]);
    expect([...opfs.files.keys()]).toEqual([SHA_A]);
  });

  it('evict sin argumentos usa N=3 y no hace nada si no hay exceso', async () => {
    const { catalog } = rig();
    for (const s of [SHA_A, SHA_B, SHA_C]) await catalog.save(makeFile(8), makeMeta(s));
    expect(await catalog.evict()).toEqual([]);
    expect(await catalog.list()).toHaveLength(3);
  });

  it('evict(0, pin) conserva solo la fijada', async () => {
    const { catalog } = rig();
    for (const s of [SHA_A, SHA_B]) await catalog.save(makeFile(8), makeMeta(s));
    expect(await catalog.evict(0, SHA_B)).toEqual([SHA_A]);
    expect(shas(await catalog.list())).toEqual([SHA_B]);
  });

  it('en modo memoria también aplica N=3', async () => {
    const catalog = createTopoCatalog({
      opfs: new FakeBlobStore('opfs', false),
      idb: new FakeBlobStore('indexeddb', false),
      indexedDB: null,
      storage: null,
      now: clock(),
    });
    for (const s of [SHA_A, SHA_B, SHA_C, SHA_D]) await catalog.save(makeFile(8), makeMeta(s));
    expect(shas(await catalog.list())).toEqual([SHA_D, SHA_C, SHA_B]);
    expect(await catalog.restore(SHA_A)).toBeNull();
  });

  it('remove borra bytes y metadatos', async () => {
    const { catalog, opfs } = rig();
    await catalog.save(makeFile(8), makeMeta(SHA_A));
    await catalog.remove(SHA_A);
    expect(opfs.files.has(SHA_A)).toBe(false);
    expect(await catalog.get(SHA_A)).toBeNull();
    await expect(catalog.remove(SHA_A)).resolves.toBeUndefined();
  });
});

describe('TopoCatalog — cuota', () => {
  it('rechaza con storage_quota si el espacio libre es menor a 1,2 × tamaño', async () => {
    const { catalog, opfs, idb } = rig({ quota: 1000, usage: 0 });
    // 1,2 × 900 = 1080 > 1000 libres
    const error = await catalog
      .save(makeFile(900), makeMeta(SHA_A, 900))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TopoStoreError);
    expect((error as TopoStoreError).code).toBe('storage_quota');
    expect(opfs.putCalls).toBe(0);
    expect(opfs.files.size).toBe(0);
    expect(idb.stored(TOPOS_STORE)?.size ?? 0).toBe(0);
    expect(await catalog.list()).toEqual([]);
  });

  it('descuenta el uso actual del origen', async () => {
    const { catalog } = rig({ quota: 1000, usage: 500 });
    // libres 500; 1,2 × 500 = 600 > 500
    await expect(catalog.save(makeFile(500), makeMeta(SHA_A, 500))).rejects.toMatchObject({
      code: 'storage_quota',
    });
  });

  it('acepta justo con 1,2 × tamaño libres', async () => {
    const { catalog } = rig({ quota: 1200, usage: 0 });
    await expect(catalog.save(makeFile(1000), makeMeta(SHA_A, 1000))).resolves.toMatchObject({
      sha256: SHA_A,
    });
  });

  it('un QuotaExceededError del almacén se informa como storage_quota', async () => {
    const { catalog, opfs } = rig();
    opfs.putError = new TopoStoreError('storage_quota', 'cuota agotada');
    await expect(catalog.save(makeFile(8), makeMeta(SHA_A))).rejects.toMatchObject({
      code: 'storage_quota',
    });
    expect(await catalog.list()).toEqual([]);
  });

  it('un QuotaExceededError al escribir metadatos también es storage_quota y limpia los bytes', async () => {
    const { catalog, idb, opfs } = rig();
    idb.failNext = {
      mode: 'readwrite',
      store: TOPOS_STORE,
      error: domError('QuotaExceededError'),
    };
    await expect(catalog.save(makeFile(8), makeMeta(SHA_A))).rejects.toMatchObject({
      code: 'storage_quota',
    });
    expect(opfs.files.has(SHA_A)).toBe(false);
  });

  it('sin estimate() disponible no bloquea el guardado', async () => {
    const idb = new FakeIdbFactory();
    const catalog = createTopoCatalog({
      opfs: new FakeBlobStore('opfs'),
      idb: new FakeBlobStore('indexeddb'),
      indexedDB: idb.asFactory(),
      storage: { persist: async () => true },
    });
    await expect(catalog.save(makeFile(8), makeMeta(SHA_A))).resolves.toBeDefined();
  });

  it('si estimate() lanza o no informa cifras, guarda igual', async () => {
    const idb = new FakeIdbFactory();
    const storage: CatalogStorageManager = {
      estimate: async () => {
        throw new Error('bloqueado');
      },
    };
    const catalog = createTopoCatalog({
      opfs: new FakeBlobStore('opfs'),
      idb: new FakeBlobStore('indexeddb'),
      indexedDB: idb.asFactory(),
      storage,
    });
    await expect(catalog.save(makeFile(8), makeMeta(SHA_A))).resolves.toBeDefined();
  });

  it('en modo memoria no consulta la cuota', async () => {
    const storage = makeStorage(1, 0);
    const catalog = createTopoCatalog({
      opfs: new FakeBlobStore('opfs', false),
      idb: new FakeBlobStore('indexeddb', false),
      indexedDB: null,
      storage,
    });
    await expect(catalog.save(makeFile(900), makeMeta(SHA_A, 900))).resolves.toBeDefined();
    expect(storage.estimate).not.toHaveBeenCalled();
  });
});

describe('TopoCatalog — persistencia', () => {
  it('pide persist() tras el primer guardado, una sola vez', async () => {
    const { catalog, storage } = rig();
    expect(storage.persist).not.toHaveBeenCalled();
    await catalog.save(makeFile(8), makeMeta(SHA_A));
    expect(storage.persist).toHaveBeenCalledTimes(1);
    await catalog.save(makeFile(8), makeMeta(SHA_B));
    expect(storage.persist).toHaveBeenCalledTimes(1);
  });

  it('un guardado que falla por cuota no pide persist()', async () => {
    const { catalog, storage } = rig({ quota: 10 });
    await catalog.save(makeFile(900), makeMeta(SHA_A, 900)).catch(() => undefined);
    expect(storage.persist).not.toHaveBeenCalled();
  });

  it('un persist() que lanza no rompe el guardado', async () => {
    const idb = new FakeIdbFactory();
    const storage: CatalogStorageManager = {
      estimate: async () => ({ quota: 1_000_000, usage: 0 }),
      persist: async () => {
        throw new Error('denegado');
      },
    };
    const catalog = createTopoCatalog({
      opfs: new FakeBlobStore('opfs'),
      idb: new FakeBlobStore('indexeddb'),
      indexedDB: idb.asFactory(),
      storage,
    });
    await expect(catalog.save(makeFile(8), makeMeta(SHA_A))).resolves.toBeDefined();
  });

  it('requestPersistence devuelve el resultado de persist()', async () => {
    const idb = new FakeIdbFactory();
    const mk = (granted: boolean) =>
      createTopoCatalog({
        opfs: new FakeBlobStore('opfs'),
        idb: new FakeBlobStore('indexeddb'),
        indexedDB: idb.asFactory(),
        storage: makeStorage(1000, 0, granted),
      });
    expect(await mk(true).requestPersistence()).toBe(true);
    expect(await mk(false).requestPersistence()).toBe(false);
  });

  it('requestPersistence es false sin API, o si persist() lanza', async () => {
    const idb = new FakeIdbFactory();
    const base = {
      opfs: new FakeBlobStore('opfs'),
      idb: new FakeBlobStore('indexeddb'),
      indexedDB: idb.asFactory(),
    };
    expect(await createTopoCatalog({ ...base, storage: null }).requestPersistence()).toBe(false);
    expect(await createTopoCatalog({ ...base, storage: {} }).requestPersistence()).toBe(false);
    expect(
      await createTopoCatalog({
        ...base,
        storage: {
          persist: async () => {
            throw new Error('x');
          },
        },
      }).requestPersistence(),
    ).toBe(false);
  });

  it('lee navigator.storage por defecto', async () => {
    const persist = vi.fn(async () => true);
    vi.stubGlobal('navigator', { storage: { persist } });
    try {
      const catalog = createTopoCatalog({
        opfs: new FakeBlobStore('opfs', false),
        idb: new FakeBlobStore('indexeddb', false),
        indexedDB: null,
      });
      expect(await catalog.requestPersistence()).toBe(true);
      expect(persist).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
