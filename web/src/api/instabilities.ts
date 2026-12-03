import axios from 'axios';
import { useSyncExternalStore } from 'react';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useSession } from '../stores/session';
import client, { getSessionId, subscribeSessionId } from './client';
import { INSTABILITY_QUERY_KEYS } from './instabilityKeys';
import type {
  InstabilityFilesResponse,
  InstabilityIssue,
  InstabilityManifestEntry,
  InstabilityOverlayResponse,
  InstabilityPreviewResponse,
  InstabilityStorageResponse,
} from './types';

export { INSTABILITY_QUERY_KEYS } from './instabilityKeys';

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
export const INSTABILITY_SESSION_MISMATCH = 'INSTABILITY_SESSION_MISMATCH';

interface InstabilityMutationContext {
  sessionId: string;
}

function isCanonicalSessionId(sessionId: string | null): sessionId is string {
  return sessionId !== null && CANONICAL_UUID.test(sessionId);
}

/**
 * Reject a response explicitly bound to a different SID before its body is
 * returned or cached. A missing response header is accepted for legacy
 * transports that do not expose headers; a present header must match exactly.
 */
function requireSessionBoundData<T>(
  response: { data: T; headers?: unknown },
  expectedSessionId: string,
): T {
  const responseSid = readHeader(response.headers, 'x-session-id');
  if (typeof responseSid === 'string' && responseSid.length > 0 && responseSid !== expectedSessionId) {
    throw new Error(INSTABILITY_SESSION_MISMATCH);
  }
  return response.data;
}

/** Reactive read of the client-owned SID (no session-store duplication). */
function useReactiveSessionId(): string | null {
  return useSyncExternalStore(subscribeSessionId, getSessionId, getSessionId);
}

/**
 * The SID lives in the axios client (not in the Zustand session store), so
 * these hooks subscribe to it directly. A server bootstrap or a response
 * header that adopts a SID now re-renders the hooks and enables the query
 * without any parent re-render.
 *
 * Every request carries the SID captured in its query key as an explicit
 * `X-Session-ID`, and the query function forwards TanStack's abort signal, so
 * a delayed response from an old session can only populate that old session's
 * cache entry.
 */
