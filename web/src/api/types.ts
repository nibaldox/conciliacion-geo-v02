// Enums
export type MeshType = 'design' | 'topo';

// Mesh schemas
export interface MeshInfo {
  id: string;
  type: MeshType;
  n_vertices: number;
  n_faces: number;
  bounds: Record<string, number>;
  filename: string;
  uploaded_at: string;
  import_report?: DxfImportReport | null;
}

export interface UploadResponse {
  mesh_id: string;
  n_vertices: number;
  n_faces: number;
  bounds: Record<string, number>;
  import_report?: DxfImportReport | null;
}

export interface DxfLayerSummary {
  name: string;
  n_faces: number;
  n_vertices: number;
  bounds: { xmin: number; xmax: number; ymin: number; ymax: number; zmin: number; zmax: number } | null;
  entity_counts: Record<string, number>;
}

export interface DxfInspectResponse {
  upload_id: string;
  filename: string;
  type: MeshType;
  expires_at: number;
  declared_units: number;
  layers: DxfLayerSummary[];
  entity_counts: Record<string, number>;
  warnings: string[];
  importer_version: string;
}

export interface DxfImportReport {
  selected_layers: string[];
  declared_units: number;
  confirmed_units: number | null;
  scale_factor: number;
  importer_version: string;
  entity_counts: Record<string, number>;
  warnings: string[];
  discarded_faces: number;
}

// Section schemas
export interface SectionCreate {
  name?: string;
  origin: [number, number];
  azimuth: number;
  length: number;
  length_up?: number;
  length_down?: number;
  sector?: string;
}

export interface SectionResponse {
  id: string;
  name: string;
  origin: [number, number];
  azimuth: number;
  length: number;
  length_up?: number | null;
  length_down?: number | null;
  sector: string;
}

export interface SectionAutoParams {
  start: [number, number];
  end: [number, number];
  n_sections?: number;
  length?: number;
  length_up?: number;
  length_down?: number;
  sector?: string;
  az_method?: 'perpendicular' | 'fixed' | 'local_slope';
  fixed_az?: number;
}

export interface SectionFromFileParams {
  spacing: number;
  length: number;
  length_up?: number;
  length_down?: number;
  sector: string;
  az_mode: 'perpendicular' | 'local_slope';
}

export interface SectionCurveParams {
  points: [number, number][] | number[][];
  spacing?: number;
  length?: number;
  length_up?: number;
  length_down?: number;
  sector?: string;
}

export interface SectionClickParams {
  origin: [number, number];
  length?: number;
  length_up?: number;
  length_down?: number;
  sector?: string;
  az_mode?: 'auto' | 'manual';
  azimuth?: number;
}

// Process schemas


export interface ProcessSettings {
  resolution: number;
  face_threshold: number;
  berm_threshold: number;
}

export interface Tolerances {
  bench_height: Record<string, number>;
  face_angle: Record<string, number>;
  berm_width: Record<string, number>;
  inter_ramp_angle: Record<string, number>;
  overall_angle: Record<string, number>;
  crest_toe_deviation?: Record<string, number>;
}

/**
 * Per-session drill & blast tunables. Mirrors the backend
 * `BlastSettingsSchema` (`api/schemas.py`) and the `core.config.BlastDefaults`
 * singleton. `rock_density_tm3` (ρ, ton/m³) drives the per-mass powder factor
 * (`pf_g_per_ton`); `height_fallback_m` is the vertical height used when the
 * real hole geometry is missing. `sector_density` is an optional `{sector: rho}`
 * map keyed by the section's `sector` (geotechnical domain); a section whose
 * sector is present uses that ρ instead of the global `rock_density_tm3`.
 */
export interface BlastSettings {
  rock_density_tm3: number;
  height_fallback_m: number;
  sector_density?: Record<string, number>;
}

export interface BenchParams {
  bench_number: number;
  crest_elevation: number;
  crest_distance: number;
  toe_elevation: number;
  toe_distance: number;
  bench_height: number;
  face_angle: number;
  berm_width: number;
  is_ramp: boolean;
  floor_elevation?: number;
}

export interface ExtractionResult {
  section_name: string;
  sector: string;
  benches: BenchParams[];
  inter_ramp_angle: number;
  overall_angle: number;
  floor_elevation?: number | null;
  crest_elevation_max?: number | null;
}

export interface ProfileData {
  section_name: string;
  sector: string;
  origin: number[];
  azimuth: number;
  design?: { distances: number[]; elevations: number[] } | null;
  topo?: { distances: number[]; elevations: number[] } | null;
  reconciled_design?: { distances: number[]; elevations: number[] } | null;
  reconciled_topo?: { distances: number[]; elevations: number[] } | null;
  reconciled_design_legacy?: { distances: number[]; elevations: number[] } | null;
  reconciled_topo_legacy?: { distances: number[]; elevations: number[] } | null;
  horizontal_deviation?: HorizontalDeviationProfile | null;
  benches_topo?: BenchParams[] | null;
  benches_design?: BenchParams[] | null;
  floor_elevation?: number | null;
  crest_elevation_max?: number | null;
  profile_warnings?: { design?: string[]; topo?: string[] } | null;
}

