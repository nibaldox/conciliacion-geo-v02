import { SECTION_DEPENDENT_QUERY_KEYS } from '../stores/aiChat';
import { useQuery, useQueries, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useCallback, useRef, useState } from 'react';
import client, { getSessionId } from './client';
import { invalidateInstabilityInputs, maskInstabilityCrossing } from './instabilities';
import { GEOMETRY_CONFIGURATION_VERSION } from './types';
import { useSession, DEMO_MESH_IDS, type DemoData } from '../stores/session';
import { PROCESS_MUTATION_KEY } from './queryKeys';
import { isLocalMeshId } from '../localTopo/contract';
import { getLocalTopoController } from '../localTopo/controller';
import {
  useLocalMeshContours,
  useLocalMeshInfo,
  useLocalMeshVertices,
  useLocalMeshVerticesRoi,
} from '../localTopo/hooks';
import { withHeatmapStations } from '../localTopo/heatmapStations';
import { ensurePlanGrid, ensureProfiles } from '../localTopo/sync';
import type {
  MeshInfo,
  UploadResponse,
  DxfInspectResponse,
  DxfImportReport,
  SectionResponse,
  SectionAutoParams,
  SectionCreate,
  SectionClickParams, SectionCurveParams,
  ProfileData,
  ComparisonResult,
  ProcessStatus,
  ProcessSettings,
  Tolerances,
  BenchParams,
  SettingsResponse,
  SettingsUpdate,
  VerticesResponse,
  ContourData,
  HorizontalDeviationMeshResponse,
  ReferenceLineResponse,
  BlastHolesOnProfileResponse,
  BlastCorrelationResponse,
  BlastDamageModelResponse,
  BlastUploadResponse,
  BlastHolesResponse,
  BlastSessionSummaryResponse,
  AIGenerateRequest,
  AIResponseChunk,
  AIUsageMetrics,
  ColumnDetectRequest,
  ColumnDetectResponse,
  ColumnSchemaResponse,
} from './types';

export { buildProposedComplianceQuery, useProposedCompliance } from './proposedCompliance';
export type { UseProposedComplianceResult } from './proposedCompliance';

const MIN_UPLOAD_TIMEOUT_MS = 600000;
const UPLOAD_TIMEOUT_BYTES_PER_SECOND = 100000;

function uploadTimeoutMs(fileSizeBytes: number): number {
  return Math.max(
    MIN_UPLOAD_TIMEOUT_MS,
    Math.ceil(fileSizeBytes / UPLOAD_TIMEOUT_BYTES_PER_SECOND) * 1000,
  );
}

// ─── Demo data helpers ──────────────────────────────────────
//
// When the session is in demo mode (set by useSession().loadDemo()),
// the data hooks below short-circuit and return precomputed synthetic
// data from the in-memory DemoData payload — no API calls are made.
// This is what makes the "Try demo" button work end-to-end on
// GitHub Pages with no backend running.


function isDemoMeshId(meshId: string | null | undefined): boolean {
  return meshId === DEMO_MESH_IDS.design || meshId === DEMO_MESH_IDS.topo;
}

export interface InvalidateSectionDependentsOptions {
  /**
   * Invalida `['process-status']` aunque el store siga con ids de demo.
   * Usarlo solo tras una mutación de malla confirmada por el servidor: el
   * `onSuccess` del hook corre antes que el del llamador, que es quien
   * actualiza `designMeshId`/`topoMeshId`.
   */
  force?: boolean;
}

export function invalidateSectionDependents(
  qc: QueryClient,
  { force = false }: InvalidateSectionDependentsOptions = {},
): void {
  const { demoMode, demoData, designMeshId } = useSession.getState();
  const demoActive = !force && Boolean(demoMode && demoData && isDemoMeshId(designMeshId));
  for (const queryKey of SECTION_DEPENDENT_QUERY_KEYS) {
    qc.invalidateQueries({ queryKey: [...queryKey] });
  }
  if (!demoActive) {
    qc.invalidateQueries({ queryKey: ['process-status'] });
  }
}

/**
 * Shared lifecycle for every mutation that changes the inputs of the
 * instability advisory (sections, results/reconciliation, process, meshes or
 * settings). While the mutation is pending the cached CURRENT crossing is
 * masked, and a failed mutation refreshes the authoritative GET instead of
 * leaving a locally-stale snapshot displayed as vigente.
 */
function instabilityInputLifecycle(qc: QueryClient) {
  return {
    onMutate: () => maskInstabilityCrossing(qc),
    onError: () => invalidateInstabilityInputs(qc),
  };
}

// Loop-based min/max: Math.min(...xs) spread throws RangeError past
// ~100-150K elements, and real meshes routinely exceed that.
function safeMin(xs: number[]): number {
  let m = Infinity;
  for (const v of xs) if (v < m) m = v;
  return m;
}
function safeMax(xs: number[]): number {
  let m = -Infinity;
  for (const v of xs) if (v > m) m = v;
  return m;
}


// ─── Meshes ────────────────────────────────────────────────

export function useMeshInfo(meshId: string | null) {
  const { demoMode, demoData } = useSession();
  // F4.7: ambos hooks se llaman siempre (reglas de React); solo uno queda habilitado.
  const isLocal = isLocalMeshId(meshId);
  const local = useLocalMeshInfo({ enabled: isLocal, meshId });
  const network = useQuery({
    queryKey: ['mesh', meshId, demoMode],
    queryFn: async () => {
      if (demoMode && demoData && isDemoMeshId(meshId)) {
        const kind = meshId === DEMO_MESH_IDS.design ? 'design' : 'topo';
        const v = demoData.vertices[kind];
        // Compute bounds from the (x, y, z) arrays we already have.
        const xs = v.x, ys = v.y, zs = v.z;
        return {
          id: meshId!,
          type: kind,
          n_vertices: xs.length,
          n_faces: 0,
          bounds: {
            min_x: safeMin(xs), max_x: safeMax(xs),
            min_y: safeMin(ys), max_y: safeMax(ys),
            min_z: safeMin(zs), max_z: safeMax(zs),
          },
          filename: kind === 'design' ? 'demo-design.stl' : 'demo-topo.stl',
          uploaded_at: new Date().toISOString(),
        } satisfies MeshInfo;
      }
      return client.get<MeshInfo>(`/meshes/${meshId}/info`).then(r => r.data);
    },
    enabled: !!meshId && !isLocal,
  });
  return isLocal ? local : network;
}

