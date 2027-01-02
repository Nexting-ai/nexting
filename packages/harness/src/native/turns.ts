/**
 * One native turn as recorded by the engine. `human` turns were started by a person typing into the
 * session; other turns (tool callbacks, background notifications, scheduled wake-ups) only extend the
 * preceding human turn's activity and never count as a turn of their own.
 */
export type TurnSpan = {
  human: boolean; turnId?: string; startedAt: number; humanMessage: string | null;
  lastModelAt: number | null; endedAt: number | null; contextTokens?: number;
  editedFiles: Set<string>; shellFiles: Set<string>; pullRequests: Set<string>;
};

export type NativeTurnWindow = { turnId?: string; startedAt: number; endedAt: number | null; human: boolean };

export const newSpan = (human: boolean, startedAt: number, turnId?: string): TurnSpan => ({
  human, startedAt, humanMessage: null, lastModelAt: null, endedAt: null,
  editedFiles: new Set(), shellFiles: new Set(), pullRequests: new Set(), ...(turnId !== undefined ? { turnId } : {}),
});

export const parseTime = (raw: unknown): number | null => {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const t = typeof raw === "number" ? raw : Date.parse(raw);
  return Number.isFinite(t) ? t : null;
};

export const spanWindows = (spans: readonly TurnSpan[]): NativeTurnWindow[] => spans.map(s => ({
  ...(s.turnId !== undefined ? { turnId: s.turnId } : {}), startedAt: s.startedAt,
  endedAt: s.endedAt === null ? null : Math.max(s.endedAt, s.lastModelAt ?? s.endedAt), human: s.human,
}));

/** A new human input starts a group. A leading background span still owns its activity. */
export function groupTurns<T extends TurnSpan>(spans: readonly T[]): [T, ...T[]][] {
  const groups: [T, ...T[]][] = [];
  for (const span of spans) {
    if (span.human || groups.length === 0) groups.push([span]);
    else groups[groups.length - 1]!.push(span);
  }
  return groups;
}

/** A later turn bounds the observed activity of its predecessor. Keep tool edits ahead of shell hints. */
export function turnEvidence(group: readonly [TurnSpan, ...TurnSpan[]], nextStart: number, links?: ReadonlySet<string>) {
  const head = group[0];
  let at = head.startedAt, contextTokens: number | undefined;
  const edited = new Set<string>(), shell = new Set<string>(), prs = new Set(links);
  for (const span of group) {
    at = Math.min(nextStart, Math.max(at, span.lastModelAt ?? span.startedAt));
    if (span.contextTokens !== undefined) contextTokens = span.contextTokens;
    span.editedFiles.forEach(f => edited.add(f));
    span.shellFiles.forEach(f => { if (!edited.has(f)) shell.add(f); });
    span.pullRequests.forEach(p => prs.add(p));
  }
  return {
    at, contextTokens, toolEditedFiles: [...edited], shellTouchedFiles: [...shell].filter(f => !edited.has(f)),
    linkedPullRequests: [...prs],
  };
}
