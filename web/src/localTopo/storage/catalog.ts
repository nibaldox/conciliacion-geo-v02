/**
 * F2.3 — catálogo de topografías del navegador (`TopoCatalog`, contrato C10).
 *
 * Metadatos en el almacén `topos` de IndexedDB (`conciliacion-local-topo`),
 * bytes delegados en un `TopoStore`: OPFS si el contexto es seguro, si no
 * IndexedDB (`blobs`) y, si tampoco hay IndexedDB, memoria (se pierde al
 * recargar). Reglas:
 *
 *  - Cuota: antes de guardar, `navigator.storage.estimate()` debe dejar libres
 *    ≥ 1,2 × el tamaño del archivo; si no, `TopoStoreError('storage_quota')`
 *    y la topografía sigue solo en memoria (la conserva quien llama).
 *  - Máximo `TOPO_STORE_MAX_ENTRIES` (3) entradas, expulsando por último uso;
 *    nunca la huella fijada ni la recién guardada.
 *  - `navigator.storage.persist()` se pide tras el primer guardado exitoso.
 *
 * Sin IndexedDB no hay dónde guardar los metadatos, así que el catálogo entero
 * pasa a memoria aunque OPFS exista (los bytes no serían recuperables sin
 * metadatos).
 */

import {
  TOPO_STORE_MAX_ENTRIES,
  TopoStoreError,
  type TopoCatalog,
  type TopoStore,
  type TopoStoreBackend,
  type TopoStoreEntry,
} from '../contract';
import { TOPOS_STORE, createIdbTopoStore, openLocalTopoDb } from './idb';
import { createOpfsStore } from './opfs';

/** Margen de cuota: libre ≥ 1,2 × tamaño del archivo. */
export const QUOTA_SAFETY_FACTOR = 1.2;

/** Subconjunto de `StorageManager` que se consulta; permite inyectarlo en pruebas. */
export interface CatalogStorageManager {
  estimate?: () => Promise<{ quota?: number; usage?: number }>;
  persist?: () => Promise<boolean>;
}

export interface TopoCatalogOptions {
  /** Respaldo OPFS; por defecto `createOpfsStore()`. */
  opfs?: TopoStore;
  /** Respaldo IndexedDB para los bytes; por defecto `createIdbTopoStore({ indexedDB })`. */
  idb?: TopoStore;
  /** Fábrica de IndexedDB. `undefined` usa `globalThis.indexedDB`; `null` indica que no hay. */
  indexedDB?: IDBFactory | null;
  /** `navigator.storage`. `undefined` lo lee de `globalThis`; `null` indica que no hay. */
  storage?: CatalogStorageManager | null;
  /** Reloj en milisegundos desde la época (pruebas). */
  now?: () => number;
}

type SaveMeta = Parameters<TopoCatalog['save']>[1];

// ---------------------------------------------------------------------------
// Utilidades
// ---------------------------------------------------------------------------

function toStoreError(error: unknown, fallback: 'storage_unavailable' | 'internal'): TopoStoreError {
  if (error instanceof TopoStoreError) return error;
  const name = (error as { name?: unknown } | null)?.name;
  const message = (error as { message?: unknown } | null)?.message;
  const text = typeof message === 'string' && message ? message : String(name ?? error);
  if (name === 'QuotaExceededError') return new TopoStoreError('storage_quota', text);
  return new TopoStoreError(fallback, text);
}

/** Más reciente primero; desempata por `saved_at` y huella para un orden estable. */
function byRecency(a: TopoStoreEntry, b: TopoStoreEntry): number {
  if (a.last_used_at !== b.last_used_at) return a.last_used_at < b.last_used_at ? 1 : -1;
  if (a.saved_at !== b.saved_at) return a.saved_at < b.saved_at ? 1 : -1;
  return a.sha256 < b.sha256 ? 1 : a.sha256 > b.sha256 ? -1 : 0;
}

// ---------------------------------------------------------------------------
// Almacenes de metadatos
// ---------------------------------------------------------------------------

interface MetaStore {
  getAll(): Promise<TopoStoreEntry[]>;
  get(sha256: string): Promise<TopoStoreEntry | null>;
  put(entry: TopoStoreEntry): Promise<void>;
  delete(sha256: string): Promise<void>;
}

