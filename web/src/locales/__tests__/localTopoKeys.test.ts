/**
 * Contrato C12 (W0.1): claves i18n de la topografía local, todas bajo
 * `localTopo`. Verifica que cada clave exista en es.json y en.json con el texto
 * del contrato, que ambos idiomas tengan el mismo conjunto de claves y los
 * mismos marcadores de interpolación, que toda clave con `{{count}}` tenga
 * variantes `_one` y `_other` (AGENTS.md) y que el español use «usted», sin
 * voseo ni tuteo.
 */

import { describe, expect, it } from 'vitest';
import en from '../en.json';
import es from '../es.json';

type Pair = [key: string, es: string, en: string];

// Contrato C12, texto literal.
const LOCAL_TOPO_KEYS: Pair[] = [
  [
    'localTopo.badge.local',
    'Topografía procesada en este equipo',
    'Topography processed on this computer',
  ],
  [
    'localTopo.badge.local_hint',
    'El archivo STL no se envió al servidor: solo viajaron perfiles por sección y una grilla de planta.',
    'The STL file was not sent to the server: only section profiles and a plan grid were sent.',
  ],
  [
    'localTopo.badge.server',
    'Topografía guardada en el servidor',
    'Topography stored on the server',
  ],
  [
    'localTopo.badge.needs_reload',
    'Topografía pendiente de cargar en este equipo',
    'Topography not yet loaded on this computer',
  ],
  ['localTopo.badge.fingerprint', 'Huella {{short}}', 'Fingerprint {{short}}'],
  [
    'localTopo.drop.title',
    'Topografía (se procesa en este equipo)',
    'Topography (processed on this computer)',
  ],
  [
    'localTopo.drop.hint',
    'Arrastre un STL binario o haga clic. El archivo no sale de este equipo.',
    'Drag a binary STL or click. The file never leaves this computer.',
  ],
  ['localTopo.progress.reading', 'Leyendo archivo…', 'Reading file…'],
  ['localTopo.progress.parsing', 'Procesando la malla…', 'Processing the mesh…'],
  ['localTopo.progress.hashing', 'Calculando la huella…', 'Computing the fingerprint…'],
  [
    'localTopo.progress.cutting',
    'Cortando secciones {{done}} de {{total}}',
    'Cutting sections {{done}} of {{total}}',
  ],
  [
    'localTopo.progress.uploading_profiles',
    'Enviando perfiles al servidor…',
    'Sending profiles to the server…',
  ],
  ['localTopo.progress.plan_grid', 'Generando la grilla de planta…', 'Building the plan grid…'],
  ['localTopo.ready', 'Topografía lista: {{faces}} caras', 'Topography ready: {{faces}} faces'],
  [
    'localTopo.reload.title',
    'Esta sesión usa una topografía que no está en este navegador',
    'This session uses a topography that is not in this browser',
  ],
  [
    'localTopo.reload.body',
    'Cargue de nuevo el archivo «{{name}}» (huella {{short}}). Se verificará que sea el mismo antes de continuar.',
    'Load the file “{{name}}” again (fingerprint {{short}}). It will be verified to be the same before continuing.',
  ],
  ['localTopo.reload.action', 'Cargar archivo', 'Load file'],
  [
    'localTopo.reload.mismatch',
    'El archivo no coincide con la topografía de la sesión (huella {{got}} en lugar de {{expected}}).',
    'The file does not match the session topography (fingerprint {{got}} instead of {{expected}}).',
  ],
  [
    'localTopo.reload.replace',
    'Usar este archivo y descartar los resultados',
    'Use this file and discard the results',
  ],
  [
    'localTopo.error.unsupported_format',
    'Este formato no se procesa en el navegador. Use un STL binario o suba el archivo al servidor.',
    'This format is not processed in the browser. Use a binary STL or upload the file to the server.',
  ],
  ['localTopo.error.upload_action', 'Subir al servidor', 'Upload to server'],
  [
    'localTopo.error.invalid_stl',
    'El archivo no es un STL binario válido.',
    'The file is not a valid binary STL.',
  ],
  [
    'localTopo.error.out_of_memory',
    'Memoria insuficiente en este equipo. Active la subida al servidor para procesar este archivo.',
    'Not enough memory on this computer. Enable server upload to process this file.',
  ],
  [
    'localTopo.error.engine_unavailable',
    'Este navegador no puede ejecutar el motor local. Active la subida al servidor.',
    'This browser cannot run the local engine. Enable server upload.',
  ],
  [
    'localTopo.error.generic',
    'No se pudo procesar la topografía en este equipo.',
    'The topography could not be processed on this computer.',
  ],
  [
    'localTopo.error.topo_changed_during_process',
    'La topografía cambió mientras corría el análisis; vuelva a ejecutarlo.',
    'The topography changed while the analysis was running; run it again.',
  ],
  [
    'localTopo.storage.unavailable',
    'Este navegador no permite guardar la topografía: deberá cargarla de nuevo al recargar la página.',
    'This browser cannot store the topography: you will need to load it again after reloading the page.',
  ],
  [
    'localTopo.storage.quota',
    'No hay espacio suficiente para guardar la topografía en este navegador.',
    'There is not enough space to store the topography in this browser.',
  ],
  ['localTopo.storage.clear', 'Liberar espacio', 'Free up space'],
  [
    'localTopo.upload.title',
    'Subir la topografía al servidor (opcional)',
    'Upload the topography to the server (optional)',
  ],
  [
    'localTopo.upload.hint',
    'Úselo en equipos con poca memoria o para trabajar desde otro PC. Se enviará el archivo completo.',
    'Use it on low-memory computers or to work from another PC. The whole file will be sent.',
  ],
  [
    'localTopo.upload.confirm',
    '¿Enviar la topografía completa al servidor?',
    'Send the whole topography to the server?',
  ],
  ['localTopo.upload.done', 'Topografía subida al servidor', 'Topography uploaded to the server'],
  [
    'localTopo.sync.pending_one',
    'Falta el perfil de {{count}} sección. Se calculará en este equipo.',
    'The profile for {{count}} section is missing. It will be computed on this computer.',
  ],
  [
    'localTopo.sync.pending_other',
    'Faltan perfiles de {{count}} secciones. Se calcularán en este equipo.',
    'Profiles for {{count}} sections are missing. They will be computed on this computer.',
  ],
  [
    'localTopo.sync.failed_one',
    'No se pudo calcular {{count}} sección.',
    '{{count}} section could not be computed.',
  ],
  [
    'localTopo.sync.failed_other',
    'No se pudieron calcular {{count}} secciones.',
    '{{count}} sections could not be computed.',
  ],
  [
    'localTopo.sync.error.topo_fingerprint_mismatch',
    'La topografía de este equipo no coincide con la registrada en el servidor (la huella es distinta).',
    'The topography on this computer does not match the one registered on the server (the fingerprint is different).',
  ],
  [
    'localTopo.sync.error.cutter_version_mismatch',
    'El servidor y este navegador usan versiones distintas del cortador de perfiles. Recargue la aplicación.',
    'The server and this browser use different versions of the profile cutter. Reload the application.',
  ],
  [
    'localTopo.sync.error.profile_body_too_large',
    'Un lote de perfiles supera el tamaño máximo que acepta el servidor.',
    'A batch of profiles exceeds the maximum size the server accepts.',
  ],
  [
    'localTopo.sync.error.profile_batch_invalid',
    'El servidor rechazó un lote de perfiles por no ser válido.',
    'The server rejected a batch of profiles because it was not valid.',
  ],
  [
    'localTopo.sync.error.topo_local_not_registered',
    'La sesión no tiene una topografía local registrada en el servidor.',
    'The session has no local topography registered on the server.',
  ],
  [
    'localTopo.sync.error.profile_rejected',
    'El servidor rechazó perfiles calculados en este equipo.',
    'The server rejected profiles computed on this computer.',
  ],
  [
    'localTopo.sync.error.plan_grid_spec_mismatch',
    'El servidor cambió la rejilla de la grilla de planta mientras se subía. Intente de nuevo.',
    'The server changed the plan grid layout while it was being uploaded. Try again.',
  ],
  [
    'localTopo.sync.error.plan_grid_invalid',
    'La rejilla de la grilla de planta que definió el servidor no es válida.',
    'The plan grid layout defined by the server is not valid.',
  ],
  [
    'localTopo.sync.error.topo_server_mesh_exists',
    'Ya hay una topografía guardada en el servidor para esta sesión. Reemplácela desde la zona de carga para usar la de este equipo.',
    'There is already a topography stored on the server for this session. Replace it from the upload area to use the one on this computer.',
  ],
  [
    'localTopo.process.blocked',
    'Faltan perfiles de topografía. Cargue la topografía en este equipo para continuar.',
    'Topography profiles are missing. Load the topography on this computer to continue.',
  ],
  [
    'localTopo.heatmap.preparing',
    'Preparando las estaciones del mapa de calor…',
    'Preparing the heat map stations…',
  ],
  [
    'localTopo.heatmap.missing',
    'Faltan perfiles de topografía para el mapa de calor. Cargue la topografía en este equipo.',
    'Topography profiles are missing for the heat map. Load the topography on this computer.',
  ],
  ['localTopo.recent.available', 'En este navegador', 'In this browser'],
  [
    'localTopo.recent.metadata_only',
    'Solo metadatos: cargue el archivo de nuevo',
    'Metadata only: load the file again',
  ],
  [
    'localTopo.viewer.simplified',
    'Vista simplificada de {{faces}} caras generada en este equipo',
    'Simplified view of {{faces}} faces generated on this computer',
  ],
];

