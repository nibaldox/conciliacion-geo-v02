import client, { getSessionId, setSessionId } from './api/client';
import { useSession } from './stores/session';
import {
  isLocalMeshId,
  localMeshId,
  type ExpectedTopo,
  type SessionTopoLocal,
} from './localTopo/contract';

interface SessionRecoveryResponse {
  session_id: string;
  design_mesh_id: string | null;
  topo_mesh_id: string | null;
  /** Solo con topografía local (F3.5); ausente o `null` en sesiones heredadas. */
  topo_local?: SessionTopoLocal | null;
}

function expectedFromRecovery(topo: SessionTopoLocal): ExpectedTopo {
  return {
    sha256: topo.sha256,
    filename: topo.filename,
    nVertices: topo.n_vertices,
    nFaces: topo.n_faces,
    sizeBytes: topo.size_bytes,
    bounds: topo.bounds,
  };
}

/**
 * Reanuda la topografía local de la sesión recuperada (`ready` si el catálogo
 * tiene la huella, `needs_reload` si no). No bloquea el arranque: el
 * controlador publica su progreso en `useLocalTopo` y un fallo aquí nunca
 * invalida la sesión recuperada. El controlador se carga bajo demanda para que
 * las sesiones heredadas no paguen el motor local.
 */
async function resumeLocalTopo(expected: ExpectedTopo, sessionId: string): Promise<void> {
  try {
    const { getLocalTopoController } = await import('./localTopo/controller');
    // El import es diferido: el usuario pudo entrar a demostración, cambiar de
    // sesión o soltar el registro mientras tanto.
    const state = useSession.getState();
    if (
      state.demoMode ||
      getSessionId() !== sessionId ||
      state.topoMeshId !== localMeshId(expected.sha256)
    ) {
      return;
    }
    await getLocalTopoController().restore(expected);
  } catch {
    // La sesión sigue usable; el estado local queda como lo dejó el controlador.
  }
}

const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function consumeSessionRestoreHash(location: Location, history: History): string | null {
  const prefix = '#restore-session=';
  if (!location.hash.startsWith(prefix)) return null;

  const encodedId = location.hash.slice(prefix.length);
  history.replaceState(history.state, '', `${location.pathname}${location.search}`);
  let sessionId: string;
  try {
    sessionId = decodeURIComponent(encodedId);
  } catch {
    return '';
  }
  return SESSION_ID_PATTERN.test(sessionId) ? sessionId : '';
}

export function newSessionId(): string {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function restoreSessionFromHash(): Promise<boolean> {
  const requestedSessionId = consumeSessionRestoreHash(window.location, window.history);
  let stored: string | null = null;
  try { stored = localStorage.getItem('conciliacion.sessionId'); } catch { stored = null; }
  const isHash = requestedSessionId !== null;
  const sessionId = isHash ? requestedSessionId : stored && SESSION_ID_PATTERN.test(stored) ? stored : null;
  if (!sessionId) {
    setSessionId(newSessionId());
    return isHash;
  }

  setSessionId(sessionId);
  try {
    const { data } = await client.get<SessionRecoveryResponse>('/session/recovery');
    if (data.session_id !== sessionId) throw new Error('Session mismatch');
    const state = useSession.getState();
    state.setDesignMeshId(data.design_mesh_id);
    // Solo es local con respaldo coherente: `topo_local` y `local:<su sha256>`.
    const local =
      data.topo_local && data.topo_mesh_id === localMeshId(data.topo_local.sha256)
        ? data.topo_local
        : null;
    // Un `local:*` sin respaldo no se conserva (no hay registro que lo sostenga).
    state.setTopoMeshId(isLocalMeshId(data.topo_mesh_id) && !local ? null : data.topo_mesh_id);
    if (local) void resumeLocalTopo(expectedFromRecovery(local), sessionId);
    return false;
  } catch {
    if (!isHash) return false;
    setSessionId(newSessionId());
    const state = useSession.getState();
    state.setDesignMeshId(null);
    state.setTopoMeshId(null);
    return isHash;
  }
}