class MemoryMetaStore implements MetaStore {
  private readonly entries = new Map<string, TopoStoreEntry>();

  async getAll(): Promise<TopoStoreEntry[]> {
    return [...this.entries.values()].map((entry) => ({ ...entry }));
  }

  async get(sha256: string): Promise<TopoStoreEntry | null> {
    const entry = this.entries.get(sha256);
    return entry ? { ...entry } : null;
  }

  async put(entry: TopoStoreEntry): Promise<void> {
    this.entries.set(entry.sha256, { ...entry });
  }

  async delete(sha256: string): Promise<void> {
    this.entries.delete(sha256);
  }
}

/** Metadatos en el almacén `topos`; una transacción por operación. */
class IdbMetaStore implements MetaStore {
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(private readonly factory: IDBFactory) {}

  getAll(): Promise<TopoStoreEntry[]> {
    return this.run<TopoStoreEntry[]>('readonly', (store) => store.getAll());
  }

  async get(sha256: string): Promise<TopoStoreEntry | null> {
    const value = await this.run<TopoStoreEntry | undefined>('readonly', (store) =>
      store.get(sha256),
    );
    return value ?? null;
  }

  async put(entry: TopoStoreEntry): Promise<void> {
    await this.run('readwrite', (store) => store.put(entry));
  }

  async delete(sha256: string): Promise<void> {
    await this.run('readwrite', (store) => store.delete(sha256));
  }

  private connection(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    const pending = openLocalTopoDb(this.factory).then((db) => {
      const release = () => {
        if (this.dbPromise === pending) this.dbPromise = null;
      };
      db.onversionchange = () => {
        release();
        db.close();
      };
      db.onclose = release;
      return db;
    });
    this.dbPromise = pending;
    pending.catch(() => {
      if (this.dbPromise === pending) this.dbPromise = null;
    });
    return pending;
  }

  private async run<T>(
    mode: IDBTransactionMode,
    operation: (store: IDBObjectStore) => IDBRequest,
  ): Promise<T> {
    const db = await this.connection();
    try {
      return await this.transact<T>(db, mode, operation);
    } catch (error) {
      if ((error as { name?: unknown } | null)?.name !== 'InvalidStateError') throw error;
      // Conexión cerrada por el navegador: se reabre y se reintenta una vez.
      this.dbPromise = null;
      try {
        return await this.transact<T>(await this.connection(), mode, operation);
      } catch (retryError) {
        throw toStoreError(retryError, 'internal');
      }
    }
  }

  private transact<T>(
    db: IDBDatabase,
    mode: IDBTransactionMode,
    operation: (store: IDBObjectStore) => IDBRequest,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let request: IDBRequest;
      let tx: IDBTransaction;
      try {
        tx = db.transaction(TOPOS_STORE, mode);
        request = operation(tx.objectStore(TOPOS_STORE));
      } catch (error) {
        if ((error as { name?: unknown } | null)?.name === 'InvalidStateError') reject(error);
        else reject(toStoreError(error, 'internal'));
        return;
      }
      const fail = () => reject(toStoreError(tx.error ?? request.error, 'internal'));
      tx.oncomplete = () => resolve(request.result as T);
      tx.onerror = fail;
      tx.onabort = fail;
    });
  }
}

/** Bytes en memoria (modo sin OPFS ni IndexedDB). */
class MemoryTopoStore implements TopoStore {
  readonly backend: TopoStoreBackend = 'memory';
  private readonly files = new Map<string, File>();

  isSupported(): boolean {
    return true;
  }

  async put(sha256: string, file: File): Promise<void> {
    this.files.set(sha256, new File([file], file.name, { type: file.type }));
  }

  async readFile(sha256: string, filename?: string): Promise<File | null> {
    const stored = this.files.get(sha256);
    if (!stored) return null;
    return new File([stored], filename ?? stored.name ?? `${sha256}.stl`, { type: stored.type });
  }

  async remove(sha256: string): Promise<void> {
    this.files.delete(sha256);
  }

  async has(sha256: string): Promise<boolean> {
    return this.files.has(sha256);
  }

  async keys(): Promise<string[]> {
    return [...this.files.keys()];
  }
}

// ---------------------------------------------------------------------------
// Catálogo
// ---------------------------------------------------------------------------

