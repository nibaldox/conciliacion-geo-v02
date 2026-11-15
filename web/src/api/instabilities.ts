import axios from 'axios';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useSession } from '../stores/session';
import client, { getSessionId } from './client';
import type {
  InstabilityFilesResponse,
  InstabilityIssue,
  InstabilityManifestEntry,
  InstabilityOverlayResponse,
  InstabilityPreviewResponse,
  InstabilityStorageResponse,
} from './types';

/**
 * Base keys for the three read-only instability queries. The live key is
 * always `[...baseKey, sessionId]`: invalidation is scoped to the session that
 * produced the mutation and never touches another session's cache entry.
 */
export const INSTABILITY_QUERY_KEYS = {
  files: ['instability-files'],
  overlay: ['instability-overlay'],
  crossing: ['instability-crossing'],
} as const;

export interface InstabilityPreviewPayload {
  files: File[];
  manifest: InstabilityManifestEntry[];
}

export interface InstabilityApplyFilesPayload extends InstabilityPreviewPayload {
  expectedRevision?: string;
}

export interface InstabilityRemoveFilePayload {
  fileId: string;
  expectedRevision?: string;
}

export interface InstabilityClearFilesPayload {
  expectedRevision?: string;
}

export interface InstabilityErrorDetails {
  code: string;
  message: string;
  issues: InstabilityIssue[];
  retryAfterSeconds: number | null;
}

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MULTIPART_HEADERS = { 'Content-Type': 'multipart/form-data' } as const;
const DEMO_MUTATION_MESSAGE = 'Las inestabilidades no están disponibles en modo demo.';
const SESSION_MESSAGE = 'No hay una sesión canónica (X-Session-ID) para operar inestabilidades.';

interface InstabilityMutationContext {
  sessionId: string;
}

/**
 * `getSessionId()` is the established client-wide source of truth and is not a
 * reactive store value. The session store intentionally has no `sessionId`, so
 * these hooks read it at render time and the app re-renders through the normal
 * session/demo transitions. Queries keep the SID in the key, which isolates
 * sessions even when the global interceptor changes the current session.
 */
function useInstabilityQuery<T>(baseKey: readonly string[], path: string) {
  const demoMode = useSession((state) => state.demoMode);
  const sessionId = getSessionId();
  return useQuery<T | null>({
    queryKey: [...baseKey, sessionId],
    queryFn: async () => (await client.get<T>(path)).data,
    enabled: !demoMode && sessionId !== null,
    // A 503 is a real, user-visible state; never turn it into a retry loop.
    retry: false,
    // Disabled hooks expose `null` instead of inventing a CURRENT/NO snapshot.
    // Enabled queries keep the normal undefined-while-loading semantics; a new
    // session key never flashes another session's cached payload.
    placeholderData: !demoMode && sessionId !== null ? undefined : null,
  });
}

export function useInstabilityFiles() {
  return useInstabilityQuery<InstabilityFilesResponse>(INSTABILITY_QUERY_KEYS.files, '/instabilities/files');
}

export function useInstabilityOverlay() {
  return useInstabilityQuery<InstabilityOverlayResponse>(INSTABILITY_QUERY_KEYS.overlay, '/instabilities/overlay');
}

export function useInstabilityCrossing() {
  return useInstabilityQuery<InstabilityStorageResponse>(INSTABILITY_QUERY_KEYS.crossing, '/instabilities/crossing');
}

function requireCanonicalSessionId(): string {
  const sessionId = getSessionId();
  if (sessionId === null || !CANONICAL_UUID.test(sessionId)) {
    throw new Error(SESSION_MESSAGE);
  }
  return sessionId;
}

/**
 * Captured when the mutation starts (not when it succeeds), so a session
 * change while the request is in flight never invalidates the new session.
 * Throws in demo mode or without a canonical SID, before any network call.
 */
function beginInstabilityMutation(): InstabilityMutationContext {
  if (useSession.getState().demoMode) {
    throw new Error(DEMO_MUTATION_MESSAGE);
  }
  return { sessionId: requireCanonicalSessionId() };
}

function serializeManifest(manifest: readonly InstabilityManifestEntry[]): string {
  const entries = manifest.map((entry) => {
    if (entry.units !== null && !Number.isFinite(entry.units)) {
      throw new Error('Las unidades del manifiesto deben ser finitas.');
    }
    if (entry.bench_level !== null && !Number.isFinite(entry.bench_level)) {
      throw new Error('El nivel de banco del manifiesto debe ser finito.');
    }
    return { units: entry.units, bench_level: entry.bench_level };
  });
  return JSON.stringify(entries);
}

function buildInstabilityFormData(
  uploads: readonly File[],
  manifest: readonly InstabilityManifestEntry[],
  expectedRevision?: string,
): FormData {
  const form = new FormData();
  for (const file of uploads) form.append('files', file);
  form.append('manifest', serializeManifest(manifest));
  if (expectedRevision !== undefined) form.append('expected_revision', expectedRevision);
  return form;
}

function ifMatchHeaders(expectedRevision?: string): Record<string, string> {
  return expectedRevision === undefined ? {} : { 'If-Match': expectedRevision };
}

function invalidateInstabilityQueries(queryClient: QueryClient, sessionId: string): void {
  for (const baseKey of Object.values(INSTABILITY_QUERY_KEYS)) {
    void queryClient.invalidateQueries({ queryKey: [...baseKey, sessionId] });
  }
}

