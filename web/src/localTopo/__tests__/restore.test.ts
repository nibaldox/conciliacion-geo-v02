/**
 * F2.5 — restauración de la topografía local al recargar la página.
 * `restoreSessionFromHash` (real) + controlador real (F2.4) con motor falso y
 * catálogo en memoria; la red es un doble de `api/client`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EngineError } from '../../engine/contract';
import { FakeEngine } from '../../engine/fake';
import { setEngine } from '../../engine';
import { useSession } from '../../stores/session';
import { useLocalTopo } from '../../stores/localTopo';
import { localMeshId, type ExpectedTopo, type TopoCatalog, type TopoStoreEntry } from '../contract';
import { createLocalTopoController, type LocalTopoController } from '../controller';

const { get, put, setSessionId, getSessionId, holder } = vi.hoisted(() => ({
  get: vi.fn(),
  put: vi.fn(),
  setSessionId: vi.fn(),
  getSessionId: vi.fn(),
  holder: { controller: null as LocalTopoController | null, requested: 0 },
}));

vi.mock('../../api/client', () => ({ default: { get, put }, setSessionId, getSessionId }));
vi.mock('../controller', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../controller')>()),
  getLocalTopoController: () => {
    holder.requested += 1;
    return holder.controller!;
  },
}));

import { restoreSessionFromHash } from '../../sessionRecovery';

const SESSION_ID = '80b2aef4-5f6f-4b43-8621-d5badeec61de';

class MemoryCatalog implements TopoCatalog {
  readonly backend = 'memory' as const;
  readonly files = new Map<string, File>();
  readonly calls: string[] = [];
  async list(): Promise<TopoStoreEntry[]> {
    return [];
  }
  async get(): Promise<TopoStoreEntry | null> {
    return null;
  }
  async save(): Promise<TopoStoreEntry> {
    throw new Error('no se usa en restore');
  }
  async restore(sha256: string): Promise<File | null> {
    this.calls.push(`restore:${sha256}`);
    return this.files.get(sha256) ?? null;
  }
  async markUsed(sha256: string): Promise<void> {
    this.calls.push(`markUsed:${sha256}`);
  }
  async evict(): Promise<string[]> {
    return [];
  }
  async remove(sha256: string): Promise<void> {
    this.files.delete(sha256);
  }
  async requestPersistence(): Promise<boolean> {
    return false;
  }
}

function stlFile(name: string, seed: number, faces = 4): File {
  const bytes = new Uint8Array(84 + 50 * faces);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + seed) & 0xff;
  return new File([bytes], name, { type: 'model/stl' });
}

/** Cuerpo de `GET /session/recovery` con `topo_local` de la huella real del archivo. */
async function localRecovery(file: File, filename = 'topo.stl') {
  const topo = await new FakeEngine().loadStl(file);
  const topoLocal = {
    sha256: topo.sha256,
    filename,
    n_vertices: topo.nVertices,
    n_faces: topo.nFaces,
    size_bytes: topo.sizeBytes,
    bounds: topo.bounds,
    sections_ready: 92,
    sections_total: 92,
  };
  const expected: ExpectedTopo = {
    sha256: topo.sha256,
    filename,
    nVertices: topo.nVertices,
    nFaces: topo.nFaces,
    sizeBytes: topo.sizeBytes,
    bounds: topo.bounds,
  };
  const data = {
    session_id: SESSION_ID,
    design_mesh_id: 'design-1',
    topo_mesh_id: localMeshId(topo.sha256),
    topo_local: topoLocal,
  };
  return { data, expected, sha256: topo.sha256 };
}

let catalog: MemoryCatalog;

beforeEach(() => {
  vi.clearAllMocks();
  holder.requested = 0;
  getSessionId.mockReturnValue(SESSION_ID);
  localStorage.setItem('conciliacion.sessionId', SESSION_ID);
  setEngine(new FakeEngine());
  catalog = new MemoryCatalog();
  holder.controller = createLocalTopoController({ catalog });
  useLocalTopo.getState().reset();
  useSession.getState().reset();
});

afterEach(async () => {
  await holder.controller?.clear();
  setEngine(null);
  localStorage.removeItem('conciliacion.sessionId');
});

