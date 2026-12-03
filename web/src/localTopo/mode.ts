/**
 * F2.6 — modo de topografía: 'local' (motor en el navegador) o 'server'
 * (camino heredado, malla procesada en el servidor).
 *
 * Orden de decisión (PLAN D-B y §3.1):
 *   1. `setTopoModeForTests(m)` (solo pruebas) gana siempre.
 *   2. `window.conciliacion` (Electron, sidecar Python local, U1) → 'server'.
 *   3. `import.meta.env.VITE_TOPO_MODE === 'server'` → 'server'.
 *   4. Sin Worker o sin WebAssembly → 'server' (`engine_unavailable`).
 *   5. En otro caso → 'local'.
 *
 * El entorno se lee en cada llamada (no al cargar el módulo) para que las
 * pruebas puedan cambiar `window.conciliacion` y `VITE_TOPO_MODE`.
 */

import type { TopoMode } from './contract';
import { detectCapabilities, isEngineAvailable } from './capabilities';

export type TopoModeReason =
  | 'test_override'
  | 'electron'
  | 'env_server'
  | 'engine_unavailable'
  | 'local';

export interface TopoModeDecision {
  mode: TopoMode;
  reason: TopoModeReason;
}

let forcedMode: TopoMode | null = null;

/** Solo para pruebas: fuerza el modo; `null` restablece la detección. */
export function setTopoModeForTests(mode: TopoMode | null): void {
  forcedMode = mode;
}

function hasElectronBridge(): boolean {
  if (typeof window === 'undefined') return false;
  const bridge = (window as unknown as { conciliacion?: unknown }).conciliacion;
  return bridge !== undefined && bridge !== null;
}

export function getTopoModeDecision(): TopoModeDecision {
  if (forcedMode !== null) return { mode: forcedMode, reason: 'test_override' };
  if (hasElectronBridge()) return { mode: 'server', reason: 'electron' };
  if (import.meta.env.VITE_TOPO_MODE === 'server') return { mode: 'server', reason: 'env_server' };
  if (!isEngineAvailable(detectCapabilities())) return { mode: 'server', reason: 'engine_unavailable' };
  return { mode: 'local', reason: 'local' };
}

export function getTopoMode(): TopoMode {
  return getTopoModeDecision().mode;
}
