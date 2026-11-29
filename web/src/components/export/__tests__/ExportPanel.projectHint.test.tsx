import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { type ReactElement } from 'react';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import es from '../../../locales/es.json';
import en from '../../../locales/en.json';

const { mockGet } = vi.hoisted(() => ({
  mockGet: vi.fn(),
}));

vi.mock('../../../api/client', () => ({
  default: {
    get: (...args: unknown[]) => mockGet(...args),
    post: vi.fn(async () => ({ data: {} })),
    put: vi.fn(async () => ({ data: {} })),
    delete: vi.fn(async () => ({ data: {} })),
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'es' } }),
}));

import { ExportPanel } from '../ExportPanel';
import { DEMO_MESH_IDS, useSession } from '../../../stores/session';

const NEW_NOTE_KEY = 'export.project_info_below_hint';
const ORIGINAL_HINT_KEY = 'export.project_info_hint';

function renderWith(ui: ReactElement, qc: QueryClient) {
  return render(
    <QueryClientProvider client={qc}>{ui}</QueryClientProvider>,
  );
}

describe('ExportPanel — pista de datos del proyecto junto a los botones (T17)', () => {
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mockGet.mockReset();
    mockGet.mockResolvedValue({ data: new Blob(['x']) });
    useSession.getState().reset();
  });

  afterEach(() => {
    useSession.getState().reset();
  });

  it('muestra la nota nueva una sola vez, justo después de la lista de botones y antes del bloque de datos', () => {
    renderWith(<ExportPanel />, qc);

    expect(screen.queryAllByText(NEW_NOTE_KEY)).toHaveLength(1);

    const actions = screen.getByTestId('export-actions');
    const note = screen.getByTestId('export-project-info-hint');
    const title = screen.getByText('export.title');

    expect(note).toHaveTextContent(NEW_NOTE_KEY);
    expect(actions.nextElementSibling).toBe(note);
    expect(actions.contains(note)).toBe(false);
    expect(note.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(note.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('conserva la pista original junto a los campos del proyecto, sin moverla', () => {
    renderWith(<ExportPanel />, qc);

    const hint = screen.getAllByText(ORIGINAL_HINT_KEY);
    expect(hint).toHaveLength(1);

    const title = screen.getByText('export.title');
    const projectSection = title.closest('section');
    expect(projectSection).not.toBeNull();
    expect(projectSection!.contains(hint[0])).toBe(true);
    expect(title.compareDocumentPosition(hint[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(projectSection!.querySelector('[data-testid="export-project-info-hint"]')).toBeNull();
  });

  it('mantiene la lista de botones antes del bloque de datos y el primer campo después del título', () => {
    renderWith(<ExportPanel />, qc);

    const actions = screen.getByTestId('export-actions');
    const title = screen.getByText('export.title');
    expect(actions.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const [firstInput] = screen.getAllByRole('textbox');
    expect(title.compareDocumentPosition(firstInput) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('muestra la nota nueva también en modo demo, donde los botones están deshabilitados', () => {
    useSession.setState({
      demoMode: true,
      designMeshId: DEMO_MESH_IDS.design,
      topoMeshId: DEMO_MESH_IDS.topo,
    });

    renderWith(<ExportPanel />, qc);

    expect(screen.getByTestId('export-demo-notice')).toBeInTheDocument();
    expect(screen.queryAllByText(NEW_NOTE_KEY)).toHaveLength(1);

    const actions = screen.getByTestId('export-actions');
    const note = screen.getByTestId('export-project-info-hint');
    expect(actions.nextElementSibling).toBe(note);
  });
});

describe('ExportPanel — textos reales de la nota de Proyecto (T17-r2)', () => {
  const ES_NOTE = 'Para incluir los datos de abajo en los informes exportados, completa el campo «Proyecto».';
  const EN_NOTE = 'To include the details below in exported reports, fill in the “Project” field.';

  it('el recurso real es/export.project_info_below_hint exige completar el campo «Proyecto»', () => {
    expect(es.export.project_info_below_hint).toBe(ES_NOTE);
  });

  it('el recurso real en/export.project_info_below_hint exige completar el campo “Project”', () => {
    expect(en.export.project_info_below_hint).toBe(EN_NOTE);
  });

  it('la nota nombra el rótulo real del campo de proyecto en cada idioma', () => {
    expect(es.export.project).toBe('Proyecto');
    expect(en.export.project).toBe('Project');
    expect(es.export.project_info_below_hint).toContain(`«${es.export.project}»`);
    expect(en.export.project_info_below_hint).toContain(`“${en.export.project}”`);
  });
});
