import { memo, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useInstabilityFiles, useInstabilityOverlay } from '../../api/instabilities';
import type { InstabilityPlanPart, InstabilityPolygonOverlay } from '../../api/types';
import { useSession } from '../../stores/session';

/**
 * B11: informational DXF instability polygons on the plan view.
 *
 * Geometry is an exact plan-projection of the server `plan_parts`: every
 * exterior and every hole keeps its original vertices (no clipping,
 * simplification, retriangulation or bbox approximation). Holes are
 * subtracted by fill-rule `evenodd`, so a MultiPolygon part stays a single
 * path while its interior rings remain unfilled.
 *
 * Server coordinates are geographic and frequently ~7e6 m away from the CRS
 * origin. The injected `transform` therefore receives the raw doubles and
 * must do the subtraction in JS numbers; nothing here narrows a coordinate
 * to Float32 before projecting it.
 *
 * This layer is evidence only: it never feeds scores, compliance, exports or
 * beamlines, and it does not depend on a CURRENT crossing snapshot.
 */

/** Same magenta as the 3D instability layer and the existing legend. */
export const INSTABILITY_PLAN_COLOR = '#D81B60';
export const INSTABILITY_PLAN_OPACITY = 0.15;
export const INSTABILITY_PLAN_STROKE_WIDTH = 1.5;
/** The overlay owns no locale copy beyond existing keys. */
export const INSTABILITY_PLAN_LEGEND_TITLE_KEY = 'instability.title';

/** Pure world-XY → SVG-XY projection (the plan view's own transform). */
export type PlanPointTransform = (x: number, y: number) => readonly [number, number];

/** Decimal places kept in the SVG path; 1e-3 px is far below raster precision. */
const COORDINATE_DECIMALS = 3;

function isDrawableRing(ring: readonly (readonly number[])[]): boolean {
  return (
    ring.length >= 3 &&
    ring.every(
      (point) =>
        point.length >= 2 &&
        Number.isFinite(point[0]) &&
        Number.isFinite(point[1]),
    )
  );
}

/**
 * Formats one projected coordinate. `Number(toFixed())` trims the binary
 * floating-point tail (e.g. 0.009999999776482582 → 0.01) without changing
 * the geometry: only the textual SVG representation is rounded.
 */
export function formatPlanCoordinate(value: number): string {
  if (!Number.isFinite(value)) return '0';
  return String(Number(value.toFixed(COORDINATE_DECIMALS)));
}

/**
 * Builds the closed SVG path for one server part: its exterior followed by
 * every hole as additional subpaths. All original points are emitted; only a
 * ring with non-finite coordinates is dropped, because deleting individual
 * points would silently move an edge.
 */
export function buildInstabilityPlanPartPath(
  part: InstabilityPlanPart,
  transform: PlanPointTransform,
): string {
  // A part without a valid exterior cannot be drawn: emitting its holes alone
  // would turn interior rings into filled polygons.
  if (!isDrawableRing(part.exterior)) return '';
  const subpaths: string[] = [];
  for (const ring of [part.exterior, ...part.holes]) {
    if (!isDrawableRing(ring)) continue;
    const coordinates: string[] = [];
    let valid = true;
    for (const point of ring) {
      const [x, y] = transform(point[0]!, point[1]!);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        valid = false;
        break;
      }
      coordinates.push(`${formatPlanCoordinate(x)},${formatPlanCoordinate(y)}`);
    }
    if (!valid || coordinates.length < 3) continue;
    subpaths.push(`M ${coordinates.join(' L ')} Z`);
  }
  return subpaths.join(' ');
}

/** Informational hover/accessible title; bank level is optional by contract. */
export function instabilityPlanPolygonTitle(
  polygon: Pick<InstabilityPolygonOverlay, 'source_file' | 'instability_id' | 'layer' | 'declared_bench_level'>,
  t: (key: string) => string,
): string {
  const entries = [
    `${t('instability.sourceFile')}: ${polygon.source_file}`,
    `ID: ${polygon.instability_id}`,
    `Layer: ${polygon.layer}`,
  ];
  if (polygon.declared_bench_level !== null && Number.isFinite(polygon.declared_bench_level)) {
    entries.push(`${t('instability.benchLevel')}: ${polygon.declared_bench_level}`);
  }
  return entries.join(' · ');
}

