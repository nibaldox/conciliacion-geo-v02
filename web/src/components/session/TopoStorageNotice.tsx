import { useTranslation } from 'react-i18next';
import { useLocalTopo } from '../../stores/localTopo';
import type { LocalTopoState } from '../../localTopo/contract';

/** `true` cuando el aviso pinta algo: topografía `ready` que solo vive en memoria. */
export function isTopoStorageNoticeOpen(
  state: Pick<LocalTopoState, 'status' | 'persisted'>,
): boolean {
  return state.status === 'ready' && state.persisted === 'memory_only';
}

/**
 * Aviso no bloqueante de que la topografía `ready` solo vive en memoria: tras recargar
 * habrá que cargar el archivo de nuevo (`needs_reload` → `LocalTopoGate`).
 *
 * Solo pinta con `status === 'ready'` y `persisted === 'memory_only'` (sin OPFS ni
 * IndexedDB, cuota agotada o fallo de escritura del catálogo). Con `pending` (la escritura
 * en segundo plano aún no terminó) o `stored` no hay nada que decir, así que el caso sano
 * no suma ruido. Se monta en `App`, junto a `LocalTopoGate` (su par: aquel pide recargar
 * el archivo, este avisa de que habrá que hacerlo): una sola instancia por modo, visible
 * desde el instante de la carga en cualquier vista y sin duplicarse entre la barra lateral
 * y el chat, que son dos zonas de carga distintas.
 */
export function TopoStorageNotice({ className = '' }: { className?: string }) {
  const { t } = useTranslation();
  const show = useLocalTopo(isTopoStorageNoticeOpen);
  const reason = useLocalTopo((s) => s.persistReason);
  if (!show) return null;
  const key = reason === 'storage_quota' ? 'localTopo.storage.quota' : 'localTopo.storage.unavailable';
  return (
    <p
      role="status"
      data-slot="topo-storage-notice"
      data-reason={reason ?? 'storage_unavailable'}
      className={`rounded-lg border border-[var(--status-warn-border)] bg-surface px-3 py-2 text-xs text-text-secondary ${className}`.trim()}
    >
      {t(key)}
    </p>
  );
}