export type HorizontalDeviationCategory =
  | 'within_tolerance'
  | 'overbreak_minor'
  | 'overbreak_moderate'
  | 'overbreak_severe'
  | 'underbreak_minor'
  | 'underbreak_moderate'
  | 'underbreak_severe'
  | 'unmeasured'
  | 'unassessed';

export type HorizontalDeviationStatus =
  | 'measured'
  | 'missing'
  | 'ambiguous'
  | 'horizontal_segment'
  | 'unassessed'
  | 'unmeasured'
  | string;

export interface HorizontalDeviationThresholds {
  within: number;
  moderate: number;
  severe: number;
}

export interface HorizontalDeviationProfilePoint {
  distance: number | null;
  elevation: number | null;
  deviation: number | null;
  value?: number | null;
  unit?: string;
  category: HorizontalDeviationCategory | string;
  design_bench_num: number | null;
  status: HorizontalDeviationStatus;
  source?: string;
  assumptions?: string[];
  warnings?: string[];
}

export interface HorizontalDeviationSample {
  design_bench_num: number;
  height_above_toe: number | null;
  toe_elevation?: number | null;
  elevation: number | null;
  reference_elevation: number | null;
  design_distance: number | null;
  topo_distance: number | null;
  deviation: number | null;
  value?: number | null;
  unit?: string;
  category: HorizontalDeviationCategory | string;
  status: HorizontalDeviationStatus;
  source?: string;
  assumptions?: string[];
  warnings?: string[];
}

export interface HorizontalDeviationSummary {
  measured: number;
  total: number;
  within_percent: number | null;
  max_abs_deviation: number | null;
}

export interface HorizontalDeviationProfile {
  unit: 'm' | string;
  method: 'horizontal_at_equal_elevation' | string;
  direction: 'positive_overbreak_negative_underbreak' | string;
  thresholds: HorizontalDeviationThresholds;
  points: HorizontalDeviationProfilePoint[];
  samples: HorizontalDeviationSample[];
  summary: HorizontalDeviationSummary;
  warnings: string[];
}

export interface HorizontalDeviationMeshCell {
  deviation_m: number | null;
  value?: number | null;
  unit?: string;
  category: HorizontalDeviationCategory | string;
  status: HorizontalDeviationStatus;
  station_m: number;
  elevation_m: number;
  bench_num?: number;
  source?: string;
  assumptions?: string[];
  warnings?: string[];
}

export interface HorizontalDeviationMeshResponse {
  vertices: { x: number[]; y: number[]; z: number[] };
  faces: number[][];
  cell_index_by_face: number[];
  cells: HorizontalDeviationMeshCell[];
  unit: 'm' | string;
  method: 'horizontal_at_equal_elevation' | string;
  direction: 'positive_overbreak_negative_underbreak' | string;
  thresholds: HorizontalDeviationThresholds;
  resolution: { longitudinal_step: number; vertical_step: number };
  effective_resolution?: {
    longitudinal_step_min: number | null;
    longitudinal_step_max: number | null;
    vertical_step_min: number | null;
    vertical_step_max: number | null;
  };
  summary: HorizontalDeviationSummary;
  warnings: string[];
  assumptions?: string[];
  sector: string;
  bench_num: number | null;
  /**
   * Quién apoya el parche sobre la topografía. Su ausencia equivale a `'mesh'` (payload heredado:
   * `vertices.z` ya viene apoyado en el servidor). Con `'client'` (topografía local) `vertices.z = 0`
   * es un marcador y el visor lo sustituye por la cota de su malla más `drape_lift_m`.
   */
  drape_source?: 'mesh' | 'plan_grid' | 'client';
  /** Elevación del parche sobre la superficie (m); solo con `drape_source: 'client'`. */
  drape_lift_m?: number;
}

export type MatchType = 'MATCH' | 'MISSING' | 'EXTRA';