export function useUploadMesh() {
  const qc = useQueryClient();
  return useMutation({
    ...instabilityInputLifecycle(qc),
    mutationFn: ({ file, type }: { file: File; type: 'design' | 'topo' }): Promise<UploadResponse> => {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('type', type);
      return client.post('/meshes/upload', fd, {
        headers: { 'Content-Type': 'multipart/form-data' },
        timeout: uploadTimeoutMs(file.size),
      }).then(r => r.data);
    },
    onSuccess: (_data, variables) => {
      qc.invalidateQueries({ queryKey: ['meshes'] });
      // Una topografía subida reemplaza a la local: la barra lateral debe dejar de
      // mostrar el nombre local y «En este navegador».
      if (variables.type === 'topo') qc.invalidateQueries({ queryKey: ['recent-sessions'] });
      invalidateInstabilityInputs(qc);
      invalidateSectionDependents(qc, { force: true });
    },
  });
}

export function useInspectDxf() {
  return useMutation({
    mutationFn: ({ file, type }: { file: File; type: 'design' | 'topo' }): Promise<DxfInspectResponse> => {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('type', type);
      return client.post('/meshes/dxf/inspect', fd, {
        headers: { 'Content-Type': 'multipart/form-data' },
        timeout: uploadTimeoutMs(file.size),
      }).then((response) => response.data);
    },
  });
}

export function useConfirmDxf() {
  const qc = useQueryClient();
  return useMutation({
    ...instabilityInputLifecycle(qc),
    mutationFn: ({ uploadId, layers, units }: { uploadId: string; layers: string[]; units: number }): Promise<UploadResponse & { import_report: DxfImportReport }> =>
      client.post(`/meshes/dxf/confirm`, { upload_id: uploadId, layers, units }).then((response) => response.data),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['meshes'] });
      // La confirmación no trae el tipo de malla: puede ser la topografía que reemplaza
      // a la local, así que se invalida siempre (consulta liviana).
      qc.invalidateQueries({ queryKey: ['recent-sessions'] });
      invalidateInstabilityInputs(qc);
      invalidateSectionDependents(qc, { force: true });
    },
  });
}

export function useCancelDxf() {
  return useMutation({
    mutationFn: (uploadId: string) => client.delete(`/meshes/dxf/${uploadId}`).then((response) => response.data),
  });
}

/**
 * Malla de vértices. `step` es el presupuesto de caras: en el servidor se envía
 * tal cual (150 000 por defecto). En el camino local, sin `step` se usa el
 * presupuesto del visor 3D (`LOCAL_VIEWER_MAX_FACES`, independiente del del
 * servidor); con `step` explícito se usa ese valor (la vista en planta pide
 * `PLAN_VIEW_MAX_FACES`) y la consulta tiene su propia clave de caché.
 */
export function useMeshVertices(meshId: string | null, step?: number) {
  const { demoMode, demoData } = useSession();
  const serverStep = step ?? 150000;
  const isLocal = isLocalMeshId(meshId);
  const local = useLocalMeshVertices({ enabled: isLocal, meshId, maxFaces: step });
  const network = useQuery({
    queryKey: ['mesh-vertices', meshId, demoMode, serverStep],
    queryFn: async () => {
      if (demoMode && demoData && isDemoMeshId(meshId)) {
        const kind = meshId === DEMO_MESH_IDS.design ? 'design' : 'topo';
        return demoData.vertices[kind] satisfies VerticesResponse;
      }
      return client
        .get<VerticesResponse>(`/meshes/${meshId}/vertices`, { params: { step: serverStep } })
        .then(r => r.data);
    },
    enabled: !!meshId && !isLocal,
  });
  return isLocal ? local : network;
}

export function useMeshVerticesRoi(meshId: string | null, bounds: readonly [number, number, number, number] | null, step = 60000) {
  const { demoMode, demoData } = useSession();
  const roi: [number, number, number, number] | undefined = bounds ? [
    Math.round(bounds[0] * 100) / 100,
    Math.round(bounds[1] * 100) / 100,
    Math.round(bounds[2] * 100) / 100,
    Math.round(bounds[3] * 100) / 100,
  ] : undefined;
  const isLocal = isLocalMeshId(meshId);
  const local = useLocalMeshVerticesRoi(bounds, step, { enabled: isLocal, meshId });
  const network = useQuery({
    queryKey: ['mesh-vertices-roi', meshId, demoMode, roi, step],
    queryFn: async () => {
      if (demoMode && demoData && isDemoMeshId(meshId)) {
        return demoData.vertices.topo satisfies VerticesResponse;
      }
      const [xmin, ymin, xmax, ymax] = roi!;
      return client
        .get<VerticesResponse>(`/meshes/${meshId}/vertices/roi`, { params: { xmin, ymin, xmax, ymax, step } })
        .then((response) => response.data);
    },
    enabled: !!meshId && !isLocal && !!roi && roi.every(Number.isFinite) && roi[0] < roi[2] && roi[1] < roi[3],
  });
  return isLocal ? local : network;
}

export interface HorizontalDeviationMeshRequest {
  sector: string | null;
  bench_num?: number | null;
  longitudinal_step: number;
  vertical_step: number;
}

export function useHorizontalDeviationMesh(
  topoMeshId: string | null,
  designMeshId: string | null,
  request: HorizontalDeviationMeshRequest,
  enabled: boolean,
) {
  return useQuery({
    queryKey: ['horizontal-deviation-mesh', topoMeshId, designMeshId, request],
    queryFn: ({ signal }) => {
      const fetchMap = (config?: { signal?: AbortSignal }) => client
        .get<HorizontalDeviationMeshResponse>(`/meshes/${topoMeshId}/horizontal-deviation`, {
          params: {
            design_mesh_id: designMeshId,
            sector: request.sector,
            bench_num: request.bench_num ?? undefined,
            longitudinal_step: request.longitudinal_step,
            vertical_step: request.vertical_step,
          },
          ...config,
        })
        .then((response) => response.data);
      // Topo local: las estaciones intermedias se cortan en el navegador y se suben antes de
      // pedir el mapa (un reintento ante 409 `topo_profiles_missing`, F4.11).
      if (isLocalMeshId(topoMeshId)) {
        return withHeatmapStations(
          { sector: request.sector, longitudinalStep: request.longitudinal_step, signal },
          () => fetchMap({ signal }),
        );
      }
      return fetchMap();
    },
    enabled: enabled && !!topoMeshId && !!designMeshId && !isDemoMeshId(topoMeshId) && !isDemoMeshId(designMeshId) && request.sector !== null,
    staleTime: 60 * 1000,
    // Topo local: `withHeatmapStations` ya hace su único reintento; el `retry` del QueryClient
    // repetiría el ciclo completo de estaciones (W10-01). Se omite la clave para servidor y demo
    // (un `retry: undefined` explícito pisaría el valor por defecto del QueryClient).
    ...(isLocalMeshId(topoMeshId) ? { retry: false as const } : {}),
  });
}

