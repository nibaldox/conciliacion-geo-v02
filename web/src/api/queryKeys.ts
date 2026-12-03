/**
 * Claves de React Query compartidas. Módulo hoja (sin imports): evita el ciclo
 * `api/hooks.ts` ↔ `localTopo/sync.ts`.
 */

/** Clave de la mutación de `useProcess`; `localTopo/sync.ts` la usa para detectar `POST /process` en curso. */
export const PROCESS_MUTATION_KEY = ['process'] as const;
