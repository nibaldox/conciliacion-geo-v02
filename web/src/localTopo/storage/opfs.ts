/**
 * F2.1 — almacén OPFS de topografías (implementa `TopoStore`, C10).
 *
 * Guarda una copia de los bytes en `conciliacion-topo/<sha256>.stl` dentro del
 * Origin Private File System. No conoce metadatos, cuota ni orden de uso: eso
 * es de `TopoCatalog` (F2.3).
 *
 * Escritura atómica: se escribe `<sha256>.tmp` y luego se renombra con
 * `move()` (solo Chromium) o, si no existe o falla, se copia a `<sha256>.stl`
 * y se borra el `.tmp`. Una escritura fallida no deja archivos parciales.
 *
 * OPFS exige contexto seguro: en `http://` desde la red local no existe y
 * `isSupported()` devuelve `false` (se usa IndexedDB, F2.2).
 */

import { TopoStoreError, type TopoStore, type TopoStoreBackend } from '../contract';

export const OPFS_DIR_NAME = 'conciliacion-topo';

const STL_EXT = '.stl';
const TMP_EXT = '.tmp';
const SHA256_RE = /^[0-9a-f]{64}$/;

// Tipos estructurales mínimos: `lib.dom` de `tsconfig.app.json` no declara
// `move()` (solo Chromium) ni el iterador asíncrono `keys()`.

interface OpfsWritable {
  write(data: Blob): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}

interface OpfsFileHandle {
  getFile(): Promise<File>;
  createWritable(): Promise<OpfsWritable>;
  move?(name: string): Promise<void>;
}

interface OpfsDirectoryHandle {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsDirectoryHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandle>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  keys(): AsyncIterable<string>;
}

/** Subconjunto de globales que se consulta; permite inyectar un ámbito en pruebas. */
export interface OpfsScope {
  isSecureContext?: boolean;
  navigator?: { storage?: { getDirectory?: () => Promise<unknown> } };
}

const errorName = (err: unknown): string =>
  typeof err === 'object' && err !== null ? String((err as { name?: unknown }).name ?? '') : '';

/** `move()` presente pero inutilizable en este navegador. */
const isMoveUnsupported = (err: unknown): boolean => {
  const name = errorName(err);
  return name === 'NotSupportedError' || name === 'TypeError';
};

const isNotFound = (err: unknown): boolean => errorName(err) === 'NotFoundError';

function toStoreError(err: unknown): TopoStoreError {
  if (err instanceof TopoStoreError) return err;
  const message = err instanceof Error ? err.message : String(err);
  switch (errorName(err)) {
    case 'QuotaExceededError':
      return new TopoStoreError('storage_quota', message);
    case 'SecurityError':
    case 'NotAllowedError':
      return new TopoStoreError('storage_unavailable', message);
    default:
      return new TopoStoreError('internal', message);
  }
}

function assertSha(sha256: string): void {
  if (typeof sha256 !== 'string' || !SHA256_RE.test(sha256)) {
    throw new TopoStoreError('internal', 'sha256 inválido: se esperan 64 caracteres hex en minúscula');
  }
}

const finalName = (sha256: string): string => `${sha256}${STL_EXT}`;
const tmpName = (sha256: string): string => `${sha256}${TMP_EXT}`;

class OpfsTopoStore implements TopoStore {
  readonly backend: TopoStoreBackend = 'opfs';
  private readonly scope: OpfsScope;
  /** Cola por huella: serializa `put`/`remove` sobre el mismo archivo. */
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(scope: OpfsScope) {
    this.scope = scope;
  }

  isSupported(): boolean {
    try {
      return (
        this.scope.isSecureContext === true &&
        typeof this.scope.navigator?.storage?.getDirectory === 'function'
      );
    } catch {
      // Almacenamiento bloqueado (SecurityError síncrono al leer el getter).
      return false;
    }
  }

  async put(sha256: string, file: File): Promise<void> {
    this.guard(sha256);
    await this.enqueue(sha256, async () => {
      const dir = await this.dir(true);
      await this.writeAtomic(dir!, sha256, file);
    });
  }

  async readFile(sha256: string, filename?: string): Promise<File | null> {
    this.guard(sha256);
    try {
      const dir = await this.dir(false);
      if (!dir) return null;
      const stored = await (await dir.getFileHandle(finalName(sha256))).getFile();
      return new File([stored], filename ?? finalName(sha256), {
        type: stored.type,
        lastModified: stored.lastModified,
      });
    } catch (err) {
      if (isNotFound(err)) return null;
      throw toStoreError(err);
    }
  }