export function useDeleteMesh() {
  const qc = useQueryClient();
  return useMutation({
    ...instabilityInputLifecycle(qc),
    mutationFn: async (meshId: string) => {
      if (!isLocalMeshId(meshId)) {
        return client.delete(`/meshes/${meshId}`).then(r => r.data);
      }
      // Topografía local: primero el registro del servidor (si falla se puede
      // reintentar con el motor intacto); un 404 = sin registro, ya está limpio.
      let data: unknown = null;
      try {
        data = await client.delete('/topo/local').then(r => r.data);
      } catch (error) {
        if ((error as { response?: { status?: number } } | null)?.response?.status !== 404) throw error;
      }
      await getLocalTopoController().clear();
      return data;
    },
    onSuccess: (_data, meshId) => {
      qc.invalidateQueries({ queryKey: ['meshes'] });
      invalidateInstabilityInputs(qc);
      invalidateSectionDependents(qc, { force: true });
      if (isLocalMeshId(meshId)) {
        // `horizontal-deviation-mesh` ya lo cubre `invalidateSectionDependents`; las
        // sesiones recientes cambian porque `topo_sha256` desaparece del registro.
        qc.invalidateQueries({ queryKey: ['recent-sessions'] });
      }
    },
  });
}

export function useMeshContours(meshId: string | null, interval = 15.0, resolution = 1) {
  const isLocal = isLocalMeshId(meshId);
  const local = useLocalMeshContours(interval, resolution, { enabled: isLocal, meshId });
  const network = useQuery({
    queryKey: ['mesh-contours', meshId, interval, resolution],
    queryFn: async () => {
      const data = await client
        .get<ContourData>(`/meshes/${meshId}/contours`, { params: { interval } })
        .then(r => r.data);
      if (resolution <= 1) return data;
      // Client-side decimation: the backend does not expose a resolution
      // parameter, so we stride the contour points by the chosen factor.
      return {
        ...data,
        lines: data.lines.map((line) => ({
          ...line,
          segments: line.segments.map((segment) => segment.filter((_, i) => i % resolution === 0)),
        })),
      };
    },
    enabled: !!meshId && !isLocal,
  });
  return isLocal ? local : network;
}

/**
 * Fetch reference lines (drilling/blast mesh boundaries) for the current session.
 *
 * TODO: backend endpoint `GET /api/v1/reference-lines?session_id=...` is not
 * implemented yet. The hook is stubbed to an empty response so the overlay
 * component can be built and tested now; once the endpoint exists, replace this
 * stub with a real `useQuery` call.
 */
export function useReferenceLines(_drillHardnessSessionId: string | null) {
  return {
    data: { lines: [] } satisfies ReferenceLineResponse,
    isLoading: false,
    error: null,
  };
}

export function useMeshBreaklines(meshId: string | null) {
  return useQuery({
    queryKey: ['mesh-breaklines', meshId],
    queryFn: () => client.get<ContourData>(`/meshes/${meshId}/breaklines`).then(r => r.data),
    enabled: !!meshId && !isLocalMeshId(meshId),
  });
}

// ─── Sections ──────────────────────────────────────────────

export function useSections() {
  const { demoMode, demoData, designMeshId } = useSession();
  return useQuery({
    queryKey: ['sections', demoMode, designMeshId],
    queryFn: async () => {
      // Only serve demo data if the active design mesh is actually a demo
      // mesh. If the user uploaded their own mesh while still in demo
      // mode (the flag stays sticky after loadDemo), we must hit the
      // backend so freshly generated profiles show up.
      if (demoMode && demoData && isDemoMeshId(designMeshId)) {
        return demoData.sections.map((s, i): SectionResponse => ({
          id: String(i),
          name: s.section_name,
          origin: s.origin as [number, number],
          azimuth: s.azimuth,
          length: 400,            // matches the synthetic generator
          sector: s.sector,
        }));
      }
      return client.get<SectionResponse[]>('/sections').then(r => r.data);
    },
  });
}

export function useAutoSections() {
  const qc = useQueryClient();
  return useMutation({
    ...instabilityInputLifecycle(qc),
    mutationFn: (params: SectionAutoParams) =>
      client.post<{ sections: SectionResponse[] }>('/sections/auto', params).then(r => r.data),
    onSuccess: () => invalidateSectionDependents(qc),
  });
}

export function useManualSections() {
  const qc = useQueryClient();
  return useMutation({
    ...instabilityInputLifecycle(qc),
    mutationFn: (sections: SectionCreate[]) =>
      client.post<{ sections: SectionResponse[] }>('/sections/manual', sections).then(r => r.data),
    onSuccess: () => invalidateSectionDependents(qc),
  });
}

export function useClickSection() {
  const qc = useQueryClient();
  return useMutation({
    ...instabilityInputLifecycle(qc),
    mutationFn: (params: SectionClickParams) =>
      client.post<{ section: SectionResponse; total: number }>('/sections/click', params).then(r => r.data),
    onSuccess: () => invalidateSectionDependents(qc),
  });
}

export function useFileSections() {
  const qc = useQueryClient();
  return useMutation({
    ...instabilityInputLifecycle(qc),
    mutationFn: ({ file, ...params }: { file: File; spacing: number; length: number; length_up?: number; length_down?: number; sector: string; az_mode: string }) => {
      const fd = new FormData();
      fd.append('file', file);
      Object.entries(params).forEach(([k, v]) => {
        if (v !== undefined) fd.append(k, String(v));
      });
      return client.post('/sections/from-file', fd, {
        headers: { 'Content-Type': 'multipart/form-data' },
      }).then(r => r.data);
    },
    onSuccess: () => invalidateSectionDependents(qc),
  });
}