export interface ComparisonResult {
  sector: string;
  section: string;
  bench_num: number;
  bench_num_topo?: number | null;
  type: MatchType;
  level: string;
  level_nominal?: string | null;
  height_design: number | null;
  height_real: number | null;
  height_dev: number | null;
  height_status: string;
  angle_design: number | null;
  angle_real: number | null;
  angle_dev: number | null;
  angle_status: string;
  berm_design: number | null;
  berm_real: number | null;
  berm_min: number | null;
  berm_status: string;
  spill_width?: number | null;
  effective_berm?: number | null;
  delta_crest: number | null;
  delta_toe: number | null;
  bench_score?: number | null;
  section_score?: number | null;
  height_score?: number | null;
  angle_score?: number | null;
  berm_score?: number | null;
  berm_dev?: number | null;
  section_status?: string | null;
  effective_berm_status?: string | null;
  berm_remnant_max_m?: number | null;
  berm_remnant_area_m2?: number | null;
  guided_delta_crest?: number | null;
  guided_delta_crest_status?: string | null;
  guided_delta_toe?: number | null;
  guided_delta_toe_status?: string | null;
  guided_height?: number | null;
  guided_height_status?: string | null;
  guided_angle?: number | null;
  guided_angle_status?: string | null;
  guided_berm?: number | null;
  guided_berm_status?: string | null;
  guided_berm_remnant_max_m?: number | null;
  guided_berm_remnant_area_m2?: number | null;
  guided_warnings?: string[] | null;
  guided_floor_offset_m?: number | null;
  guided_floor_offset_status?: string | null;
  guided_remaining_thickness_mean_m?: number | null;
  guided_remaining_thickness_max_m?: number | null;
  guided_excavation_debt_area_m2?: number | null;
  design_bench_state?: string | null;
  split_bench?: boolean | null;
  split_of?: number | null;
  proposed_source?: string | null;
  proposed_height?: number | null;
  proposed_angle?: number | null;
  proposed_delta_crest?: number | null;
  proposed_delta_toe?: number | null;
  proposed_berm?: number | null;
  proposed_height_source?: string | null;
  proposed_angle_source?: string | null;
  proposed_crest_source?: string | null;
  proposed_toe_source?: string | null;
  proposed_berm_source?: string | null;
  proposed_height_status?: string | null;
  proposed_angle_status?: string | null;
  proposed_crest_status?: string | null;
  proposed_toe_status?: string | null;
  proposed_berm_status?: string | null;
  proposed_bench_score?: number | null;
  proposed_evaluable?: boolean;
  proposed_exclusion_reason?: string | null;
  floor_offset_m?: number | null;
  floor_status?: string | null;
  excavation_debt_thickness_mean_m?: number | null;
  excavation_debt_thickness_max_m?: number | null;
  excavation_debt_area_m2?: number | null;
  proposal_status?: string | null;
  proposal_error?: string | null;
  floor_tolerance_used?: { max: number } | null;
}

export interface ProcessStatus {
  status: 'idle' | 'running' | 'processing' | 'complete' | 'error';
  current_section: number | null;
  total_sections: number | null;
  completed_sections: number;
  n_results: number;
}

export interface ProposedCoverage {
  n_evaluable: number;
  n_design_benches: number;
  ratio: number | null;
}

export interface ProposedSectionSummary {
  section: string | null;
  proposed_section_score: number | null;
  proposed_section_status: string | null;
  n_rows: number;
  n_evaluable: number;
  n_not_excavated: number;
  n_section_truncated: number;
  n_unmeasured: number;
  n_split_fragments: number;
  n_split_benches: number;
  excavation_debt_area_m2: number;
  floor_status_counts: Record<string, number>;
}

export interface ProposedSummary {
  section: string | null;
  proposed_global_score: number | null;
  n_rows: number;
  n_evaluable: number;
  n_not_excavated: number;
  n_section_truncated: number;
  n_unmeasured: number;
  n_split_fragments: number;
  n_split_benches: number;
  excavation_debt_area_m2: number;
  floor_status_counts: Record<string, number>;
  coverage: ProposedCoverage;
  by_section: Record<string, ProposedSectionSummary>;
}

export interface ProposedComplianceResponse {
  session_id: string;
  proposal_status: 'current' | 'not_computed' | 'partial';
  n_total_rows: number;
  n_proposal_rows: number;
  n_failed_rows: number;
  n_not_computed_rows: number;
  summary: ProposedSummary | null;
  floor_tolerance: Record<string, number>;
  floor_tolerance_used?: Record<string, number> | null;
  floor_tolerance_source: 'session' | 'core_default';
  filters: Record<string, string[]>;
  status_model: string;
  assumptions: string[];
  warnings: string[];
}

export interface ExportRequest {
  project: string;
  author: string;
  operation: string;
  phase: string;
}

export interface SettingsResponse {
  process: ProcessSettings;
  tolerances: Tolerances;
  /** Per-session drill & blast tunables (rock density ρ, height fallback). */
  blast?: BlastSettings;
}

/**
 * Partial-update body for `PUT /settings`. All blocks optional so a caller
 * can PATCH a single block (e.g. `{ blast: {...} }`) without resending others.
 */
export interface SettingsUpdate {
  process?: ProcessSettings;
  tolerances?: Tolerances;
  blast?: BlastSettings;
}

export interface MessageResponse {
  message: string;
}

export interface VerticesResponse {
  x: readonly number[] | Float64Array;
  y: readonly number[] | Float64Array;
  z: readonly number[] | Float64Array;
  faces?: number[][];
  /** Caras planas: 3 índices de vértice por triángulo (malla local del visor). Tiene prioridad sobre `faces`. */
  flatFaces?: Uint32Array;
}

export interface ContourLine {
  elevation: number;
  type?: 'crest' | 'toe';
  segments: number[][][];  // [polyline][point][x or y]
}

export interface ContourData {
  bounds: Record<string, number>;
  elevation_min: number;
  elevation_max: number;
  interval: number;
  lines: ContourLine[];
}

export interface ReferenceLinePoint {
  x: number;
  y: number;
}

export interface ReferenceLine {
  id: string;
  name: string;
  color?: string;
  points: ReferenceLinePoint[];
}

export interface ReferenceLineResponse {
  lines: ReferenceLine[];
}

export interface BlastHoleOnProfile {
  row_id?: string | null;
  profile_point_kind?: 'projected_collar' | 'intersection' | null;
  hole_id: string;
  distance: number;
  elevation: number;
  burden: number;
  spacing: number;
  is_within_tolerance: boolean;
}

