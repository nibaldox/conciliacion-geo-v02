/**
 * F2.2 — respaldo IndexedDB de topografías (contrato C10).
 *
 * Implementa `TopoStore` (almacén binario por huella) sobre el almacén
 * `blobs` de la base `conciliacion-local-topo` v1. A diferencia de OPFS,
 * IndexedDB funciona también fuera de contexto seguro (`http://` en la red
 * local). La apertura de la base v1 crea además el almacén `topos`
 * (metadatos, clave `sha256`), que usa el catálogo de F2.3, para que ese
 * módulo no tenga que migrar la base.
 *
 * Cada operación es una única transacción: `put` resuelve solo en
 * `oncomplete`, y si la transacción aborta no queda nada escrito.
 */

import { TopoStoreError, type TopoStore, type TopoStoreBackend } from '../contract';

export const LOCAL_TOPO_DB_NAME = 'conciliacion-local-topo';
export const LOCAL_TOPO_DB_VERSION = 1;
/** Bytes por huella (valor `Blob`, clave externa = huella). */
export const BLOBS_STORE = 'blobs';
/** Metadatos por huella (clave `sha256`); lo escribe el catálogo (F2.3). */
export const TOPOS_STORE = 'topos';

const BLOB_MIME = 'application/octet-stream';

export interface IdbTopoStoreOptions {
  /**
   * Fábrica de IndexedDB. `undefined` usa `globalThis.indexedDB`; `null`
   * indica explícitamente que no hay (útil en pruebas).
   */
  indexedDB?: IDBFactory | null;
}

/** Crea los almacenes de la versión 1 si faltan (idempotente). */
export function upgradeLocalTopoDb(db: IDBDatabase): void {
  if (!db.objectStoreNames.contains(BLOBS_STORE)) {
    db.createObjectStore(BLOBS_STORE);
  }
  if (!db.objectStoreNames.contains(TOPOS_STORE)) {
    db.createObjectStore(TOPOS_STORE, { keyPath: 'sha256' });
  }
}

/** Abre `conciliacion-local-topo` v1 creando `blobs` y `topos`. Rechaza con `TopoStoreError`. */
export function openLocalTopoDb(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = factory.open(LOCAL_TOPO_DB_NAME, LOCAL_TOPO_DB_VERSION);
    } catch (error) {
      reject(toStoreError(error, 'storage_unavailable'));
      return;
    }
    request.onupgradeneeded = () => {
      try {
        upgradeLocalTopoDb(request.result);
      } catch (error) {
        // Sin abortar, el navegador podría dejar la base en v1 con un solo almacén.
        try {
          request.transaction?.abort();
        } catch {
          /* ya abortada o cerrada: se conserva el error original */
        }
        reject(toStoreError(error, 'storage_unavailable'));
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(toStoreError(request.error, 'storage_unavailable'));
  });
}

function toStoreError(
  error: unknown,
  fallback: 'storage_unavailable' | 'internal',
): TopoStoreError {
  if (error instanceof TopoStoreError) return error;
  const name = (error as { name?: unknown } | null)?.name;
  const message = (error as { message?: unknown } | null)?.message;
  const text = typeof message === 'string' && message ? message : String(name ?? error);
  if (name === 'QuotaExceededError') return new TopoStoreError('storage_quota', text);
  return new TopoStoreError(fallback, text);
}

export class IdbTopoStore implements TopoStore {
  readonly backend: TopoStoreBackend = 'indexeddb';
  private readonly injected: IDBFactory | null | undefined;
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(options: IdbTopoStoreOptions = {}) {
    this.injected = options.indexedDB;
  }

  isSupported(): boolean {
    return this.factory() !== null;
  }

  async put(sha256: string, file: File): Promise<void> {
    // Copia desligada del `File` (sin nombre): IndexedDB guarda solo los bytes.
    const blob = file.slice(0, file.size, BLOB_MIME);
    await this.run('readwrite', (store) => store.put(blob, sha256));
  }

  async readFile(sha256: string, filename?: string): Promise<File | null> {
    const value = await this.run<unknown>('readonly', (store) => store.get(sha256));
    if (!(value instanceof Blob)) return null;
    return new File([value], filename ?? `${sha256}.stl`, { type: BLOB_MIME });
  }

  async remove(sha256: string): Promise<void> {
    await this.run('readwrite', (store) => store.delete(sha256));
  }

  async has(sha256: string): Promise<boolean> {
    const count = await this.run<number>('readonly', (store) => store.count(sha256));
    return count > 0;
  }

  async keys(): Promise<string[]> {
    const keys = await this.run<IDBValidKey[]>('readonly', (store) => store.getAllKeys());
    return keys.map(String);
  }

  private factory(): IDBFactory | null {
    try {
      const candidate =
        this.injected !== undefined
          ? this.injected
          : ((globalThis as { indexedDB?: IDBFactory | null }).indexedDB ?? null);
      return candidate !== null && typeof candidate?.open === 'function' ? candidate : null;
    } catch {
      // Cookies/almacenamiento bloqueados: leer `indexedDB` lanza SecurityError.
      return null;
    }
  }

  private connection(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    const factory = this.factory();
    if (!factory) {
      return Promise.reject(
        new TopoStoreError('storage_unavailable', 'IndexedDB no está disponible'),
      );
    }
    const pending = openLocalTopoDb(factory).then((db) => {
      const release = () => {
        if (this.dbPromise === pending) this.dbPromise = null;
      };
      // Otra pestaña sube la versión o el navegador cierra la conexión: se reabre luego.
      db.onversionchange = () => {
        release();
        db.close();
      };
      db.onclose = release;
      return db;
    });
    this.dbPromise = pending;
    // Un fallo de apertura no se memoriza: la siguiente operación reintenta.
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
        tx = db.transaction(BLOBS_STORE, mode);
        request = operation(tx.objectStore(BLOBS_STORE));
      } catch (error) {
        // `InvalidStateError` se deja pasar tal cual para que `run` reabra la base.
        if ((error as { name?: unknown } | null)?.name === 'InvalidStateError') {
          reject(error);
        } else {
          reject(toStoreError(error, 'internal'));
        }
        return;
      }
      const fail = () => reject(toStoreError(tx.error ?? request.error, 'internal'));
      tx.oncomplete = () => resolve(request.result as T);
      tx.onerror = fail;
      tx.onabort = fail;
    });
  }
}

export function createIdbTopoStore(options: IdbTopoStoreOptions = {}): TopoStore {
  return new IdbTopoStore(options);
}
