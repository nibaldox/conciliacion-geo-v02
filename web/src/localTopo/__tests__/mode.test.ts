/**
 * F2.6 — modo de topografía (local/servidor) y detección de capacidades.
 *
 * Reglas de `getTopoModeDecision` (PLAN §3.1, D-B):
 *   1. `setTopoModeForTests(m)` gana siempre (solo pruebas).
 *   2. `window.conciliacion` (Electron, sidecar Python local) → 'server'.
 *   3. `import.meta.env.VITE_TOPO_MODE === 'server'` → 'server'.
 *   4. Sin `Worker` o sin `WebAssembly` → 'server' (`engine_unavailable`).
 *   5. En otro caso → 'local'.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { detectCapabilities, isEngineAvailable } from '../capabilities';
import { getTopoMode, getTopoModeDecision, setTopoModeForTests } from '../mode';

type ElectronScope = { conciliacion?: unknown };

const electronWindow = (): ElectronScope => window as unknown as ElectronScope;

function stubWorkerAndWasm(): void {
  vi.stubGlobal('Worker', class FakeWorker {});
  // jsdom ya trae WebAssembly (global de Node); se fija explícitamente.
  vi.stubGlobal('WebAssembly', { instantiate: () => undefined });
}

beforeEach(() => {
  setTopoModeForTests(null);
  vi.unstubAllEnvs();
  stubWorkerAndWasm();
  delete electronWindow().conciliacion;
});

afterEach(() => {
  setTopoModeForTests(null);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  delete electronWindow().conciliacion;
});

describe('getTopoMode — prueba forzada', () => {
  it('setTopoModeForTests("local") fuerza local aunque falte el motor', () => {
    vi.stubGlobal('Worker', undefined);
    setTopoModeForTests('local');
    expect(getTopoMode()).toBe('local');
    expect(getTopoModeDecision()).toEqual({ mode: 'local', reason: 'test_override' });
  });

  it('setTopoModeForTests("server") fuerza servidor aunque haya motor', () => {
    setTopoModeForTests('server');
    expect(getTopoMode()).toBe('server');
    expect(getTopoModeDecision()).toEqual({ mode: 'server', reason: 'test_override' });
  });

  it('setTopoModeForTests(null) vuelve a detectar el entorno', () => {
    setTopoModeForTests('server');
    setTopoModeForTests(null);
    expect(getTopoMode()).toBe('local');
  });
});

describe('getTopoModeDecision — entorno', () => {
  it('Electron (window.conciliacion) fuerza servidor aunque haya Worker y WebAssembly', () => {
    electronWindow().conciliacion = {};
    expect(getTopoModeDecision()).toEqual({ mode: 'server', reason: 'electron' });
    expect(getTopoMode()).toBe('server');
  });

  it('VITE_TOPO_MODE=server fuerza servidor', () => {
    vi.stubEnv('VITE_TOPO_MODE', 'server');
    expect(getTopoModeDecision()).toEqual({ mode: 'server', reason: 'env_server' });
  });

  it('VITE_TOPO_MODE con otro valor no fuerza servidor', () => {
    vi.stubEnv('VITE_TOPO_MODE', 'local');
    expect(getTopoMode()).toBe('local');
  });

  it('sin Worker (jsdom) → servidor con reason engine_unavailable', () => {
    vi.stubGlobal('Worker', undefined);
    expect(getTopoModeDecision()).toEqual({ mode: 'server', reason: 'engine_unavailable' });
  });

  it('sin WebAssembly → servidor con reason engine_unavailable', () => {
    vi.stubGlobal('WebAssembly', undefined);
    expect(getTopoModeDecision()).toEqual({ mode: 'server', reason: 'engine_unavailable' });
  });

  it('con Worker y WebAssembly, sin Electron ni variable → local', () => {
    expect(getTopoModeDecision()).toEqual({ mode: 'local', reason: 'local' });
    expect(getTopoMode()).toBe('local');
  });
});

describe('detectCapabilities', () => {
  const fullScope = () => ({
    Worker: class {},
    WebAssembly: { instantiate: () => undefined },
    isSecureContext: true,
    indexedDB: { open: () => undefined },
    navigator: { storage: { getDirectory: () => undefined } },
  });

  it('marca todas las capacidades cuando el entorno las ofrece', () => {
    expect(detectCapabilities(fullScope())).toEqual({
      worker: true,
      wasm: true,
      secureContext: true,
      opfs: true,
      indexedDb: true,
    });
  });

  it('OPFS exige contexto seguro aunque exista getDirectory', () => {
    const caps = detectCapabilities({ ...fullScope(), isSecureContext: false });
    expect(caps.opfs).toBe(false);
    expect(caps.indexedDb).toBe(true);
  });

  it('OPFS falso sin navigator.storage.getDirectory', () => {
    const caps = detectCapabilities({ ...fullScope(), navigator: { storage: {} } });
    expect(caps.opfs).toBe(false);
  });

  it('wasm falso si WebAssembly no tiene instantiate', () => {
    expect(detectCapabilities({ ...fullScope(), WebAssembly: {} }).wasm).toBe(false);
  });

  it('worker y IndexedDB falsos si no existen', () => {
    const caps = detectCapabilities({ ...fullScope(), Worker: undefined, indexedDB: undefined });
    expect(caps.worker).toBe(false);
    expect(caps.indexedDb).toBe(false);
  });

  it('IndexedDB exige que open sea una función (W1-04)', () => {
    expect(detectCapabilities({ ...fullScope(), indexedDB: {} }).indexedDb).toBe(false);
    expect(detectCapabilities({ ...fullScope(), indexedDB: null }).indexedDb).toBe(false);
    expect(detectCapabilities({ ...fullScope(), indexedDB: { open: 1 } }).indexedDb).toBe(false);
  });

  it('un getter de indexedDB que lanza SecurityError degrada a falso sin lanzar (W1-04)', () => {
    const scope = fullScope();
    Object.defineProperty(scope, 'indexedDB', {
      get() {
        throw new DOMException('bloqueado', 'SecurityError');
      },
    });
    let caps!: ReturnType<typeof detectCapabilities>;
    expect(() => {
      caps = detectCapabilities(scope);
    }).not.toThrow();
    expect(caps.indexedDb).toBe(false);
    expect(caps.opfs).toBe(true);
  });

  it('un getter de navigator.storage que lanza degrada opfs a falso sin lanzar (W1-04)', () => {
    const scope = fullScope();
    Object.defineProperty(scope, 'navigator', {
      get() {
        throw new DOMException('bloqueado', 'SecurityError');
      },
    });
    let caps!: ReturnType<typeof detectCapabilities>;
    expect(() => {
      caps = detectCapabilities(scope);
    }).not.toThrow();
    expect(caps.opfs).toBe(false);
    expect(caps.indexedDb).toBe(true);

    const inner = fullScope();
    Object.defineProperty(inner, 'navigator', {
      get() {
        return {
          get storage(): never {
            throw new DOMException('bloqueado', 'SecurityError');
          },
        };
      },
    });
    expect(detectCapabilities(inner).opfs).toBe(false);
  });

  it('isEngineAvailable exige Worker y WebAssembly', () => {
    expect(isEngineAvailable(detectCapabilities(fullScope()))).toBe(true);
    expect(isEngineAvailable(detectCapabilities({ ...fullScope(), Worker: undefined }))).toBe(false);
    expect(isEngineAvailable(detectCapabilities({ ...fullScope(), WebAssembly: {} }))).toBe(false);
  });
});
