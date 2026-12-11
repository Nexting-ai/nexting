export type CursorPublishedListRow = {
  sessionId: string;
  snapshotPosition?: number;
  pinned?: boolean;
  archived?: boolean;
  title?: string;
  cwd?: string;
  repositoryId?: string;
  status?: string;
  updatedAt?: string;
  surface?: string;
};

export function cursorDesktopShouldPollCatalog(runtimeKind: string): boolean {
  return runtimeKind !== "desktop";
}

export function cursorCatalogRefreshGate(run: () => Promise<void>): () => Promise<void> {
  let inflight: Promise<void> | null = null;
  let queued = false;
  return async () => {
    if (inflight) {
      queued = true;
      return inflight;
    }
    inflight = (async () => {
      do {
        queued = false;
        await run();
      } while (queued);
    })().finally(() => {
      inflight = null;
    });
    return inflight;
  };
}

export function cursorSidebarMutationReadbackMatches(input: {
  authority: string;
  expected: boolean;
  actual: boolean | undefined;
}): boolean {
  return input.authority === "verified" &&
    input.actual !== undefined &&
    input.actual === input.expected;
}

export function cursorPublishedListFingerprint(
  rows: CursorPublishedListRow[],
  sidebarSnapshot?: Record<string, unknown>,
): string {
  return JSON.stringify({
    sidebarSnapshot: sidebarSnapshot ?? null,
    rows: rows.map((row) => [
      row.sessionId,
      row.snapshotPosition ?? 0,
      row.pinned === true,
      row.archived === true,
      row.title ?? "",
      row.cwd ?? "",
      row.repositoryId ?? "",
      row.status ?? "",
      row.updatedAt ?? "",
      row.surface ?? "",
    ]),
  });
}

export function cursorSnapshotShouldPublish(input: {
  previousFingerprint?: string;
  nextFingerprint: string;
  requestId?: string;
  force?: boolean;
}): boolean {
  if (input.force) return true;
  if (typeof input.requestId === "string" && input.requestId.length > 0) return true;
  return input.previousFingerprint !== input.nextFingerprint;
}
