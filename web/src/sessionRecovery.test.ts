import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSession } from './stores/session';
import { consumeSessionRestoreHash, restoreSessionFromHash } from './sessionRecovery';

const { get, setSessionId, getSessionId, restore, getLocalTopoController, importGate } = vi.hoisted(() => {
  const restore = vi.fn();
  return {
    get: vi.fn(),
    setSessionId: vi.fn(),
    getSessionId: vi.fn(),
    restore,
    getLocalTopoController: vi.fn(() => ({ restore })),
    /** Frena el `import()` diferido del controlador (la fábrica se vuelve a ejecutar tras `resetModules`). */
    importGate: { current: Promise.resolve() as Promise<void> },
  };
});

vi.mock('./localTopo/controller', async () => {
  await importGate.current;
  return { getLocalTopoController };
});

vi.mock('./api/client', () => ({
  default: { get },
  setSessionId,
  getSessionId,
}));

const SESSION_ID = '80b2aef4-5f6f-4b43-8621-d5badeec61de';

describe('session recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    importGate.current = Promise.resolve();
    getSessionId.mockReturnValue(SESSION_ID);
    restore.mockResolvedValue(undefined);
    useSession.getState().reset();
  });

  it('removes the one-time hash before returning its session ID', () => {
    const replaceState = vi.fn();
    const location = { hash: `#restore-session=${SESSION_ID}`, pathname: '/app/', search: '?view=3d' } as Location;
    const history = { state: null, replaceState } as unknown as History;
    expect(consumeSessionRestoreHash(location, history)).toBe(SESSION_ID);
    expect(replaceState).toHaveBeenCalledWith(null, '', '/app/?view=3d');
  });

  it('ignores other hashes and rejects malformed restoration IDs', () => {
    const replaceState = vi.fn();
    const history = { state: null, replaceState } as unknown as History;
    expect(consumeSessionRestoreHash({ hash: '#section', pathname: '/', search: '' } as Location, history)).toBeNull();
    expect(consumeSessionRestoreHash({ hash: '#restore-session=bad', pathname: '/', search: '' } as Location, history)).toBe('');
    expect(replaceState).toHaveBeenCalledTimes(1);
  });

  it('restores mesh IDs only after the API confirms the requested session', async () => {
    setSessionId.mockImplementation(() => undefined);
    get.mockResolvedValue({ data: { session_id: SESSION_ID, design_mesh_id: 'design-1', topo_mesh_id: 'topo-1' } });
    window.history.replaceState(null, '', `/#restore-session=${SESSION_ID}`);
    await restoreSessionFromHash();
    expect(setSessionId).toHaveBeenCalledWith(SESSION_ID);
    expect(get).toHaveBeenCalledWith('/session/recovery');
    expect(useSession.getState().designMeshId).toBe('design-1');
    expect(useSession.getState().topoMeshId).toBe('topo-1');
    expect(window.location.hash).toBe('');
    window.history.replaceState(null, '', '/');
  });

  it('does not touch the local topography controller for legacy sessions', async () => {
    setSessionId.mockImplementation(() => undefined);
    get.mockResolvedValue({
      data: { session_id: SESSION_ID, design_mesh_id: 'design-1', topo_mesh_id: 'topo-1', topo_local: null },
    });
    window.history.replaceState(null, '', `/#restore-session=${SESSION_ID}`);
    await restoreSessionFromHash();
    expect(useSession.getState().topoMeshId).toBe('topo-1');
    expect(getLocalTopoController).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
    window.history.replaceState(null, '', '/');
  });

  it('sets the local topoMeshId and restores with the six-field expected', async () => {
    const bounds = { xmin: 1, xmax: 2, ymin: 3, ymax: 4, zmin: 5, zmax: 6 };
    setSessionId.mockImplementation(() => undefined);
    get.mockResolvedValue({
      data: {
        session_id: SESSION_ID,
        design_mesh_id: null,
        topo_mesh_id: 'local:abc',
        topo_local: {
          sha256: 'abc',
          filename: 'topo.stl',
          n_vertices: 10,
          n_faces: 20,
          size_bytes: 1084,
          bounds,
          sections_ready: 3,
          sections_total: 5,
        },
      },
    });
    window.history.replaceState(null, '', `/#restore-session=${SESSION_ID}`);
    await restoreSessionFromHash();
    expect(useSession.getState().topoMeshId).toBe('local:abc');
    await vi.waitFor(() => expect(restore).toHaveBeenCalledTimes(1));
    expect(restore).toHaveBeenCalledWith({
      sha256: 'abc',
      filename: 'topo.stl',
      nVertices: 10,
      nFaces: 20,
      sizeBytes: 1084,
      bounds,
    });
    window.history.replaceState(null, '', '/');
  });

  it('keeps the local topoMeshId after the restore ends without the file (needs_reload)', async () => {
    const bounds = { xmin: 1, xmax: 2, ymin: 3, ymax: 4, zmin: 5, zmax: 6 };
    setSessionId.mockImplementation(() => undefined);
    get.mockResolvedValue({
      data: {
        session_id: SESSION_ID,
        design_mesh_id: null,
        topo_mesh_id: 'local:abc',
        topo_local: {
          sha256: 'abc', filename: 'topo.stl', n_vertices: 10, n_faces: 20, size_bytes: 1084,
          bounds, sections_ready: 3, sections_total: 5,
        },
      },
    });
    // El controlador real termina en needs_reload sin tocar la sesión; aquí se comprueba
    // que ni la recuperación ni el fin del restore sueltan el id del registro.
    let finished = false;
    restore.mockImplementation(async () => {
      finished = true;
    });
    window.history.replaceState(null, '', `/#restore-session=${SESSION_ID}`);
    await restoreSessionFromHash();
    await vi.waitFor(() => expect(finished).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(useSession.getState().topoMeshId).toBe('local:abc');
    window.history.replaceState(null, '', '/');
  });

  it('keeps the recovered session when the local restore fails', async () => {
    setSessionId.mockImplementation(() => undefined);
    restore.mockRejectedValue(new Error('boom'));
    get.mockResolvedValue({
      data: {
        session_id: SESSION_ID,
        design_mesh_id: 'design-1',
        topo_mesh_id: 'local:abc',
        topo_local: {
          sha256: 'abc', filename: 't.stl', n_vertices: 1, n_faces: 1, size_bytes: 1,
          bounds: { xmin: 0, xmax: 1, ymin: 0, ymax: 1, zmin: 0, zmax: 1 },
          sections_ready: 0, sections_total: 0,
        },
      },
    });
    window.history.replaceState(null, '', `/#restore-session=${SESSION_ID}`);
    await expect(restoreSessionFromHash()).resolves.toBe(false);
    await vi.waitFor(() => expect(restore).toHaveBeenCalledTimes(1));
    expect(useSession.getState().designMeshId).toBe('design-1');
    expect(useSession.getState().topoMeshId).toBe('local:abc');
    window.history.replaceState(null, '', '/');
  });
  describe('C6c / W4-02 — recuperación coherente y carrera del import diferido', () => {
    const bounds = { xmin: 1, xmax: 2, ymin: 3, ymax: 4, zmin: 5, zmax: 6 };
    const topoLocal = (sha256: string) => ({
      sha256, filename: 'topo.stl', n_vertices: 10, n_faces: 20, size_bytes: 1084,
      bounds, sections_ready: 3, sections_total: 5,
    });
    const recovery = (topoMeshId: string | null, local: ReturnType<typeof topoLocal> | null) => {
      setSessionId.mockImplementation(() => undefined);
      get.mockResolvedValue({
        data: { session_id: SESSION_ID, design_mesh_id: null, topo_mesh_id: topoMeshId, topo_local: local },
      });
      window.history.replaceState(null, '', `/#restore-session=${SESSION_ID}`);
    };
    const gateImport = () => {
      let open!: () => void;
      importGate.current = new Promise<void>((resolve) => (open = resolve));
      return open;
    };
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    afterEach(() => window.history.replaceState(null, '', '/'));

    it('un local:* sin topo_local queda en null y no llama restore', async () => {
      recovery('local:abc', null);
      await restoreSessionFromHash();
      await settle();
      expect(useSession.getState().topoMeshId).toBeNull();
      expect(getLocalTopoController).not.toHaveBeenCalled();
      expect(restore).not.toHaveBeenCalled();
    });

    it('un local:* con sha distinto al de topo_local queda en null y no llama restore', async () => {
      recovery('local:abc', topoLocal('otro'));
      await restoreSessionFromHash();
      await settle();
      expect(useSession.getState().topoMeshId).toBeNull();
      expect(restore).not.toHaveBeenCalled();
    });

    it('un id de servidor con topo_local no se trata como sesión local', async () => {
      recovery('topo-1', topoLocal('abc'));
      await restoreSessionFromHash();
      await settle();
      expect(useSession.getState().topoMeshId).toBe('topo-1');
      expect(restore).not.toHaveBeenCalled();
    });

    it('si se entra a demostración durante el import, no llama restore', async () => {
      recovery('local:abc', topoLocal('abc'));
      const open = gateImport();
      await restoreSessionFromHash();
      useSession.setState({ demoMode: true, topoMeshId: '__demo_topo__' });
      open();
      await settle();
      expect(restore).not.toHaveBeenCalled();
      expect(useSession.getState().topoMeshId).toBe('__demo_topo__');
    });

    it('si cambia la sesión durante el import, no llama restore', async () => {
      recovery('local:abc', topoLocal('abc'));
      const open = gateImport();
      await restoreSessionFromHash();
      getSessionId.mockReturnValue('11111111-2222-4333-8444-555555555555');
      open();
      await settle();
      expect(restore).not.toHaveBeenCalled();
    });

    it('si topoMeshId deja de ser el local esperado durante el import, no llama restore', async () => {
      recovery('local:abc', topoLocal('abc'));
      const open = gateImport();
      await restoreSessionFromHash();
      useSession.getState().setTopoMeshId(null);
      open();
      await settle();
      expect(restore).not.toHaveBeenCalled();
    });

    it('sin cambios durante el import sí llama restore', async () => {
      recovery('local:abc', topoLocal('abc'));
      const open = gateImport();
      await restoreSessionFromHash();
      open();
      await vi.waitFor(() => expect(restore).toHaveBeenCalledTimes(1));
    });
  });
});
