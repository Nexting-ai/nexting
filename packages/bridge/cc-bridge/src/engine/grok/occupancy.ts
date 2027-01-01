export type GrokDiskSession = {
  sessionId: string;
  title: string;
  nameSource?: string | null;
  cwd: string;
  updatedAt?: string;
  lastActiveAt?: string;
  totalMessages?: number;
  model?: string;
  effort?: string;
  permissionMode?: string;
  gitBranch?: string;
  lastTurnSummary?: string;
};

export type GrokPresence = "live" | "idle";
export type GrokActivity = "working" | "idle";

export type GrokPendingControl = {
  turnRequestId?: string;
  promptId: string;
  title?: string;
};

export type GrokWorkPhase =
  | "preparing"
  | "thinking"
  | "responding"
  | "working";

export type GrokProjectedSession = GrokDiskSession & {
  presence: GrokPresence;
  activity: GrokActivity;
  workPhase?: GrokWorkPhase;
  tuiPhase?: string;
  phaseStartedAt?: string;
  tuiLabel?: string;
  pendingPromptId?: string;
  pendingPromptTitle?: string;
  activeFlags: string[];
  hasUnreadTurn: boolean;
};

export type GrokSessionAction =
  | { load: true; send: true }
  | { load: false; send: false; reason: "not_found" };

export function projectGrokSessions(input: {
  disk: GrokDiskSession[];
  leaderSessionIds: string[];
  foreignPagerSessionIds: string[];
  tuiLiveSessionIds?: string[];
  acpLoadedSessionIds?: string[];
  workingSessionIds?: string[];
  workPhases?: Record<string, GrokWorkPhase>;
  tuiPhases?: Record<string, string>;
  tuiLabels?: Record<string, string>;
  phaseStartedAt?: Record<string, string>;
  pendingControls?: Record<string, GrokPendingControl>;
  unreadSessionIds?: string[];
}): GrokProjectedSession[] {
  const tuiLive = new Set(
    input.tuiLiveSessionIds ?? input.leaderSessionIds,
  );
  const acpLoaded = new Set(input.acpLoadedSessionIds ?? []);
  const foreign = new Set(input.foreignPagerSessionIds);
  const working = new Set(input.workingSessionIds ?? []);
  const phases = input.workPhases ?? {};
  const tuiPhases = input.tuiPhases ?? {};
  const labels = input.tuiLabels ?? {};
  const started = input.phaseStartedAt ?? {};
  const unread = new Set(input.unreadSessionIds ?? []);
  const pending = input.pendingControls ?? {};
  return input.disk.map((row) => {
    let presence: GrokPresence = "idle";
    if (tuiLive.has(row.sessionId) || foreign.has(row.sessionId)) {
      presence = "live";
    }
    const control = pending[row.sessionId];
    const isWorking =
      working.has(row.sessionId) &&
      (presence === "live" || acpLoaded.has(row.sessionId));
    const workPhase = isWorking ? (phases[row.sessionId] ?? "working") : undefined;
    const tuiPhase = isWorking ? tuiPhases[row.sessionId] : undefined;
    const phaseStartedAt = isWorking ? started[row.sessionId] : undefined;
    const tuiLabel =
      labels[row.sessionId] ||
      (tuiPhase === "waiting_for_model"
        ? "Waiting for response"
        : tuiPhase === "streaming_reasoning"
          ? "Thinking"
          : tuiPhase === "streaming_text"
            ? "Responding"
            : tuiPhase === "tool_execution"
              ? "Running tool"
              : tuiPhase === "permission_prompt"
                ? "Action Required"
                : undefined);
    return {
      ...row,
      presence,
      activity: isWorking ? "working" : "idle",
      ...(workPhase ? { workPhase } : {}),
      ...(tuiPhase ? { tuiPhase } : {}),
      ...(phaseStartedAt ? { phaseStartedAt } : {}),
      ...(tuiLabel ? { tuiLabel } : {}),
      ...(control
        ? {
            pendingPromptId: control.promptId,
            pendingPromptTitle: control.title,
            activeFlags: ["waitingOnApproval"],
          }
        : { activeFlags: [] }),
      hasUnreadTurn: unread.has(row.sessionId) && !control && !isWorking,
    };
  });
}