export interface BlastHolesOnProfileResponse extends BlastResponseProvenance {
  section_id: string;
  mesh_id: string;
  tolerance: number;
  holes: BlastHoleOnProfile[];
}

// Blast correlation (per-section powder-factor metrics)
//
// Mirrors the backend `BlastCorrelationRowSchema` returned by
// `GET /api/v1/process/blast-correlation`. Field names are kept in
// snake_case to match the JSON wire format, consistent with the rest
// of the types in this file (e.g. BlastHolesOnProfileResponse).

export type BlastDataStatus = 'current' | 'legacy_reimport_required' | 'no_data';

export interface BlastResponseProvenance {
  data_status?: BlastDataStatus;
  algorithm_version?: string | null;
}

export interface BlastCorrelationRow {
  section_name: string;
  num_wells: number;
  total_kg: number | null;
  mean_abs_deviation: number | null;
  avg_over_break: number | null;
  avg_under_break: number | null;
  n_over: number;
  n_under: number;
  pf_vol_avg_kgm3: number | null;
  pf_area_avg_kgm2: number | null;
  /** Highlighted primary metric (g/ton). */
  pf_g_per_ton_avg: number | null;
  /** Additive metric: powder factor using bench height excluding sub-drill ("sin pasadura"). */
  pf_g_per_ton_net_avg: number | null;
  energy_total_mj: number | null;
  energy_known_mj?: number | null;
  n_kg_known?: number;
  n_kg_missing?: number;
  n_pf_valid: number;
  /** Geotechnical-domain label echoed from the section's `sector`. */
  sector: string;
  /** Effective ρ (ton/m³) applied for this row (per-sector override or global). */
  rock_density_used: number | null;
  pf_voronoi_bench_g_per_ton_section?: number | null;
  n_pf_voronoi_bench_valid?: number;
  pf_voronoi_bench_status_counts?: Record<string, number>;
  pf_voronoi_bench_source_counts?: Record<string, number>;
  pf_voronoi_bench_source_dominant?: string | null;
  pf_g_per_ton_inf_avg?: number | null;
  energy_coverage_kg_fraction?: number | null;
}

export interface BlastTemporalFilter {
  enabled: boolean;
  survey_date: string | null;
  effective_cutoff_date: string | null;
  buffer_days: number;
  policy: string;
  included: number;
  excluded: number;
  missing: number;
}

export interface BlastCorrelationResponse extends BlastResponseProvenance {
  rows: BlastCorrelationRow[];
  tolerance: number | null;
  n_sections: number;
  carga?: number[];
  descarga?: number[];
  kg_per_meter?: number[];
  kg_per_meter_loaded_column?: number[];
  temporal_filter?: BlastTemporalFilter;
}

// Blast PF↔damage regression model
//
// Mirrors the backend `BlastDamageModelResponse` returned by
// `GET /api/v1/process/blast-correlation/damage-model`. `fit` is null
// when the fitter reports INSUFFICIENT confidence (fewer than min_samples
// valid points, or the fit failed).

export interface BlastDamagePoint {
  section_name: string;
  /** Per-mass powder factor (g/ton) — the x-axis metric. */
  pf_g_per_ton: number | null;
  /** Mean overbreak (m) for the section — the y-axis metric. */
  over_break: number | null;
}

export type BlastDamageConfidence = 'HIGH' | 'MEDIUM' | 'LOW' | 'INSUFFICIENT';

export interface BlastDamageModelFit {
  beta0: number | null;
  beta1: number | null;
  r_squared: number | null;
  p_value: number | null;
  n: number;
  confidence: BlastDamageConfidence;
  ci_beta1_low: number | null;
  ci_beta1_high: number | null;
}

export interface BlastDamageModelResponse extends BlastResponseProvenance {
  points: BlastDamagePoint[];
  fit: BlastDamageModelFit | null;
  x_metric: string;
  y_metric: string;
  temporal_filter?: BlastTemporalFilter;
}

// Blast-hole upload summary

/**
 * Versioned geometric configuration contract — single source of truth.
 * Mirrors core.geometry_contract.GeometryConfiguration (v2.0).
 * INTEGRACIÓN §3.1/4.1 — UI, API and backend MUST serialize the same object.
 */
export const GEOMETRY_CONFIGURATION_VERSION = '2.0';

export interface GeometryConfiguration {
  geometry_configuration_version: string;
  geometry_user_confirmed: boolean | null;
  inclination_source_column: string;
  inclination_convention: 'FROM_VERTICAL' | 'DIP_FROM_HORIZONTAL' | null;
  inclination_sign_convention:
    | 'ABSOLUTE_VALUE'
    | 'NEGATIVE_IS_DOWNWARD_DIP'
    | 'SOURCE_DEFINED'
    | null;
  inclination_unit: 'DEGREES' | 'RADIANS' | null;
  inclination_source_rule: string;
  azimuth_source_column: string;
  azimuth_convention:
    | 'CLOCKWISE_FROM_NORTH'
    | 'COUNTERCLOCKWISE_FROM_NORTH'
    | 'CLOCKWISE_FROM_EAST'
    | 'COUNTERCLOCKWISE_FROM_EAST'
    | null;
  azimuth_unit: 'DEGREES' | 'RADIANS' | null;
}

