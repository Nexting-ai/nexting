/** First session folder that appeared after we started `session/new`. */
export function firstNewGrokSessionId(
  existing: Iterable<string>,
  current: Iterable<string>,
): string | undefined {
  const known = new Set(
    [...existing].map((id) => id.trim()).filter(Boolean),
  );
  for (const id of current) {
    const next = id.trim();
    if (next && !known.has(next)) return next;
  }
  return undefined;
}
