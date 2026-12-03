import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getLocalTopoController } from '../../localTopo/controller';
import { useLocalTopo } from '../../stores/localTopo';
import { Button } from '../ui/Button';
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
  const [freeing, setFreeing] = useState(false);
  const freeingRef = useRef(false);
  if (!show) return null;
  const quota = reason === 'storage_quota';

  // Con la cuota agotada: expulsa las otras topografías guardadas (conserva la vigente) y
  // reintenta guardar la vigente; si cabe, `persisted` pasa a `stored` y el aviso se cierra.
  const onFree = async () => {
    if (freeingRef.current) return;
    freeingRef.current = true;
    setFreeing(true);
    try {
      await getLocalTopoController().freeStorage();
    } finally {
      freeingRef.current = false;
      setFreeing(false);
    }
  };

  return (
    <div
      role="status"
      data-slot="topo-storage-notice"
      data-reason={reason ?? 'storage_unavailable'}
      className={`flex flex-wrap items-center gap-2 rounded-lg border border-[var(--status-warn-border)] bg-surface px-3 py-2 text-xs text-text-secondary ${className}`.trim()}
    >
      <p className="min-w-0 flex-1">
        {t(quota ? 'localTopo.storage.quota' : 'localTopo.storage.unavailable')}
      </p>
      {quota ? (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          loading={freeing}
          disabled={freeing}
          onClick={() => void onFree()}
        >
          {t('localTopo.storage.clear')}
        </Button>
      ) : null}
    </div>
  );
}
