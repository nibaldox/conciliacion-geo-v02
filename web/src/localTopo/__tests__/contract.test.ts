/**
 * C10 — huella corta para mostrar en la interfaz (`sha.slice(0, 12)`).
 * El dashboard y la barra lateral la usan a través de este helper.
 */

import { describe, expect, it } from 'vitest';
import { SHORT_FINGERPRINT_LENGTH, shortFingerprint } from '../contract';

const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

describe('shortFingerprint (C10)', () => {
  it('fija la longitud de la huella corta en 12 caracteres', () => {
    expect(SHORT_FINGERPRINT_LENGTH).toBe(12);
  });

  it('devuelve los primeros 12 caracteres del SHA-256', () => {
    expect(shortFingerprint(SHA)).toBe('a1b2c3d4e5f6');
    expect(shortFingerprint(SHA)).toHaveLength(12);
  });

  it('una huella más corta que 12 caracteres se devuelve entera', () => {
    expect(shortFingerprint('abc')).toBe('abc');
    expect(shortFingerprint('')).toBe('');
  });
});