export interface RejectedRow {
  hole_id: string;
  source_row_index: number;
  source_column: string;
  original_value: unknown;
  error_code: string;
  rejection_reason: string;
  affected_calculations: string;
  recommended_action: string;
  row_processing_status: 'rejected';
}

export interface BlockingError {
  error_code: string;
  message: string;
  recommended_action?: string;
  details?: Record<string, unknown>;
}

export interface BlastConsolidationIssue {
  malla?: string | null;
  id_pozo?: string | null;
  source_row_indices: number[];
  reason: string;
}

export interface BlastConsolidationReport {
  key_columns: string[];
  rows_in: number;
  holes_out: number;
  exact_copies_removed: number;
  copies_by_malla: Record<string, number>;
  holes_with_decks: number;
  deck_rows_merged: number;
  conflicts: BlastConsolidationIssue[];
  unmerged_missing_identity: number;
  version: string | null;
  warnings?: BlastConsolidationIssue[];
}

export interface BlastFootprintReport {
  mode: string;
  n_mallas: number;
  n_estimated: number;
  n_user: number;
  n_missing: number;
  buffer_factor?: number | null;
  method: string;
  missing_reasons?: Record<string, string>;
}

export interface BlastDefinition {
  formula: string;
  numerator?: string;
  denominator?: string;
  unit: string;
  height_source?: string;
  footprint?: string;
  footprint_modes?: string[];
}

export type BlastDefinitions = Record<string, BlastDefinition>;

export interface BlastUploadResponse extends BlastResponseProvenance {
  session_id: string;
  n_holes: number;
  n_rows_loaded: number;
  n_rows_skipped: number;
  carga_mean: number | null;
  descarga_mean: number | null;
  hardness_distribution: Record<string, number>;
  // Structured processing output (integración §3.6).
  data_warnings: string;
  processing_summary: Record<string, unknown>;
  consolidation_report?: BlastConsolidationReport;
  footprint_report?: BlastFootprintReport;
  accepted_rows?: Record<string, unknown>[];
  rejected_rows: RejectedRow[];
  event_warnings: Record<string, unknown>[];
  blocking_errors: BlockingError[];
  geometry_configuration: GeometryConfiguration;
  spatial_diagnostics: Record<string, unknown>;
  design_surface?: {
    mode: 'sample_design' | string;
    mesh_id: string | null;
    mesh_sha256: string | null;
    spatial_reference_confirmed: boolean;
    unit: 'm' | string;
    method: string;
    rows: number;
    coverage: number;
    counts: { sampled: number; outside: number; ambiguous: number; invalid: number };
  } | null;
}

export interface BlastHoleSummary {
  hole_id: string;
  x: number | null;
  y: number | null;
  z: number | null;
  carga: number | null;
  descarga: number | null;
  hardness: string | null;
  section_name?: string;
  bench?: string | null;
  length?: number | null;
  inclination?: number | null;
  azimuth?: number | null;
  z_collar_semantic?: string | null;
  surface_sample_status?: string | null;
  surface_sample_reason?: string | null;
  surface_sample_method?: string | null;
  surface_sample_mesh_id?: string | null;
  surface_sample_mesh_sha256?: string | null;
  surface_sample_unit?: string | null;
  surface_sample_assumption?: string | null;
}

export interface BlastHolesResponse extends BlastResponseProvenance {
  session_id: string;
  holes: BlastHoleSummary[];
}

export interface BlastSessionSummaryResponse extends BlastResponseProvenance {
  n_holes: number;
  consolidation_report?: BlastConsolidationReport | null;
  footprint_report?: BlastFootprintReport | null;
}

export interface BlastHoleDeck {
  kg: number | null;
  explosive: string | null;
  taco_m: number | null;
  source_row_index: number | null;
}

export interface BlastHoleDetail extends BlastResponseProvenance {
  hole_id: string;
  row_id: string;
  decks: BlastHoleDeck[];
  explosive_mix: Record<string, number>;
  source_row_indices: number[];
  source_row_index_user: number[] | null;
  duplicate_rows_removed: number;
  area_influence_m2: number | null;
  area_status: string | null;
  pf_voronoi_bench_area_m2: number | null;
  pf_voronoi_bench_area_status: string | null;
  pf_voronoi_bench_domain_area_m2: number | null;
  pf_voronoi_bench_g_per_ton: number | null;
  pf_voronoi_bench_status: string | null;
  pf_voronoi_bench_source: string | null;
  pf_voronoi_bench_unit: string | null;
  pf_voronoi_bench_assumptions: string[];
  pf_voronoi_bench_warnings: string[];
  bench_height_status: string | null;
  altura_carga_warning: string | null;
  energy_total_mj: number | null;
  energy_known_mj: number | null;
  energy_coverage_kg_fraction: number | null;
  kg_per_meter_loaded_column: number | null;
  kg_per_meter_loaded_column_status: string | null;
}

// AI reporter (core/ai_v2)
export interface AIUsageMetrics {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  is_synthetic: boolean;
  duration_ms?: number;
  cost_usd?: number | null;
}

