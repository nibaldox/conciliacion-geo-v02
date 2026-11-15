/**
 * Lightweight, dependency-free key registry shared by the API hooks and the
 * AI-chat invalidation constants. Keeping it in its own module avoids an
 * import cycle between `stores/aiChat` and `api/instabilities`, while
 * `api/instabilities` keeps re-exporting the same object so existing
 * consumers see no API change.
 */
export const INSTABILITY_QUERY_KEYS = {
  files: ['instability-files'],
  overlay: ['instability-overlay'],
  crossing: ['instability-crossing'],
} as const;
