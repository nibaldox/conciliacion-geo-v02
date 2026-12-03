/**
 * F2.6 — ruteo de un archivo de topografía (PLAN D-C, U4).
 *
 *  - Modo servidor o subida manual activa → 'server' (el servidor valida todo, como hoy).
 *  - `.stl` en modo local → 'local' (el motor detecta después si es ASCII y la
 *    interfaz ofrece la subida manual con `unsupported_format`).
 *  - `.obj`, `.ply`, `.dxf` en modo local → 'server' (subida manual; la interfaz
 *    pide confirmación antes de enviar el archivo completo).
 *  - Cualquier otra extensión en modo local → 'unsupported'.
 */

import { describe, expect, it } from 'vitest';
import { decideTopoRoute, needsManualUploadConfirmation } from '../routing';

const local = { mode: 'local', uploadToServer: false } as const;
const server = { mode: 'server', uploadToServer: false } as const;
const localWithUpload = { mode: 'local', uploadToServer: true } as const;

describe('decideTopoRoute — modo local', () => {
  it('.stl va a local', () => {
    expect(decideTopoRoute({ name: 'topo.stl' }, local)).toBe('local');
  });

  it('la extensión .STL en mayúsculas también va a local', () => {
    expect(decideTopoRoute({ name: 'TOPO-2026.STL' }, local)).toBe('local');
  });

  it('.dxf, .obj y .ply van al servidor (subida manual con confirmación en la interfaz)', () => {
    expect(decideTopoRoute({ name: 'plano.dxf' }, local)).toBe('server');
    expect(decideTopoRoute({ name: 'malla.obj' }, local)).toBe('server');
    expect(decideTopoRoute({ name: 'nube.ply' }, local)).toBe('server');
  });

  it('otra extensión o ninguna es unsupported', () => {
    expect(decideTopoRoute({ name: 'informe.pdf' }, local)).toBe('unsupported');
    expect(decideTopoRoute({ name: 'topo' }, local)).toBe('unsupported');
    expect(decideTopoRoute({ name: 'topo.stl.bak' }, local)).toBe('unsupported');
  });
});

describe('decideTopoRoute — subida manual y modo servidor', () => {
  it('con el interruptor de subida activo, un .stl va al servidor', () => {
    expect(decideTopoRoute({ name: 'topo.stl' }, localWithUpload)).toBe('server');
  });

  it('en modo servidor cualquier archivo va al servidor (camino heredado)', () => {
    expect(decideTopoRoute({ name: 'topo.stl' }, server)).toBe('server');
    expect(decideTopoRoute({ name: 'informe.pdf' }, server)).toBe('server');
  });
});

describe('needsManualUploadConfirmation (W1-07)', () => {
  it('es verdadero para .dxf/.obj/.ply en modo local sin subida manual', () => {
    for (const name of ['plano.dxf', 'malla.obj', 'nube.ply', 'PLANO.DXF']) {
      expect(decideTopoRoute({ name }, local)).toBe('server');
      expect(needsManualUploadConfirmation({ name }, local)).toBe(true);
    }
  });

  it('es falso para .stl y para extensiones no soportadas en modo local', () => {
    expect(needsManualUploadConfirmation({ name: 'topo.stl' }, local)).toBe(false);
    expect(needsManualUploadConfirmation({ name: 'informe.pdf' }, local)).toBe(false);
    expect(needsManualUploadConfirmation({ name: 'topo' }, local)).toBe(false);
  });

  it('es falso si el interruptor de subida manual ya está activo', () => {
    expect(needsManualUploadConfirmation({ name: 'plano.dxf' }, localWithUpload)).toBe(false);
    expect(needsManualUploadConfirmation({ name: 'topo.stl' }, localWithUpload)).toBe(false);
  });

  it('es falso en modo servidor (camino heredado, sin confirmación)', () => {
    expect(needsManualUploadConfirmation({ name: 'plano.dxf' }, server)).toBe(false);
    expect(needsManualUploadConfirmation({ name: 'malla.obj' }, server)).toBe(false);
  });
});