export function usePreviewInstabilityFiles() {
  return useMutation<InstabilityPreviewResponse, Error, InstabilityPreviewPayload, InstabilityMutationContext>({
    mutationFn: (payload) => {
      const form = buildInstabilityFormData(payload.files, payload.manifest);
      return client
        .post<InstabilityPreviewResponse>('/instabilities/preview', form, { headers: MULTIPART_HEADERS })
        .then((response) => response.data);
    },
    onMutate: () => beginInstabilityMutation(),
    // Preview neither persists files nor changes any cached read model.
    retry: false,
  });
}

export function useApplyInstabilityFiles() {
  const queryClient = useQueryClient();
  return useMutation<InstabilityFilesResponse, Error, InstabilityApplyFilesPayload, InstabilityMutationContext>({
    mutationFn: (payload) => {
      const form = buildInstabilityFormData(payload.files, payload.manifest, payload.expectedRevision);
      return client
        .put<InstabilityFilesResponse>('/instabilities/files', form, { headers: MULTIPART_HEADERS })
        .then((response) => response.data);
    },
    onMutate: () => beginInstabilityMutation(),
    onSuccess: (_data, _payload, context) => {
      invalidateInstabilityQueries(queryClient, context.sessionId);
    },
    retry: false,
  });
}

export function useRemoveInstabilityFile() {
  const queryClient = useQueryClient();
  return useMutation<InstabilityFilesResponse, Error, InstabilityRemoveFilePayload, InstabilityMutationContext>({
    mutationFn: (payload) =>
      client
        .delete<InstabilityFilesResponse>(`/instabilities/files/${encodeURIComponent(payload.fileId)}`, {
          headers: ifMatchHeaders(payload.expectedRevision),
        })
        .then((response) => response.data),
    onMutate: () => beginInstabilityMutation(),
    onSuccess: (_data, _payload, context) => {
      invalidateInstabilityQueries(queryClient, context.sessionId);
    },
    retry: false,
  });
}

export function useClearInstabilityFiles() {
  const queryClient = useQueryClient();
  return useMutation<InstabilityFilesResponse, Error, InstabilityClearFilesPayload | void, InstabilityMutationContext>({
    mutationFn: (payload) =>
      client
        .delete<InstabilityFilesResponse>('/instabilities/files', {
          headers: ifMatchHeaders(payload?.expectedRevision),
        })
        .then((response) => response.data),
    onMutate: () => beginInstabilityMutation(),
    onSuccess: (_data, _payload, context) => {
      invalidateInstabilityQueries(queryClient, context.sessionId);
    },
    retry: false,
  });
}

export function useRecomputeInstabilities() {
  const queryClient = useQueryClient();
  return useMutation<InstabilityStorageResponse, Error, void, InstabilityMutationContext>({
    mutationFn: () =>
      client
        .post<InstabilityStorageResponse>('/instabilities/recompute')
        .then((response) => response.data),
    onMutate: () => beginInstabilityMutation(),
    onSuccess: (data, _variables, context) => {
      // The POST already returned the authoritative snapshot (CURRENT, STALE
      // or NOT_AVAILABLE): publish it and refresh the file revision it used.
      queryClient.setQueryData([...INSTABILITY_QUERY_KEYS.crossing, context.sessionId], data);
      void queryClient.invalidateQueries({
        queryKey: [...INSTABILITY_QUERY_KEYS.files, context.sessionId],
      });
    },
    retry: false,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readHeader(headers: unknown, name: string): unknown {
  if (!isRecord(headers)) return undefined;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name.toLowerCase()) return headers[key];
  }
  const getter = headers.get;
  if (typeof getter === 'function') {
    try {
      return (getter as (this: unknown, headerName: string) => unknown).call(headers, name);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function readRetryAfterSeconds(headers: unknown): number | null {
  const raw = readHeader(headers, 'retry-after');
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return Math.floor(raw);
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) return Number(raw.trim());
  return null;
}

function readIssues(value: unknown): InstabilityIssue[] {
  if (!Array.isArray(value)) return [];
  const issues: InstabilityIssue[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const { index, source_file: sourceFile, code, message } = item;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) continue;
    if (!(sourceFile === null || typeof sourceFile === 'string')) continue;
    if (typeof code !== 'string' || typeof message !== 'string') continue;
    issues.push({ index, source_file: sourceFile, code, message });
  }
  return issues;
}

/**
 * Normalises every instability failure into the router's typed envelope.
 * The only fallback is the global body-size middleware, which answers 413
 * with `{detail: string}` before the router can emit its own envelope.
 */
export function getInstabilityError(error: unknown): InstabilityErrorDetails {
  if (!axios.isAxiosError(error)) {
    return {
      code: 'UNKNOWN',
      message: error instanceof Error ? error.message : 'Error desconocido al operar inestabilidades.',
      issues: [],
      retryAfterSeconds: null,
    };
  }

  const response = error.response;
  const data = response?.data;
  const retryAfterSeconds = readRetryAfterSeconds(response?.headers);

  if (isRecord(data) && typeof data.code === 'string' && typeof data.message === 'string') {
    return {
      code: data.code,
      message: data.message,
      issues: readIssues(data.issues),
      retryAfterSeconds,
    };
  }

  if (response?.status === 413) {
    const detail = isRecord(data) && typeof data.detail === 'string' ? data.detail : null;
    return {
      code: 'INSTABILITY_BATCH_TOO_LARGE',
      message: detail ?? 'El lote supera el tamaño máximo permitido.',
      issues: [],
      retryAfterSeconds,
    };
  }

  return {
    code: response ? `HTTP_${response.status}` : 'NETWORK_ERROR',
    message: error.message || 'No se pudo contactar la API de inestabilidades.',
    issues: [],
    retryAfterSeconds,
  };
}
