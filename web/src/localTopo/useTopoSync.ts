/**
 * Hook de sincronización automática de perfiles de sección (F4.8a).
 *
 * Reacciona a: topografía local lista (`ready`), cambios en las secciones
 * (geometría o alta/baja) y fin del pipeline (`enabled` vuelve a ser `true`; no corre
 * mientras se desconoce el estado del proceso). No se monta aquí: lo monta F5.4
 * dentro del árbol con `QueryClientProvider`.
 *
 * Una sola ejecución a la vez: si algo cambia mientras corre, se repite al terminar
 * (el `PUT` en vuelo ya partió de una lista de pendientes anterior).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useProcessStatus, useSections } from '../api/hooks';
import type { SectionResponse } from '../api/types';
import { useLocalTopo } from '../stores/localTopo';
import { useSession } from '../stores/session';
import type { LocalTopoSyncState } from './contract';
import {
  ensureProfiles as defaultEnsure,
  isPipelineBusyStatus,
  type TopoSyncError,
  type TopoSyncResult,
} from './sync';

export type EnsureProfilesFn = (queryClient: QueryClient) => Promise<TopoSyncResult>;

export interface UseTopoSyncOptions {
  /** Por defecto `ensureProfiles` de `sync.ts` (motor, store y cliente HTTP reales). */
  ensure?: EnsureProfilesFn;
}

export interface UseTopoSyncResult {
  sync: LocalTopoSyncState;
  /** Error de la última sincronización (`null` si terminó bien o aún no corrió). */
  error: TopoSyncError | null;
  /** Vuelve a sincronizar a mano (p. ej. tras un error). */
  retry: () => Promise<TopoSyncResult | null>;
}

/** Firma de lo que determina las claves de sección: id y geometría (no el nombre ni el sector). */
export function sectionsSignature(sections: readonly SectionResponse[] | undefined): string {
  if (!sections || sections.length === 0) return '';
  return sections
    .map((s) =>
      [s.id, s.origin[0], s.origin[1], s.azimuth, s.length, s.length_up ?? '', s.length_down ?? ''].join(
        ':',
      ),
    )
    .join('|');
}

export function useTopoSync(options: UseTopoSyncOptions = {}): UseTopoSyncResult {
  const ensure = options.ensure ?? defaultEnsure;
  const qc = useQueryClient();
  const status = useLocalTopo((s) => s.status);
  const handle = useLocalTopo((s) => s.handle);
  const sha256 = useLocalTopo((s) => s.sha256);
  const sync = useLocalTopo((s) => s.sync);
  const demoMode = useSession((s) => s.demoMode);
  const { data: sections } = useSections();
  const { data: processStatus, isLoading: statusLoading } = useProcessStatus();
  const [error, setError] = useState<TopoSyncError | null>(null);

  const signature = useMemo(() => sectionsSignature(sections), [sections]);
  const pipelineStatus = processStatus?.status;

  const ensureRef = useRef(ensure);
  const runningRef = useRef(false);
  const dirtyRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    ensureRef.current = ensure;
  }, [ensure]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const execute = useCallback(async (): Promise<TopoSyncResult | null> => {
    if (runningRef.current) {
      dirtyRef.current = true; // se repite al terminar la ejecución en curso
      return null;
    }
    runningRef.current = true;
    let last: TopoSyncResult | null = null;
    try {
      do {
        dirtyRef.current = false;
        last = await ensureRef.current(qc);
        if (mountedRef.current && last.state !== 'skipped') setError(last.error ?? null);
      } while (dirtyRef.current && mountedRef.current);
    } finally {
      runningRef.current = false;
    }
    return last;
  }, [qc]);

  const enabled =
    !demoMode &&
    status === 'ready' &&
    handle !== null &&
    signature !== '' &&
    !statusLoading &&
    !isPipelineBusyStatus(pipelineStatus);

  useEffect(() => {
    if (!enabled) return;
    void execute();
    // `signature`, `sha256` y `handle` no se leen aquí: son los disparadores. El fin del
    // pipeline ya cambia `enabled`; `pipelineStatus` fuera de las dependencias evita repetir
    // la sincronización en `undefined → idle` o `complete → idle`.
  }, [enabled, execute, signature, sha256, handle]);

  return { sync, error, retry: execute };
}
