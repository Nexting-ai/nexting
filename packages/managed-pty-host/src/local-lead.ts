import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
  ManagedPtyError,
  PA_HARNESS_ENGINES,
  type LaunchSessionRequest,
  type ManagedAccessProfile,
  type PaHarnessEngine,
  type PaLaunchConfig,
  type PtyOwnershipInput,
} from "@nexting/managed-pty";

/** Installed by the embedding host, never taken from IPC, a project file or the environment. */
export interface LocalLeadProvider {
  validate(input: PaLaunchConfig): PaLaunchConfig;
  prepare(input: {
    engine: PaHarnessEngine;
    pa: PaLaunchConfig;
    nodeBinPath: string;
    existingArgs: readonly string[];
    supportsCodexNoDaemon: boolean;
    supportsPiMcpConfig: boolean;
  }): { cwd: string; args: string[]; envOverrides: Record<string, string> };
}

export const LEAD_ENV_KEYS = [
  "NEXTING_PA_TOKEN", "NEXTING_PA_SESSION_ID", "NEXTING_LEAD_APPS",
  "NEXTING_BOT_DIR", "NEXTING_PROJECT_PATH", "NEXTING_HARNESS_ROOT",
] as const;

function invalid(): never {
  throw new ManagedPtyError("invalid_pa_config", "Invalid or conflicting local lead options");
}

function directory(raw: unknown): string {
  if (typeof raw !== "string" || !path.isAbsolute(raw) || /[\0\r\n]/.test(raw)) invalid();
  try {
    if (statSync(raw).isDirectory()) return realpathSync.native(raw);
  } catch {
    // Never echo input paths or credentials in an IPC error.
  }
  return invalid();
}

function contains(parent: string, child: string): boolean {
  const delta = path.relative(parent, child);
  return !path.isAbsolute(delta) && delta !== ".." && !delta.startsWith(".." + path.sep);
}

// This limits what can be delegated to an engine. A lower access label alone
// cannot constrain an engine that has no matching mode.
export function requireEnforceableAccess(engine: string, profile: ManagedAccessProfile): void {
  if (profile === "full" || engine === "codex" || (engine === "claude" && profile === "workspace_write")) return;
  throw new ManagedPtyError("unsupported_permission", "The selected engine cannot enforce this permission");
}

export function planLocalLead(msg: LaunchSessionRequest, isRoot: boolean, provider?: LocalLeadProvider) {
  if (msg.pa === undefined) return;
  if (!isRoot) throw new ManagedPtyError("pa_launch_root_only", "Only the host can start a local lead");
  if (!provider) throw new ManagedPtyError("pa_harness_unavailable", "No local lead provider is installed");
  const engine = PA_HARNESS_ENGINES.find(candidate => candidate === msg.engine);
  if (!engine) throw new ManagedPtyError("unsupported_pa_engine", "Unsupported local lead engine");
  const permission = msg.permissionMode;
  if (!permission) throw new ManagedPtyError("pa_permission_required", "Choose an explicit permission");
  if (permission !== "read-only" && permission !== "default" && permission !== "bypass") invalid();
  const accessProfile = permission === "read-only" ? "read_only" : permission === "default" ? "workspace_write" : "full";
  requireEnforceableAccess(engine, accessProfile);

  const input = msg.ownership;
  if ((input !== undefined && (!input || typeof input !== "object" || Array.isArray(input))) ||
      (input?.handle !== undefined && input.handle !== "next") || input?.ownerPtyId !== undefined ||
      (input?.canSpawnHelpers !== undefined && typeof input.canSpawnHelpers !== "boolean") ||
      (input?.accessProfile !== undefined && input.accessProfile !== accessProfile) ||
      (msg.mode !== undefined && msg.mode !== "new") || msg.nativeSessionId !== undefined ||
      (msg.workspaceIsolation !== undefined && msg.workspaceIsolation?.mode !== "inherit") ||
      !msg.pa || typeof msg.pa !== "object" || Array.isArray(msg.pa)) invalid();
  const workspace = msg.metadata?.workspaceId ?? input?.rootWorkspaceId;
  if (typeof workspace !== "string" || !workspace.trim()) invalid();
  const pa = provider.validate(msg.pa);
  const cwd = directory(msg.cwd);
  const project = directory(pa.projectPath);
  const settings = directory(pa.botDir);
  if (contains(project, settings) || contains(settings, project) ||
      (cwd !== settings && cwd !== project) ||
      (msg.metadata?.workspaceRoot !== undefined && directory(msg.metadata.workspaceRoot) !== project)) invalid();
  const ownership: PtyOwnershipInput = {
    handle: "next", accessProfile, rootWorkspaceId: input?.rootWorkspaceId ?? workspace,
    canSpawnHelpers: input?.canSpawnHelpers ?? true,
  };
  return { pa, engine, ownership, provider, workspace };
}

export function prepareLocalLead(
  lead: NonNullable<ReturnType<typeof planLocalLead>>,
  runtime: Omit<Parameters<LocalLeadProvider["prepare"]>[0], "pa" | "engine">,
) {
  const { provider, pa, engine } = lead;
  const prepared = provider.prepare({ ...runtime, pa, engine });
  if (prepared.cwd !== pa.botDir || (pa.paToken && prepared.args.some(arg => arg.includes(pa.paToken!)))) invalid();
  const envOverrides: Record<string, string> = {};
  for (const key of LEAD_ENV_KEYS) {
    const value = prepared.envOverrides[key];
    if (typeof value === "string") envOverrides[key] = value;
  }
  return { args: prepared.args, cwd: pa.botDir, envOverrides };
}
