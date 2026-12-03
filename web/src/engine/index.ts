/**
 * Punto de acceso único al motor local (C7). El respaldo inicial es
 * `FakeEngine`; F1.9 cambia solo este respaldo interno por el motor wasm.
 * Las pruebas y los consumidores inyectan otro con `setEngine`.
 */

import type { TopoEngine } from './contract';
import { createEngine } from './client';

let current: TopoEngine | null = null;
let fallback: TopoEngine | null = null;

function createFallback(): TopoEngine {
  return createEngine();
}

export function getEngine(): TopoEngine {
  if (current) return current;
  fallback ??= createFallback();
  return fallback;
}

/** Fija el motor activo; `null` restablece el respaldo (instancia nueva). */
export function setEngine(engine: TopoEngine | null): void {
  current = engine;
  if (engine === null) fallback = null;
}

export * from './contract';
