import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

function readWebFile(relativePath: string): string {
  return readFileSync(resolve(process.cwd(), relativePath), 'utf8');
}

const viteConfig = readWebFile('vite.config.ts');
const cleanupScript = readWebFile('public/sw-api-cache-cleanup.js');
const distWorkerPath = resolve(process.cwd(), 'dist/sw.js');
const distCleanupPath = resolve(process.cwd(), 'dist/sw-api-cache-cleanup.js');

describe('PWA API cache isolation', () => {
  it('registers no API runtime cache or cached fallback route', () => {
    expect(viteConfig).not.toMatch(/StaleWhileRevalidate|NetworkFirst/);
    expect(viteConfig).not.toMatch(/urlPattern:[^\n]*\/api\//);
    expect(viteConfig).not.toMatch(/cacheName:\s*['"]api-cache['"]/);
    expect(viteConfig).not.toMatch(/api\/v1/);
  });

  it('keeps the static demo, Plotly and font runtime caches', () => {
    expect(viteConfig).toContain("cacheName: 'static-demo-assets'");
    expect(viteConfig).toContain("cacheName: 'plotly-js'");
    expect(viteConfig).toContain("cacheName: 'google-fonts'");
  });

  it('imports the relative cleanup script and keeps autoUpdate activation', () => {
    expect(viteConfig).toContain("registerType: 'autoUpdate'");
    expect(viteConfig).toMatch(/importScripts:\s*\['sw-api-cache-cleanup\.js'\]/);
  });
});

interface ActivateEvent {
  waitUntil(promise: Promise<unknown>): void;
}

type ActivateListener = (event: ActivateEvent) => void;

describe('API cache activation cleanup', () => {
  it('deletes exactly the legacy api-cache on activate', async () => {
    const listeners = new Map<string, ActivateListener>();
    const deleted: string[] = [];
    const fakeSelf = {
      addEventListener(type: string, listener: ActivateListener) {
        listeners.set(type, listener);
      },
    };
    const fakeCaches = {
      delete(name: string): Promise<boolean> {
        deleted.push(name);
        return Promise.resolve(true);
      },
    };

    runInNewContext(cleanupScript, { self: fakeSelf, caches: fakeCaches });

    expect([...listeners.keys()]).toEqual(['activate']);
    const listener = listeners.get('activate');
    expect(listener).toBeTypeOf('function');
    const pending: Promise<unknown>[] = [];
    listener?.({ waitUntil: (promise) => pending.push(promise) });
    await Promise.all(pending);
    expect(deleted).toEqual(['api-cache']);
  });

  it('never enumerates or purges unrelated static caches', () => {
    expect(cleanupScript).not.toMatch(/caches\.keys|matchAll/);
    expect(cleanupScript).not.toMatch(/caches\.delete\(\)/);
    expect(cleanupScript).toContain("caches.delete('api-cache')");
  });
});

describe.runIf(existsSync(distWorkerPath))('generated service worker', () => {
  it('contains no API runtime route or api-cache strategy', () => {
    const generated = readFileSync(distWorkerPath, 'utf8');
    expect(generated).not.toContain('StaleWhileRevalidate');
    expect(generated).not.toMatch(/NetworkFirst/);
    expect(generated).not.toMatch(/cacheName:\s*["']api-cache["']/);
    expect(generated).not.toMatch(/\/api\/v1/);
  });

  it('imports the activation cleanup script and activates immediately', () => {
    const generated = readFileSync(distWorkerPath, 'utf8');
    expect(generated).toContain('sw-api-cache-cleanup.js');
    expect(generated).toContain('skipWaiting');
    expect(generated).toContain('clientsClaim');
  });

  it('ships the cleanup script next to the worker', () => {
    expect(existsSync(distCleanupPath)).toBe(true);
  });
});