export function useUpdateSection() {
  const qc = useQueryClient();
  return useMutation({
    ...instabilityInputLifecycle(qc),
    mutationFn: ({ id, ...data }: { id: string } & SectionCreate) =>
      client.put(`/sections/${id}`, data).then(r => r.data),
    onSuccess: () => invalidateSectionDependents(qc),
  });
}

export function useDeleteSection() {
  const qc = useQueryClient();
  return useMutation({
    ...instabilityInputLifecycle(qc),
    mutationFn: (id: string) => client.delete(`/sections/${id}`).then(r => r.data),
    onSuccess: () => invalidateSectionDependents(qc),
  });
}

export function useClearSections() {
  const qc = useQueryClient();
  return useMutation({
    ...instabilityInputLifecycle(qc),
    mutationFn: () => client.delete('/sections').then(r => r.data),
    onSuccess: () => invalidateSectionDependents(qc),
  });
}

// ─── Process ───────────────────────────────────────────────

// Definida en un módulo hoja (`queryKeys.ts`) para que `localTopo/sync.ts` no importe este archivo.
export { PROCESS_MUTATION_KEY };

export function useProcess() {
  const qc = useQueryClient();
  return useMutation({
    ...instabilityInputLifecycle(qc),
    mutationKey: PROCESS_MUTATION_KEY,
    mutationFn: async (settings: ProcessSettings & { tolerances?: Tolerances }) => {
      // Topo local: los perfiles se calculan en el navegador; se suben antes de
      // procesar. `fromProcess`: esta misma mutación ya está pendiente. Un
      // `error` de la sincronización corta aquí (ProcessButton muestra su código);
      // `skipped` sigue: el servidor decide y responde 409 `topo_profiles_missing`.
      if (isLocalMeshId(useSession.getState().topoMeshId)) {
        const sync = await ensureProfiles(qc, { fromProcess: true });
        if (sync.state === 'error' && sync.error) throw syncFailure(sync.error);
      }
      return client.post('/process', settings).then(r => r.data);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['process-status'] });
      qc.invalidateQueries({ queryKey: ['results'] });
      qc.invalidateQueries({ queryKey: ['profile'] });
      // El mapa de calor depende de la resolución y los umbrales con que se reprocesó.
      qc.invalidateQueries({ queryKey: ['horizontal-deviation-mesh'] });
      qc.invalidateQueries({ queryKey: ['export-levels'] });
      invalidateInstabilityInputs(qc);
    },
  });
}

export function useProcessStatus() {
  return useQuery<ProcessStatus>({
    queryKey: ['process-status'],
    queryFn: () => client.get<ProcessStatus>('/process/status').then(r => r.data),
    refetchInterval: (query) => {
      const data = query.state.data;
      const status = data?.status;
      return status === 'processing' || status === 'running' ? 1000 : false;
    },
  });
}

export function setDemoProcessStatus(
  qc: QueryClient,
  summary?: { n_sections: number; n_comparisons: number },
): void {
  const total = summary?.n_sections ?? 0;
  qc.setQueryData<ProcessStatus>(['process-status'], {
    status: 'complete',
    current_section: null,
    total_sections: total,
    completed_sections: total,
    n_results: summary?.n_comparisons ?? 0,
  });
}

export function setDemoSectionsCache(
  qc: QueryClient,
  demoData: DemoData,
): void {
  const { demoMode, designMeshId } = useSession.getState();
  const sections: SectionResponse[] = demoData.sections.map((s, i) => ({
    id: String(i),
    name: s.section_name,
    origin: s.origin as [number, number],
    azimuth: s.azimuth,
    length: 400,
    sector: s.sector,
  }));
  qc.setQueryData<SectionResponse[]>(
    ['sections', demoMode, designMeshId],
    sections,
  );
}

export function setDemoComparisonsCache(
  qc: QueryClient,
  demoData: DemoData,
): void {
  const { demoMode, designMeshId } = useSession.getState();
  if (!demoData.comparisons) return;
  qc.setQueryData<ComparisonResult[]>(
    ['results', undefined, demoMode, designMeshId],
    demoData.comparisons,
  );
}

function profileQueryOptions(sectionId: string | null, state: ReturnType<typeof useSession.getState>) {
  const { demoMode, demoData, designMeshId, topoMeshId } = state;
  return {
    queryKey: ['profile', sectionId, demoMode, designMeshId, topoMeshId],
    queryFn: async () => {
      // Same demo guard as useSections: only use demo data if the active
      // design mesh is a demo mesh, otherwise always hit the backend so
      // profiles the user just generated become visible.
      if (demoMode && demoData && isDemoMeshId(designMeshId) && sectionId !== null) {
        const sec = demoData.sections.find((section) => section.section_name === sectionId)
          ?? (/^\d+$/.test(sectionId) ? demoData.sections[Number(sectionId)] : undefined);
        if (!sec) throw new Error(`Demo section ${sectionId} not found`);
        return {
          section_name: sec.section_name,
          sector: sec.sector,
          origin: sec.origin,
          azimuth: sec.azimuth,
          design: sec.design_profile,
          topo: sec.topo_profile,
          reconciled_design: null,
          reconciled_topo: sec.reconciled_topo,
          benches_topo: sec.benches_topo,
        } satisfies ProfileData;
      }
      return client
        .get<ProfileData>(`/process/profiles/${sectionId}`)
        .then(r => r.data);
    },
    enabled: sectionId !== null,
  };
}

export function useProfile(sectionId: string | null) {
  return useQuery(profileQueryOptions(sectionId, useSession()));
}

export function useSectionProfiles(sectionIds: readonly string[]) {
  const state = useSession();
  return useQueries({ queries: sectionIds.map((id) => profileQueryOptions(id, state)) });
}

export function useUpdateReconciled() {
  const qc = useQueryClient();
  return useMutation({
    ...instabilityInputLifecycle(qc),
    mutationFn: ({ sectionId, benches }: { sectionId: string; benches: BenchParams[] }) =>
      client.put(`/process/results/${sectionId}/reconciled`, benches).then(r => r.data),
    onSuccess: (_, vars) => {
      qc.invalidateQueries({ queryKey: ['profile', vars.sectionId] });
      qc.invalidateQueries({ queryKey: ['results'] });
      qc.invalidateQueries({ queryKey: ['export-levels'] });
      invalidateInstabilityInputs(qc);
    },
  });
}

