import { useBlastSessionSummary } from '../../api/hooks';
import { getSessionId } from '../../api/client';
import { DEMO_MESH_IDS, useSession } from '../../stores/session';
import { ExportPanel } from './ExportPanel';

/**
 * Calcula si la sesión tiene pozos persistidos y entrega el dato a ExportPanel.
 * Usa la misma condición de demo que BlastWorkspace: en demo no consulta el resumen.
 * `undefined` (cargando, error, sin sesión o demo) lo trata ExportPanel como sin pozos.
 */
export function ExportBlastGate() {
  const { designMeshId, topoMeshId } = useSession();
  const hasVirtualMesh = designMeshId === DEMO_MESH_IDS.design || topoMeshId === DEMO_MESH_IDS.topo;
  const sessionId = getSessionId();
  const summary = useBlastSessionSummary(hasVirtualMesh ? null : sessionId ?? null);
  const data = summary.data;
  const hasBlastHoles = data ? data.data_status !== 'no_data' : undefined;
  return <ExportPanel hasBlastHoles={hasBlastHoles} />;
}