  async remove(sha256: string): Promise<void> {
    this.guard(sha256);
    await this.enqueue(sha256, async () => {
      const dir = await this.dir(false);
      if (!dir) return;
      await this.removeQuiet(dir, finalName(sha256), true);
      await this.removeQuiet(dir, tmpName(sha256), true);
    });
  }

  async has(sha256: string): Promise<boolean> {
    this.guard(sha256);
    try {
      const dir = await this.dir(false);
      if (!dir) return false;
      await dir.getFileHandle(finalName(sha256));
      return true;
    } catch (err) {
      if (isNotFound(err)) return false;
      throw toStoreError(err);
    }
  }

  async keys(): Promise<string[]> {
    this.guard();
    try {
      const dir = await this.dir(false);
      if (!dir) return [];
      const out: string[] = [];
      for await (const name of dir.keys()) {
        if (!name.endsWith(STL_EXT)) continue;
        const sha = name.slice(0, -STL_EXT.length);
        if (SHA256_RE.test(sha)) out.push(sha);
      }
      return out;
    } catch (err) {
      if (isNotFound(err)) return [];
      throw toStoreError(err);
    }
  }

  // -- internos ------------------------------------------------------------

  private guard(sha256?: string): void {
    if (!this.isSupported()) {
      throw new TopoStoreError('storage_unavailable', 'OPFS no está disponible en este entorno');
    }
    if (sha256 !== undefined) assertSha(sha256);
  }

  /** Directorio `conciliacion-topo/`; `null` si no existe y `create` es falso. */
  private async dir(create: boolean): Promise<OpfsDirectoryHandle | null> {
    try {
      const storage = this.scope.navigator!.storage!;
      const root = (await storage.getDirectory!()) as OpfsDirectoryHandle;
      return await root.getDirectoryHandle(OPFS_DIR_NAME, { create });
    } catch (err) {
      if (!create && isNotFound(err)) return null;
      throw toStoreError(err);
    }
  }

  private enqueue<T>(sha256: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(sha256) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.catch(() => undefined);
    this.queues.set(sha256, tail);
    void tail.then(() => {
      if (this.queues.get(sha256) === tail) this.queues.delete(sha256);
    });
    return run.catch((err) => {
      throw toStoreError(err);
    });
  }

  private async removeQuiet(dir: OpfsDirectoryHandle, name: string, strict: boolean): Promise<void> {
    try {
      await dir.removeEntry(name);
    } catch (err) {
      if (isNotFound(err)) return;
      if (strict) throw err;
    }
  }

  private async writeBlob(dir: OpfsDirectoryHandle, name: string, data: Blob): Promise<void> {
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    try {
      await writable.write(data);
      await writable.close();
    } catch (err) {
      try {
        await writable.abort?.();
      } catch {
        /* ya falló: se conserva el error original */
      }
      throw err;
    }
  }

  private async writeAtomic(dir: OpfsDirectoryHandle, sha256: string, file: File): Promise<void> {
    const tmp = tmpName(sha256);
    const dest = finalName(sha256);
    try {
      await this.writeBlob(dir, tmp, file);

      const tmpHandle = await dir.getFileHandle(tmp);
      if (typeof tmpHandle.move === 'function') {
        try {
          await tmpHandle.move(dest);
          return;
        } catch (err) {
          // Solo un `move()` no soportado cae a copia + borrado; cualquier otro
          // error (cuota, destino bloqueado…) se relanza sin tocar el destino.
          if (!isMoveUnsupported(err)) throw err;
        }
      }

      // Respaldo sin `move()`: no es atómico, así que un fallo borra el destino
      // parcial en lugar de dejarlo (la copia previa ya no es recuperable).
      try {
        await this.writeBlob(dir, dest, await tmpHandle.getFile());
      } catch (err) {
        await this.removeQuiet(dir, dest, false);
        throw err;
      }
      await this.removeQuiet(dir, tmp, false);
    } catch (err) {
      await this.removeQuiet(dir, tmp, false);
      throw err;
    }
  }
}

/**
 * Crea el almacén OPFS. `scope` permite inyectar `navigator`/`isSecureContext`
 * en pruebas; por defecto usa `globalThis`.
 */
export function createOpfsStore(scope?: OpfsScope): TopoStore {
  return new OpfsTopoStore(scope ?? (globalThis as unknown as OpfsScope));
}