// ─── Blast holes (per-profile projection) ──────────────────

/**
 * Fetch the blast-hole markers projected onto a single section profile.
 *
 * Wraps `GET /process/profiles/{sectionId}/blast-holes?mesh_id=&tolerance=`.
 * The hook is gated by `enabled` so callers can tie it to
 * `filterState.showBlastHoles`; we keep the FilterState type out of this
 * module to avoid leaking the ProfileView domain into the API layer.
 *
 * Demo mode short-circuits to an empty hole list: the precomputed demo
 * payload has no blast-hole data, so we never hit the (non-existent on
 * GitHub Pages) backend.
 *
 * `staleTime` is 5 min so toggling the filter off/on does not refetch.
 */
export function useBlastHoles(
  sectionId: string | null,
  meshId: string | null,
  tolerance: number,
  enabled: boolean,
) {
  const { demoMode, demoData, designMeshId } = useSession();
  return useQuery({
    queryKey: ['blast-holes', sectionId, meshId, tolerance, demoMode, designMeshId],
    queryFn: async () => {
      if (demoMode && demoData && isDemoMeshId(designMeshId)) {
        return {
          section_id: sectionId ?? '',
          mesh_id: meshId ?? '',
          tolerance,
          holes: [],
        } satisfies BlastHolesOnProfileResponse;
      }
      return client
        .get<BlastHolesOnProfileResponse>(
          `/process/profiles/${sectionId}/blast-holes`,
          { params: { mesh_id: meshId ?? '', tolerance } },
        )
        .then(r => r.data);
    },
    enabled: enabled && sectionId !== null,
    staleTime: 5 * 60 * 1000,
  });
}

// ─── Results ───────────────────────────────────────────────

export function useResults(section?: string) {
  const { demoMode, demoData, designMeshId } = useSession();
  return useQuery({
    queryKey: ['results', section, demoMode, designMeshId],
    queryFn: async () => {
      // Same demo guard: only serve demo comparison rows if the active
      // design mesh is a demo mesh. Otherwise hit the backend so the
      // user sees comparison results they actually generated.
      if (demoMode && demoData && isDemoMeshId(designMeshId)) {
        const rows = demoData.comparisons;
        return section ? rows.filter(r => r.section === section) : rows;
      }
      return client
        .get<ComparisonResult[]>('/process/results', {
          params: section ? { section } : {},
        })
        .then(r => r.data);
    },
  });
}

// ─── Blast-hole CSV upload ─────────────────────────────────

/**
 * Upload a blast-hole CSV to `POST /blast/upload`.
 *
 * INTEGRACIÓN §5.1/§5.2 — the FormData carries the FULL v2 geometric
 * contract declared by the operator. Inclination and azimuth units are
 * INDEPENDENT (inclination_unit + azimuth_unit); the legacy angle_unit
 * is no longer used on this path. The backend refuses to compute
 * geometry without an explicit, complete and confirmed contract.
 */
export interface BlastGeometryForm {
  geometry_configuration_version: typeof GEOMETRY_CONFIGURATION_VERSION;
  geometry_user_confirmed: boolean;
  inclination_source_column: string;
  inclination_convention: 'FROM_VERTICAL' | 'DIP_FROM_HORIZONTAL';
  inclination_sign_convention: 'ABSOLUTE_VALUE' | 'NEGATIVE_IS_DOWNWARD_DIP' | 'SOURCE_DEFINED';
  inclination_unit: 'DEGREES' | 'RADIANS';
  inclination_source_rule?: string;
  azimuth_source_column: string;
  azimuth_convention:
    | 'CLOCKWISE_FROM_NORTH'
    | 'COUNTERCLOCKWISE_FROM_NORTH'
    | 'CLOCKWISE_FROM_EAST'
    | 'COUNTERCLOCKWISE_FROM_EAST';
  azimuth_unit: 'DEGREES' | 'RADIANS';
  bench_height_m?: number;
  collar_elevation_source?: 'design_surface';
  spatial_reference_confirmed?: boolean;
  column_map?: Record<string, string | null>;
  sheet_name?: string;
  date_source_column?: string;
  date_format?: 'ISO' | 'DMY' | 'MDY';
}

/**
 * Extract a structured diagnostics payload from any error raised by
 * the upload mutation. Axios stores the HTTP body in
 * ``error.response.data``; for HTTP 400 and 422 the backend returns
 * the same BlastUploadResponse shape (accepted_rows, rejected_rows,
 * event_warnings, blocking_errors, processing_summary,
 * geometry_configuration, spatial_diagnostics). Integración §5.4.
 */
export function extractBlastErrorDiagnostics(
  error: unknown,
): Partial<BlastUploadResponse> | null {
  if (!error || typeof error !== 'object') return null;
  const anyErr = error as { response?: { data?: unknown }; data?: unknown };
  const data = anyErr.response?.data ?? anyErr.data;
  if (!data || typeof data !== 'object') return null;
  const envelope = data as Record<string, unknown>;
  const detail = envelope.detail;
  if (!detail || typeof detail !== 'object') {
    return envelope as Partial<BlastUploadResponse>;
  }
  const structured = detail as Record<string, unknown>;
  if (
    'accepted_rows' in structured ||
    'rejected_rows' in structured ||
    'blocking_errors' in structured
  ) {
    return structured as Partial<BlastUploadResponse>;
  }
  return {
    accepted_rows: [],
    rejected_rows: [],
    event_warnings: [],
    blocking_errors: [{
      error_code: String(structured.error_code ?? 'HTTP_REQUEST_REJECTED'),
      message: String(structured.message ?? 'La API rechazó la solicitud.'),
      details:
        structured.details && typeof structured.details === 'object'
          ? structured.details as Record<string, unknown>
          : undefined,
    }],
    processing_summary: {},
    spatial_diagnostics: {},
  };
}

