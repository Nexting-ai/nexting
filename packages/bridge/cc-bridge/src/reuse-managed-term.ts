export type ManagedTermRef = {
  termId: string;
  sessionId?: string;
  isCurrentTarget?: boolean;
};

/** If this Claude session already has a phone-started PTY on this Mac,
 * return that termId so a later send injects into it. Never invent a twin
 * `--resume` while the original TUI is still alive. Brand-new sessions
 * (`announceAsNew`) always spawn. */
export function existingManagedTermId(opts: {
  sessionId: string | undefined;
  announceAsNew: boolean;
  terms: Iterable<ManagedTermRef>;
}): string | undefined {
  if (opts.announceAsNew) return undefined;
  const sessionId = opts.sessionId?.trim();
  if (!sessionId || sessionId === "new") return undefined;
  for (const term of opts.terms) {
    if (term.sessionId === sessionId && term.isCurrentTarget !== false)
      return term.termId;
  }
  return undefined;
}
