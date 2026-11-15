/**
 * useProfileInstabilities — B12 gate for the profile instability bands.
 *
 * Single subscription to `GET /instabilities/crossing` (read-only: this
 * hook never triggers compute/POST). A payload is only usable when it is
 * CURRENT **and fresh**: a cached CURRENT snapshot that is being
 * refetched, is in error, or belongs to demo mode is never rendered as
 * if it were current. STALE/NOT_AVAILABLE payloads publish null arrays
 * by contract, so they never contribute bands.
 *
 * Crossings are matched to the selected section by exact string equality
 * (`section.name`), as emitted by the server. No trimming, casefolding or
 * fuzzy matching: a normalized match could paint a band on the wrong
 * section. Values stay in server SI units untouched.
 */

import { useMemo } from 'react';
import { useInstabilityCrossing } from '../../../../api/instabilities';
import type { InstabilityCrossing } from '../../../../api/types';
import { useSession } from '../../../../stores/session';

export interface UseProfileInstabilitiesResult {
  /** A fresh CURRENT snapshot carries at least one band for this section. */
  readonly available: boolean;
  /** Toggle on AND a usable snapshot AND bands for this section. */
  readonly active: boolean;
  /** Bands for this section only (empty when unavailable). */
  readonly crossings: readonly InstabilityCrossing[];
  /** Global unsampled instability ids (exposed once, never implied "No"). */
  readonly unsampledInstabilityIds: readonly string[];
}

export function useProfileInstabilities(
  sectionName: string | null,
  enabled: boolean,
): UseProfileInstabilitiesResult {
  const demoMode = useSession((state) => state.demoMode);
  const crossing = useInstabilityCrossing();

  const current = !demoMode
    && !crossing.isFetching
    && !crossing.isError
    && crossing.data?.storage_state === 'CURRENT'
    ? crossing.data
    : null;

  const crossings = useMemo<readonly InstabilityCrossing[]>(() => {
    if (!current || sectionName === null) return [];
    return current.crossings.filter(
      (row): row is InstabilityCrossing =>
        row.section === sectionName
        && Number.isFinite(row.d_start)
        && Number.isFinite(row.d_end)
        && Number.isFinite(row.z_min)
        && Number.isFinite(row.z_max),
    );
  }, [current, sectionName]);

  const unsampledInstabilityIds = useMemo<readonly string[]>(
    () => (current ? current.unsampled_instability_ids : []),
    [current],
  );

  const available = crossings.length > 0;
  return {
    available,
    active: enabled && available,
    crossings,
    unsampledInstabilityIds,
  };
}
