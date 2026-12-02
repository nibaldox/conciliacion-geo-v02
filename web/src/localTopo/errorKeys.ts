/**
 * Tabla única de códigos de error de la topografía local → clave i18n (C13).
 *
 * La comparten la puerta de recarga (`LocalTopoGate`), el chat (`aiChat.ts`,
 * `ToolCallCard`), `ExportPanel`, `ProcessButton`, `ProfileView` y el aviso de
 * sincronización de `App`. Un código nuevo se agrega aquí y en los idiomas, nunca
 * en una lista local de cada componente.
 */

/** Clave del texto genérico de un fallo local sin clave propia. */
export const TOPO_GENERIC_ERROR_KEY = 'localTopo.error.generic';

const SYNC_ERROR_CODES = [
  'topo_fingerprint_mismatch',
  'cutter_version_mismatch',
  'topo_server_mesh_exists',
  'profile_body_too_large',
  'profile_batch_invalid',
  'topo_local_not_registered',
  'profile_rejected',
  'plan_grid_spec_mismatch',
  'plan_grid_invalid',
] as const;

/** Códigos locales (controlador y sincronización) sin clave propia: texto genérico. */
const GENERIC_ERROR_CODES = [
  'sync_failed',
  'non_finite_coordinates',
  'too_large',
  'aborted',
  'internal',
  'registration_failed',
  // 413 de PUT /topo/local con registro > 16 KiB. No es profile_body_too_large (ese es el
  // lote de perfiles): texto genérico a propósito.
  'register_body_too_large',
] as const;

const TOPO_ERROR_KEYS: ReadonlyMap<string, string> = new Map<string, string>([
  ['topo_profiles_missing', 'localTopo.process.blocked'],
  ['unsupported_format', 'localTopo.error.unsupported_format'],
  ['invalid_stl', 'localTopo.error.invalid_stl'],
  ['out_of_memory', 'localTopo.error.out_of_memory'],
  ['engine_unavailable', 'localTopo.error.engine_unavailable'],
  // 409 al cambiar la topografía con un proceso en curso (no hay clave propia: se
  // reutiliza el aviso de análisis en curso).
  ['process_running', 'wizard.hint_step4_running'],
  // 409 de POST /process: otra corrida tomó la sesión y esta descartó sus resultados. No hay
  // clave propia para «reemplazado»: se reutiliza «Análisis en curso…», que describe la causa
  // sin afirmar nada falso. No se usa topo_changed_during_process: su texto dice que la
  // topografía cambió.
  ['process_superseded', 'wizard.hint_step4_running'],
  // 409 de POST /process: la topografía cambió mientras corría el proceso. Texto neutro (vale
  // también con malla de servidor, sin hablar de «este equipo» ni de la huella).
  ['topo_changed_during_process', 'localTopo.error.topo_changed_during_process'],
  ...SYNC_ERROR_CODES.map((code): [string, string] => [code, `localTopo.sync.error.${code}`]),
  ...GENERIC_ERROR_CODES.map((code): [string, string] => [code, TOPO_GENERIC_ERROR_KEY]),
]);

/** Todos los códigos de la tabla (para las pruebas de paridad con los idiomas). */
export const TOPO_ERROR_CODES: readonly string[] = [...TOPO_ERROR_KEYS.keys()];

/**
 * Clave i18n que explica un código de error de la topografía local, o `null` si el
 * código no es de la tabla (el llamador usa su aviso genérico).
 */
export function topoErrorKey(code: unknown): string | null {
  if (typeof code !== 'string') return null;
  return TOPO_ERROR_KEYS.get(code) ?? null;
}

/** `detail.code` de un error de Axios (o de cualquier objeto con `response.data.detail`). */
export function topoErrorCodeOf(error: unknown): string | undefined {
  const detail = (error as { response?: { data?: { detail?: unknown } } } | null)?.response?.data
    ?.detail;
  if (!detail || typeof detail !== 'object') return undefined;
  const code = (detail as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}
