/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Guarda de arquitectura: el código de producción no llama a React.lazy directamente.
// Las vistas diferidas pasan por retryableLazy(), que permite reintentar tras un fallo.

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const EXEMPT = 'components/retryableLazy.ts';
const DIRECT_LAZY_CALL = /\blazy\s*\(/;

// Quita los comentarios de línea (//...) sin cortar literales de texto que contengan «//».
function stripLineComments(source: string): string {
  return source.replace(
    /('(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`)|\/\/[^\n]*/g,
    (_match: string, literal: string | undefined) => literal ?? '',
  );
}

interface ProductionFile {
  relPath: string;
  source: string;
}

function collectProductionFiles(dir: string): ProductionFile[] {
  const files: ProductionFile[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== '__tests__') files.push(...collectProductionFiles(fullPath));
      continue;
    }
    const isSource = /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name);
    if (!isSource) continue;
    const relPath = relative(SRC_DIR, fullPath).split(sep).join('/');
    if (relPath === EXEMPT) continue;
    files.push({ relPath, source: readFileSync(fullPath, 'utf8') });
  }
  return files;
}

function callsDirectLazy(source: string): boolean {
  return DIRECT_LAZY_CALL.test(stripLineComments(source));
}

describe('guarda: React.lazy directo en producción', () => {
  const files = collectProductionFiles(SRC_DIR);

  it('ningún archivo de producción de web/src llama a lazy( de React, salvo components/retryableLazy.ts', () => {
    const infractores = files
      .filter((file) => callsDirectLazy(file.source))
      .map((file) => file.relPath);
    expect(infractores).toEqual([]);
  });

  it('control: recorre más de 100 archivos e incluye components/lazy.ts sin marcarlo', () => {
    expect(files.length).toBeGreaterThan(100);
    const lazyTs = files.find((file) => file.relPath === 'components/lazy.ts');
    expect(lazyTs).toBeDefined();
    expect(callsDirectLazy(lazyTs?.source ?? '')).toBe(false);
  });

  it('control del detector: marca lazy( real, ignora comentarios y respeta literales con «//»', () => {
    expect(callsDirectLazy('const V = lazy(() => import("./V"));')).toBe(true);
    expect(callsDirectLazy('// const V = lazy(() => import("./V"));')).toBe(false);
    expect(callsDirectLazy('const url = "https://x"; const V = lazy(f);')).toBe(true);
  });
});