function useInstabilityQuery<T>(baseKey: readonly string[], path: string) {
  const demoMode = useSession((state) => state.demoMode);
  const sessionId = useReactiveSessionId();
  const enabled = !demoMode && isCanonicalSessionId(sessionId);
  return useQuery<T | null>({
    queryKey: [...baseKey, sessionId],
    queryFn: async ({ signal }) => {
      if (!isCanonicalSessionId(sessionId)) throw new Error(SESSION_MESSAGE);
      const response = await client.get<T>(path, {
        headers: { 'X-Session-ID': sessionId },
        signal,
      });
      return requireSessionBoundData(response, sessionId);
    },
    enabled,
    // A 503 is a real, user-visible state; never turn it into a retry loop.
    retry: false,
    // Disabled hooks expose `null` instead of inventing a CURRENT/NO snapshot.
    // Enabled queries keep the normal undefined-while-loading semantics; a new
    // session key never flashes another session's cached payload.
    placeholderData: enabled ? undefined : null,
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
 * TanStack hands the same `mutationFnContext` object to `onMutate` and to
 * `mutationFn`. Recording the captured SID against that context gives the
 * request an identity that cannot be clobbered by another concurrent mutation
 * or by a later global session switch.
 */
const requestPlans = new WeakMap<object, InstabilityMutationContext>();

/**
 * Captured when the mutation starts (not when it succeeds), so a session
 * change while the request is in flight never invalidates the new session.
 * Throws in demo mode or without a canonical SID, before any network call.
 */
function beginInstabilityMutation(context: object): InstabilityMutationContext {
  if (useSession.getState().demoMode) {
    throw new Error(DEMO_MUTATION_MESSAGE);
  }
  const plan = { sessionId: requireCanonicalSessionId() };
  requestPlans.set(context, plan);
  return plan;
}

function requestPlan(context: object): InstabilityMutationContext {
  const plan = requestPlans.get(context);
  if (!plan) throw new Error(SESSION_MESSAGE);
  return plan;
}

function sessionHeaders(sessionId: string, extra?: Record<string, string>): Record<string, string> {
  return { ...extra, 'X-Session-ID': sessionId };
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

/**
 * Conservative local mask used while an upstream input mutation is pending.
 * A cached CURRENT snapshot must never stay visible as vigente after the user
 * changed sections/results/process/meshes/settings or reconciled benches; it is
 * converted to a STALE payload with every analysis field nulled. The previous
 * `analysis_revision`/`versions` are preserved verbatim (never fabricated) and
 * the authoritative state is obtained from the next GET.
 */
function localStaleCrossing(data: InstabilityStorageResponse): InstabilityStorageResponse {
  return {
    ...data,
    storage_state: 'STALE',
    reasons: ['LOCAL_INPUTS_CHANGED'],
    fingerprint: null,
    summary: null,
    bench_flags: null,
    crossings: null,
    row_bindings: null,
    unsampled_instability_ids: [],
    warnings: [],
  };
}

/** Hide CURRENT crossing payloads, optionally only for one captured session. */
export function maskInstabilityCrossing(queryClient: QueryClient, sessionId?: string): void {
  const queryKey = sessionId === undefined
    ? [...INSTABILITY_QUERY_KEYS.crossing]
    : [...INSTABILITY_QUERY_KEYS.crossing, sessionId];
  // Abort an in-flight GET first: a response started before the input change
  // must not write an old CURRENT snapshot back over the local mask.
  void queryClient.cancelQueries({ queryKey });
  queryClient.setQueriesData<InstabilityStorageResponse | null>({ queryKey }, (data) =>
    data && data.storage_state === 'CURRENT' ? localStaleCrossing(data) : data,
  );
}

/**
 * Invalidate the instability read models after a source mutation that already
 * invalidates other analysis dependents. Prefix invalidation is intentional:
 * only active queries refetch, and every session keeps its own key.
 */
export function invalidateInstabilityInputs(queryClient: QueryClient): void {
  for (const baseKey of Object.values(INSTABILITY_QUERY_KEYS)) {
    void queryClient.invalidateQueries({ queryKey: [...baseKey] });
  }
}

export function usePreviewInstabilityFiles() {
  return useMutation<InstabilityPreviewResponse, Error, InstabilityPreviewPayload, InstabilityMutationContext>({
    mutationFn: (payload, context) => {
      const { sessionId } = requestPlan(context);
      const form = buildInstabilityFormData(payload.files, payload.manifest);
      return client
        .post<InstabilityPreviewResponse>('/instabilities/preview', form, {
          headers: sessionHeaders(sessionId, MULTIPART_HEADERS),
        })
        .then((response) => requireSessionBoundData(response, sessionId));
    },
    onMutate: (_payload, context) => beginInstabilityMutation(context),
    // Preview neither persists files nor changes any cached read model.
    retry: false,
  });
}

export function useApplyInstabilityFiles() {
  const queryClient = useQueryClient();
  return useMutation<InstabilityFilesResponse, Error, InstabilityApplyFilesPayload, InstabilityMutationContext>({
    mutationFn: (payload, context) => {
      const { sessionId } = requestPlan(context);
      const form = buildInstabilityFormData(payload.files, payload.manifest, payload.expectedRevision);
      return client
        .put<InstabilityFilesResponse>('/instabilities/files', form, {
          headers: sessionHeaders(sessionId, MULTIPART_HEADERS),
        })
        .then((response) => requireSessionBoundData(response, sessionId));
    },
    onMutate: (_payload, context) => {
      const plan = beginInstabilityMutation(context);
      maskInstabilityCrossing(queryClient, plan.sessionId);
      return plan;
    },
    onSuccess: (_data, _payload, context) => {
      invalidateInstabilityQueries(queryClient, context.sessionId);
    },
    onError: (_error, _payload, context) => {
      if (context) invalidateInstabilityQueries(queryClient, context.sessionId);
    },
    retry: false,
  });
}

export function useRemoveInstabilityFile() {
  const queryClient = useQueryClient();
  return useMutation<InstabilityFilesResponse, Error, InstabilityRemoveFilePayload, InstabilityMutationContext>({
    mutationFn: (payload, context) => {
      const { sessionId } = requestPlan(context);
      return client
        .delete<InstabilityFilesResponse>(`/instabilities/files/${encodeURIComponent(payload.fileId)}`, {
          headers: sessionHeaders(sessionId, ifMatchHeaders(payload.expectedRevision)),
        })
        .then((response) => requireSessionBoundData(response, sessionId));
    },
    onMutate: (_payload, context) => {
      const plan = beginInstabilityMutation(context);
      maskInstabilityCrossing(queryClient, plan.sessionId);
      return plan;
    },
    onSuccess: (_data, _payload, context) => {
      invalidateInstabilityQueries(queryClient, context.sessionId);
    },
    onError: (_error, _payload, context) => {
      if (context) invalidateInstabilityQueries(queryClient, context.sessionId);
    },
    retry: false,
  });
}

export function useClearInstabilityFiles() {
  const queryClient = useQueryClient();
  return useMutation<InstabilityFilesResponse, Error, InstabilityClearFilesPayload | void, InstabilityMutationContext>({
    mutationFn: (payload, context) => {
      const { sessionId } = requestPlan(context);
      return client
        .delete<InstabilityFilesResponse>('/instabilities/files', {
          headers: sessionHeaders(sessionId, ifMatchHeaders(payload?.expectedRevision)),
        })
        .then((response) => requireSessionBoundData(response, sessionId));
    },
    onMutate: (_payload, context) => {
      const plan = beginInstabilityMutation(context);
      maskInstabilityCrossing(queryClient, plan.sessionId);
      return plan;
    },
    onSuccess: (_data, _payload, context) => {
      invalidateInstabilityQueries(queryClient, context.sessionId);
    },
    onError: (_error, _payload, context) => {
      if (context) invalidateInstabilityQueries(queryClient, context.sessionId);
    },
    retry: false,
  });
}

export function useRecomputeInstabilities() {
  const queryClient = useQueryClient();
  return useMutation<InstabilityStorageResponse, Error, void, InstabilityMutationContext>({
    mutationFn: (_variables, context) => {
      const { sessionId } = requestPlan(context);
      return client
        .post<InstabilityStorageResponse>('/instabilities/recompute', undefined, {
          headers: sessionHeaders(sessionId),
        })
        .then((response) => requireSessionBoundData(response, sessionId));
    },
    onMutate: (_variables, context) => {
      const plan = beginInstabilityMutation(context);
      maskInstabilityCrossing(queryClient, plan.sessionId);
      return plan;
    },
    onSuccess: (data, _variables, context) => {
      // The POST already returned the authoritative snapshot (CURRENT, STALE
      // or NOT_AVAILABLE): publish it and refresh the file revision it used.
      queryClient.setQueryData([...INSTABILITY_QUERY_KEYS.crossing, context.sessionId], data);
      void queryClient.invalidateQueries({
        queryKey: [...INSTABILITY_QUERY_KEYS.files, context.sessionId],
      });
    },
    onError: (_error, _variables, context) => {
      if (context) invalidateInstabilityQueries(queryClient, context.sessionId);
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
