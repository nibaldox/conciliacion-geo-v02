/**
 * Thin HTTP client for the conversational AI agent chat (T5).
 *
 * The streaming endpoints (POST /ai/chat, POST /ai/chat/confirm) answer
 * NDJSON event streams and are consumed with the native fetch
 * ReadableStream API — axios does not expose a streaming body reader
 * uniformly. The base URL and the X-Session-ID header mirror
 * `api/client.ts` so routing and session handling stay consistent.
 *
 * Nothing here touches localStorage: persistence is the store's
 * concern, and only the conversation id is ever persisted.
 */
import { parseAgentEventLine, type AgentEvent } from './agentChat';
import type { QueryClient } from '@tanstack/react-query';
import client, { getSessionId } from './client';
import { isLocalMeshId } from '../localTopo/contract';
import { useSession } from '../stores/session';

export type AIModelsStatus = 'ok' | 'unavailable' | 'not_supported' | 'disabled';

export interface AIModelEntry {
  id: string;
  label?: string | null;
  tool_use?: boolean | null;
}

/**
 * Additive `chat_models` block of GET /ai/providers.
 *
 * `status` reports the discovery outcome — `ok` means LM Studio answered
 * and the list below is authoritative (an empty list means NOTHING is
 * loaded). `selected` is the server-side choice: the environment
 * override (`override`) or the only loaded instance (`auto`); it is
 * `null` when the user must choose or type an id. Absent on older
 * backends, which keep the legacy placeholder flow.
 */
export interface AIChatModelsState {
  status: AIModelsStatus;
  source: 'v1' | 'v0' | null;
  models: AIModelEntry[];
  selected: string | null;
  selected_source: 'override' | 'auto' | null;
}

export interface AIProvidersState {
  providers: string[];
  supports_tool_calls: Record<string, boolean>;
  chat_enabled: boolean;
  chat_provider: string | null;
  chat_backend_label?: string | null;
  chat_local_only: boolean;
  chat_model: string;
  chat_models?: AIChatModelsState;
}

export interface AgentUiContext {
  selected_section_id: string;
}

export interface AgentChatRequestBody {
  message: string;
  provider: string;
  model: string;
  conversation_id?: string;
  ui_context?: AgentUiContext;
}

export interface StreamCallOptions {
  signal?: AbortSignal;
}

export const LMSTUDIO_PLACEHOLDER_MODEL = 'loaded-model';

function resolveBaseUrl(): string {
  return (client.defaults.baseURL || '/api/v1').replace(/\/$/, '');
}

function sessionHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const sessionId = getSessionId();
  if (sessionId) headers['X-Session-ID'] = sessionId;
  return headers;
}

/**
 * POST /ai/chat: start (or continue) one agent turn.
 *
 * Resolves with the raw fetch Response so the caller can stream the
 * NDJSON body and read the X-Conversation-Id header.
 */
export async function sendChat(
  body: AgentChatRequestBody,
  options: StreamCallOptions = {},
): Promise<Response> {
  return fetch(`${resolveBaseUrl()}/ai/chat`, {
    method: 'POST',
    headers: sessionHeaders(),
    body: JSON.stringify(body),
    signal: options.signal,
  });
}

/**
 * POST /ai/chat/confirm: approve or deny ONE pending tool call.
 *
 * The body is EXACTLY { invocation_id, approved } — the backend rejects
 * any extra field with 422 (extra="forbid"), and the frontend must
 * never send provider, model, args or messages: the server rebuilds
 * the whole resumed turn from the claimed pending run.
 */
export async function confirmChat(
  invocationId: string,
  approved: boolean,
  options: StreamCallOptions = {},
): Promise<Response> {
  return fetch(`${resolveBaseUrl()}/ai/chat/confirm`, {
    method: 'POST',
    headers: sessionHeaders(),
    body: JSON.stringify({ invocation_id: invocationId, approved }),
    signal: options.signal,
  });
}

/** GET /ai/providers: chat feature state + tool-calling capability map. */
export async function fetchProviders(
  options: StreamCallOptions = {},
): Promise<AIProvidersState> {
  const response = await client.get<AIProvidersState>('/ai/providers', {
    signal: options.signal,
  });
  return response.data;
}

/** DELETE /ai/chat/conversation/{id}: remove the server-side conversation. */
export async function deleteConversation(
  conversationId: string,
  options: StreamCallOptions = {},
): Promise<{ deleted: boolean; pendings_invalidated?: number }> {
  const response = await client.delete<{
    deleted: boolean;
    pendings_invalidated?: number;
  }>(`/ai/chat/conversation/${encodeURIComponent(conversationId)}`, {
    signal: options.signal,
  });
  return response.data;
}

