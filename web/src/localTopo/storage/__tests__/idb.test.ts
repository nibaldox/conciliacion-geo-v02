/**
 * F2.2 — respaldo IndexedDB de topografías (`TopoStore`, contrato C10).
 *
 * No se agregan dependencias: se inyecta un doble mínimo de `indexedDB`
 * (`FakeIdbFactory`) que implementa solo lo que usa el almacén y simula
 * transacciones con deshacer al abortar, para comprobar que una escritura
 * fallida no deja datos parciales.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { TopoStoreError, type TopoStore } from '../../contract';
import {
  BLOBS_STORE,
  LOCAL_TOPO_DB_NAME,
  LOCAL_TOPO_DB_VERSION,
  TOPOS_STORE,
  createIdbTopoStore,
} from '../idb';

// ---------------------------------------------------------------------------
// Doble mínimo de IndexedDB
// ---------------------------------------------------------------------------

type Handler = ((event?: unknown) => void) | null;

interface FakeStoreData {
  keyPath: string | null;
  data: Map<string, unknown>;
}

interface FakeDbData {
  version: number;
  stores: Map<string, FakeStoreData>;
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
  onblocked: Handler = null;
  /** Transacción de actualización (solo durante `onupgradeneeded`). */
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
    private readonly db: FakeDatabase,
    private readonly names: string[],
    readonly mode: 'readonly' | 'readwrite',
  ) {
    // Si no se encola nada, la transacción termina sola (como en IndexedDB).
    queueMicrotask(() => this.settle());
  }

  objectStore(name: string): FakeObjectStore {
    if (!this.names.includes(name)) throw domError('NotFoundError');
    return new FakeObjectStore(this, this.db.requireStore(name));
  }

  /** Encola una operación; devuelve su solicitud. */
  enqueue<T>(run: (record: (undo: () => void) => void) => T): FakeRequest<T> {
    const request = new FakeRequest<T>();
    this.pending += 1;
    setTimeout(() => {
      if (this.finished) return;
      try {
        const injected = this.db.factory.consumeFailure(this.mode);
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
  ) {}

  put(value: unknown, key?: string): FakeRequest<string> {
    if (this.tx.mode !== 'readwrite') throw domError('ReadOnlyError');
    const resolved = this.store.keyPath
      ? String((value as Record<string, unknown>)[this.store.keyPath])
      : key;
    if (resolved === undefined) throw domError('DataError');
    return this.tx.enqueue((record) => {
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
    return this.tx.enqueue(() => this.store.data.get(key));
  }

  count(key: string): FakeRequest<number> {
    return this.tx.enqueue(() => (this.store.data.has(key) ? 1 : 0));
  }

  getAllKeys(): FakeRequest<string[]> {
    return this.tx.enqueue(() => [...this.store.data.keys()]);
  }

  delete(key: string): FakeRequest<undefined> {
    if (this.tx.mode !== 'readwrite') throw domError('ReadOnlyError');
    return this.tx.enqueue((record) => {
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
  closed = false;

  constructor(
    readonly factory: FakeIdbFactory,
    private readonly data: FakeDbData,
  ) {}

  get objectStoreNames(): { contains(name: string): boolean } {
    return { contains: (name) => this.data.stores.has(name) };
  }

  get version(): number {
    return this.data.version;
  }

  createObjectStore(name: string, options?: { keyPath?: string }): void {
    if (this.factory.failCreateStore === name) throw domError('ConstraintError', `no se pudo crear ${name}`);
    this.data.stores.set(name, { keyPath: options?.keyPath ?? null, data: new Map() });
  }

  requireStore(name: string): FakeStoreData {
    const store = this.data.stores.get(name);
    if (!store) throw domError('NotFoundError');
    return store;
  }

  transaction(names: string | string[], mode: 'readonly' | 'readwrite' = 'readonly'): FakeTransaction {
    if (this.closed) throw domError('InvalidStateError', 'connection closed');
    return new FakeTransaction(this, Array.isArray(names) ? names : [names], mode);
  }

  close(): void {
    this.closed = true;
  }
}

class FakeIdbFactory {
  readonly databases = new Map<string, FakeDbData>();
  readonly connections: FakeDatabase[] = [];
  openCalls: Array<{ name: string; version: number | undefined }> = [];
  /** Error que hará fallar la próxima operación de la transacción indicada. */
  failNext: { mode: 'readonly' | 'readwrite'; error: Error } | null = null;
  failOpenWith: Error | null = null;
  /** Nombre del almacén cuya creación lanza durante la actualización. */
  failCreateStore: string | null = null;
  /** Las conexiones nuevas nacen cerradas: toda transacción lanza `InvalidStateError`. */
  openClosed = false;
  abortedUpgrades = 0;

  consumeFailure(mode: 'readonly' | 'readwrite'): Error | null {
    if (this.failNext && this.failNext.mode === mode) {
      const { error } = this.failNext;
      this.failNext = null;
      return error;
    }
    return null;
  }

  open(name: string, version?: number): FakeRequest<FakeDatabase> {
    this.openCalls.push({ name, version });
    const request = new FakeRequest<FakeDatabase>();
    setTimeout(() => {
      if (this.failOpenWith) {
        request.error = this.failOpenWith;
        request.onerror?.({ target: request });
        return;
      }
      let data = this.databases.get(name);
      const created = data === undefined;
      if (!data) {
        data = { version: 0, stores: new Map() };
        this.databases.set(name, data);
      }
      const db = new FakeDatabase(this, data);
      db.closed = this.openClosed;
      this.connections.push(db);
      request.result = db;
      if (created || data.version < (version ?? 1)) {
        let aborted = false;
        const previousVersion = data.version;
        const previousStores = new Map(data.stores);
        request.transaction = {
          abort: () => {
            aborted = true;
            this.abortedUpgrades += 1;
          },
        };
        data.version = version ?? 1;
        request.onupgradeneeded?.({ target: request });
        request.transaction = null;
        if (aborted) {
          // Abortar la actualización deshace los almacenes y la versión.
          data.version = previousVersion;
          data.stores = previousStores;
          if (created && previousVersion === 0) this.databases.delete(name);
          request.error = domError('AbortError');
          request.onerror?.({ target: request });
          return;
        }
      }
      request.onsuccess?.({ target: request });
    }, 0);
    return request;
  }

  /** Simula que otra pestaña pide subir de versión: el almacén debe soltar la conexión. */
  fireVersionChange(): void {
    for (const db of this.connections) db.onversionchange?.({});
  }

  asFactory(): IDBFactory {
    return this as unknown as IDBFactory;
  }

  stored(storeName: string): Map<string, unknown> | undefined {
    return this.databases.get(LOCAL_TOPO_DB_NAME)?.stores.get(storeName)?.data;
  }
}

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

function makeBytes(length: number, seed = 1): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) bytes[i] = (i * 31 + seed) & 0xff;
  return bytes;
}

const makeFile = (bytes: Uint8Array, name = 'topo.stl'): File =>
  new File([bytes as BlobPart], name, { type: 'application/sla' });

async function bytesOf(file: Blob): Promise<Uint8Array> {
  return new Uint8Array(await file.arrayBuffer());
}

function setup(): { idb: FakeIdbFactory; store: TopoStore } {
  const idb = new FakeIdbFactory();
  return { idb, store: createIdbTopoStore({ indexedDB: idb.asFactory() }) };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Pruebas
// ---------------------------------------------------------------------------

describe('IdbTopoStore — soporte', () => {
  it('declara el respaldo indexeddb', () => {
    expect(setup().store.backend).toBe('indexeddb');
  });

  it('isSupported() es síncrono y verdadero con un indexedDB inyectado', () => {
    const { store } = setup();
    const value = store.isSupported();
    expect(value).toBe(true);
  });

  it('isSupported() es falso con indexedDB nulo', () => {
    expect(createIdbTopoStore({ indexedDB: null }).isSupported()).toBe(false);
  });

  it('usa globalThis.indexedDB si no se inyecta nada', () => {
    vi.stubGlobal('indexedDB', undefined);
    expect(createIdbTopoStore().isSupported()).toBe(false);
    const idb = new FakeIdbFactory();
    vi.stubGlobal('indexedDB', idb);
    expect(createIdbTopoStore().isSupported()).toBe(true);
  });

  it('funciona fuera de contexto seguro (a diferencia de OPFS)', async () => {
    vi.stubGlobal('isSecureContext', false);
    const { store } = setup();
    expect(store.isSupported()).toBe(true);
    await store.put(SHA_A, makeFile(makeBytes(64)));
    expect(await store.has(SHA_A)).toBe(true);
  });

  it('sin indexedDB todas las operaciones fallan con storage_unavailable', async () => {
    const store = createIdbTopoStore({ indexedDB: null });
    const file = makeFile(makeBytes(8));
    const rejections = [
      store.put(SHA_A, file),
      store.readFile(SHA_A),
      store.remove(SHA_A),
      store.has(SHA_A),
      store.keys(),
    ];
    for (const pending of rejections) {
      await expect(pending).rejects.toMatchObject({
        name: 'TopoStoreError',
        code: 'storage_unavailable',
      });
    }
  });
});

describe('IdbTopoStore — base conciliacion-local-topo v1', () => {
  it('crea blobs (sin keyPath) y topos (keyPath sha256) al abrir la base v1', async () => {
    const { idb, store } = setup();
    await store.has(SHA_A);
    expect(LOCAL_TOPO_DB_NAME).toBe('conciliacion-local-topo');
    expect(LOCAL_TOPO_DB_VERSION).toBe(1);
    expect(idb.openCalls).toEqual([{ name: 'conciliacion-local-topo', version: 1 }]);
    const stores = idb.databases.get('conciliacion-local-topo')!.stores;
    expect(stores.get(BLOBS_STORE)?.keyPath).toBeNull();
    expect(stores.get(TOPOS_STORE)?.keyPath).toBe('sha256');
    expect([...stores.keys()].sort()).toEqual(['blobs', 'topos']);
  });

  it('reutiliza una sola conexión entre operaciones', async () => {
    const { idb, store } = setup();
    await store.put(SHA_A, makeFile(makeBytes(16)));
    await store.has(SHA_A);
    await store.keys();
    expect(idb.openCalls).toHaveLength(1);
  });

  it('conserva los datos de una base existente al reabrir', async () => {
    const { idb, store } = setup();
    await store.put(SHA_A, makeFile(makeBytes(32)));
    const other = createIdbTopoStore({ indexedDB: idb.asFactory() });
    expect(await other.has(SHA_A)).toBe(true);
    expect(idb.stored(TOPOS_STORE)?.size).toBe(0);
  });

  it('abrir la base no escribe en topos: ese almacén es del catálogo', async () => {
    const { idb, store } = setup();
    await store.put(SHA_A, makeFile(makeBytes(32)));
    expect(idb.stored(TOPOS_STORE)?.size).toBe(0);
    expect(idb.stored(BLOBS_STORE)?.size).toBe(1);
  });
});

describe('IdbTopoStore — put / readFile', () => {
  it('guarda 3 MB y los devuelve idénticos como File', async () => {
    const { store } = setup();
    const bytes = makeBytes(3 * 1024 * 1024);
    await store.put(SHA_A, makeFile(bytes, 'zona norte.stl'));
    const back = await store.readFile(SHA_A);
    expect(back).toBeInstanceOf(File);
    expect(back!.size).toBe(bytes.length);
    expect(await bytesOf(back!)).toEqual(bytes);
  });

  it('guarda un Blob por huella en blobs, sin metadatos', async () => {
    const { idb, store } = setup();
    await store.put(SHA_A, makeFile(makeBytes(10)));
    const value = idb.stored(BLOBS_STORE)!.get(SHA_A);
    expect(value).toBeInstanceOf(Blob);
    expect([...idb.stored(BLOBS_STORE)!.keys()]).toEqual([SHA_A]);
  });

  it('usa <sha256>.stl como nombre por defecto', async () => {
    const { store } = setup();
    await store.put(SHA_A, makeFile(makeBytes(10), 'original.stl'));
    expect((await store.readFile(SHA_A))!.name).toBe(`${SHA_A}.stl`);
  });

  it('usa el nombre pedido en readFile', async () => {
    const { store } = setup();
    await store.put(SHA_A, makeFile(makeBytes(10)));
    expect((await store.readFile(SHA_A, 'mi topo.stl'))!.name).toBe('mi topo.stl');
  });

  it('devuelve null si la huella no existe', async () => {
    const { store } = setup();
    expect(await store.readFile(SHA_B)).toBeNull();
  });

  it('reemplaza el contenido de una huella existente', async () => {
    const { store } = setup();
    await store.put(SHA_A, makeFile(makeBytes(10, 1)));
    const second = makeBytes(20, 7);
    await store.put(SHA_A, makeFile(second));
    expect(await bytesOf((await store.readFile(SHA_A))!)).toEqual(second);
    expect(await store.keys()).toEqual([SHA_A]);
  });

  it('guarda archivos vacíos', async () => {
    const { store } = setup();
    await store.put(SHA_A, makeFile(new Uint8Array(0)));
    const back = await store.readFile(SHA_A);
    expect(back).not.toBeNull();
    expect(back!.size).toBe(0);
  });
});

describe('IdbTopoStore — has / keys / remove', () => {
  it('has() distingue presentes y ausentes', async () => {
    const { store } = setup();
    await store.put(SHA_A, makeFile(makeBytes(5)));
    expect(await store.has(SHA_A)).toBe(true);
    expect(await store.has(SHA_B)).toBe(false);
  });

  it('keys() lista las huellas guardadas', async () => {
    const { store } = setup();
    expect(await store.keys()).toEqual([]);
    await store.put(SHA_A, makeFile(makeBytes(5)));
    await store.put(SHA_B, makeFile(makeBytes(6)));
    expect((await store.keys()).sort()).toEqual([SHA_A, SHA_B]);
  });

  it('remove() borra los bytes y no toca otras huellas', async () => {
    const { store } = setup();
    await store.put(SHA_A, makeFile(makeBytes(5)));
    await store.put(SHA_B, makeFile(makeBytes(6)));
    await store.remove(SHA_A);
    expect(await store.has(SHA_A)).toBe(false);
    expect(await store.readFile(SHA_A)).toBeNull();
    expect(await store.keys()).toEqual([SHA_B]);
  });

  it('remove() de una huella inexistente no falla', async () => {
    const { store } = setup();
    await expect(store.remove(SHA_B)).resolves.toBeUndefined();
  });
});

describe('IdbTopoStore — errores y atomicidad', () => {
  it('una escritura fallida no deja datos parciales', async () => {
    const { idb, store } = setup();
    idb.failNext = { mode: 'readwrite', error: domError('UnknownError', 'disco') };
    // La base se abre en la primera operación; la inyección se consume en la transacción.
    await expect(store.put(SHA_A, makeFile(makeBytes(100)))).rejects.toMatchObject({
      name: 'TopoStoreError',
      code: 'internal',
    });
    expect(idb.stored(BLOBS_STORE)?.size ?? 0).toBe(0);
    expect(await store.has(SHA_A)).toBe(false);
  });

  it('una escritura fallida sobre una huella existente conserva los bytes anteriores', async () => {
    const { idb, store } = setup();
    const original = makeBytes(40, 3);
    await store.put(SHA_A, makeFile(original));
    idb.failNext = { mode: 'readwrite', error: domError('UnknownError') };
    await expect(store.put(SHA_A, makeFile(makeBytes(80, 9)))).rejects.toBeInstanceOf(TopoStoreError);
    expect(await bytesOf((await store.readFile(SHA_A))!)).toEqual(original);
  });

  it('QuotaExceededError se traduce a storage_quota', async () => {
    const { idb, store } = setup();
    await store.has(SHA_A); // abre la base
    idb.failNext = { mode: 'readwrite', error: domError('QuotaExceededError') };
    const result = store.put(SHA_A, makeFile(makeBytes(100)));
    await expect(result).rejects.toMatchObject({ code: 'storage_quota' });
    expect(await store.has(SHA_A)).toBe(false);
  });

  it('un error de lectura se traduce a TopoStoreError internal', async () => {
    const { idb, store } = setup();
    await store.put(SHA_A, makeFile(makeBytes(10)));
    idb.failNext = { mode: 'readonly', error: domError('UnknownError') };
    await expect(store.readFile(SHA_A)).rejects.toMatchObject({ code: 'internal' });
    expect(await store.readFile(SHA_A)).not.toBeNull();
  });

  it('si la base no abre, falla con storage_unavailable y reintenta después', async () => {
    const { idb, store } = setup();
    idb.failOpenWith = domError('SecurityError', 'bloqueado');
    await expect(store.has(SHA_A)).rejects.toMatchObject({ code: 'storage_unavailable' });
    idb.failOpenWith = null;
    await store.put(SHA_A, makeFile(makeBytes(10)));
    expect(await store.has(SHA_A)).toBe(true);
    expect(idb.openCalls).toHaveLength(2);
  });

  it('suelta la conexión en versionchange y reabre en la siguiente operación', async () => {
    const { idb, store } = setup();
    await store.put(SHA_A, makeFile(makeBytes(10)));
    idb.fireVersionChange();
    expect(idb.connections[0].closed).toBe(true);
    expect(await store.has(SHA_A)).toBe(true);
    expect(idb.openCalls).toHaveLength(2);
  });

  it('reabre si el navegador cerró la conexión sin avisar', async () => {
    const { idb, store } = setup();
    await store.put(SHA_A, makeFile(makeBytes(10)));
    idb.connections[0].closed = true; // transaction() lanzará InvalidStateError
    expect(await store.has(SHA_A)).toBe(true);
    expect(idb.openCalls).toHaveLength(2);
  });
});

describe('IdbTopoStore — correcciones R6 (W1-02, W1-04)', () => {
  it('W1-02: si el reintento tras InvalidStateError también falla, sale TopoStoreError internal', async () => {
    const { idb, store } = setup();
    await store.put(SHA_A, makeFile(makeBytes(10)));
    idb.connections[0].closed = true;
    idb.openClosed = true; // la conexión reabierta también está cerrada
    const pending = store.has(SHA_A);
    await expect(pending).rejects.toBeInstanceOf(TopoStoreError);
    await expect(store.has(SHA_A)).rejects.toMatchObject({
      name: 'TopoStoreError',
      code: 'internal',
    });
  });

  it('W1-02: un fallo al crear almacenes aborta la transacción de actualización', async () => {
    const { idb, store } = setup();
    idb.failCreateStore = 'topos';
    await expect(store.has(SHA_A)).rejects.toMatchObject({
      name: 'TopoStoreError',
      code: 'storage_unavailable',
    });
    expect(idb.abortedUpgrades).toBe(1);
    // No queda una base v1 con solo `blobs`.
    expect(idb.databases.has(LOCAL_TOPO_DB_NAME)).toBe(false);
    // Sin el fallo, la siguiente operación crea ambos almacenes.
    idb.failCreateStore = null;
    await store.put(SHA_A, makeFile(makeBytes(10)));
    expect([...idb.databases.get(LOCAL_TOPO_DB_NAME)!.stores.keys()].sort()).toEqual([
      BLOBS_STORE,
      TOPOS_STORE,
    ]);
  });

  it('W1-04: isSupported() es falso si el getter globalThis.indexedDB lanza', async () => {
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      get() {
        throw new DOMException('bloqueado', 'SecurityError');
      },
    });
    try {
      const store = createIdbTopoStore();
      expect(() => store.isSupported()).not.toThrow();
      expect(store.isSupported()).toBe(false);
      await expect(store.has(SHA_A)).rejects.toMatchObject({
        name: 'TopoStoreError',
        code: 'storage_unavailable',
      });
    } finally {
      delete (globalThis as { indexedDB?: unknown }).indexedDB;
    }
  });

  it('W1-04: un indexedDB sin open() como función no se considera disponible', () => {
    vi.stubGlobal('indexedDB', {});
    expect(createIdbTopoStore().isSupported()).toBe(false);
    expect(createIdbTopoStore({ indexedDB: {} as unknown as IDBFactory }).isSupported()).toBe(
      false,
    );
  });
});