export interface InstabilityPlanOverlayProps {
  polygons: readonly InstabilityPolygonOverlay[];
  transform: PlanPointTransform;
  visible?: boolean;
}

interface PlanPartShape {
  key: string;
  path: string;
  holeCount: number;
  index: number;
}

interface PlanPolygonShape {
  key: string;
  polygon: InstabilityPolygonOverlay;
  parts: PlanPartShape[];
}

/**
 * Pure presentational layer: polygons + transform only, no store or query
 * reads. Callers own both inputs, which keeps the geometry testable without
 * a QueryClient or a session store.
 */
export const InstabilityPlanOverlay = memo(function InstabilityPlanOverlay({ polygons, transform, visible = true }: InstabilityPlanOverlayProps) {
  const { t } = useTranslation();
  const shapes = useMemo<PlanPolygonShape[]>(() => polygons
    .map((polygon) => {
      const parts = polygon.plan_parts
        .map((part, index) => ({
          key: `${polygon.instability_id}-part-${index}`,
          path: buildInstabilityPlanPartPath(part, transform),
          holeCount: part.holes.length,
          index,
        }))
        .filter((part) => part.path.length > 0);
      return {
        key: `${polygon.file_id}-${polygon.instability_id}-${polygon.index}`,
        polygon,
        parts,
      };
    })
    .filter((shape) => shape.parts.length > 0), [polygons, transform]);

  if (!visible || shapes.length === 0) return null;

  return (
    <g data-instability-plan-overlay="">
      {shapes.map(({ key, polygon, parts }) => (
        <g
          key={key}
          data-instability-id={polygon.instability_id}
          data-instability-file-id={polygon.file_id}
          data-instability-layer={polygon.layer}
        >
          <title>{instabilityPlanPolygonTitle(polygon, t)}</title>
          {parts.map((part) => (
            <path
              key={part.key}
              data-instability-plan-part=""
              data-part-index={part.index}
              data-hole-count={part.holeCount}
              d={part.path}
              fill={INSTABILITY_PLAN_COLOR}
              fillOpacity={INSTABILITY_PLAN_OPACITY}
              fillRule="evenodd"
              stroke={INSTABILITY_PLAN_COLOR}
              strokeWidth={INSTABILITY_PLAN_STROKE_WIDTH}
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          ))}
        </g>
      ))}
    </g>
  );
});

/**
 * Raw file geometry gate, mirroring Mesh3DViewer: both queries must be settled
 * (not fetching, no error) on the SAME server bank revision. A new session
 * key puts both queries back into `fetching`, so a previous session's bank is
 * never drawn over the new one. Demo mode is excluded explicitly.
 *
 * Deliberately independent from `/instabilities/crossing`: a STALE analysis
 * snapshot does not invalidate the uploaded DXF files, and the polygon
 * geometry carries no scores that could be misread as current.
 */
export function useInstabilityPlanPolygons(): InstabilityPolygonOverlay[] | null {
  const demoMode = useSession((state) => state.demoMode);
  const overlay = useInstabilityOverlay();
  const files = useInstabilityFiles();

  return useMemo(() => {
    if (demoMode) return null;
    if (overlay.isFetching || files.isFetching) return null;
    if (overlay.isError || files.isError) return null;
    const overlayData = overlay.data;
    const filesData = files.data;
    if (!overlayData || !filesData) return null;
    // Files removed: an empty bank must never keep an orphan overlay alive.
    if (filesData.files.length === 0) return null;
    // Bank identity: both read models must describe the same file revision.
    if (overlayData.revision !== filesData.revision) return null;
    return overlayData.polygons;
  }, [
    demoMode,
    overlay.data,
    overlay.isFetching,
    overlay.isError,
    files.data,
    files.isFetching,
    files.isError,
  ]);
}