export function buildBlastUploadFormData(
  sessionId: string,
  file: File,
  geometry: BlastGeometryForm,
): FormData {
  const form = new FormData();
  form.append('file', file);
  form.append('session_id', sessionId);
  if (geometry.column_map) form.append('column_map', JSON.stringify(geometry.column_map));
  if (geometry.sheet_name) form.append('sheet_name', geometry.sheet_name);
  if (geometry.date_source_column) {
    form.append('date_source_column', geometry.date_source_column);
    if (geometry.date_format) form.append('date_format', geometry.date_format);
  }
  form.append('geometry_configuration_version', geometry.geometry_configuration_version);
  form.append('geometry_user_confirmed', String(geometry.geometry_user_confirmed));
  form.append('inclination_source_column', geometry.inclination_source_column);
  form.append('inclination_convention', geometry.inclination_convention);
  form.append('inclination_sign_convention', geometry.inclination_sign_convention);
  form.append('inclination_unit', geometry.inclination_unit);
  form.append('inclination_source_rule', geometry.inclination_source_rule ?? '');
  form.append('azimuth_source_column', geometry.azimuth_source_column);
  form.append('azimuth_convention', geometry.azimuth_convention);
  form.append('azimuth_unit', geometry.azimuth_unit);
  if (geometry.bench_height_m != null) {
    form.append('bench_height_m', String(geometry.bench_height_m));
  }
  if (geometry.collar_elevation_source) {
    form.append('collar_elevation_source', geometry.collar_elevation_source);
  }
  if (geometry.spatial_reference_confirmed != null) {
    form.append('spatial_reference_confirmed', String(geometry.spatial_reference_confirmed));
  }
  return form;
}

export function useUploadBlastCsv() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      sessionId,
      file,
      geometry,
      onUploadProgress,
    }: {
      sessionId: string;
      file: File;
      geometry: BlastGeometryForm;
      onUploadProgress?: (progress: number | null) => void;
    }) => {
      const form = buildBlastUploadFormData(sessionId, file, geometry);
      const { data } = await client.post<BlastUploadResponse>('/blast/upload', form, {
        params: { compact: true },
        headers: { 'Content-Type': 'multipart/form-data' },
        onUploadProgress: (event) => {
          const total = event.total;
          onUploadProgress?.(total && total > 0 ? Math.min(100, Math.floor((event.loaded / total) * 100)) : null);
        },
      });
      return data;
    },
    onSuccess: async () => {
      useSession.getState().setSelectedBlastHoleRowId(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['blast-holes-3d'] }),
        queryClient.invalidateQueries({ queryKey: ['blast-holes-by-session'] }),
        queryClient.invalidateQueries({ queryKey: ['blast-summary'] }),
        queryClient.invalidateQueries({ queryKey: ['blast-holes'] }),
      ]);
    },
  });
}

export function useBlastSessionSummary(sessionId: string | null) {
  return useQuery({
    queryKey: ['blast-summary', sessionId],
    queryFn: async () => {
      const { data } = await client.get<BlastSessionSummaryResponse>(
        `/blast/${sessionId}/summary`,
      );
      return data;
    },
    enabled: !!sessionId,
  });
}

/**
 * Fetch persisted blast-hole summaries for the session from
 * `GET /blast/{sessionId}/holes`. Optionally filters by `section_name`
 * when the backend supports it.
 *
 * Note: this hook is named `useBlastHolesBySession` because the legacy
 * `useBlastHoles` (per-profile projection) already exists in this file.
 */
export function useBlastHolesBySession(sessionId: string | null, sectionName?: string | null) {
  return useQuery({
    queryKey: ['blast-holes-by-session', sessionId, sectionName],
    queryFn: async () => {
      const { data } = await client.get<BlastHolesResponse>(
        `/blast/${sessionId}/holes`,
        { params: sectionName ? { section_name: sectionName } : {} },
      );
      return data;
    },
    enabled: !!sessionId,
  });
}

// ─── Blast correlation (per-section powder factor) ─────────

/**
 * Fetch per-section blast/powder-factor metrics from
 * `GET /process/blast-correlation`. The endpoint returns an empty
 * `{ rows: [] }` (HTTP 200) when the session has no wells loaded, so
 * callers must handle the empty-rows case in the UI.
 *
 * Demo mode short-circuits to an empty payload: the precomputed demo
 * bundle has no blast data, so we never hit the (non-existent on
 * GitHub Pages) backend. Mirrors the `useBlastHoles` demo guard.
 */
export function useBlastCorrelation(surveyDate?: string) {
  const { demoMode, demoData, designMeshId } = useSession();
  return useQuery<BlastCorrelationResponse>({
    queryKey: ['blast-correlation', demoMode, designMeshId, surveyDate ?? null],
    queryFn: async () => {
      if (demoMode && demoData && isDemoMeshId(designMeshId)) {
        return {
          rows: [],
          tolerance: null,
          n_sections: demoData.sections.length,
          carga: [],
          descarga: [],
        } satisfies BlastCorrelationResponse;
      }
      return client
        .get<BlastCorrelationResponse>('/process/blast-correlation', surveyDate ? { params: { survey_date: surveyDate } } : undefined)
        .then((r) => r.data);
    },
  });
}

/**
 * Fetch the fitted PF↔damage regression model from
 * `GET /process/blast-correlation/damage-model`. Returns the scatter
 * points (one per section: PF g/ton, overbreak m) and the OLS fit summary
 * (or null when the fitter reported INSUFFICIENT confidence). The endpoint
 * always returns HTTP 200 — empty case is `{ points: [], fit: null }`.
 *
 * Demo mode short-circuits to an empty payload, mirroring `useBlastCorrelation`
 * (the demo bundle has no blast data, and the backend is not reachable on
 * GitHub Pages).
 */
export function useBlastDamageModel(surveyDate?: string) {
  const { demoMode, demoData, designMeshId } = useSession();
  return useQuery<BlastDamageModelResponse>({
    queryKey: ['blast-damage-model', demoMode, designMeshId, surveyDate ?? null],
    queryFn: async () => {
      if (demoMode && demoData && isDemoMeshId(designMeshId)) {
        return {
          points: [],
          fit: null,
          x_metric: 'pf_g_per_ton',
          y_metric: 'over_break',
        } satisfies BlastDamageModelResponse;
      }
      return client
        .get<BlastDamageModelResponse>('/process/blast-correlation/damage-model', surveyDate ? { params: { survey_date: surveyDate } } : undefined)
        .then((r) => r.data);
    },
  });
}

// ─── Export ────────────────────────────────────────────────

export interface ExportFilters {
  showReconciledDesign: boolean;
  showReconciledTopo: boolean;
  showSpillAreas: boolean;
  showBlastHoles: boolean;
  blastTolerance: number;
  selectedBenchNumbers: number[];
  sector: string[];
  section: string[];
  level: string[];
  levelsBySector?: Record<string, string[]>;
}