describe('restauración al recargar (F2.5)', () => {
  it('con la huella en el catálogo queda ready con expected completo y sin más red que /session/recovery', async () => {
    const file = stlFile('topo.stl', 3);
    const { data, expected, sha256 } = await localRecovery(file);
    catalog.files.set(sha256, file);
    get.mockResolvedValue({ data });

    await expect(restoreSessionFromHash()).resolves.toBe(false);
    await vi.waitFor(() => expect(useLocalTopo.getState().status).toBe('ready'));

    const s = useLocalTopo.getState();
    expect(s.expected).toEqual(expected);
    expect(Object.keys(s.expected!).sort()).toEqual(
      ['bounds', 'filename', 'nFaces', 'nVertices', 'sha256', 'sizeBytes'],
    );
    expect(s.sha256).toBe(sha256);
    expect(useSession.getState().topoMeshId).toBe(localMeshId(sha256));
    expect(useSession.getState().designMeshId).toBe('design-1');
    expect(catalog.calls).toContain(`restore:${sha256}`);
    expect(get.mock.calls.map((c) => c[0])).toEqual(['/session/recovery']);
    expect(put).not.toHaveBeenCalled();
  });

  it('sin la huella en el catálogo queda needs_reload con expected completo', async () => {
    const { data, expected } = await localRecovery(stlFile('topo.stl', 5), 'otro-pc.stl');
    get.mockResolvedValue({ data });

    await restoreSessionFromHash();
    await vi.waitFor(() => expect(useLocalTopo.getState().status).toBe('needs_reload'));

    const s = useLocalTopo.getState();
    expect(s.expected).toEqual(expected);
    expect(s.filename).toBe('otro-pc.stl');
    expect(s.info).toBeNull();
    expect(get.mock.calls.map((c) => c[0])).toEqual(['/session/recovery']);
    expect(put).not.toHaveBeenCalled();
     // topoMeshId refleja el registro del servidor, no el motor: sin archivo sigue local:<sha>.
    expect(useSession.getState().topoMeshId).toBe(localMeshId(expected.sha256));
  });

  it('con bytes alterados en el catálogo queda mismatch y conserva el local:<sha> del registro', async () => {
    const { data, expected, sha256 } = await localRecovery(stlFile('topo.stl', 5));
    catalog.files.set(sha256, stlFile('topo.stl', 99)); // otra huella bajo la esperada
    get.mockResolvedValue({ data });

    await restoreSessionFromHash();
    await vi.waitFor(() => expect(useLocalTopo.getState().status).toBe('mismatch'));

    expect(useLocalTopo.getState().expected).toEqual(expected);
    expect(useSession.getState().topoMeshId).toBe(localMeshId(sha256));
    expect(useSession.getState().designMeshId).toBe('design-1');
  });

  it('con un fallo del motor queda error y conserva el local:<sha> del registro', async () => {
    const file = stlFile('topo.stl', 6);
    const { data, sha256 } = await localRecovery(file);
    catalog.files.set(sha256, file);
    const failing = new FakeEngine();
    failing.loadStl = async () => {
      throw new EngineError('out_of_memory');
    };
    setEngine(failing);
    get.mockResolvedValue({ data });

    await restoreSessionFromHash();
    await vi.waitFor(() => expect(useLocalTopo.getState().status).toBe('error'));

    expect(useLocalTopo.getState().error?.code).toBe('out_of_memory');
    expect(useSession.getState().topoMeshId).toBe(localMeshId(sha256));
  });

  it('cancelar el restore conserva el local:<sha> del registro en needs_reload', async () => {
    const file = stlFile('topo.stl', 7);
    const { expected, sha256 } = await localRecovery(file);
    catalog.files.set(sha256, file);
    useSession.getState().setTopoMeshId(localMeshId(sha256)); // lo deja la recuperación de sesión
    const ac = new AbortController();
    const pending = holder.controller!.restore(expected, { signal: ac.signal });
    ac.abort();
    await pending;

    expect(useLocalTopo.getState().status).toBe('needs_reload');
    expect(useLocalTopo.getState().expected).toEqual(expected);
    expect(useSession.getState().topoMeshId).toBe(localMeshId(sha256));
  });

  it('una sesión heredada no toca el controlador ni el estado local', async () => {
    get.mockResolvedValue({
      data: { session_id: SESSION_ID, design_mesh_id: 'design-1', topo_mesh_id: 'topo-1', topo_local: null },
    });

    await restoreSessionFromHash();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(useSession.getState().topoMeshId).toBe('topo-1');
    expect(holder.requested).toBe(0);
    expect(useLocalTopo.getState().status).toBe('idle');
    expect(useLocalTopo.getState().expected).toBeNull();
  });

  it('un servidor anterior sin el campo topo_local se comporta como sesión heredada', async () => {
    get.mockResolvedValue({
      data: { session_id: SESSION_ID, design_mesh_id: null, topo_mesh_id: 'topo-1' },
    });

    await restoreSessionFromHash();

    expect(useSession.getState().topoMeshId).toBe('topo-1');
    expect(holder.requested).toBe(0);
  });
});