/** Fat `gb_snapshot` through Cloudflare/Caddy 1006s the WSS after open
 *  (this Mac: 300+ disk sessions). Keep live/working/unread, then the
 *  newest idle rows. Phone list is cache + a recency page, not the dump. */
export const GROK_CLOUD_SNAPSHOT_MAX = 24;

export type GrokCloudSnapshotRow = {
  sessionId: string;
  presence?: GrokPresence | string;
  activity?: GrokActivity | string;
  hasUnreadTurn?: boolean;
  lastActiveAt?: string;
  updatedAt?: string;
};

const SLIM_SNAPSHOT_KEYS = [
  "title",
  "cwd",
  "presence",
  "activity",
  "workPhase",
  "tuiPhase",
  "phaseStartedAt",
  "tuiLabel",
  "pendingPromptId",
  "activeFlags",
  "hasUnreadTurn",
  "updatedAt",
  "lastActiveAt",
  "totalMessages",
  "gitBranch",
  "permissionMode",
] as const;

export type GrokCloudSlimSnapshotRow = GrokCloudSnapshotRow & {
  title?: string;
  cwd?: string;
  workPhase?: string;
  tuiPhase?: string;
  phaseStartedAt?: string;
  tuiLabel?: string;
  pendingPromptId?: string;
  activeFlags?: string[];
  totalMessages?: number;
  gitBranch?: string;
  permissionMode?: string;
};

export function slimGrokCloudSnapshotRow(
  row: GrokCloudSlimSnapshotRow & Record<string, unknown>,
): GrokCloudSlimSnapshotRow {
  const slim: GrokCloudSlimSnapshotRow = { sessionId: row.sessionId };
  for (const key of SLIM_SNAPSHOT_KEYS) {
    const value = row[key];
    if (value !== undefined) {
      (slim as Record<string, unknown>)[key] = value;
    }
  }
  return slim;
}

function snapshotRecencyMs(row: GrokCloudSnapshotRow): number {
  const raw = row.lastActiveAt || row.updatedAt || "";
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function capGrokCloudSnapshot<T extends GrokCloudSnapshotRow>(
  rows: T[],
  max = GROK_CLOUD_SNAPSHOT_MAX,
): T[] {
  if (rows.length <= max) return rows;
  const mustKeep = (row: T) =>
    row.presence === "live" ||
    row.activity === "working" ||
    row.hasUnreadTurn === true;
  const pinned = rows.filter(mustKeep);
  const pinnedIds = new Set(pinned.map((row) => row.sessionId));
  const rest = rows
    .filter((row) => !pinnedIds.has(row.sessionId))
    .sort((a, b) => snapshotRecencyMs(b) - snapshotRecencyMs(a));
  const room = Math.max(0, max - pinned.length);
  return pinned.length >= max ? pinned : [...pinned, ...rest.slice(0, room)];
}

export function withGrokSourceDevice<T extends object>(
  rows: T[],
  sourceDeviceId: string,
): Array<T & { sourceDeviceId: string }> {
  return rows.map((row) => ({ ...row, sourceDeviceId }));
}

/** The runtime and regression replay use the same projection. Project location is
 * required by phone new-session selection; transcript/configuration remain omitted. */
export function grokCloudSnapshot(
  rows: GrokProjectedSession[],
  sourceDeviceId: string,
  sealTitle: (sessionId: string, title: string) => string,
): Array<GrokCloudSlimSnapshotRow & { sourceDeviceId: string }> {
  return withGrokSourceDevice(
    capGrokCloudSnapshot(rows.map((row) => slimGrokCloudSnapshotRow({
      ...row,
      title: sealTitle(row.sessionId, row.title),
    }))),
    sourceDeviceId,
  );
}

export function uniqueGrokIds(...groups: Iterable<string>[]): string[] {
  const out = new Set<string>();
  for (const group of groups) {
    for (const id of group) {
      const trimmed = id.trim();
      if (trimmed) out.add(trimmed);
    }
  }
  return [...out];
}

export function grokSessionAction(
  sessionId: string,
  rows: GrokProjectedSession[],
): GrokSessionAction {
  const row = rows.find((r) => r.sessionId === sessionId);
  if (!row) return { load: false, send: false, reason: "not_found" };
  return { load: true, send: true };
}
