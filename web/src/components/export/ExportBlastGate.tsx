import { useBlastSessionSummary } from '../../api/hooks';
import { getSessionId } from '../../api/client';
import type { BlastDataStatus } from '../../api/types';
import { DEMO_MESH_IDS, useSession } from '../../stores/session';
import { ExportPanel } from './ExportPanel';

/** Solo los estados conocidos cuentan; ausente o desconocido es `undefined`. */
function blastHolesFromStatus(status: BlastDataStatus | undefined): boolean | undefined {
  switch (status) {
    case 'current':
    case 'legacy_reimport_required':
      return true;
    case 'no_data':
      return false;
    default:
      return undefined;
  }
}

/**
 * Calcula si la sesión tiene pozos persistidos y entrega el dato a ExportPanel.
 * Usa la misma condición de demo que BlastWorkspace: en demo no consulta el resumen.
 * `undefined` (cargando, error, sin data_status válido, sin sesión o demo) lo trata
 * ExportPanel como sin pozos. Con error no se usa el dato anterior de la caché.
 */
export function ExportBlastGate() {
  const { designMeshId, topoMeshId } = useSession();
  const hasVirtualMesh = designMeshId === DEMO_MESH_IDS.design || topoMeshId === DEMO_MESH_IDS.topo;
  const sessionId = getSessionId();
  const summary = useBlastSessionSummary(hasVirtualMesh ? null : sessionId ?? null);
  const hasBlastHoles = summary.isError ? undefined : blastHolesFromStatus(summary.data?.data_status);
  return <ExportPanel hasBlastHoles={hasBlastHoles} />;
}
