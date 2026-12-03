/**
 * Contrato C8 (T04): claves de idioma que consumen las tareas del plan de
 * evaluación de la app. Verifica existencia, valor exacto en es/en, marcadores
 * de interpolación y ausencia de voseo («Probá») en es.json.
 */

import { describe, expect, it } from 'vitest';
import en from '../en.json';
import es from '../es.json';

type Pair = [key: string, es: string, en: string];

// Claves nuevas (contrato C8).
const NEW_KEYS: Pair[] = [
  ['errorBoundary.title', 'No se pudo mostrar esta vista', 'This view could not be displayed'],
  [
    'errorBoundary.hint',
    'Las demás vistas siguen disponibles en la barra superior.',
    'The other views are still available in the top bar.',
  ],
  ['errorBoundary.retry', 'Reintentar', 'Retry'],
  ['sessionRecovery.dismiss', 'Cerrar aviso', 'Dismiss notice'],
  [
    'aiChat.notice.empty_response',
    'El modelo terminó sin responder. Intenta de nuevo o reformula la pregunta.',
    'The model finished without replying. Try again or rephrase the question.',
  ],
  [
    'shortcuts.go_view',
    'Ir a la vista: 1 Dashboard · 2 Perfiles · 3 Vista 3D · 4 Tronadura · 5 Exportar',
    'Go to view: 1 Dashboard · 2 Profiles · 3 3D view · 4 Blast · 5 Export',
  ],
  [
    'dashboard.directional.berm_non_truncated_basis',
    'en {{n}} bermas de diseño no truncadas',
    'in {{n}} non-truncated design berms',
  ],
  ['dashboard.byLevel.extra', 'Adic.', 'Extra'],
  [
    'dashboard.byLevel.extra_hint',
    'Bancos topográficos sin banco de diseño en esa cota',
    'Topography benches with no design bench at this level',
  ],
  ['profileView.table.columns.designLevel', 'Cota diseño (m)', 'Design level (m)'],
  [
    'step4.section_option_no_sector',
    '{{name}} (Az: {{azimuth}}°)',
    '{{name}} (Az: {{azimuth}}°)',
  ],
  ['ux.status_design_only', 'Diseño cargado', 'Design loaded'],
  ['ux.status_topo_only', 'Topografía cargada', 'Topography loaded'],
  [
    'export.format_excel_desc_no_blast',
    'Léeme, Resumen, Bancos, Secciones y Sector-Nivel',
    'Read me, Summary, Benches, Sections and Sector-Level',
  ],
];

// Claves cuyo valor cambia (contrato C8).
const CHANGED_KEYS: Pair[] = [
  ['profileView.table.columns.crestElevation', 'Cresta real (m)', 'Actual crest (m)'],
  ['profileView.table.columns.floor', 'Piso real (m)', 'Actual floor (m)'],
  [
    'profileView.empty.body',
    'Elige una sección en el selector de arriba para ver su perfil.',
    'Choose a section in the selector above to see its profile.',
  ],
  [
    'export.format_dxf_desc',
    'Perfiles y secciones para software CAD. No aplica filtros ni datos del proyecto.',
    'Profiles and sections for CAD software. Filters and project data do not apply.',
  ],
  [
    'ux.empty_mesh_desc',
    'Necesita la superficie de diseño y la topografía as-built (STL, OBJ, PLY o DXF) para comparar.',
    'You need the design surface and the as-built topography (STL, OBJ, PLY or DXF) to compare.',
  ],
  ['ux.empty_demo_cta', 'Probar con datos de ejemplo', 'Try with sample data'],
];

// Solo el valor en español cambia; en.json queda sin cambio.
const DEMO_TRY_SUBTITLE_ES =
  'Prueba la app con un pit sintético de 4 bancos. Sin subir nada, sin esperar al backend. Se carga al instante desde el CDN.';

function valueAt(obj: unknown, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>(
      (acc, part) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[part] : undefined),
      obj,
    );
}

function stringValues(obj: unknown): string[] {
  if (typeof obj === 'string') return [obj];
  if (obj && typeof obj === 'object') return Object.values(obj).flatMap(stringValues);
  return [];
}

describe('C8 · claves nuevas con valor exacto en es y en', () => {
  for (const [key, esValue, enValue] of NEW_KEYS) {
    it(`"${key}" existe en es.json y en.json con el valor indicado`, () => {
      expect(valueAt(es, key)).toBe(esValue);
      expect(valueAt(en, key)).toBe(enValue);
    });
  }
});

describe('C8 · claves con valor modificado en es y en', () => {
  for (const [key, esValue, enValue] of CHANGED_KEYS) {
    it(`"${key}" tiene el valor nuevo en es.json y en.json`, () => {
      expect(valueAt(es, key)).toBe(esValue);
      expect(valueAt(en, key)).toBe(enValue);
    });
  }
});

describe('C8 · demo.try_subtitle (solo es)', () => {
  it('tiene el valor nuevo en es.json, sin voseo', () => {
    expect(valueAt(es, 'demo.try_subtitle')).toBe(DEMO_TRY_SUBTITLE_ES);
  });

  it('existe en en.json', () => {
    expect(typeof valueAt(en, 'demo.try_subtitle')).toBe('string');
  });
});

describe('C8 · marcadores de interpolación', () => {
  it('step4.section_option_no_sector conserva {{name}} y {{azimuth}}', () => {
    for (const dict of [es, en]) {
      const v = valueAt(dict, 'step4.section_option_no_sector');
      expect(typeof v === 'string' && v.includes('{{name}}') && v.includes('{{azimuth}}')).toBe(true);
    }
  });

  it('dashboard.directional.berm_non_truncated_basis conserva {{n}}', () => {
    for (const dict of [es, en]) {
      const v = valueAt(dict, 'dashboard.directional.berm_non_truncated_basis');
      expect(typeof v === 'string' && v.includes('{{n}}')).toBe(true);
    }
  });
});

describe('C8 · sin voseo en es.json', () => {
  it('ningún valor de es.json contiene «Probá»', () => {
    const hits = stringValues(es).filter((v) => v.includes('Probá'));
    expect(hits).toEqual([]);
  });
});
