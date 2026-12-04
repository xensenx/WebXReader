export const MAX_SEARCH_HISTORY = 4;

/**
 * Record a completed non-empty query at the front of the in-memory session history,
 * deduplicating existing entries and keeping at most `limit` items.
 */
export function addSearchHistoryEntry(
  history: readonly string[],
  rawQuery: string,
  limit = MAX_SEARCH_HISTORY,
): string[] {
  const query = rawQuery.trim();
  if (!query) return [...history];
  return [query, ...history.filter((entry) => entry !== query)].slice(0, limit);
}
