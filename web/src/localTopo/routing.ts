/**
 * F2.6 — ruteo de un archivo de topografía (PLAN D-C, U4).
 *
 *  - Modo servidor o subida manual activa → 'server' (el servidor valida todo, como hoy).
 *  - `.stl` en modo local → 'local'. Si el STL es ASCII, el motor lo rechaza
 *    después con `unsupported_format` y la interfaz ofrece la subida manual.
 *  - `.obj`, `.ply`, `.dxf` en modo local → 'server'. Son subidas manuales: la
 *    interfaz debe pedir confirmación antes de enviar el archivo completo.
 *  - Otra extensión (o ninguna) en modo local → 'unsupported'.
 */

import type { TopoMode } from './contract';

export type TopoRoute = 'local' | 'server' | 'unsupported';

export interface TopoRouteOptions {
  mode: TopoMode;
  /** Interruptor manual de subida (`LocalTopoState.uploadToServer`). */
  uploadToServer: boolean;
}

const LOCAL_EXTENSIONS: ReadonlySet<string> = new Set(['.stl']);
const SERVER_UPLOAD_EXTENSIONS: ReadonlySet<string> = new Set(['.obj', '.ply', '.dxf']);

/** Extensión en minúsculas con punto; cadena vacía si no hay (o si el nombre empieza por punto). */
function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot).toLowerCase();
}

/**
 * `true` cuando el archivo va a 'server' solo porque es un formato de subida
 * manual (`.dxf`/`.obj`/`.ply`) en modo local con el interruptor apagado.
 * F5.2/F5.3 deben pedir confirmación antes de enviarlo (U4/D-C); no se puede
 * distinguir solo con `decideTopoRoute`, que devuelve 'server' en ambos casos.
 */
export function needsManualUploadConfirmation(
  file: { name: string },
  options: TopoRouteOptions,
): boolean {
  if (options.mode !== 'local' || options.uploadToServer) return false;
  return SERVER_UPLOAD_EXTENSIONS.has(extensionOf(file.name));
}

export function decideTopoRoute(file: { name: string }, options: TopoRouteOptions): TopoRoute {
  if (options.mode === 'server' || options.uploadToServer) return 'server';
  const ext = extensionOf(file.name);
  if (LOCAL_EXTENSIONS.has(ext)) return 'local';
  if (SERVER_UPLOAD_EXTENSIONS.has(ext)) return 'server';
  return 'unsupported';
}