export interface ExportLevel {
  label: string;
  elevation: number;
  min_level: number;
  max_level: number;
  n_sections: number;
  n_rows: number;
}

export interface ExportSectorLevels {
  sector: string;
  levels: ExportLevel[];
}

export interface ExportLevelsResponse {
  sectors: ExportSectorLevels[];
  warnings: string[];
}

export interface ExportProjectInfo {
  project?: string;
  author?: string;
  operation?: string;
  phase?: string;
  filters?: ExportFilters;
}

/** Outcome of an export request, surfaced to the panel for its summary note. */
export interface ExportResult {
  filename: string;
  appliedFilters: string | null;
}

function buildExportQuery(params?: ExportProjectInfo): Record<string, string> {
  const query: Record<string, string> = {};
  if (!params) return query;
  if (params.project) query.project = params.project;
  if (params.author) query.author = params.author;
  if (params.operation) query.operation = params.operation;
  if (params.phase) query.phase = params.phase;
  if (params.filters) query.filters = JSON.stringify(params.filters);
  return query;
}

function readHeader(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const bag = headers as Record<string, unknown>;
  const value = bag[name] ?? bag[name.toLowerCase()];
  return typeof value === 'string' ? value : undefined;
}

function filenameFromDisposition(header: string | undefined, fallback: string): string {
  if (!header) return fallback;
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (utf8?.[1]) return decodeURIComponent(utf8[1].trim());
  const plain = /filename="?([^";]+)"?/i.exec(header);
  if (plain?.[1]) return plain[1].trim();
  return fallback;
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function readBlobText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') return blob.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

/**
 * Con `responseType: 'blob'` el cuerpo de un 4xx llega como `Blob`. Si es JSON,
 * lo sustituye por el objeto decodificado (`response.data.detail.code` queda
 * accesible para quien muestre el error); si no, deja el error intacto.
 */
async function decodeBlobError(error: unknown): Promise<void> {
  const response = (error as { response?: { data?: unknown } } | null)?.response;
  if (!response || typeof Blob === 'undefined' || !(response.data instanceof Blob)) return;
  try {
    const parsed: unknown = JSON.parse(await readBlobText(response.data));
    if (parsed && typeof parsed === 'object') response.data = parsed;
  } catch {
    // Cuerpo que no es JSON: se conserva el Blob original.
  }
}

/** Error con la forma de axios (`response.data.detail`) para fallos de sincronización local. */
function syncFailure(detail: { code: string; message: string }): Error {
  return Object.assign(new Error(detail.message), { response: { data: { detail } } });
}

function useExportMutation(endpoint: string, defaultFilename: string, withParams = true) {
  const qc = useQueryClient();
  return useMutation<ExportResult, Error, ExportProjectInfo | void>({
    mutationFn: async (params?: ExportProjectInfo | void) => {
      // Topo local: perfiles y grilla de planta se suben antes de pedir el
      // archivo. Si algo queda sin subir, el servidor responde 409
      // `topo_profiles_missing` (se decodifica abajo) en vez de exportar a medias.
      if (isLocalMeshId(useSession.getState().topoMeshId)) {
        const sync = await ensureProfiles(qc);
        if (sync.state === 'error' && sync.error) throw syncFailure(sync.error);
        // Solo la huella distinta aborta; otros fallos de grilla degradan sin relieve (C8).
        const grid = await ensurePlanGrid(qc);
        if (grid.state === 'error' && grid.error?.code === 'topo_fingerprint_mismatch') {
          throw syncFailure(grid.error);
        }
      }
      const config = withParams
        ? { params: buildExportQuery(params as ExportProjectInfo | undefined), responseType: 'blob' as const, timeout: 600000 }
        : { responseType: 'blob' as const, timeout: 600000 };
      try {
        const r = await client.get(endpoint, config);
        const disposition = readHeader(r.headers, 'content-disposition');
        const filename = filenameFromDisposition(disposition, defaultFilename);
        downloadBlob(r.data, filename);
        const appliedFilters = readHeader(r.headers, 'x-export-filters-applied') ?? null;
        return { filename, appliedFilters };
      } catch (error) {
        await decodeBlobError(error);
        throw error;
      }
    },
  });
}

export function useExportExcel() {
  return useExportMutation('/export/excel', 'Conciliacion_Geotecnica.xlsx');
}
export function useExportWord() {
  return useExportMutation('/export/word', 'Informe_Conciliacion.docx');
}
export function useExportPdf() {
  return useExportMutation('/export/pdf', 'Informe_Ejecutivo.pdf');
}
export function useExportDxf() {
  return useExportMutation('/export/dxf', 'Perfiles_3D.dxf', false);
}
export function useExportImages() {
  return useExportMutation('/export/images', 'Secciones_Imagenes.zip');
}

export function useExportLevels() {
  const { demoMode, designMeshId, topoMeshId } = useSession();
  const hasDemoMesh = isDemoMeshId(designMeshId) || isDemoMeshId(topoMeshId);
  return useQuery<ExportLevelsResponse>({
    queryKey: ['export-levels', demoMode, designMeshId, topoMeshId],
    queryFn: () => client.get<ExportLevelsResponse>('/export/levels').then((r) => r.data),
    enabled: !hasDemoMesh,
    retry: false,
  });
}

// ─── Settings ──────────────────────────────────────────────

export function useSettings() {
  return useQuery({
    queryKey: ['settings'],
    queryFn: () => client.get<SettingsResponse>('/settings').then(r => r.data),
  });
}

export function useUpdateSettings() {
  const qc = useQueryClient();
  return useMutation({
    ...instabilityInputLifecycle(qc),
    // Accepts a full SettingsResponse or a partial SettingsUpdate so callers
    // can PATCH a single block (e.g. `{ blast: {...} }`) without resending
    // the others — the router merges only the blocks actually present.
    mutationFn: (settings: SettingsUpdate) =>
      client.put('/settings', settings).then(r => r.data),
    onSuccess: (_data, settings) => {
      qc.invalidateQueries({ queryKey: ['settings'] });
      invalidateInstabilityInputs(qc);
      // Resolución y umbrales cambian perfiles y mapa de calor: sin esto siguen sirviendo la
      // resolución anterior (staleTime del mapa). Con topo local, el refetch del mapa pasa una
      // vez por `withHeatmapStations`; invalidar no añade reintentos ni bucles.
      if (settings.process) {
        qc.invalidateQueries({ queryKey: ['horizontal-deviation-mesh'] });
        qc.invalidateQueries({ queryKey: ['profile'] });
      }
    },
  });
}

