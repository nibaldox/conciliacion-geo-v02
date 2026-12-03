import { describe, expect, it } from 'vitest';
import { TopoStoreError } from '../../contract';
import { createOpfsStore, OPFS_DIR_NAME, type OpfsScope } from '../opfs';

// ---------------------------------------------------------------------------
// Doble en memoria de `FileSystemDirectoryHandle` (solo lo que usa el almacén)
// ---------------------------------------------------------------------------

const domError = (name: string, message = name): Error => {
  const err = new Error(message);
  err.name = name;
  return err;
};

interface FsOptions {
  /** `false` simula Firefox/Safari: el manejador de archivo no tiene `move()`. */
  hasMove: boolean;
  /** `move()` existe pero lanza (p. ej. implementación parcial). */
  moveFails?: boolean;
  /** Nombre del error que lanza `move()` cuando `moveFails` (por defecto `NotSupportedError`). */
  moveError?: string;
  /** Si devuelve algo, la escritura sobre ese nombre falla (tras un trozo parcial). */
  failWrite?: (name: string) => Error | null;
  /** Si devuelve algo, `close()` sobre ese nombre falla. */
  failClose?: (name: string) => Error | null;
}

class MemDir {
  readonly kind = 'directory' as const;
  readonly files = new Map<string, Uint8Array>();
  readonly dirs = new Map<string, MemDir>();
  readonly moveCalls: Array<[string, string]> = [];
  constructor(
    readonly name: string,
    readonly opts: FsOptions,
  ) {}

  async getDirectoryHandle(name: string, o?: { create?: boolean }): Promise<MemDir> {
    let d = this.dirs.get(name);
    if (!d) {
      if (!o?.create) throw domError('NotFoundError');
      d = new MemDir(name, this.opts);
      this.dirs.set(name, d);
    }
    return d;
  }

  async getFileHandle(name: string, o?: { create?: boolean }): Promise<MemFile> {
    if (!this.files.has(name)) {
      if (!o?.create) throw domError('NotFoundError');
      this.files.set(name, new Uint8Array(0));
    }
    return new MemFile(this, name);
  }

  async removeEntry(name: string): Promise<void> {
    if (!this.files.delete(name) && !this.dirs.delete(name)) throw domError('NotFoundError');
  }

  async *keys(): AsyncGenerator<string> {
    for (const k of [...this.files.keys(), ...this.dirs.keys()]) yield k;
  }
}

const readBytes = (blob: Blob): Promise<Uint8Array> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });

class MemFile {
  readonly kind = 'file' as const;
  move?: (newName: string) => Promise<void>;
  constructor(
    private readonly dir: MemDir,
    public name: string,
  ) {
    if (dir.opts.hasMove) {
      this.move = async (newName: string) => {
        if (this.dir.opts.moveFails) throw domError(this.dir.opts.moveError ?? 'NotSupportedError');
        const bytes = this.dir.files.get(this.name);
        if (!bytes) throw domError('NotFoundError');
        this.dir.moveCalls.push([this.name, newName]);
        this.dir.files.set(newName, bytes);
        this.dir.files.delete(this.name);
        this.name = newName;
      };
    }
  }

  async getFile(): Promise<File> {
    const bytes = this.dir.files.get(this.name);
    if (!bytes) throw domError('NotFoundError');
    return new File([bytes as BlobPart], this.name);
  }

  async createWritable(): Promise<{
    write(data: Blob | Uint8Array): Promise<void>;
    close(): Promise<void>;
    abort(): Promise<void>;
  }> {
    const { dir, name } = this;
    // Escritura directa (sin archivo de intercambio): lo escrito queda aunque falle.
    dir.files.set(name, new Uint8Array(0));
    return {
      write: async (data) => {
        const bytes = data instanceof Blob ? await readBytes(data) : data;
        const failure = dir.opts.failWrite?.(name);
        if (failure) {
          dir.files.set(name, bytes.slice(0, Math.floor(bytes.length / 2)));
          throw failure;
        }
        dir.files.set(name, bytes.slice());
      },
      close: async () => {
        const failure = dir.opts.failClose?.(name);
        if (failure) throw failure;
      },
      abort: async () => {},
    };
  }
}

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = '0123456789abcdef'.repeat(4);

function setup(partial: Partial<FsOptions> = {}, scopeOverride: Partial<OpfsScope> = {}) {
  const root = new MemDir('', { hasMove: true, ...partial });
  const scope: OpfsScope = {
    isSecureContext: true,
    navigator: { storage: { getDirectory: async () => root } },
    ...scopeOverride,
  };
  const store = createOpfsStore(scope);
  const topoDir = () => root.dirs.get(OPFS_DIR_NAME);
  return { root, store, topoDir };
}

const makeFile = (size: number, name = 'topo.stl', seed = 7): File => {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + seed) & 0xff;
  return new File([bytes], name);
};