const VOSEO_WORDS =
  'vos sos tenés podés querés necesitás usás elegís sabés subí cargá probá arrastrá seleccioná revisá ingresá confirmá reintentá guardá hacé decí escribí buscá tocá mirá activá intentá vení poné'.split(
    ' ',
  );
const TUTEO_WORDS = 'tú tienes puedes eres arrastra sube haz'.split(' ');

const VOSEO = new RegExp(`(?<!\\p{L})(?:${VOSEO_WORDS.join('|')})(?!\\p{L})`, 'iu');
const TUTEO = new RegExp(`(?<!\\p{L})(?:${TUTEO_WORDS.join('|')})(?!\\p{L})`, 'iu');

function valueAt(obj: unknown, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>(
      (acc, part) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[part] : undefined),
      obj,
    );
}

function stringAt(dict: unknown, key: string, label: string): string {
  const value = valueAt(dict, key);
  expect(typeof value === 'string', `key not found in ${label}: ${key}`).toBe(true);
  return typeof value === 'string' ? value : '';
}

function leafPaths(obj: unknown, prefix: string): string[] {
  if (!obj || typeof obj !== 'object') return [prefix];
  return Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) =>
    leafPaths(v, `${prefix}.${k}`),
  );
}

function localTopoLeaves(dict: unknown): string[] {
  const group = valueAt(dict, 'localTopo');
  return group && typeof group === 'object' ? leafPaths(group, 'localTopo').sort() : [];
}

