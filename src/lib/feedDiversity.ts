export function filterForYouCandidates<T extends { id?: string }>(rows: T[], excludeIds: string[] = []) {
  const excluded = new Set(excludeIds.filter(Boolean));
  return rows.filter(row => !row.id || !excluded.has(row.id));
}