export interface SanitizedHistoryMessage {
  role: 'user' | 'assistant' | 'tool';
  content?: string;
  tools?: string[];
  ok?: boolean;
  summary?: string;
  error?: string | null;
}

export interface ConversationPending {
  invocation_id: string;
  tool_name: string;
  args_summary: string;
}

export interface ConversationHistoryResponse {
  exists: boolean;
  conversation_id?: string;
  messages?: SanitizedHistoryMessage[];
  pending?: ConversationPending | null;
}

/**
 * GET /ai/chat/conversation/{id}: sanitized history + live pending.
 *
 * The server answers the sanitized message list (no system prompt, no
 * raw tool arguments) plus the conversation's pending confirmation so
 * the UI can restore the view after a reload. Unknown and foreign ids
 * answer the SAME generic 404 {exists:false}; other failures throw so
 * the caller can silently start fresh.
 */
export async function fetchConversationHistory(
  conversationId: string,
  options: StreamCallOptions = {},
): Promise<ConversationHistoryResponse> {
  const response = await fetch(
    `${resolveBaseUrl()}/ai/chat/conversation/${encodeURIComponent(conversationId)}`,
    { headers: sessionHeaders(), signal: options.signal },
  );
  if (response.status === 404) return { exists: false };
  if (!response.ok) {
    throw new Error(`conversation_history_failed_${response.status}`);
  }
  return (await response.json()) as ConversationHistoryResponse;
}

export interface ExportDownloadInfo {
  format: string;
  filename: string;
  endpoint: string;
  contentType: string;
  query?: ExportQuery;
}

interface ExportDownloadSpec {
  endpoint: string;
  filename: string;
  contentType: string;
}

/**
 * Deterministic download coordinates per export format.
 *
 * Mirrors the REAL export surface byte for byte: the routes and media
 * types of `api/routers/export.py` and the filenames/media types the
 * frozen `export_report` handler announces
 * (`api/ai_agent_write_handlers.py`). The summary is trusted ONLY to
 * detect ok===true and the format; everything that ends up in a fetch
 * comes from this table, so a truncated or tampered summary can never
 * steer the download.
 */
const EXPORT_DOWNLOADS: Record<string, ExportDownloadSpec> = {
  excel: {
    endpoint: '/api/v1/export/excel',
    filename: 'Conciliacion_Geotecnica.xlsx',
    contentType:
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  },
  word: {
    endpoint: '/api/v1/export/word',
    filename: 'Informe_Conciliacion.docx',
    contentType:
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  },
  pdf: {
    endpoint: '/api/v1/export/pdf',
    filename: 'Informe_Ejecutivo.pdf',
    contentType: 'application/pdf',
  },
  dxf: {
    endpoint: '/api/v1/export/dxf',
    filename: 'Perfiles_3D.dxf',
    contentType: 'application/dxf',
  },
  images: {
    endpoint: '/api/v1/export/images',
    filename: 'Secciones_Imagenes.zip',
    contentType: 'application/zip',
  },
};

type ExportQueryKey = 'filters' | 'project' | 'author';

type ExportQuery = Partial<Record<ExportQueryKey, string>>;

const EXPORT_QUERY_KEYS: ReadonlyArray<ExportQueryKey> = [
  'filters',
  'project',
  'author',
];

const EXPORT_QUERY_MAX_LENGTH = 4000;

function exportSpecFor(format: string): ExportDownloadSpec | undefined {
  return Object.prototype.hasOwnProperty.call(EXPORT_DOWNLOADS, format)
    ? EXPORT_DOWNLOADS[format]
    : undefined;
}

/**
 * Keep only the query keys the export endpoints accept (filters, project,
 * author), each a string of 1..4000 characters. Unknown keys, non-strings,
 * empty and oversized values are dropped. Returns undefined when none remain.
 */
function sanitizeExportQuery(raw: unknown): ExportQuery | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const source = raw as Record<string, unknown>;
  const query: ExportQuery = {};
  for (const key of EXPORT_QUERY_KEYS) {
    const value = source[key];
    if (typeof value !== 'string') continue;
    const length = Array.from(value).length;
    if (length < 1 || length > EXPORT_QUERY_MAX_LENGTH) continue;
    query[key] = value;
  }
  return Object.keys(query).length > 0 ? query : undefined;
}

function buildExportInfo(
  format: string,
  query: ExportQuery | undefined,
): ExportDownloadInfo | null {
  const spec = exportSpecFor(format);
  if (!spec) return null;
  return query ? { format, ...spec, query } : { format, ...spec };
}

function exportQueryString(query: unknown): string {
  const safe = sanitizeExportQuery(query);
  if (!safe) return '';
  const params = new URLSearchParams();
  for (const key of EXPORT_QUERY_KEYS) {
    const value = safe[key];
    if (value !== undefined) params.append(key, value);
  }
  return `?${params.toString()}`;
}

