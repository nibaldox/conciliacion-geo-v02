import type {
  ComparisonResult,
  InstabilityBenchFlag,
  InstabilityEvaluationState,
  InstabilityRowBinding,
  InstabilityRowIdentity,
  InstabilityStorageCurrent,
  InstabilityStorageResponse,
} from '../../api/types';

/**
 * Advisory projection of one comparison row. The comparison row itself is
 * never mutated, copied into results or exported: this object is a read-only
 * view for the table.
 *
 * `affected === null` is the only representation of "not evaluable" (no
 * binding, unevaluable/ambiguous binding, duplicate flag, stale snapshot or a
 * refetch in progress). It must render as "—", never as "No".
 */
export interface InstabilityRowAdvisory {
  affected: boolean | null;
  instability_ids: readonly string[];
  overlap_m: number | null;
  declared_level_matches: boolean | null;
  /**
   * Evaluation state actually used for this row, or `null` when there is no
   * CURRENT snapshot/binding. A binding with `EVALUATED` state still yields
   * `null` advisory fields when its flag is missing or duplicated.
   */
  evaluation_state: InstabilityEvaluationState | null;
}

/** One input row plus its advisory view, in the same order as the input. */
export interface InstabilityTableRow {
  row: ComparisonResult;
  advisory: InstabilityRowAdvisory;
}

/**
 * Joins a CURRENT instability snapshot against comparison rows.
 *
 * Contract:
 * - Callers must pass `null` while the query is fetching/refetching or in
 *   error; a cached CURRENT payload must not be reused (`—`, never a stale
 *   "Afectado"/"No"). STALE/NOT_AVAILABLE responses are also all "—".
 * - Matching uses strict equality of the five identity fields
 *   (`section`, `type`, `bench_num`, `bench_num_topo`, `level`). Missing
 *   optional fields are equivalent to `null` (the API's `.get` semantics),
 *   while numbers and their string spellings are different values.
 * - JavaScript cannot distinguish an integer `0` from a float `0.0` (both are
 *   the same number after JSON parsing). Two server identities that only
 *   differ that way collapse into one local identity and are treated as
 *   ambiguous, not resolved by choosing the first.
 * - The comparison-row identity is bucketed from the row fields themselves.
 *   The server-emitted `binding.row_key` is only used to find its flag; it is
 *   never reconstructed, hashed or derived on the client.
 * - A row is evaluated only when exactly one binding with the same identity
 *   has state `EVALUATED` and exactly one flag matches that binding's
 *   `row_key`. Duplicate rows, bindings or flags are `AMBIGUOUS` (`—`), and a
 *   missing flag is never interpreted as `affected: false`.
 * - Complexity is O(rows + bindings + flags); row order is preserved.
 */
export function joinInstabilityRows(
  rows: readonly ComparisonResult[],
  response: InstabilityStorageResponse | null | undefined,
): InstabilityTableRow[] {
  if (rows.length === 0) return [];
  if (!isCurrentSnapshot(response)) {
    return rows.map((row) => ({ row, advisory: unavailableAdvisory(null) }));
  }

  const rowIdentityKeys = rows.map((row) => comparisonIdentityKey(toRowIdentity(row)));
  const rowIdentityCounts = new Map<string, number>();
  for (const key of rowIdentityKeys) {
    rowIdentityCounts.set(key, (rowIdentityCounts.get(key) ?? 0) + 1);
  }

  const bindingsByIdentity = new Map<string, InstabilityRowBinding[]>();
  const bindingKeyCounts = new Map<string, number>();
  for (const binding of response.row_bindings) {
    if (!isRowBinding(binding)) continue;
    const key = comparisonIdentityKey(binding.identity);
    const bucket = bindingsByIdentity.get(key);
    if (bucket) bucket.push(binding);
    else bindingsByIdentity.set(key, [binding]);
    bindingKeyCounts.set(binding.row_key, (bindingKeyCounts.get(binding.row_key) ?? 0) + 1);
  }

  const flagsByRowKey = new Map<string, InstabilityBenchFlag[]>();
  for (const flag of response.bench_flags) {
    if (!isBenchFlag(flag)) continue;
    const bucket = flagsByRowKey.get(flag.row_key);
    if (bucket) bucket.push(flag);
    else flagsByRowKey.set(flag.row_key, [flag]);
  }

  return rows.map((row, index) => {
    const key = rowIdentityKeys[index];
    if ((rowIdentityCounts.get(key) ?? 0) > 1) {
      return { row, advisory: unavailableAdvisory('AMBIGUOUS') };
    }

    const bindings = bindingsByIdentity.get(key);
    if (!bindings || bindings.length === 0) {
      return { row, advisory: unavailableAdvisory('UNEVALUABLE') };
    }
    if (bindings.length > 1) {
      return { row, advisory: unavailableAdvisory('AMBIGUOUS') };
    }

    const binding = bindings[0];
    if (binding.evaluation_state !== 'EVALUATED') {
      return { row, advisory: unavailableAdvisory(binding.evaluation_state) };
    }
    if ((bindingKeyCounts.get(binding.row_key) ?? 0) > 1) {
      return { row, advisory: unavailableAdvisory('AMBIGUOUS') };
    }

    const flags = flagsByRowKey.get(binding.row_key);
    if (!flags || flags.length === 0) {
      return { row, advisory: unavailableAdvisory('UNEVALUABLE') };
    }
    if (flags.length > 1) {
      return { row, advisory: unavailableAdvisory('AMBIGUOUS') };
    }

    const flag = flags[0];
    return {
      row,
      advisory: {
        affected: flag.affected,
        instability_ids: [...flag.instability_ids],
        overlap_m: flag.overlap_m,
        declared_level_matches: flag.declared_level_matches,
        evaluation_state: 'EVALUATED',
      },
    };
  });
}

