/**
 * Domain types for the ProfileView feature.
 *
 * These types are derived from the API DTOs (`web/src/api/types.ts`)
 * but are independent of the wire format. The infrastructure layer's
 * `apiAdapter` is the only place that knows how to translate between
 * the two. This way the domain can be unit-tested without a network
 * and can evolve independently of the backend.
 *
 * Strict TypeScript: no `any`, exhaustive switches via the
 * `assertNever` helper, and explicit nullability.
 */

import type { BenchParams, ComparisonResult, HorizontalDeviationProfile, ProfileData, SectionResponse } from '../../../../api/types';
import type { ProposalDesignBench } from './proposal';

// ─── Status ──────────────────────────────────────────────────

/**
 * The compliance status of a bench, normalised from the backend's
 * heterogeneous `*_status` strings (which can be 'CUMPLE',
 * 'FUERA DE TOLERANCIA', 'NO CUMPLE', 'NO CONSTRUIDO', 'FALTA BANCO',
 * 'EXTRA', 'BANCO ADICIONAL').
 *
 * The API strings normalize into four semantically distinct buckets:
 *   - CUMPLE     → within tolerance
 *   - FUERA      → outside tolerance but not catastrophic
 *   - NO_CUMPLE  → catastrophic (no build, missing, etc.)
 *   - UNKNOWN    → not yet evaluated or status string was unrecognised
 */
export type BenchStatus = 'CUMPLE' | 'FUERA' | 'NO_CUMPLE' | 'UNKNOWN';

// ─── Profile data ───────────────────────────────────────────

/** A 2-D point along a section, in the section's local frame. */
export interface ProfilePoint {
  /** Distance from section origin, in metres. */
  distance: number;
  /** Elevation, in metres. */
  elevation: number;
}

/** A polyline along the section: design, topo, or reconciled. */
export interface ProfileLine {
  readonly kind: 'design' | 'topo' | 'reconciled_design' | 'reconciled_topo';
  readonly points: readonly ProfilePoint[];
}

// ─── Bench (domain) ─────────────────────────────────────────

/** A single bench, in the domain shape. Derived from `BenchParams`
 *  plus the comparison result for that bench. */
export interface Bench {
  readonly benchNumber: number;
  readonly crestElevation: number;
  readonly crestDistance: number;
  readonly toeElevation: number;
  readonly toeDistance: number;
  readonly designBenchNumber?: number | null;
  readonly height: number;
  readonly designHeight: number | null;
  readonly faceAngle: number;
  readonly designAngle: number | null;
  /** `null` if the bench has no berm (e.g. last bench in the pit). */
  readonly bermWidth: number | null;
  readonly designBerm: number | null;
  readonly isRamp: boolean;
  /** Worst-of-three compliance status (height / angle / berm). */
  readonly status: BenchStatus;
  readonly heightStatus: BenchStatus;
  readonly angleStatus: BenchStatus;
  readonly bermStatus: BenchStatus;
  /** `true` if this bench exists in both design and topo. */
  readonly matched: boolean;
  readonly matchType?: 'MATCH' | 'MISSING' | 'EXTRA' | null;
  /** Cota nominal del banco de diseño, recortada (p. ej. «3056»). `null` si no hay comparación MATCH con cota. */
  readonly designLevel?: string | null;
  readonly deltaCrest: number | null;
  readonly deltaToe: number | null;
  readonly floorElevation?: number | null;
  readonly benchScore?: number | null;
}

export interface DesignBenchStatus {
  readonly sectionName: string;
  readonly designBenchNumber: number;
  readonly designElevation: number | null;
  readonly status: BenchStatus;
  readonly hasTopo: boolean;
}

export interface ComparisonBenchStatus {
  readonly sectionName: string;
  readonly designBenchNumber: number | null;
  readonly designElevation: number | null;
  readonly status: BenchStatus;
  readonly hasTopo: boolean;
  readonly isAdditional: boolean;
}

export interface ProfileWarnings {
  readonly design: readonly string[];
  readonly topo: readonly string[];
}

// ─── Section metadata ───────────────────────────────────────

/** The static metadata for a section (origin, azimuth, etc.). */
export interface SectionMeta {
  readonly id: string;
  readonly name: string;
  readonly sector: string;
  readonly azimuth: number;
  readonly length: number;
  readonly origin: readonly [number, number];
}

// ─── Profile view model ─────────────────────────────────────

/** The complete, ready-to-render view of a section. */
export interface ProfileViewModel {
  readonly section: SectionMeta;
  readonly lines: readonly ProfileLine[];
  readonly horizontalDeviation?: HorizontalDeviationProfile | null;
  readonly benches: readonly Bench[];
  readonly comparisonBenchStatuses?: readonly ComparisonBenchStatus[];
  readonly profileWarnings?: ProfileWarnings;
  readonly floorElevation?: number | null;
  readonly crestElevationMax?: number | null;
  readonly comparisons?: readonly ComparisonResultDto[];
  readonly designBenches?: readonly ProposalDesignBench[];
}

// ─── Source DTOs (narrowed) ─────────────────────────────────

/** The minimal slice of `ProfileData` the domain actually consumes. */
export type ProfileDataDto = ProfileData;

/** The minimal slice of `SectionResponse` the domain actually consumes. */
export type SectionResponseDto = SectionResponse;

export interface BenchScoreInput {
  readonly type?: 'MATCH' | 'MISSING' | 'EXTRA' | null;
  readonly bench_score?: number | null;
  readonly height_status?: string | null;
  readonly angle_status?: string | null;
  readonly berm_status?: string | null;
}

/** The minimal slice of `ComparisonResult` the domain actually consumes. */
export type ComparisonResultDto = Omit<ComparisonResult, 'bench_score' | 'section_score'> & {
  bench_score?: number | null;
  section_score?: number | null;
};

/** The minimal slice of `BenchParams` the domain actually consumes. */
export type BenchParamsDto = BenchParams;

// ─── Utility ────────────────────────────────────────────────

/** Compile-time exhaustiveness guard. Use in the `default:` branch
 *  of switches over a union to make TypeScript complain if a new
 *  variant is added without handling. */
export function assertNever(x: never): never {
  throw new Error(`Unhandled discriminant: ${JSON.stringify(x)}`);
}