/**
 * Read the `download` field of a tool_result event (export_report only).
 *
 * The payload is untrusted: `format` must be a key of EXPORT_DOWNLOADS and
 * the query is reduced by sanitizeExportQuery. Endpoint, filename and
 * content type always come from the table, never from the payload. Returns
 * null for an absent payload or an unknown format.
 */
export function exportDownloadFromEvent(
  download: unknown,
): ExportDownloadInfo | null {
  if (
    typeof download !== 'object' ||
    download === null ||
    Array.isArray(download)
  ) {
    return null;
  }
  const { format, query } = download as { format?: unknown; query?: unknown };
  if (typeof format !== 'string') return null;
  return buildExportInfo(format, sanitizeExportQuery(query));
}

function matchFormat(summary: string): string {
  const match = /"format"\s*:\s*"([^"]+)"/.exec(summary);
  return match?.[1] ?? '';
}

/**
 * Extract the download metadata of an export_report tool result.
 *
 * The NDJSON ToolResultEvent carries the observation ONLY as its
 * ``summary`` (the compact JSON form, truncated with "…" beyond 200
 * chars). The summary is used exclusively to detect ok===true and the
 * format: a strict JSON parse when valid, otherwise a single bounded
 * regex. Filename, endpoint and content type come EXCLUSIVELY from the
 * deterministic EXPORT_DOWNLOADS table. Returns null when the summary
 * is not a successful export observation or the format is unknown.
 */
export function extractExportDownload(
  summary: string | null,
): ExportDownloadInfo | null {
  if (!summary) return null;
  let format = '';
  try {
    const parsed = JSON.parse(summary) as Record<string, unknown>;
    if (parsed.ok !== true) return null;
    format = typeof parsed.format === 'string' ? parsed.format : '';
  } catch {
    if (!/"ok"\s*:\s*true/.test(summary)) return null;
    format = matchFormat(summary);
  }
  return buildExportInfo(format, undefined);
}

/** Aviso genérico de una descarga fallida (`ToolCallCard`). */
const DOWNLOAD_FAILED_NOTICE_KEY = 'aiChat.notice.download_failed';

/**
 * Códigos de sincronización de la topografía local con texto propio en
 * `localTopo.sync.error.<code>` (es.json). Otros códigos usan el aviso genérico.
 */
const TOPO_SYNC_ERROR_CODES: readonly string[] = [
  'topo_fingerprint_mismatch',
  'cutter_version_mismatch',
  'topo_server_mesh_exists',
  'profile_body_too_large',
  'profile_batch_invalid',
  'topo_local_not_registered',
  'profile_rejected',
  'plan_grid_spec_mismatch',
  'plan_grid_invalid',
];

/**
 * Códigos locales (motor, controlador y sincronización) sin clave propia:
 * muestran `localTopo.error.generic`, nunca el `detail.message` en español.
 */
const LOCAL_TOPO_GENERIC_ERROR_CODES: readonly string[] = [
  'sync_failed',
  'unsupported_format',
  'invalid_stl',
  'non_finite_coordinates',
  'too_large',
  'aborted',
  'internal',
  'registration_failed',
];

/**
 * Clave i18n que explica un código de error de la topografía local (exportación,
 * chat y procesamiento): `localTopo.process.blocked` para `topo_profiles_missing`,
 * `localTopo.sync.error.<code>` para los códigos de sincronización,
 * `localTopo.error.out_of_memory` / `engine_unavailable` para el motor,
 * `localTopo.error.generic` para el resto de códigos locales y `null` para
 * cualquier otro (el llamador usa su aviso genérico).
 */
export function topoExportErrorKey(code: unknown): string | null {
  if (code === 'topo_profiles_missing') return 'localTopo.process.blocked';
  if (code === 'out_of_memory') return 'localTopo.error.out_of_memory';
  if (code === 'engine_unavailable') return 'localTopo.error.engine_unavailable';
  if (typeof code !== 'string') return null;
  if (TOPO_SYNC_ERROR_CODES.includes(code)) return `localTopo.sync.error.${code}`;
  if (LOCAL_TOPO_GENERIC_ERROR_CODES.includes(code)) return 'localTopo.error.generic';
  return null;
}

/** Fallo de una descarga de exportación; `code` es el código C13/de sincronización si lo hay. */
export class ExportDownloadError extends Error {
  readonly code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.name = 'ExportDownloadError';
    this.code = code;
  }
}