export type AIFinishReason = 'stop' | 'length' | 'error';

export interface AIResponseChunk {
  content: string;
  finish_reason: AIFinishReason | null;
  usage: AIUsageMetrics | null;
  cached: boolean;
  chunk_index: number;
}

export interface AIFilters {
  sector?: string[];
  section?: string[];
  level?: string[];
  bench?: number[];
}

export interface AIAdvancedSettings {
  temperature: number;
  max_tokens: number;
  timeout_s: number;
  use_cache: boolean;
}

export interface AIGenerateRequest {
  results: Record<string, unknown>;
  sections: SectionResponse[] | null;
  provider: string;
  model: string;
  stream: boolean;
  metadata: Record<string, unknown>;
  notes?: string;
  context?: Record<string, unknown>;
  max_tokens?: number;
  temperature?: number;
  timeout_s?: number;
  use_cache?: boolean;
  filters?: AIFilters;
  blast_trend?: Record<string, unknown>;
}

// Column-mapping API (POST /mapping/detect, GET /mapping/schema)
//
// Mirrors the backend schemas in `api/routers/mapping.py`. The
// canonical schema is sourced from `core.column_mapping.py` (20
// fields, 6 required) and is used by the ColumnMapper modal in the
// upload wizard.
//
// Field-name wire format is what Pydantic emits in JSON, so we match
// the `Field(alias=...)` rather than the Python attribute name — the
// detect response payload uses the key `schema` (alias), not
// `field_schema` (attribute name).

export type ColumnMappingConfidence = 'exact' | 'fuzzy' | 'unmatched';

export interface ColumnMappingField {
  name: string;
  required: boolean;
  description: string;
  unit: string;
  aliases: string[];
  dtype: 'float' | 'int' | 'str';
}

export interface ColumnMappingConfidenceEntry {
  kind: ColumnMappingConfidence;
  score: number;
}

export interface ColumnDetectRequest {
  columns: string[];
}

export interface ColumnDetectResponse {
  mapping: Record<string, string | null>;
  confidence: Record<string, ColumnMappingConfidenceEntry>;
  /** Wire-format key for the embedded canonical schema block. */
  schema: ColumnMappingField[];
  is_complete: boolean;
  missing_required: string[];
}

export interface ColumnSchemaResponse {
  fields: ColumnMappingField[];
  required_fields: string[];
}

// ---------------------------------------------------------------------------
// Phase 2 — blast energy simulation
//
// Mirrors the Pydantic schemas in `api/routers/simulations.py` and the
// contracts in `core/blast_simulation/contracts.py`. The wire format
// matches the JSON the FastAPI backend emits.
// ---------------------------------------------------------------------------

export type EnergyMode = 'ABSOLUTE' | 'RELATIVE';
export type TemporalMode = 'STATIC' | 'TEMPORAL';
export type AnisotropyMode = 'ISOTROPIC' | 'ANISOTROPIC_TENSOR';
export type KernelType = 'EXPONENTIAL_INVERSE_SQUARE';

export interface DomainBoundsWire {
  x_min: number;
  y_min: number;
  z_min: number;
  x_max: number;
  y_max: number;
  z_max: number;
}

export interface RockMassWire {
  rock_unit_id?: string;
  density_kg_m3?: number | null;
  ucs_mpa?: number | null;
  attenuation_coefficient_1_m?: number | null;
  wave_velocity_m_s?: number | null;
  anisotropy_mode?: AnisotropyMode;
  anisotropy_tensor?: number[][] | null;
  source?: string;
  status?: string;
  assumptions?: string[];
  warnings?: string[];
}

export interface SimulationCreateRequest {
  session_id: string;
  geometry_configuration_version: string;
  user_confirmed: boolean;
  voxel_size_m: number;
  domain_bounds: DomainBoundsWire;
  energy_mode: EnergyMode;
  temporal_mode: TemporalMode;
  anisotropy_mode: AnisotropyMode;
  kernel_type?: KernelType;
  attenuation_coefficient_1_m: number;
  regularization_radius_m: number;
  support_radius_m: number;
  coupling_efficiency: number;
  propagation_velocity_m_s?: number | null;
  propagation_velocity_source?: string;
  pulse_sigma_s?: number | null;
  segments_per_hole?: number;
  plan_elevations?: number[];
  section_coordinates?: [AxisLiteral, number][];
  rock_mass?: RockMassWire;
}

export type AxisLiteral = 'x' | 'y';

/**
 * Common shape shared by plan and section slices. Every field except
 * ``grid_shape`` and ``unit`` is optional because the API may omit
 * Falla-4 fields when the slice is empty (no active voxels in the
 * plane). The frontend normalises missing fields via defensive
 * defaults in ``SliceGrid``.
 */
export interface SliceWire {
  elevation_m?: number;
  axis?: AxisLiteral;
  coordinate_m?: number;
  unit: string;
  field_type?: string;
  grid_shape: [number, number];
  values?: number[];
  x_coordinates_m?: number[];
  y_coordinates_m?: number[];
  along_coordinates_m?: number[];
  vertical_coordinates_m?: number[];
  valid_mask?: boolean[];
  min?: number;
  max?: number;
  mean?: number;
  percentiles?: Record<string, number>;
  source_holes_projection?: Array<Record<string, unknown>>;
  data_sha256?: string;
  max_value?: number;
  mean_value?: number;
  represented_energy_j?: number;
}