const sameBytes = async (a: Blob, b: Blob): Promise<boolean> => {
  const [x, y] = await Promise.all([readBytes(a), readBytes(b)]);
  if (x.length !== y.length) return false;
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
};

// ---------------------------------------------------------------------------

describe('OpfsTopoStore.isSupported', () => {
  it('es verdadero con contexto seguro y getDirectory', () => {
    expect(setup().store.isSupported()).toBe(true);
    expect(setup().store.backend).toBe('opfs');
  });

  it('es falso sin contexto seguro aunque exista getDirectory', () => {
    expect(setup({}, { isSecureContext: false }).store.isSupported()).toBe(false);
    expect(setup({}, { isSecureContext: undefined }).store.isSupported()).toBe(false);
  });

  it('es falso sin navigator.storage.getDirectory', () => {
    expect(setup({}, { navigator: {} }).store.isSupported()).toBe(false);
    expect(setup({}, { navigator: { storage: {} } }).store.isSupported()).toBe(false);
    expect(setup({}, { navigator: undefined }).store.isSupported()).toBe(false);
  });

  it('con el ámbito global de jsdom (sin OPFS) es falso y es síncrono', () => {
    const result = createOpfsStore().isSupported();
    expect(result).toBe(false);
  });

  it('un getter de navigator o isSecureContext que lanza degrada a falso sin lanzar (W1-04)', async () => {
    const throwing = (): never => {
      throw new DOMException('bloqueado', 'SecurityError');
    };
    const navScope = {
      isSecureContext: true,
      get navigator(): never {
        return throwing();
      },
    } as unknown as OpfsScope;
    const storageScope = {
      isSecureContext: true,
      navigator: {
        get storage(): never {
          return throwing();
        },
      },
    } as unknown as OpfsScope;
    const secureScope = {
      get isSecureContext(): never {
        return throwing();
      },
      navigator: { storage: { getDirectory: async () => ({}) } },
    } as unknown as OpfsScope;
    for (const scope of [navScope, storageScope, secureScope]) {
      const store = createOpfsStore(scope);
      expect(() => store.isSupported()).not.toThrow();
      expect(store.isSupported()).toBe(false);
      await expect(store.put(SHA_A, makeFile(10))).rejects.toMatchObject({
        code: 'storage_unavailable',
      });
    }
  });

  it('put/readFile/has/keys/remove lanzan storage_unavailable si no hay soporte', async () => {
    const { store } = setup({}, { isSecureContext: false });
    await expect(store.put(SHA_A, makeFile(10))).rejects.toMatchObject({
      name: 'TopoStoreError',
      code: 'storage_unavailable',
    });
    await expect(store.readFile(SHA_A)).rejects.toMatchObject({ code: 'storage_unavailable' });
    await expect(store.has(SHA_A)).rejects.toMatchObject({ code: 'storage_unavailable' });
    await expect(store.keys()).rejects.toMatchObject({ code: 'storage_unavailable' });
    await expect(store.remove(SHA_A)).rejects.toMatchObject({ code: 'storage_unavailable' });
  });
});

describe('OpfsTopoStore put/readFile', () => {
  it('guarda 3 MB en conciliacion-topo/<sha>.stl y los lee idénticos', async () => {
    const { store, topoDir } = setup();
    const file = makeFile(3 * 1024 * 1024, 'pit.stl');
    await store.put(SHA_A, file);

    expect(topoDir()?.files.has(`${SHA_A}.stl`)).toBe(true);
    expect(OPFS_DIR_NAME).toBe('conciliacion-topo');

    const back = await store.readFile(SHA_A, 'pit.stl');
    expect(back).not.toBeNull();
    expect(back!.name).toBe('pit.stl');
    expect(back!.size).toBe(3 * 1024 * 1024);
    expect(await sameBytes(back!, file)).toBe(true);
  });

  it('usa <sha>.stl como nombre por defecto', async () => {
    const { store } = setup();
    await store.put(SHA_A, makeFile(64));
    expect((await store.readFile(SHA_A))!.name).toBe(`${SHA_A}.stl`);
  });

  it('readFile devuelve null si no existe (con y sin directorio creado)', async () => {
    const { store } = setup();
    expect(await store.readFile(SHA_A)).toBeNull();
    await store.put(SHA_B, makeFile(8));
    expect(await store.readFile(SHA_A)).toBeNull();
  });

  it('put reemplaza la copia existente', async () => {
    const { store } = setup();
    await store.put(SHA_A, makeFile(100, 'a.stl', 1));
    const second = makeFile(200, 'a.stl', 2);
    await store.put(SHA_A, second);
    const back = await store.readFile(SHA_A);
    expect(back!.size).toBe(200);
    expect(await sameBytes(back!, second)).toBe(true);
  });

  it('acepta un archivo vacío', async () => {
    const { store } = setup();
    await store.put(SHA_A, new File([], 'vacio.stl'));
    expect((await store.readFile(SHA_A))!.size).toBe(0);
    expect(await store.has(SHA_A)).toBe(true);
  });

  it.each(['', 'abc', 'A'.repeat(64), '../'.padEnd(64, 'a'), `${SHA_A}.stl`])(
    'rechaza huellas inválidas (%j) sin tocar el sistema de archivos',
    async (bad) => {
      const { store, root } = setup();
      await expect(store.put(bad, makeFile(8))).rejects.toMatchObject({ code: 'internal' });
      await expect(store.readFile(bad)).rejects.toMatchObject({ code: 'internal' });
      await expect(store.has(bad)).rejects.toMatchObject({ code: 'internal' });
      await expect(store.remove(bad)).rejects.toMatchObject({ code: 'internal' });
      expect(root.dirs.size).toBe(0);
    },
  );
});

