/**
 * Store de la topografía local (C11, F2.4).
 *
 * Solo estado y mutaciones planas; el flujo (motor, catálogo, servidor) vive
 * en `localTopo/controller.ts`. `heatmapSync` nace en `'idle'`: lo escribe
 * F4.11 y lo lee F4.9.
 */

import { create } from 'zustand';
import {
  UPLOAD_TO_SERVER_STORAGE_KEY,
  type HeatmapSyncState,
  type LocalTopoState,
} from '../localTopo/contract';

function readUploadToServer(): boolean {
  try {
    return localStorage.getItem(UPLOAD_TO_SERVER_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function persistUploadToServer(value: boolean): void {
  try {
    if (value) localStorage.setItem(UPLOAD_TO_SERVER_STORAGE_KEY, 'true');
    else localStorage.removeItem(UPLOAD_TO_SERVER_STORAGE_KEY);
  } catch {
    // Sin almacenamiento: el interruptor solo vale para esta pestaña.
  }
}

/** Estado en reposo, sin `uploadToServer` (se lee de localStorage al crear el store). */
export const initialLocalTopoState: Omit<LocalTopoState, 'uploadToServer'> = {
  status: 'idle',
  sha256: null,
  filename: null,
  handle: null,
  info: null,
  expected: null,
  candidate: null,
  progress: null,
  error: null,
  sync: { state: 'idle', done: 0, total: 0 },
  heatmapSync: 'idle',
  persisted: null,
  persistReason: null,
};

export interface LocalTopoStore extends LocalTopoState {
  /** Mezcla campos de `LocalTopoState`; lo usa el controlador. */
  patch: (partial: Partial<LocalTopoState>) => void;
  setHeatmapSync: (state: HeatmapSyncState) => void;
  setUploadToServer: (value: boolean) => void;
  /** Vuelve a reposo (conserva `uploadToServer`, que es una preferencia). */
  reset: () => void;
}

export const useLocalTopo = create<LocalTopoStore>((set) => ({
  ...initialLocalTopoState,
  uploadToServer: readUploadToServer(),

  patch: (partial) => set(partial),
  setHeatmapSync: (heatmapSync) => set({ heatmapSync }),
  setUploadToServer: (value) => {
    persistUploadToServer(value);
    set({ uploadToServer: value });
  },
  reset: () => set({ ...initialLocalTopoState }),
}));

/**
 * `true` si el error deja disponible la subida manual al servidor (STL ASCII
 * u otro formato que el motor local no lee). También en `needs_reload`: un
 * reemplazo fallido conserva el registro previo y deja el error.
 */
export function manualUploadAvailable(state: Pick<LocalTopoState, 'status' | 'error'>): boolean {
  return (
    (state.status === 'error' || state.status === 'needs_reload') &&
    state.error?.code === 'unsupported_format'
  );
}
