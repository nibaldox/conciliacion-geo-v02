import { describe, expect, it } from 'vitest';
import { horizontalDeviationError, horizontalDeviationWarning } from '../horizontalDeviationMessages';

const http = (status: number, detail: unknown) => ({ response: { status, data: { detail } } });

describe('horizontalDeviationMessages (topografía local, F4.11)', () => {
  it('traduce 409 topo_profiles_missing (kind station) a localTopo.heatmap.missing', () => {
    const error = http(409, { code: 'topo_profiles_missing', kind: 'station', missing: ['E-1'] });
    expect(horizontalDeviationError(error)).toEqual({ key: 'localTopo.heatmap.missing' });
  });

  it('también con el código suelto', () => {
    expect(horizontalDeviationWarning('topo_profiles_missing')).toEqual({
      key: 'localTopo.heatmap.missing',
    });
  });

  it.each([
    'topo_fingerprint_mismatch',
    'cutter_version_mismatch',
    'profile_body_too_large',
    'profile_batch_invalid',
    'topo_local_not_registered',
    'profile_rejected',
  ])('traduce el código de sincronización %s a su mensaje localTopo.sync.error', (code) => {
    expect(horizontalDeviationError(http(409, { code, message: 'x' }))).toEqual({
      key: `localTopo.sync.error.${code}`,
    });
  });

  it.each(['out_of_memory', 'engine_unavailable'])(
    'traduce el fallo del motor %s a su clave localTopo.error (W10-06)',
    (code) => {
      expect(horizontalDeviationError(http(500, { code, message: 'x' }))).toEqual({
        key: `localTopo.error.${code}`,
      });
      expect(horizontalDeviationWarning(code)).toEqual({ key: `localTopo.error.${code}` });
    },
  );

  it('un error de sincronización sin traducción cae al mensaje genérico', () => {
    expect(horizontalDeviationError(http(500, { code: 'sync_failed' }))).toEqual({
      key: 'horizontalDeviation.warning.generic',
    });
  });

  it('no cambia los mapeos existentes del camino del servidor', () => {
    expect(horizontalDeviationWarning('sector_required')).toEqual({
      key: 'horizontalDeviation.warning.sector_required',
    });
    expect(horizontalDeviationError(http(422, { code: 'insufficient_sections' }))).toEqual({
      key: 'horizontalDeviation.warning.two_sections',
    });
    expect(horizontalDeviationError(null)).toBeNull();
  });
});
