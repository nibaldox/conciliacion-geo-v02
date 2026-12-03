/**
 * F2.6 — detección de capacidades del navegador para la topografía local.
 *
 * Solo lee globales (`Worker`, `WebAssembly`, `isSecureContext`, OPFS,
 * IndexedDB). Recibe el ámbito como parámetro para poder probarse sin tocar
 * el entorno real; por defecto usa `globalThis`.
 */

export interface TopoCapabilities {
  /** `Worker` disponible: el motor corre en un Worker de módulo. */
  worker: boolean;
  /** `WebAssembly.instantiate` disponible. */
  wasm: boolean;
  /** Contexto seguro (`isSecureContext`). */
  secureContext: boolean;
  /** OPFS: exige contexto seguro y `navigator.storage.getDirectory`. */
  opfs: boolean;
  /** IndexedDB: respaldo que también funciona fuera de contexto seguro. */
  indexedDb: boolean;
}

/** Subconjunto de globales que se consulta; permite inyectar un ámbito en pruebas. */
export interface CapabilityScope {
  Worker?: unknown;
  WebAssembly?: unknown;
  isSecureContext?: boolean;
  indexedDB?: unknown;
  navigator?: { storage?: { getDirectory?: unknown } };
}

const isFunction = (value: unknown): boolean => typeof value === 'function';

/**
 * Evalúa `read` sin dejar escapar excepciones: con almacenamiento bloqueado o
 * en iframes con sandbox, leer `indexedDB` o `navigator.storage` lanza
 * `SecurityError` de forma síncrona.
 */
function safely(read: () => boolean): boolean {
  try {
    return read();
  } catch {
    return false;
  }
}

export function detectCapabilities(
  scope: CapabilityScope = globalThis as unknown as CapabilityScope,
): TopoCapabilities {
  const secureContext = safely(() => scope.isSecureContext === true);
  return {
    worker: safely(() => isFunction(scope.Worker)),
    wasm: safely(() => {
      const wasmApi = scope.WebAssembly as { instantiate?: unknown } | undefined;
      return typeof wasmApi === 'object' && wasmApi !== null && isFunction(wasmApi.instantiate);
    }),
    secureContext,
    opfs: secureContext && safely(() => isFunction(scope.navigator?.storage?.getDirectory)),
    indexedDb: safely(() => isFunction((scope.indexedDB as { open?: unknown } | null | undefined)?.open)),
  };
}

/** El motor local necesita Worker y WebAssembly; sin ellos el servidor procesa. */
export function isEngineAvailable(caps: Pick<TopoCapabilities, 'worker' | 'wasm'>): boolean {
  return caps.worker && caps.wasm;
}
