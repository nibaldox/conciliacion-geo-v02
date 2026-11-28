import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import es from '../../../locales/es.json';
import { SectionSelector } from '../SectionSelector';

type SectionFixture = {
  id: string;
  name: string;
  azimuth: number;
  sector: string | null | undefined;
};

const hooks = vi.hoisted(() => ({
  useSections: vi.fn(),
}));

vi.mock('../../../api/hooks', () => ({
  useSections: hooks.useSections,
}));

const i18n = createInstance();
void i18n.init({ lng: 'es', resources: { es: { translation: es } }, initAsync: false });

function renderSelector(sections: SectionFixture[]) {
  hooks.useSections.mockReturnValue({ data: sections, isLoading: false });
  return render(
    <I18nextProvider i18n={i18n}>
      <SectionSelector />
    </I18nextProvider>,
  );
}

function optionText(id: string): string {
  const option = document.querySelector<HTMLOptionElement>(`option[value="${id}"]`);
  if (!option) throw new Error(`No existe la opción con valor ${id}`);
  return option.textContent ?? '';
}

describe('SectionSelector · opción de sección', () => {
  beforeEach(() => {
    hooks.useSections.mockReset();
  });

  it('sin sector (cadena vacía) no deja guion colgante', () => {
    renderSelector([{ id: 's1', name: 'S-01', azimuth: 12.34, sector: '' }]);

    expect(optionText('s1')).toBe('S-01 (Az: 12.3°)');
  });

  it('con sector no vacío conserva el texto con sector', () => {
    renderSelector([{ id: 's1', name: 'S-01', azimuth: 12.34, sector: 'Norte' }]);

    expect(optionText('s1')).toBe('S-01 (Az: 12.3° — Norte)');
  });

  it('sector formado solo por espacios se trata como vacío', () => {
    renderSelector([{ id: 's1', name: 'S-01', azimuth: 12.34, sector: '   ' }]);

    expect(optionText('s1')).toBe('S-01 (Az: 12.3°)');
  });

  it('sector null o undefined se trata como vacío', () => {
    renderSelector([
      { id: 's1', name: 'S-01', azimuth: 12.34, sector: null },
      { id: 's2', name: 'S-02', azimuth: 7, sector: undefined },
    ]);

    expect(optionText('s1')).toBe('S-01 (Az: 12.3°)');
    expect(optionText('s2')).toBe('S-02 (Az: 7.0°)');
  });

  it('mezcla secciones con y sin sector en el mismo selector', () => {
    renderSelector([
      { id: 's1', name: 'S-01', azimuth: 12.34, sector: 'Norte' },
      { id: 's2', name: 'S-02', azimuth: 200, sector: '' },
    ]);

    expect(screen.getByRole('combobox')).toBeTruthy();
    expect(optionText('s1')).toBe('S-01 (Az: 12.3° — Norte)');
    expect(optionText('s2')).toBe('S-02 (Az: 200.0°)');
  });
});
