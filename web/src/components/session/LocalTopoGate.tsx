/**
 * Puerta de recarga de la topografía local (F5.4).
 *
 * Una sesión abierta en otro equipo (o tras limpiar el almacenamiento) conoce
 * la topografía solo por su registro: nombre y huella. La puerta pide el
 * archivo de nuevo y el controlador lo adopta únicamente si la huella coincide.
 * Si no coincide (`mismatch`) ofrece usar ese archivo en su lugar, lo que
 * registra una topografía nueva y descarta los resultados de la sesión.
 *
 * Pinta algo en `needs_reload`, `mismatch` y `error` con registro vigente
 * (`expected`); en cualquier otro estado no deja ningún nodo en el DOM.
 */

import { useRef, useState, type ChangeEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { getLocalTopoController } from '../../localTopo/controller';
import { shortFingerprint, type LoadFileResult, type LocalTopoState } from '../../localTopo/contract';
import { invalidateSectionDependents } from '../../api/hooks';
import { useLocalTopo } from '../../stores/localTopo';
import { Button } from '../ui/Button';

/**
 * Consultas que dependen de la topografía registrada y no cubre
 * `invalidateSectionDependents`: se invalidan al reemplazarla.
 */
const REPLACE_EXTRA_INVALIDATED_KEYS = ['meshes', 'recent-sessions'] as const;

/**
 * `true` cuando la puerta pinta algo: `needs_reload`, `mismatch` o `error`, siempre con
 * registro vigente (`expected`). `error` sin registro no abre la puerta.
 */
export function isLocalTopoGateOpen(state: Pick<LocalTopoState, 'status' | 'expected'>): boolean {
  if (state.expected === null) return false;
  return state.status === 'needs_reload' || state.status === 'mismatch' || state.status === 'error';
}

const SYNC_ERROR_CODES: ReadonlySet<string> = new Set([
  'cutter_version_mismatch',
  'profile_body_too_large',
  'profile_batch_invalid',
  'topo_local_not_registered',
  'profile_rejected',
  'plan_grid_spec_mismatch',
  'plan_grid_invalid',
]);

const ENGINE_ERROR_KEYS: Readonly<Record<string, string>> = {
  unsupported_format: 'localTopo.error.unsupported_format',
  invalid_stl: 'localTopo.error.invalid_stl',
  out_of_memory: 'localTopo.error.out_of_memory',
  engine_unavailable: 'localTopo.error.engine_unavailable',
};

/**
 * Clave i18n del error que acompaña a la puerta. Los códigos de sincronización
 * tienen clave propia en `localTopo.sync.error.*`; `sync_failed` y los códigos
 * internos usan el texto genérico. `null`: no hay error que mostrar aparte
 * (la huella distinta ya la explica `localTopo.reload.mismatch`).
 */
export function gateErrorKey(code: string): string | null {
  if (code === 'topo_fingerprint_mismatch') return null;
  if (SYNC_ERROR_CODES.has(code)) return `localTopo.sync.error.${code}`;
  return ENGINE_ERROR_KEYS[code] ?? 'localTopo.error.generic';
}

export function LocalTopoGate({ className = '' }: { className?: string }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const status = useLocalTopo((s) => s.status);
  const expected = useLocalTopo((s) => s.expected);
  const candidate = useLocalTopo((s) => s.candidate ?? null);
  const error = useLocalTopo((s) => s.error);
  const inputRef = useRef<HTMLInputElement>(null);
  const [replacing, setReplacing] = useState(false);
  const replacingRef = useRef(false);

  // `error` con registro vigente (`expected`): la verificación falló (STL inválido, sin
  // memoria…) pero la sesión sigue necesitando el archivo; la puerta permite reintentar.
  const open = isLocalTopoGateOpen({ status, expected });

  if (!open || !expected) return null;

  const onPick = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    void getLocalTopoController().verifyAndAdopt(file);
  };

  const onReplace = async () => {
    // El archivo vive en el estado del controlador: sobrevive a que la puerta se desmonte
    // durante `loading` (p. ej. el banner de `aiFirst`).
    const file = status === 'mismatch' ? (candidate?.file ?? null) : null;
    if (!file || replacingRef.current) return;
    replacingRef.current = true;
    setReplacing(true);
    let result: LoadFileResult;
    try {
      result = await getLocalTopoController().loadFile(file);
    } finally {
      replacingRef.current = false;
      setReplacing(false);
    }
    // Solo cuenta lo que esta corrida logró: el store puede ser ya de otra topografía.
    if (result.status !== 'ready') return;
    invalidateSectionDependents(queryClient, { force: true });
    for (const key of REPLACE_EXTRA_INVALIDATED_KEYS) {
      void queryClient.invalidateQueries({ queryKey: [key] });
    }
  };

  const short = shortFingerprint(expected.sha256);
  const mismatch = status === 'mismatch';
  // Solo hay algo que reemplazar si el controlador conserva el archivo elegido; un
  // `mismatch` por bytes alterados del catálogo no tiene archivo del usuario.
  const canReplace = mismatch && Boolean(candidate?.file);
  const errorKey = error ? gateErrorKey(error.code) : null;

  return (
    <div
      data-slot="local-topo-gate"
      data-state={status}
      role="alert"
      className={`flex flex-col gap-2 rounded-lg border border-border bg-surface-raised p-3 text-sm text-text-primary ${className}`.trim()}
    >
      <p className="font-medium">{t('localTopo.reload.title')}</p>
      {mismatch ? (
        <p>
          {t('localTopo.reload.mismatch', {
            got: candidate ? shortFingerprint(candidate.sha256) : '—',
            expected: short,
          })}
        </p>
      ) : null}
      <p className="text-text-secondary">
        {t('localTopo.reload.body', { name: expected.filename, short })}
      </p>
      {errorKey ? <p className="text-text-secondary">{t(errorKey)}</p> : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="primary"
          disabled={replacing}
          onClick={() => inputRef.current?.click()}
        >
          {t('localTopo.reload.action')}
        </Button>
        {canReplace ? (
          <Button
            type="button"
            size="sm"
            variant="danger"
            loading={replacing}
            disabled={replacing}
            onClick={() => void onReplace()}
          >
            {t('localTopo.reload.replace')}
          </Button>
        ) : null}
        <input
          ref={inputRef}
          type="file"
          accept=".stl"
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
          onChange={onPick}
        />
      </div>
    </div>
  );
}