// ─── AI ────────────────────────────────────────────────────

/** Callbacks delivered by {@link useGenerateAIStream} as the NDJSON stream
 *  produced by `POST /ai/generate/stream` is parsed. */
export interface AIStreamCallbacks {
  onChunk?: (accumulated: string, chunk: AIResponseChunk) => void;
  onDone?: (fullText: string, usage: AIUsageMetrics | null, cached: boolean) => void;
  onError?: (err: unknown) => void;
}

/**
 * Stream an AI report token-by-token from `POST /ai/generate/stream`.
 *
 * Uses the native `fetch` ReadableStream API (axios does not expose a
 * streaming body reader uniformly). The session ID and base URL mirror the
 * axios client so auth/routing stay consistent. Errors are thrown in the
 * same `{ response: { status, data } }` shape `classifyError` expects so
 * callers can reuse the existing error UI.
 */
export function useGenerateAIStream() {
  const [isPending, setPending] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const stream = useCallback(async (body: AIGenerateRequest, cb: AIStreamCallbacks) => {
    setPending(true);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const base = (client.defaults.baseURL || '/api/v1').replace(/\/$/, '');
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      const sid = getSessionId();
      if (sid) headers['X-Session-ID'] = sid;
      const res = await fetch(`${base}/ai/generate/stream`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        const detail = await res.json().catch(() => ({} as { detail?: string }));
        throw { response: { status: res.status, data: detail } };
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let full = '';
      let usage: AIUsageMetrics | null = null;
      let cached = false;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          const chunk = JSON.parse(trimmed) as AIResponseChunk;
          if (chunk.cached) cached = true;
          if (chunk.usage) usage = chunk.usage;
          if (chunk.content) {
            full += chunk.content;
            cb.onChunk?.(full, chunk);
          }
          if (chunk.finish_reason === 'error') {
            throw { response: { status: 502, data: { detail: chunk.content } } };
          }
        }
      }
      cb.onDone?.(full, usage, cached);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') return;
      cb.onError?.(err);
    } finally {
      setPending(false);
      abortRef.current = null;
    }
  }, []);

  const cancel = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setPending(false);
  }, []);

  return { stream, cancel, isPending };
}


export function useCurveSection() {
  const queryClient = useQueryClient();
  return useMutation({
    ...instabilityInputLifecycle(queryClient),
    mutationFn: async (params: SectionCurveParams) => {
      const { demoMode, demoData, designMeshId } = useSession.getState();
      // Only skip the API call if the user is actually using demo meshes
      // (the demo data is loaded client-side from demoData, so a real
      // POST would 404 on the backend). If the user uploaded their own
      // meshes while still in demo mode (the flag stays sticky), the
      // POST must proceed so we hit the real backend pipeline.
      if (demoMode && demoData && isDemoMeshId(designMeshId)) return;
      await client.post('/sections/curve', params);
    },
    onSuccess: () => {
      invalidateSectionDependents(queryClient);
    },
  });
}

// ─── Column mapping (schema-agnostic CSV/Excel ingest) ───────

/**
 * GET /mapping/schema
 *
 * Returns the canonical blast-hole schema (20 fields, 6 required) from
 * `core.column_mapping.py`. Cached aggressively (5 min staleTime) so
 * the modal does not refetch on every remount; the schema never
 * changes during a session.
 */
export function useMappingSchema() {
  return useQuery({
    queryKey: ['mapping', 'schema'],
    queryFn: () =>
      client.get<ColumnSchemaResponse>('/mapping/schema').then((r) => r.data),
    staleTime: 5 * 60 * 1000,
  });
}

/**
 * POST /mapping/detect
 *
 * Wraps the auto-detect endpoint and exposes it as a `useMutation` so
 * the ColumnMapper modal can call it imperatively once the source
 * columns are known (i.e. after `useUploadBlastCsv` succeeds — at
 * that point we POST the parsed headers and receive a suggested
 * mapping per canonical field plus per-field confidence
 * (`exact` | `fuzzy` | `unmatched`).
 *
 * Returns the `useMutation` handle so the caller can drive loading
 * states via `isPending` / `isError` / `data`.
 */
export function useDetectColumnMapping() {
  return useMutation({
    mutationFn: (body: ColumnDetectRequest) =>
      client
        .post<ColumnDetectResponse>('/mapping/detect', body)
        .then((r) => r.data),
  });
}

// ---------------------------------------------------------------------------
// Phase 2 — blast energy simulation
//
// useCreateBlastSimulation wraps POST /blast/simulations and surfaces the
// structured error body the backend emits on HTTP 400/422 so the UI can
// render precise diagnostics instead of a bare string.
// ---------------------------------------------------------------------------

export interface SimulationErrorDiagnostics {
  error_code: string;
  message: string;
  details: Record<string, unknown>;
  blocking_errors?: import('./types').BlockingError[];
}

export function extractSimulationErrorDiagnostics(
  error: unknown,
): SimulationErrorDiagnostics | null {
  if (!error || typeof error !== 'object') return null;
  // Axios-shaped error.
  const resp = (error as { response?: { data?: unknown }; data?: unknown }).response ?? error;
  const data = (resp as { data?: unknown }).data ?? resp;
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  // FastAPI HTTPException wraps the payload under `detail`.
  const detail = (d.detail ?? d) as Record<string, unknown>;
  if (!detail || typeof detail !== 'object') return null;
  if (typeof detail.error_code !== 'string') return null;
  return {
    error_code: detail.error_code as string,
    message: (detail.message as string) ?? '',
    details: (detail.details as Record<string, unknown>) ?? {},
    blocking_errors: detail.blocking_errors as import('./types').BlockingError[] | undefined,
  };
}

export function useCreateBlastSimulation() {
  return useMutation({
    mutationFn: (body: import('./types').SimulationCreateRequest) =>
      client
        .post<import('./types').SimulationCreateResponse>('/blast/simulations', body)
        .then((r) => r.data),
  });
}

export function useBlastDefinitions() {
  return useQuery({
    queryKey: ['blast-definitions'],
    queryFn: async () => (await client.get<import('./types').BlastDefinitions>('/blast/definitions')).data,
    staleTime: Infinity,
  });
}
