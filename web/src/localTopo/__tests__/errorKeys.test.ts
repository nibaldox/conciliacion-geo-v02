/**
 * Tabla única de códigos de error de la topografía local → clave i18n (C13).
 */

import { describe, expect, it } from 'vitest';
import es from '../../locales/es.json';
import en from '../../locales/en.json';
import {
  TOPO_ERROR_CODES,
  TOPO_GENERIC_ERROR_KEY,
  topoErrorCodeOf,
  topoErrorKey,
} from '../errorKeys';
import { topoExportErrorKey } from '../../api/aiChat';

const lookup = (dict: unknown, dotted: string): unknown =>
  dotted
    .split('.')
    .reduce<unknown>(
      (node, part) =>
        node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined,
      dict,
    );

describe('topoErrorKey', () => {
  it('mapea cada familia de códigos a su clave', () => {
    expect(topoErrorKey('topo_profiles_missing')).toBe('localTopo.process.blocked');
    expect(topoErrorKey('topo_server_mesh_exists')).toBe(
      'localTopo.sync.error.topo_server_mesh_exists',
    );
    expect(topoErrorKey('cutter_version_mismatch')).toBe(
      'localTopo.sync.error.cutter_version_mismatch',
    );
    expect(topoErrorKey('unsupported_format')).toBe('localTopo.error.unsupported_format');
    expect(topoErrorKey('invalid_stl')).toBe('localTopo.error.invalid_stl');
    expect(topoErrorKey('out_of_memory')).toBe('localTopo.error.out_of_memory');
    expect(topoErrorKey('engine_unavailable')).toBe('localTopo.error.engine_unavailable');
    expect(topoErrorKey('sync_failed')).toBe(TOPO_GENERIC_ERROR_KEY);
    expect(topoErrorKey('registration_failed')).toBe(TOPO_GENERIC_ERROR_KEY);
  });

  it('process_running (409 al cambiar la topografía con un proceso en curso) tiene clave', () => {
    expect(topoErrorKey('process_running')).toBe('wizard.hint_step4_running');
  });

  it('process_superseded (409 de POST /process: otra corrida reemplazó a esta) usa «Análisis en curso», no el texto de cambio de topografía', () => {
    expect(topoErrorKey('process_superseded')).toBe('wizard.hint_step4_running');
    // «topo_changed_during_process» afirma que la topografía cambió: no vale para un reemplazo.
    expect(topoErrorKey('process_superseded')).not.toBe(
      'localTopo.error.topo_changed_during_process',
    );
    expect(lookup(es, 'wizard.hint_step4_running')).toBe('Análisis en curso…');
  });

  it('register_body_too_large (413 de PUT /topo/local, registro > 16 KiB) cae en la genérica, no en profile_body_too_large', () => {
    expect(topoErrorKey('register_body_too_large')).toBe(TOPO_GENERIC_ERROR_KEY);
    expect(TOPO_GENERIC_ERROR_KEY).toBe('localTopo.error.generic');
    expect(topoErrorKey('register_body_too_large')).not.toBe(
      'localTopo.sync.error.profile_body_too_large',
    );
  });

  it('topo_changed_during_process (409 de POST /process si la topografía cambió) usa una clave neutra', () => {
    expect(topoErrorKey('topo_changed_during_process')).toBe('localTopo.error.topo_changed_during_process');
    expect(lookup(es, 'localTopo.error.topo_changed_during_process')).toBe(
      'La topografía cambió mientras corría el análisis; vuelva a ejecutarlo.',
    );
    // Sin referencias a «este equipo» ni a la huella: también vale con malla de servidor.
    for (const lang of [es, en]) {
      const text = lookup(lang, 'localTopo.error.topo_changed_during_process') as string;
      expect(text).not.toMatch(/equipo|huella|computer|fingerprint/i);
    }
  });

  it('un código ajeno, no textual o heredado de Object devuelve null', () => {
    expect(topoErrorKey('unlisted_server_code')).toBeNull();
    expect(topoErrorKey('constructor')).toBeNull();
    expect(topoErrorKey('__proto__')).toBeNull();
    expect(topoErrorKey(undefined)).toBeNull();
    expect(topoErrorKey(409)).toBeNull();
  });

  it('aiChat reexporta la misma tabla (topoExportErrorKey)', () => {
    for (const code of TOPO_ERROR_CODES) expect(topoExportErrorKey(code)).toBe(topoErrorKey(code));
  });

  it('toda clave de la tabla existe en es.json y en.json', () => {
    expect(TOPO_ERROR_CODES.length).toBeGreaterThan(15);
    for (const code of TOPO_ERROR_CODES) {
      const key = topoErrorKey(code);
      expect(key, code).not.toBeNull();
      expect(typeof lookup(es, key as string), `es ${key}`).toBe('string');
      expect(typeof lookup(en, key as string), `en ${key}`).toBe('string');
    }
  });
});

describe('topoErrorCodeOf', () => {
  it('lee response.data.detail.code de un error de Axios', () => {
    expect(
      topoErrorCodeOf({ response: { status: 409, data: { detail: { code: 'topo_profiles_missing' } } } }),
    ).toBe('topo_profiles_missing');
  });

  it('devuelve undefined si no hay código (detail de texto, sin respuesta, no objeto)', () => {
    expect(topoErrorCodeOf({ response: { data: { detail: 'texto' } } })).toBeUndefined();
    expect(topoErrorCodeOf({ response: { data: { detail: { code: 3 } } } })).toBeUndefined();
    expect(topoErrorCodeOf(new Error('x'))).toBeUndefined();
    expect(topoErrorCodeOf(null)).toBeUndefined();
  });
});