class Catalog implements TopoCatalog {
  readonly backend: TopoStoreBackend;
  private readonly meta: MetaStore;
  private readonly stores: Partial<Record<TopoStoreBackend, TopoStore>> = {};
  private readonly storageOption: CatalogStorageManager | null | undefined;
  private readonly clock: () => number;
  private lastTick = 0;
  private persistRequested = false;
  /** Cola de operaciones que mutan: evita carreras entre guardados y expulsiones. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(options: TopoCatalogOptions) {
    this.storageOption = options.storage;
    this.clock = options.now ?? Date.now;

    const factory = Catalog.resolveFactory(options.indexedDB);
    const opfs = options.opfs ?? createOpfsStore();
    const idb = options.idb ?? createIdbTopoStore({ indexedDB: factory });

    if (factory && opfs.isSupported()) {
      this.backend = 'opfs';
    } else if (factory && idb.isSupported()) {
      this.backend = 'indexeddb';
    } else {
      this.backend = 'memory';
    }
    // Las entradas guardadas con otro respaldo siguen siendo legibles si ese respaldo existe.
    if (factory) {
      if (opfs.isSupported()) this.stores.opfs = opfs;
      if (idb.isSupported()) this.stores.indexeddb = idb;
      this.meta = new IdbMetaStore(factory);
    } else {
      this.meta = new MemoryMetaStore();
    }
    if (this.backend === 'memory') this.stores.memory = new MemoryTopoStore();
  }

  private static resolveFactory(injected: IDBFactory | null | undefined): IDBFactory | null {
    try {
      const candidate =
        injected !== undefined
          ? injected
          : ((globalThis as { indexedDB?: IDBFactory | null }).indexedDB ?? null);
      return candidate !== null && typeof candidate?.open === 'function' ? candidate : null;
    } catch {
      // Almacenamiento bloqueado: leer `indexedDB` lanza SecurityError.
      return null;
    }
  }

  // -- lectura --------------------------------------------------------------

  async list(): Promise<TopoStoreEntry[]> {
    return (await this.meta.getAll()).sort(byRecency);
  }

  get(sha256: string): Promise<TopoStoreEntry | null> {
    return this.meta.get(sha256);
  }

  async restore(sha256: string): Promise<File | null> {
    const entry = await this.meta.get(sha256);
    // Sin metadatos la huella no pertenece al catálogo: bytes sueltos no se sirven.
    if (!entry) return null;
    const store = this.storeFor(entry.backend);
    if (!store) return null;
    return store.readFile(sha256, entry.filename);
  }

  // -- escritura ------------------------------------------------------------

  save(file: File, meta: SaveMeta, pinSha256?: string | null): Promise<TopoStoreEntry> {
    return this.enqueue(async () => {
      const { sha256 } = meta;
      const store = this.storeFor(this.backend);
      if (!store) throw new TopoStoreError('storage_unavailable', 'No hay respaldo de almacenamiento');

      if (this.backend !== 'memory') await this.assertQuota(file.size);

      const previous = await this.meta.get(sha256);
      await store.put(sha256, file);
      const stamp = this.tick();
      const entry: TopoStoreEntry = {
        ...meta,
        saved_at: stamp,
        last_used_at: stamp,
        backend: this.backend,
      };
      try {
        await this.meta.put(entry);
      } catch (error) {
        // Huella nueva: se deshace la copia recién escrita. Huella existente: sus bytes previos
        // no se tocan; solo se descarta la copia nueva si está en otro respaldo (en el mismo,
        // la escritura sustituyó los bytes por otros idénticos y ya no hay nada que revertir).
        if (!previous || previous.backend !== this.backend) {
          await store.remove(sha256).catch(() => undefined);
        }
        throw toStoreError(error, 'internal');
      }
      // Al cambiar de respaldo, la copia anterior ya no tiene metadatos que la referencien.
      if (previous && previous.backend !== this.backend) {
        await this.dropBytes(sha256, previous.backend).catch(() => undefined);
      }

      try {
        await this.evictLocked(TOPO_STORE_MAX_ENTRIES, [sha256, pinSha256]);
      } catch {
        /* la entrada ya está guardada; una expulsión fallida se reintenta en el próximo guardado */
      }
      if (!this.persistRequested && this.backend !== 'memory') {
        this.persistRequested = true;
        // Sin `await`: en algunos navegadores `persist()` espera una decisión del usuario.
        void this.requestPersistence();
      }
      return entry;
    });
  }

  markUsed(sha256: string): Promise<void> {
    return this.enqueue(async () => {
      const entry = await this.meta.get(sha256);
      if (!entry) return;
      await this.meta.put({ ...entry, last_used_at: this.tick() });
    });
  }

  evict(keep: number = TOPO_STORE_MAX_ENTRIES, pin?: string | null): Promise<string[]> {
    return this.enqueue(() => this.evictLocked(keep, [pin]));
  }

  remove(sha256: string): Promise<void> {
    return this.enqueue(async () => {
      const entry = await this.meta.get(sha256);
      await this.dropBytes(sha256, entry?.backend ?? this.backend);
      await this.meta.delete(sha256);
    });
  }

  async requestPersistence(): Promise<boolean> {
    try {
      const persist = this.storage()?.persist;
      if (typeof persist !== 'function') return false;
      return (await persist.call(this.storage())) === true;
    } catch {
      return false;
    }
  }

  // -- internos -------------------------------------------------------------

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private storage(): CatalogStorageManager | null {
    if (this.storageOption !== undefined) return this.storageOption;
    try {
      return (globalThis as { navigator?: { storage?: CatalogStorageManager } }).navigator?.storage ?? null;
    } catch {
      return null;
    }
  }

  private storeFor(backend: TopoStoreBackend): TopoStore | null {
    return this.stores[backend] ?? null;
  }

  /** Marca de tiempo ISO estrictamente creciente dentro de esta instancia. */
  private tick(): string {
    const ms = Math.max(Math.floor(this.clock()), this.lastTick + 1);
    this.lastTick = ms;
    return new Date(ms).toISOString();
  }

  /** Exige `libre ≥ 1,2 × size`. Sin cifras de `estimate()` no se bloquea el guardado. */
  private async assertQuota(size: number): Promise<void> {
    let quota: number | undefined;
    let usage: number | undefined;
    try {
      const estimate = this.storage()?.estimate;
      if (typeof estimate !== 'function') return;
      ({ quota, usage } = await estimate.call(this.storage()));
    } catch {
      return;
    }
    if (typeof quota !== 'number' || !Number.isFinite(quota)) return;
    const free = quota - (typeof usage === 'number' && Number.isFinite(usage) ? usage : 0);
    if (free < QUOTA_SAFETY_FACTOR * size) {
      throw new TopoStoreError(
        'storage_quota',
        `Espacio insuficiente: libres ${Math.max(0, Math.floor(free))} B, se requieren ${Math.ceil(
          QUOTA_SAFETY_FACTOR * size,
        )} B`,
      );
    }
  }

  private async dropBytes(sha256: string, backend: TopoStoreBackend): Promise<void> {
    const store = this.storeFor(backend);
    if (store) await store.remove(sha256);
  }

  /** Expulsa por último uso hasta `keep` entradas sin tocar las protegidas. */
  private async evictLocked(
    keep: number,
    protectedShas: ReadonlyArray<string | null | undefined>,
  ): Promise<string[]> {
    const protect = new Set(protectedShas.filter((s): s is string => typeof s === 'string' && !!s));
    const entries = (await this.meta.getAll()).sort(byRecency);
    const limit = Math.max(0, Math.floor(keep));
    let excess = entries.length - limit;
    const evicted: string[] = [];
    // De la más antigua a la más reciente.
    for (let i = entries.length - 1; i >= 0 && excess > 0; i -= 1) {
      const entry = entries[i];
      if (protect.has(entry.sha256)) continue;
      // Bytes primero: si falla el borrado de metadatos solo queda un registro sin bytes.
      await this.dropBytes(entry.sha256, entry.backend);
      await this.meta.delete(entry.sha256);
      evicted.push(entry.sha256);
      excess -= 1;
    }
    return evicted;
  }
}

/**
 * Crea el catálogo. Elige OPFS → IndexedDB → memoria según el entorno;
 * `options` permite inyectar los respaldos, `indexedDB`, `navigator.storage` y
 * el reloj en pruebas.
 */
export function createTopoCatalog(options: TopoCatalogOptions = {}): TopoCatalog {
  return new Catalog(options);
}