function placeholders(text: string): string[] {
  return [...text.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1] ?? '').sort();
}

describe('C12 · claves localTopo con el texto del contrato', () => {
  for (const [key, esValue, enValue] of LOCAL_TOPO_KEYS) {
    it(`"${key}" existe en es.json y en.json con el texto del contrato`, () => {
      expect(stringAt(es, key, 'es.json')).toBe(esValue);
      expect(stringAt(en, key, 'en.json')).toBe(enValue);
    });
  }
});

describe('C12 · conjunto de claves', () => {
  it('es.json y en.json tienen las mismas claves bajo localTopo', () => {
    expect(localTopoLeaves(en)).toEqual(localTopoLeaves(es));
  });

  it('localTopo contiene exactamente las claves del contrato', () => {
    expect(localTopoLeaves(es)).toEqual(LOCAL_TOPO_KEYS.map(([key]) => key).sort());
  });
});

describe('C12 · marcadores de interpolación', () => {
  for (const [key] of LOCAL_TOPO_KEYS) {
    it(`"${key}" usa los mismos marcadores en es.json y en.json`, () => {
      expect(placeholders(stringAt(en, key, 'en.json'))).toEqual(
        placeholders(stringAt(es, key, 'es.json')),
      );
    });
  }
});

describe('C12 · plurales _one y _other', () => {
  const countKeys = LOCAL_TOPO_KEYS.filter(
    ([, esValue, enValue]) => esValue.includes('{{count}}') || enValue.includes('{{count}}'),
  ).map(([key]) => key);

  it('el contrato tiene claves con {{count}}', () => {
    expect(countKeys.length).toBeGreaterThan(0);
  });

  for (const key of countKeys) {
    it(`"${key}" tiene variantes _one y _other en es.json y en.json`, () => {
      const base = key.replace(/_(one|other)$/, '');
      for (const [label, dict] of [
        ['es.json', es],
        ['en.json', en],
      ] as const) {
        stringAt(dict, `${base}_one`, label);
        stringAt(dict, `${base}_other`, label);
      }
    });
  }

  it('toda variante _one tiene su _other y viceversa', () => {
    for (const dict of [es, en]) {
      const leaves = localTopoLeaves(dict);
      for (const leaf of leaves) {
        const match = /^(.*)_(one|other)$/.exec(leaf);
        if (match) {
          expect(leaves).toContain(`${match[1]}_${match[2] === 'one' ? 'other' : 'one'}`);
        }
      }
    }
  });
});

describe('C12 · español de usted, sin voseo ni tuteo', () => {
  it('ningún valor localTopo de es.json usa voseo', () => {
    const hits = LOCAL_TOPO_KEYS.map(([key]) => key).filter((key) =>
      VOSEO.test(stringAt(es, key, 'es.json')),
    );
    expect(hits).toEqual([]);
  });

  it('ningún valor localTopo de es.json usa tuteo', () => {
    const hits = LOCAL_TOPO_KEYS.map(([key]) => key).filter((key) =>
      TUTEO.test(stringAt(es, key, 'es.json')),
    );
    expect(hits).toEqual([]);
  });
});
