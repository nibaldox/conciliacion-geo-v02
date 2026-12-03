import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import es from '../../../locales/es.json';
import { KeyboardShortcutsHelp } from '../KeyboardShortcutsHelp';

const i18n = createInstance();
void i18n.init({ lng: 'es', resources: { es: { translation: es } }, initAsync: false });

function renderHelp() {
  return render(
    <I18nextProvider i18n={i18n}>
      <KeyboardShortcutsHelp />
    </I18nextProvider>,
  );
}

async function openDialog(): Promise<HTMLElement> {
  await userEvent.click(screen.getByRole('button', { name: es.shortcuts.help }));
  return screen.getByRole('dialog');
}

function rowKeys(label: HTMLElement): string[] {
  const row = label.parentElement as HTMLElement;
  return Array.from(row.querySelectorAll('kbd')).map((k) => k.textContent ?? '');
}

describe('KeyboardShortcutsHelp', () => {
  it('no muestra filas de flechas ni sus etiquetas de paso', async () => {
    renderHelp();
    const dialog = await openDialog();
    expect(within(dialog).queryByText('←')).not.toBeInTheDocument();
    expect(within(dialog).queryByText('→')).not.toBeInTheDocument();
    expect(within(dialog).queryByText(es.shortcuts.prev_step)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(es.shortcuts.next_step)).not.toBeInTheDocument();
  });

  it('muestra una sola fila con las teclas 1 a 5 y el texto de go_view', async () => {
    renderHelp();
    const dialog = await openDialog();
    const label = within(dialog).getByText(es.shortcuts.go_view);
    expect(rowKeys(label)).toEqual(['1', '2', '3', '4', '5']);
    expect(within(dialog).queryByText(es.shortcuts.go_step)).not.toBeInTheDocument();
  });

  it('conserva las filas de Acciones y el diálogo cierra con Escape', async () => {
    renderHelp();
    const dialog = await openDialog();
    expect(rowKeys(within(dialog).getByText(es.shortcuts.help))).toEqual(['?']);
    expect(rowKeys(within(dialog).getByText(es.shortcuts.close))).toEqual(['Esc']);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