/** Aviso del chat para un fallo de `downloadExportFile`. */
export function exportDownloadNoticeKey(error: unknown): string {
  const code = error instanceof ExportDownloadError ? error.code : undefined;
  return topoExportErrorKey(code) ?? DOWNLOAD_FAILED_NOTICE_KEY;
}

export interface DownloadExportOptions extends StreamCallOptions {
  /** Cliente de la aplicación (`useQueryClient()`); obligatorio con topografía local. */
  queryClient?: QueryClient;
}

/** `detail.code` de un cuerpo de error JSON del servidor, o `undefined`. */
async function serverErrorCode(response: Response): Promise<string | undefined> {
  try {
    const body = (await response.json()) as { detail?: { code?: unknown } } | null;
    const code = body?.detail?.code;
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Topografía local: sube perfiles y grilla de planta antes de exportar, con la
 * misma regla que `useExportMutation`. Perfiles en `error` o grilla con
 * `topo_fingerprint_mismatch` bloquean la descarga.
 */
async function syncLocalTopoForExport(
  queryClient: QueryClient | undefined,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (!queryClient) throw new Error('export_download_missing_query_client');
  // Import dinámico: `sync` arrastra el motor y `api/queryKeys`; solo se carga con topografía local.
  const { ensurePlanGrid, ensureProfiles } = await import('../localTopo/sync');
  const profiles = await ensureProfiles(queryClient, { signal });
  if (profiles.state === 'error') {
    const code = profiles.error?.code;
    throw new ExportDownloadError(`export_download_blocked_${code ?? 'profiles'}`, code);
  }
  const grid = await ensurePlanGrid(queryClient, { signal });
  if (grid.state === 'error' && grid.error?.code === 'topo_fingerprint_mismatch') {
    throw new ExportDownloadError('export_download_blocked_topo_fingerprint_mismatch', grid.error.code);
  }
}

/**
 * Download one export file with the session headers.
 *
 * Mirrors the app's download/blob mechanism (createObjectURL + temp
 * anchor click) used by the AIReporter markdown download, saving the
 * blob under the server-provided filename and content type.
 *
 * With a local topography (`local:<sha>` id in the session store) profiles
 * and the plan grid are synchronised first; failures throw an
 * `ExportDownloadError` whose `code` drives the notice.
 */
export async function downloadExportFile(
  info: ExportDownloadInfo,
  options: DownloadExportOptions = {},
): Promise<void> {
  if (!info.endpoint.startsWith('/')) {
    throw new Error('export_download_unsafe_endpoint');
  }
  const localTopo = isLocalMeshId(useSession.getState().topoMeshId);
  if (localTopo) {
    await syncLocalTopoForExport(options.queryClient, options.signal);
  }
  const base = resolveBaseUrl();
  const suffix = info.endpoint.replace(/^\/api\/v1/, '');
  const url = `${base}${suffix}${exportQueryString(info.query)}`;
  const headers: Record<string, string> = {};
  const sessionId = getSessionId();
  if (sessionId) headers['X-Session-ID'] = sessionId;
  const response = await fetch(url, { headers, signal: options.signal });
  if (!response.ok) {
    // Como `ExportPanel`: el código del 409 solo se lee con topografía local.
    const code = response.status === 409 && localTopo ? await serverErrorCode(response) : undefined;
    throw new ExportDownloadError(`export_download_failed_${response.status}`, code);
  }
  const blob = new Blob([await response.blob()], { type: info.contentType });
  const fileUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = fileUrl;
  anchor.download = info.filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(fileUrl);
}

/**
 * Read an NDJSON agent-event stream to completion.
 *
 * Each line is parsed with parseAgentEventLine (fail-closed): empty and
 * malformed lines are skipped, never surfaced. The optional signal
 * aborts the stream mid-flight: the reader cancels the underlying
 * stream and resolves without error, mirroring the abort semantics of
 * the report streaming hook.
 */
export async function readAgentEventStream(
  response: Response,
  onEvent: (event: AgentEvent) => void,
  options: StreamCallOptions = {},
): Promise<void> {
  const body = response.body;
  if (!body) return;
  const reader = body.getReader();
  const handleAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  options.signal?.addEventListener('abort', handleAbort, { once: true });
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      if (options.signal?.aborted) return;
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const event = parseAgentEventLine(line);
        if (event) onEvent(event);
      }
    }
    buffer += decoder.decode();
    const trailing = parseAgentEventLine(buffer);
    if (trailing) onEvent(trailing);
  } finally {
    options.signal?.removeEventListener('abort', handleAbort);
    reader.releaseLock();
  }
}

/** Extract the conversation id from a chat/confirm response, if any. */
export function conversationIdFromResponse(response: Response): string | null {
  const value = response.headers.get('X-Conversation-Id');
  return value && value.length > 0 ? value : null;
}