function isCurrentSnapshot(
  response: InstabilityStorageResponse | null | undefined,
): response is InstabilityStorageCurrent {
  return (
    response !== null &&
    response !== undefined &&
    response.storage_state === 'CURRENT' &&
    typeof response.analysis_revision === 'string' &&
    typeof response.files_revision === 'string' &&
    Array.isArray(response.row_bindings) &&
    Array.isArray(response.bench_flags)
  );
}

function toRowIdentity(row: ComparisonResult): InstabilityRowIdentity {
  return {
    section: row.section ?? null,
    type: row.type ?? null,
    bench_num: row.bench_num ?? null,
    bench_num_topo: row.bench_num_topo ?? null,
    level: row.level ?? null,
  };
}

/**
 * Local-only identity serialization for equality checks. This is deliberately
 * NOT the server `row_key` format: it prefixes the JavaScript type of every
 * field and represents `null` as a tagged tuple, so `null`, `"null"`, `0`,
 * `"0"` and `0.0` (once parsed) remain distinguishable where JavaScript can
 * do so. JSON.stringify preserves non-ASCII text.
 */
function comparisonIdentityKey(identity: InstabilityRowIdentity): string {
  return JSON.stringify([
    typedKey(identity.section),
    typedKey(identity.type),
    typedKey(identity.bench_num),
    typedKey(identity.bench_num_topo),
    typedKey(identity.level),
  ]);
}

function typedKey(value: unknown): [string, unknown] {
  if (value === null || value === undefined) return ['null', null];
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return ['number', 'NaN'];
    if (!Number.isFinite(value)) return ['number', String(value)];
    return ['number', value];
  }
  if (typeof value === 'string') return ['string', value];
  if (typeof value === 'boolean') return ['boolean', value];
  return [typeof value, String(value)];
}

function unavailableAdvisory(state: InstabilityEvaluationState | null): InstabilityRowAdvisory {
  return {
    affected: null,
    instability_ids: [],
    overlap_m: null,
    declared_level_matches: null,
    evaluation_state: state,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isIdentityFieldValue(value: unknown): boolean {
  return value === null || value === undefined || typeof value === 'string' || typeof value === 'number';
}

function isRowBinding(value: unknown): value is InstabilityRowBinding {
  if (!isRecord(value)) return false;
  if (typeof value.row_key !== 'string') return false;
  const identity = value.identity;
  if (!isRecord(identity)) return false;
  return (
    isIdentityFieldValue(identity.section) &&
    isIdentityFieldValue(identity.type) &&
    isIdentityFieldValue(identity.bench_num) &&
    isIdentityFieldValue(identity.bench_num_topo) &&
    isIdentityFieldValue(identity.level)
  );
}

function isBenchFlag(value: unknown): value is InstabilityBenchFlag {
  return (
    isRecord(value) &&
    typeof value.row_key === 'string' &&
    typeof value.affected === 'boolean' &&
    Array.isArray(value.instability_ids) &&
    value.instability_ids.every((id) => typeof id === 'string') &&
    (value.overlap_m === null || typeof value.overlap_m === 'number') &&
    (value.declared_level_matches === null || typeof value.declared_level_matches === 'boolean')
  );
}
