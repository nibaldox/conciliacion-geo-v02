import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import client from './client';
import type { TopoCatalog } from '../localTopo/contract';
import { createTopoCatalog } from '../localTopo/storage/catalog';
import { useLocalTopo } from '../stores/localTopo';

export interface RecentSession {
  session_id: string;
  created_at: string;
  last_used_at: string;
  expires_at: string;
  design_filename: string | null;
  topo_filename: string | null;
  /**
   * Huella de la topografía local registrada (F3.1a). `null` o ausente si la
   * sesión usa una malla del servidor o un servidor sin topografía local.
   */
  topo_sha256?: string | null;
  n_sections: number;
  n_results: number;
  process_status: string;
}

export interface RecentSessionsResponse {
  ttl_days: number;
  sessions: RecentSession[];
}

export function useRecentSessions() {
  return useQuery({
    queryKey: ['recent-sessions'],
    queryFn: async () => (await client.get<RecentSessionsResponse>('/session/list', { params: { limit: 50 } })).data,
    retry: false,
    refetchOnWindowFocus: false,
  });
}

/** `available`: el archivo está en este navegador; `metadata_only`: solo el registro del servidor. */
export type RecentTopoAvailability = 'loading' | 'available' | 'metadata_only';

let sharedCatalog: TopoCatalog | null = null;

/**
 * Estado de las topografías locales de las sesiones recientes frente al
 * catálogo del navegador. Sin huellas no se toca el catálogo. Un fallo del
 * catálogo equivale a «solo metadatos». La topografía cargada ahora en esta
 * pestaña (`ready`) también cuenta como disponible. Cuando cambia la topografía
 * activa (guardar o expulsar en el catálogo) se vuelve a consultar sin pasar por
 * `loading`: se conserva el resultado previo mientras llega el nuevo. Cada
 * consulta se cancela al cambiar las dependencias o al desmontar, así una
 * respuesta tardía nunca pisa a una más nueva.
 */
export function useRecentTopoAvailability(
  shas: ReadonlyArray<string | null | undefined>,
): (sha: string | null | undefined) => RecentTopoAvailability | null {
  const key = [...new Set(shas.filter((sha): sha is string => !!sha))].sort().join(',');
  const [loaded, setLoaded] = useState<{ key: string; stored: ReadonlySet<string> } | null>(null);
  const activeSha = useLocalTopo((s) => (s.status === 'ready' ? s.sha256 : null));

  useEffect(() => {
    if (!key) return undefined;
    let cancelled = false;
    void (async () => {
      let stored: ReadonlySet<string> = new Set();
      try {
        sharedCatalog ??= createTopoCatalog();
        stored = new Set((await sharedCatalog.list()).map((entry) => entry.sha256));
      } catch {
        // Catálogo bloqueado o sin almacenamiento: no hay archivo disponible.
      }
      if (!cancelled) setLoaded({ key, stored });
    })();
    return () => {
      cancelled = true;
    };
  }, [key, activeSha]);

  return (sha) => {
    if (!sha) return null;
    if (sha === activeSha) return 'available';
    if (loaded?.key !== key) return 'loading';
    return loaded.stored.has(sha) ? 'available' : 'metadata_only';
  };
}