describe('OpfsTopoStore escritura atómica', () => {
  it('con move(): escribe en <sha>.tmp y renombra a <sha>.stl', async () => {
    const { store, topoDir } = setup({ hasMove: true });
    await store.put(SHA_A, makeFile(1000));
    expect(topoDir()!.moveCalls).toEqual([[`${SHA_A}.tmp`, `${SHA_A}.stl`]]);
    expect([...topoDir()!.files.keys()]).toEqual([`${SHA_A}.stl`]);
  });

  it('sin move(): copia a <sha>.stl y borra <sha>.tmp', async () => {
    const { store, topoDir } = setup({ hasMove: false });
    const file = makeFile(5000);
    await store.put(SHA_A, file);
    expect([...topoDir()!.files.keys()]).toEqual([`${SHA_A}.stl`]);
    expect(await sameBytes((await store.readFile(SHA_A))!, file)).toBe(true);
  });

  it('si move() existe pero falla, cae a copia + borrado', async () => {
    const { store, topoDir } = setup({ hasMove: true, moveFails: true });
    const file = makeFile(2000);
    await store.put(SHA_A, file);
    expect([...topoDir()!.files.keys()]).toEqual([`${SHA_A}.stl`]);
    expect(await sameBytes((await store.readFile(SHA_A))!, file)).toBe(true);
  });

  it('si move() lanza TypeError, cae a copia + borrado (W1-05)', async () => {
    const { store, topoDir } = setup({ hasMove: true, moveFails: true, moveError: 'TypeError' });
    const file = makeFile(2000);
    await store.put(SHA_A, file);
    expect([...topoDir()!.files.keys()]).toEqual([`${SHA_A}.stl`]);
    expect(await sameBytes((await store.readFile(SHA_A))!, file)).toBe(true);
  });

  it.each([
    ['QuotaExceededError', 'storage_quota'],
    ['NoModificationAllowedError', 'internal'],
    ['InvalidStateError', 'internal'],
  ])(
    'si move() lanza %s se relanza sin copiar ni tocar el destino previo (W1-05)',
    async (moveError, code) => {
      let failing = false;
      const { store, topoDir } = setup({ hasMove: true });
      const original = makeFile(400, 'a.stl', 1);
      await store.put(SHA_A, original);

      const dir = topoDir()!;
      const writes: string[] = [];
      (dir.opts as FsOptions).moveFails = true;
      (dir.opts as FsOptions).moveError = moveError;
      (dir.opts as FsOptions).failWrite = (name) => {
        writes.push(name);
        return failing && name.endsWith('.stl') ? domError('Error', 'copia') : null;
      };
      failing = true;

      await expect(store.put(SHA_A, makeFile(900, 'a.stl', 2))).rejects.toMatchObject({
        name: 'TopoStoreError',
        code,
      });
      // Solo se escribió el .tmp: no hubo intento de copia sobre el destino.
      expect(writes).toEqual([`${SHA_A}.tmp`]);
      failing = false;
      expect([...dir.files.keys()]).toEqual([`${SHA_A}.stl`]);
      expect(await sameBytes((await store.readFile(SHA_A))!, original)).toBe(true);
    },
  );

  it.each([true, false])(
    'escritura fallida (hasMove=%s): no queda parcial ni .tmp y se conserva la copia previa',
    async (hasMove) => {
      let failing = false;
      const { store, topoDir } = setup({
        hasMove,
        failWrite: () => (failing ? domError('Error', 'disco') : null),
      });
      const original = makeFile(400, 'a.stl', 1);
      await store.put(SHA_A, original);

      failing = true;
      await expect(store.put(SHA_A, makeFile(900, 'a.stl', 2))).rejects.toBeInstanceOf(
        TopoStoreError,
      );
      failing = false;

      expect([...topoDir()!.files.keys()]).toEqual([`${SHA_A}.stl`]);
      expect(await sameBytes((await store.readFile(SHA_A))!, original)).toBe(true);
    },
  );

  it('escritura fallida de una huella nueva no deja ningún archivo', async () => {
    const { store, topoDir } = setup({ failWrite: () => domError('Error', 'disco') });
    await expect(store.put(SHA_A, makeFile(400))).rejects.toMatchObject({ code: 'internal' });
    expect([...topoDir()!.files.keys()]).toEqual([]);
    expect(await store.has(SHA_A)).toBe(false);
    expect(await store.keys()).toEqual([]);
  });

  it('close() fallido tampoco deja .tmp', async () => {
    const { store, topoDir } = setup({ failClose: () => domError('Error', 'cierre') });
    await expect(store.put(SHA_A, makeFile(400))).rejects.toBeInstanceOf(TopoStoreError);
    expect([...topoDir()!.files.keys()]).toEqual([]);
  });

  it('falla de la copia final (sin move) borra el .stl parcial y el .tmp', async () => {
    const { store, topoDir } = setup({
      hasMove: false,
      failWrite: (name) => (name.endsWith('.stl') ? domError('Error', 'copia') : null),
    });
    await expect(store.put(SHA_A, makeFile(400))).rejects.toBeInstanceOf(TopoStoreError);
    expect([...topoDir()!.files.keys()]).toEqual([]);
  });

  it('QuotaExceededError se traduce a storage_quota', async () => {
    const { store, topoDir } = setup({ failWrite: () => domError('QuotaExceededError') });
    await expect(store.put(SHA_A, makeFile(400))).rejects.toMatchObject({
      name: 'TopoStoreError',
      code: 'storage_quota',
    });
    expect([...topoDir()!.files.keys()]).toEqual([]);
  });

  it('puts concurrentes de la misma huella se serializan y gana el último', async () => {
    const { store, topoDir } = setup();
    const first = makeFile(300, 'a.stl', 1);
    const last = makeFile(500, 'a.stl', 2);
    await Promise.all([store.put(SHA_A, first), store.put(SHA_A, last)]);
    expect([...topoDir()!.files.keys()]).toEqual([`${SHA_A}.stl`]);
    expect(await sameBytes((await store.readFile(SHA_A))!, last)).toBe(true);
  });
});

