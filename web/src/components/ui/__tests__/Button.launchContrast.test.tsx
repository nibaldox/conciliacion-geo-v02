/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Button } from '../Button';

const GLOBALS_CSS = resolve(dirname(fileURLToPath(import.meta.url)), '../../../styles/globals.css');

// Luminancia relativa sRGB (WCAG 2.x). Copiada de Button.primaryContrast.test.tsx.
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

describe('Button launch variant at rest (dark theme)', () => {
  it('paints the launch button with its base accent token, not the hover bright tone', () => {
    render(<Button variant="launch">Iniciar análisis</Button>);
    const btn = screen.getByRole('button', { name: 'Iniciar análisis' });
    expect(btn.style.backgroundColor).toBe('var(--color-accent)');
  });

  it('keeps the base inset border and glow at rest instead of the hover none shadow', () => {
    render(<Button variant="launch">Iniciar análisis</Button>);
    const btn = screen.getByRole('button', { name: 'Iniciar análisis' });
    expect(btn.style.boxShadow).not.toBe('none');
    expect(btn.style.boxShadow).toContain('var(--color-accent-bright)');
  });

  it('darkens the launch button on hover through a Tailwind class', () => {
    render(<Button variant="launch">Iniciar análisis</Button>);
    expect(screen.getByRole('button', { name: 'Iniciar análisis' })).toHaveClass('hover:-translate-y-px');
  });

  it('has no brightness class, so the text does not dim on hover', () => {
    render(<Button variant="launch">Iniciar análisis</Button>);
    const classes = Array.from(screen.getByRole('button', { name: 'Iniciar análisis' }).classList);
    expect(classes.filter((c) => c.includes('brightness'))).toEqual([]);
  });

  it('defines the accent token in both themes with AA contrast against white', () => {
    const css = readFileSync(GLOBALS_CSS, 'utf8');
    const defs = [...css.matchAll(/--color-accent:\s*(#[0-9a-fA-F]{6});/g)].map((m) => m[1]);
    expect(defs).toHaveLength(2);
    for (const hex of defs) {
      expect(contrastWithWhite(hex)).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe('Button variants that must not change (controls)', () => {
  it('keeps the primary variant on the action token with its hover class', () => {
    render(<Button>Reintentar</Button>);
    const btn = screen.getByRole('button', { name: 'Reintentar' });
    expect(btn.style.backgroundColor).toBe('var(--color-action-primary)');
    expect(btn).toHaveClass('hover:shadow-[inset_0_0_0_999px_rgba(0,0,0,0.12)]');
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

  it('keeps the launch text class and focus ring', () => {
    render(<Button variant="launch">Iniciar análisis</Button>);
    const btn = screen.getByRole('button', { name: 'Iniciar análisis' });
    expect(btn).toHaveClass('font-semibold');
    expect(btn).toHaveClass('focus-visible:ring-accent');
  });
});

describe('Button launch variant interaction (controls)', () => {
  it('starts the launch action with a mouse click', async () => {
    const onClick = vi.fn();
    render(<Button variant="launch" onClick={onClick}>Iniciar análisis</Button>);
    await userEvent.click(screen.getByRole('button', { name: 'Iniciar análisis' }));
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('starts the launch action with the keyboard', async () => {
    const onClick = vi.fn();
    render(<Button variant="launch" onClick={onClick}>Iniciar análisis</Button>);
    const btn = screen.getByRole('button', { name: 'Iniciar análisis' });
    btn.focus();
    await userEvent.keyboard('{Enter}');
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('does not call onClick when the launch button is disabled', async () => {
    const onClick = vi.fn();
    render(<Button variant="launch" disabled onClick={onClick}>Iniciar análisis</Button>);
    await userEvent.click(screen.getByRole('button', { name: 'Iniciar análisis' }));
    expect(onClick).not.toHaveBeenCalled();
  });
});
