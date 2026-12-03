// @vitest-environment node
/**
 * F1.8 — configuración de Vite para el Worker de módulo y el activo wasm.
 *
 * Comprueba la configuración estática (el build real se verifica con `npm run build`):
 *  - el Worker se empaqueta como módulo ES;
 *  - el `.wasm` es un activo con hash en `assets/`;
 *  - el `.wasm` no entra en el precache de la PWA y tiene una regla `CacheFirst` en tiempo de ejecución;
 *  - no se fuerzan COOP/COEP (no se usan hilos).
 */

import type { UserConfig } from 'vite';
import { describe, expect, it } from 'vitest';

import rawConfig, { workboxOptions } from '../../../vite.config';

// vite.config.ts exporta `defineConfig(... as UserConfigExport)`; aquí es un objeto plano.
const config = rawConfig as UserConfig;

const HASHED_WASM = '/conciliacion-geo-v02/assets/topo_wasm_bg-Dk3x9aQz.wasm';

type RuntimeRule = {
  urlPattern: RegExp;
  handler: string;
  options?: {
    cacheName?: string;
    expiration?: { maxEntries?: number; maxAgeSeconds?: number };
  };
};

function wasmRule(): RuntimeRule {
  const rules = (workboxOptions.runtimeCaching ?? []) as unknown as RuntimeRule[];
  const rule = rules.find((r) => r.urlPattern instanceof RegExp && r.urlPattern.test(HASHED_WASM));
  expect(rule, 'falta una regla de runtimeCaching para .wasm').toBeDefined();
  return rule as RuntimeRule;
}

describe('vite.config — Worker y wasm (F1.8)', () => {
  it('empaqueta el Worker como módulo ES', () => {
    expect(config.worker?.format).toBe('es');
  });

  it('emite los activos (incluido el .wasm) con hash en assets/', () => {
    const workerOut = config.worker?.rollupOptions?.output;
    const buildOut = config.build?.rollupOptions?.output;
    for (const out of [workerOut, buildOut]) {
      const single = Array.isArray(out) ? out[0] : out;
      expect(single?.assetFileNames).toBe('assets/[name]-[hash][extname]');
    }
  });

  it('el .wasm queda fuera del precache de la PWA', () => {
    const patterns = (workboxOptions.globPatterns ?? []) as string[];
    expect(patterns.length).toBeGreaterThan(0);
    for (const p of patterns) expect(p).not.toMatch(/wasm/);
    expect(workboxOptions.globIgnores).toContain('**/*.wasm');
    expect(workboxOptions.additionalManifestEntries ?? []).toEqual([]);
  });

  it('el .wasm se sirve con CacheFirst en tiempo de ejecución', () => {
    const rule = wasmRule();
    expect(rule.handler).toBe('CacheFirst');
    expect(rule.options?.cacheName).toBe('engine-wasm');
    expect(rule.options?.expiration?.maxEntries).toBeGreaterThan(0);
    expect(rule.options?.expiration?.maxAgeSeconds).toBeGreaterThan(0);
    // También con base distinta (dominio propio) y con query string de la CDN.
    expect(rule.urlPattern.test('/assets/topo_wasm_bg-Dk3x9aQz.wasm')).toBe(true);
    expect(rule.urlPattern.test('/assets/topo_wasm_bg-Dk3x9aQz.wasm?v=1')).toBe(true);
    // No captura el JS del Worker ni otros activos.
    expect(rule.urlPattern.test('/conciliacion-geo-v02/assets/worker-Dk3x9aQz.js')).toBe(false);
    expect(rule.urlPattern.test('/conciliacion-geo-v02/assets/index-Dk3x9aQz.css')).toBe(false);
  });

  it('conserva las reglas y exclusiones existentes', () => {
    expect(workboxOptions.globIgnores).toEqual(expect.arrayContaining(['**/vendor-plotly*.*', '**/Cesium/**']));
    const names = ((workboxOptions.runtimeCaching ?? []) as unknown as RuntimeRule[]).map((r) => r.options?.cacheName);
    expect(names).toEqual(expect.arrayContaining(['static-demo-assets', 'plotly-js', 'google-fonts']));
  });

  it('no fuerza COOP/COEP (no se usan hilos)', () => {
    for (const headers of [config.server?.headers, config.preview?.headers]) {
      const keys = Object.keys(headers ?? {}).map((k) => k.toLowerCase());
      expect(keys).not.toContain('cross-origin-opener-policy');
      expect(keys).not.toContain('cross-origin-embedder-policy');
    }
  });
});