export type PlanSliceWire = SliceWire;
export type SectionSliceWire = SliceWire;

export interface SimulationProcessingSummary {
  accepted_holes: number;
  charge_segments: number;
  valid_sources: number;
  invalid_sources: number;
  voxel_count: number;
  active_voxels: number;
  represented_energy_j: number;
  outside_domain_energy_j: number;
  total_coupled_energy_j: number;
  fraction_represented: number;
  warning_records: number;
  blocking_error_records: number;
  temporal_status: 'AVAILABLE' | 'NOT_AVAILABLE' | 'PULSE_SIGMA_FALLBACK';
  energy_mode: EnergyMode;
}

export interface SimulationCreateResponse {
  simulation_id: string;
  summary: SimulationProcessingSummary;
  configuration: Record<string, unknown>;
  grid_metadata: {
    shape: [number, number, number];
    voxel_size_m: number;
    bounds: DomainBoundsWire;
    axes_order: string;
    energy_unit: string;
    dtype: string;
    voxel_count: number;
    voxel_volume_m3: number;
    npz_sha256: string;
    created_at: string;
  };
  energy_field: {
    represented_energy_j: number;
    outside_domain_energy_j: number;
    total_coupled_energy_j: number;
    fraction_represented: number;
    active_voxels: number;
    max_energy_j: number;
    mean_energy_j_active: number;
    npz_path: string;
    energy_unit: string;
  };
  plan_slices: PlanSliceWire[];
  section_slices: SectionSliceWire[];
  warnings: Record<string, unknown>[];
  blocking_errors: BlockingError[];
  provenance: {
    engine_version: string;
    simulation_configuration_version: string;
    geometry_configuration_version: string;
    explosive_registry_source: string;
    explosive_products_used: string[];
    rock_mass_source: string;
    propagation_velocity_source: string;
    assumptions: string[];
    warnings: string[];
    accepted_rows_hash: string;
  };
  npz_sha256: string;
}

export interface DesignAchievementCoverage {
  n_rows: number;
  n_available: Record<'crest' | 'toe' | 'berm', number>;
  n_evaluable: number;
  n_complete: number;
  weight_available_mean: number | null;
}

export interface DesignAchievementRowDetail {
  score: number | null;
  components_available: ('crest' | 'toe' | 'berm')[];
  components_missing: ('crest' | 'toe' | 'berm')[];
  weight_available: number;
}

export interface DesignAchievementDetails {
  coverage?: DesignAchievementCoverage;
  rows?: DesignAchievementRowDetail[];
  per_malla_coverage?: Record<string, DesignAchievementCoverage> | null;
}

export interface BlastHole3DAttributes extends Record<string, unknown> {
  pf_voronoi_bench_g_per_ton?: number | null;
  pf_voronoi_bench_status?: string | null;
  kg_per_meter_loaded_column?: number | null;
  Kilos_Cargados_real?: number | null;
  Carga_Columna_kg?: number | null;
  Carga_Fondo_kg?: number | null;
  n_decks?: number | null;
  explosive_mixed?: boolean | null;
  burden_source?: 'design_column' | 'knn_proxy' | null;
  spacing_source?: 'design_column' | 'knn_proxy' | null;
  burden_spacing_source?: 'design_column' | 'knn_proxy' | 'mixed' | null;
}

declare module './designAchievement' {
  interface DesignAchievementSummary {
    coverage?: DesignAchievementCoverage;
    rows?: DesignAchievementRowDetail[];
    per_malla_coverage?: Record<string, DesignAchievementCoverage> | null;
  }
  interface DesignAchievementResponse {
    per_malla_coverage?: Record<string, DesignAchievementCoverage> | null;
  }
}

// ---------------------------------------------------------------------------
// Instabilities (DXF sources, overlays and crossing snapshots)
//
// Mirrors `api/instability_schemas.py` exactly. Field names stay in
// snake_case because they are the JSON wire format. Nullable fields are
// explicit: an absent bench flag or level must never be coerced to `false`,
// `0` or an empty value by the frontend.
// ---------------------------------------------------------------------------

export type InstabilityBenchLevelSource = 'filename' | 'user';
export type InstabilityStorageState = 'CURRENT' | 'STALE' | 'NOT_AVAILABLE';
export type InstabilityEvaluationState = 'EVALUATED' | 'UNEVALUABLE' | 'AMBIGUOUS';
export type InstabilitySummaryStatus = 'AVAILABLE' | 'NOT_AVAILABLE';

export type InstabilityRing = [number, number][];
export type InstabilityVertex = [number, number, number];
export type InstabilityFace = [number, number, number];

export interface InstabilityManifestEntry {
  units: number | null;
  bench_level: number | null;
}

export interface InstabilityVersions {
  importer: string;
  crossing: string;
  storage: string;
}

export interface InstabilitySkipped {
  entity_type: string;
  layer: string;
  reason: string;
}

