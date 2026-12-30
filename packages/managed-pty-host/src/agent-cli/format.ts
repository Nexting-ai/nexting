import type {
  BoardEvent,
  BoardListScopesResult,
  BoardPostResult,
  BoardReadResult,
  BoardStatusResult,
  BoardWaitResult,
} from "@nexting/managed-pty";
import type {
  SkillActionResult,
  SpawnActionResult,
} from "./actions.js";
import type {
  CleanupWorkspaceResult,
  ExtendedStopPtyResult,
  GetOwnershipTreeResult,
} from "./rpc-client.js";

function formatEventLine(ev: BoardEvent): string {
  const toStr = ev.to.length > 0 ? ` -> ${ev.to.join(",")}` : "";
  const refsStr = ev.refs && ev.refs.length > 0 ? ` refs=[${ev.refs.join(",")}]` : "";
  const artStr = ev.payloadRef ? ` artifact=${ev.payloadRef}` : "";
  const header = `#${ev.seq} [${ev.kind}] ${ev.author.handle}${toStr}: ${ev.summary}${refsStr}${artStr}`;
  if (ev.body !== undefined) {
    return `${header}\n${ev.body}`;
  }
  return header;
}

export function formatSpawnResult(res: SpawnActionResult): string {
  const lines = [
    `Spawned ${res.pty.ptyId} (engine=${res.pty.metadata.engine ?? res.pty.command} state=${res.pty.state} created=${res.created} reused=${res.reused} cwd=${res.pty.cwd})`,
  ];
  if (res.workspaceIsolation) {
    lines.push(
      `  isolation=${res.workspaceIsolation.mode} id=${res.workspaceIsolation.workspaceIsolationId} status=${res.workspaceIsolation.status}`,
    );
  }
  if (res.briefEvent) {
    lines.push(
      `  brief posted: #${res.briefEvent.seq} in ${res.scopeId ?? res.briefEvent.scopeId} -> ${res.briefEvent.to.join(",")}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function formatPostResult(res: BoardPostResult): string {
  const ev = res.event;
  const dedup = res.deduplicated ? " (deduplicated)" : "";
  const art = ev.payloadRef ? ` artifact=${ev.payloadRef}` : "";
  return `Posted #${ev.seq} [${ev.kind}] in ${ev.scopeId} to=[${ev.to.join(",")}]${dedup}${art}: ${ev.summary}\n`;
}

export function formatReadResult(res: BoardReadResult): string {
  const lines = [`scope=${res.scopeId} head=#${res.headSeq} events=${res.events.length}`];
  for (const ev of res.events) {
    lines.push(formatEventLine(ev));
  }
  return `${lines.join("\n")}\n`;
}

export function formatWaitResult(res: BoardWaitResult): string {
  const state = res.woke ? "Woke" : res.timedOut ? "Timed out" : "Returned";
  const lines = [
    `${state} scope=${res.scopeId} head=#${res.headSeq} events=${res.events.length}`,
  ];
  for (const ev of res.events) {
    lines.push(formatEventLine(ev));
  }
  return `${lines.join("\n")}\n`;
}

export function formatStatusResult(res: BoardStatusResult): string {
  const s = res.scope;
  const stalled = s.stalledHandles.length > 0 ? s.stalledHandles.join(",") : "none";
  const lines = [
    `scope=${s.scopeId} policy=${s.routingPolicy} head=#${s.headSeq} active=${s.activeMembers} blocked=${s.blockedCount} stalled=${stalled}`,
  ];
  if (res.members.length === 0) {
    lines.push("  (no members)");
  } else {
    for (const m of res.members) {
      const pty = m.binding.ptyId ?? "-";
      const access = m.accessProfile ?? "-";
      const pending = m.pendingWakeSeq !== undefined ? ` pending=#${m.pendingWakeSeq}` : "";
      lines.push(
        `  ${m.handle}  state=${m.state}  access=${access}  pty=${pty}  cursors=d:${m.cursors.lastDeliveredSeq}/r:${m.cursors.lastReadSeq}/p:${m.cursors.lastPostSeq}${pending}`,
      );
    }
  }
  return `${lines.join("\n")}\n`;
}

export function formatTreeResult(res: GetOwnershipTreeResult): string {
  if (res.nodes.length === 0) {
    return "(no ownership tree nodes)\n";
  }
  const lines: string[] = [];
  for (const n of res.nodes) {
    const label = n.handle ? `${n.handle} (${n.ptyId})` : n.ptyId;
    const owner = n.ownerHandle ?? n.ownerPtyId ?? "root";
    const helpers = n.helperPtyIds.length > 0 ? ` helpers=[${n.helperPtyIds.join(",")}]` : "";
    lines.push(
      `${label}  state=${n.state}  access=${n.accessProfile}  canSpawn=${n.canSpawnHelpers}  owner=${owner}${helpers}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function formatScopesResult(res: BoardListScopesResult): string {
  const scopes = res.index.scopes;
  if (scopes.length === 0) {
    return "(no board scopes)\n";
  }
  const lines = scopes.map((s) => {
    const stalled = s.stalledHandles.length > 0 ? s.stalledHandles.join(",") : "none";
    return `${s.scopeId}  head=#${s.headSeq}  policy=${s.routingPolicy}  active=${s.activeMembers}  blocked=${s.blockedCount}  stalled=${stalled}`;
  });
  return `${lines.join("\n")}\n`;
}

export function formatStopResult(res: ExtendedStopPtyResult): string {
  const lines = [`Stopped ${res.ptyId} (state=${res.state})`];
  if (res.orphanedHelperPtyIds && res.orphanedHelperPtyIds.length > 0) {
    lines.push(`  orphanedHelperPtyIds=[${res.orphanedHelperPtyIds.join(",")}]`);
  }
  if (res.workspaceCleanup) {
    lines.push(
      `  workspaceCleanup=${res.workspaceCleanup.workspaceIsolationId} cleaned=${res.workspaceCleanup.cleaned} status=${res.workspaceCleanup.status}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function formatCleanupResult(res: CleanupWorkspaceResult): string {
  const lines = [
    `Cleanup ${res.workspaceIsolationId} (mode=${res.mode} cleaned=${res.cleaned} status=${res.status})`,
  ];
  if (res.reason) lines.push(`  reason=${res.reason}`);
  if (res.unlanded) {
    lines.push(
      `  unlanded: dirtyFiles=${res.unlanded.dirtyFiles} unmergedCommits=${res.unlanded.unmergedCommits}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function formatSkillResult(res: SkillActionResult): string {
  if ("installed" in res) {
    return [
      `skill=${res.skillName} target=${res.target} installed=${res.installed} upToDate=${res.upToDate} managedByNexting=${res.managedByNexting}`,
      `  targetDir=${res.targetDir}`,
      `  expectedSha256=${res.expectedSha256}`,
      `  actualSha256=${res.actualSha256 ?? "none"}`,
      `  ${res.permissionsSummary}`,
      "",
    ].join("\n");
  }
  if ("wrote" in res) {
    const fileLines = res.plannedFiles.map(
      (f) => `  [${f.action}] ${f.path} (mode=${f.mode}, ${f.bytes} bytes)`,
    );
    return [
      `skill=${res.skillName} target=${res.target} dryRun=${res.dryRun} wrote=${res.wrote} sha256=${res.sha256}`,
      ...fileLines,
      `  ${res.permissionsSummary}`,
      "",
    ].join("\n");
  }
  return [
    `skill=${res.skillName} target=${res.target} dryRun=${res.dryRun} removed=${res.removed} alreadyAbsent=${res.alreadyAbsent} dirRemoved=${res.dirRemoved}`,
    `  targetDir=${res.targetDir}`,
    ...(res.plannedFiles.length > 0 ? [`  files=${res.plannedFiles.join(", ")}`] : []),
    ...(res.retainedEntries.length > 0
      ? [`  retainedEntries=${res.retainedEntries.join(", ")}`]
      : []),
    `  ${res.permissionsSummary}`,
    "",
  ].join("\n");
}
