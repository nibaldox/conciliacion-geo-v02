/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Button } from '../Button';

const GLOBALS_CSS = resolve(dirname(fileURLToPath(import.meta.url)), '../../../styles/globals.css');

// Luminancia relativa sRGB (WCAG 2.x).
function relativeLuminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const channel = (shift: number) => {
    const c = ((n >> shift) & 0xff) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(16) + 0.7152 * channel(8) + 0.0722 * channel(0);
}

function contrastWithWhite(hex: string): number {
  return 1.05 / (relativeLuminance(hex) + 0.05);
}

describe('Button primary contrast (dark theme)', () => {
  it('paints the primary button with the action token instead of the chart blue', () => {
    render(<Button>Reintentar</Button>);
    const btn = screen.getByRole('button', { name: 'Reintentar' });
    expect(btn.style.backgroundColor).toBe('var(--color-action-primary)');
    expect(btn.style.filter).toBe('');
  });

  it('darkens the primary button on hover through a Tailwind class', () => {
    render(<Button>Reintentar</Button>);
    expect(screen.getByRole('button', { name: 'Reintentar' })).toHaveClass(
      'hover:shadow-[inset_0_0_0_999px_rgba(0,0,0,0.12)]',
    );
  });

  it('has no brightness class, so the text does not dim on hover', () => {
    render(<Button>Reintentar</Button>);
    const classes = Array.from(screen.getByRole('button', { name: 'Reintentar' }).classList);
    expect(classes.filter((c) => c.includes('brightness'))).toEqual([]);
  });

  it('defines the action token in both themes with AA contrast against white', () => {
    const css = readFileSync(GLOBALS_CSS, 'utf8');
    const defs = [...css.matchAll(/--color-action-primary:\s*(#[0-9a-fA-F]{6});/g)].map((m) => m[1]);
    expect(defs).toHaveLength(2);
    for (const hex of defs) {
      expect(contrastWithWhite(hex)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('keeps the danger variant background and its brightening filter', () => {
    render(<Button variant="danger">Eliminar</Button>);
    const btn = screen.getByRole('button', { name: 'Eliminar' });
    expect(btn.style.backgroundColor).toBe('var(--color-mine-red)');
    expect(btn.style.filter).toBe('brightness(1.1)');
  });

  it('keeps the secondary variant background', () => {
    render(<Button variant="secondary">Cancelar</Button>);
    expect(screen.getByRole('button', { name: 'Cancelar' }).style.backgroundColor).toBe(
      'var(--color-surface-raised)',
    );
  });

  it('does not call onClick when disabled', async () => {
    const onClick = vi.fn();
    render(<Button disabled onClick={onClick}>Reintentar</Button>);
    await userEvent.click(screen.getByRole('button'));
    expect(onClick).not.toHaveBeenCalled();
  });
});