export interface InstabilityFileSummary {
  id: string;
  source_file: string;
  sha256: string;
  size_bytes: number;
  importer_version: string;
  import_options: InstabilityManifestEntry;
  phase: string | null;
  pattern_ids: string[];
  declared_units: number;
  declared_bench_level: number | null;
  bench_level_source: InstabilityBenchLevelSource | null;
  n_polygons: number;
  plan_area_m2_total: number;
  warnings: string[];
  skipped: InstabilitySkipped[];
  uploaded_at: string | null;
}

export interface InstabilityFilesResponse {
  revision: string;
  files: InstabilityFileSummary[];
}

export interface InstabilityPlanPart {
  exterior: InstabilityRing;
  holes: InstabilityRing[];
}

export interface InstabilityMesh {
  vertices: InstabilityVertex[];
  faces: InstabilityFace[];
}

export interface InstabilityPolygonOverlay {
  file_id: string;
  instability_id: string;
  source_file: string;
  layer: string;
  index: number;
  phase: string | null;
  pattern_ids: string[];
  declared_bench_level: number | null;
  z_min: number;
  z_max: number;
  plan_area_m2: number;
  vertices: InstabilityVertex[];
  plan_parts: InstabilityPlanPart[];
  mesh: InstabilityMesh | null;
}

export interface InstabilityOverlayResponse {
  revision: string;
  polygons: InstabilityPolygonOverlay[];
}

export interface InstabilityCrossing {
  section: string;
  instability_id: string;
  d_start: number;
  d_end: number;
  length_m: number;
  z_min: number;
  z_max: number;
}

export interface InstabilityBenchFlag {
  row_index: number;
  row_key: string;
  section: string;
  bench_num: number;
  row_type: string;
  level: string;
  affected: boolean;
  instability_ids: string[];
  overlap_m: number | null;
  declared_level_matches: boolean | null;
}

export interface InstabilityRowIdentity {
  section: string | null;
  type: string | null;
  bench_num: number | null;
  bench_num_topo: number | null;
  level: string | number | null;
}

export interface InstabilityRowBinding {
  row_index: number;
  row_key: string;
  identity: InstabilityRowIdentity;
  evaluation_state: InstabilityEvaluationState;
}

interface InstabilitySummaryFields {
  n_files: number | null;
  n_instabilities: number | null;
  plan_area_m2_total: number | null;
  n_sections_crossed: number | null;
  n_benches_affected: number | null;
  n_benches_evaluated: number | null;
  n_unsampled: number | null;
  mean_bench_score_affected: number | null;
  mean_bench_score_unaffected: number | null;
}

export interface InstabilitySummaryAvailable extends InstabilitySummaryFields {
  status: 'AVAILABLE';
}

export interface InstabilitySummaryUnavailable extends InstabilitySummaryFields {
  status: 'NOT_AVAILABLE';
  n_files: null;
  n_instabilities: null;
  plan_area_m2_total: null;
  n_sections_crossed: null;
  n_benches_affected: null;
  n_benches_evaluated: null;
  n_unsampled: null;
  mean_bench_score_affected: null;
  mean_bench_score_unaffected: null;
}

export type InstabilitySummary = InstabilitySummaryAvailable | InstabilitySummaryUnavailable;

export interface InstabilityStorageResponseBase {
  reasons: string[];
  files_revision: string;
  analysis_revision: string | null;
  fingerprint: string | null;
  summary: InstabilitySummary | null;
  bench_flags: InstabilityBenchFlag[] | null;
  crossings: InstabilityCrossing[] | null;
  row_bindings: InstabilityRowBinding[] | null;
  unsampled_instability_ids: string[];
  warnings: string[];
  versions: InstabilityVersions;
}

/** Published snapshot: every payload array and the summary are non-null. */
export interface InstabilityStorageCurrent extends InstabilityStorageResponseBase {
  storage_state: 'CURRENT';
  analysis_revision: string;
  fingerprint: string;
  summary: InstabilitySummaryAvailable;
  bench_flags: InstabilityBenchFlag[];
  crossings: InstabilityCrossing[];
  row_bindings: InstabilityRowBinding[];
}

/** STALE/NOT_AVAILABLE never publish a stale snapshot as if it were current. */
export interface InstabilityStorageUnavailable extends InstabilityStorageResponseBase {
  storage_state: 'STALE' | 'NOT_AVAILABLE';
  fingerprint: null;
  summary: null;
  bench_flags: null;
  crossings: null;
  row_bindings: null;
}

export type InstabilityStorageResponse =
  | InstabilityStorageCurrent
  | InstabilityStorageUnavailable;

export interface InstabilityIssue {
  index: number;
  source_file: string | null;
  code: string;
  message: string;
}

export interface InstabilityPreviewFile {
  index: number;
  file: InstabilityFileSummary | null;
  overlay: InstabilityPolygonOverlay[] | null;
  issues: InstabilityIssue[];
  can_apply: boolean;
}

export interface InstabilityPreviewResponse {
  files: InstabilityPreviewFile[];
  issues: InstabilityIssue[];
  can_apply: boolean;
}

export interface InstabilityErrorResponse {
  code: string;
  message: string;
  issues: InstabilityIssue[];
}