describe('OpfsTopoStore remove/has/keys', () => {
  it('remove borra el archivo y es idempotente', async () => {
    const { store } = setup();
    await store.put(SHA_A, makeFile(50));
    expect(await store.has(SHA_A)).toBe(true);
    await store.remove(SHA_A);
    expect(await store.has(SHA_A)).toBe(false);
    expect(await store.readFile(SHA_A)).toBeNull();
    await expect(store.remove(SHA_A)).resolves.toBeUndefined();
  });

  it('remove sin directorio creado no falla', async () => {
    const { store } = setup();
    await expect(store.remove(SHA_C)).resolves.toBeUndefined();
  });

  it('has es falso sin directorio y verdadero tras guardar', async () => {
    const { store } = setup();
    expect(await store.has(SHA_B)).toBe(false);
    await store.put(SHA_B, makeFile(5));
    expect(await store.has(SHA_B)).toBe(true);
    expect(await store.has(SHA_A)).toBe(false);
  });

  it('keys lista solo huellas .stl válidas e ignora .tmp y otros nombres', async () => {
    const { store, topoDir } = setup();
    expect(await store.keys()).toEqual([]);
    await store.put(SHA_A, makeFile(5));
    await store.put(SHA_C, makeFile(5));
    topoDir()!.files.set(`${SHA_B}.tmp`, new Uint8Array(3));
    topoDir()!.files.set('notas.txt', new Uint8Array(3));
    topoDir()!.files.set(`${'z'.repeat(64)}.stl`, new Uint8Array(3));
    expect((await store.keys()).sort()).toEqual([SHA_A, SHA_C].sort());
  });

  it('un .tmp huérfano no cuenta como existente y put lo sobrescribe', async () => {
    const { store, topoDir } = setup();
    await store.put(SHA_A, makeFile(5));
    topoDir()!.files.set(`${SHA_B}.tmp`, new Uint8Array(3));
    expect(await store.has(SHA_B)).toBe(false);
    await store.put(SHA_B, makeFile(9));
    expect([...topoDir()!.files.keys()].sort()).toEqual([`${SHA_A}.stl`, `${SHA_B}.stl`]);
  });

  it('remove también limpia un .tmp huérfano de esa huella', async () => {
    const { store, topoDir } = setup();
    await store.put(SHA_A, makeFile(5));
    topoDir()!.files.set(`${SHA_A}.tmp`, new Uint8Array(3));
    await store.remove(SHA_A);
    expect([...topoDir()!.files.keys()]).toEqual([]);
  });
});
