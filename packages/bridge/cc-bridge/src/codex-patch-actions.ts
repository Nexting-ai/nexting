import { bridgeStateDir } from "./bridge-profile.js";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FileUpdateChange, TranscriptEntry } from "./types.js";

export type CodexPatchAction = "undo" | "reapply";

export type CodexPatchActionRequest = {
  requestId: string;
  sessionId: string;
  itemId: string;
  fingerprint: string;
  action: CodexPatchAction;
};

export type CodexPatchActionResult = {
  requestId: string;
  sessionId: string;
  itemId: string;
  fingerprint: string;
  action: CodexPatchAction;
  status: "success" | "unavailable" | "conflict" | "failed";
  nextAction?: CodexPatchAction;
  paths: string[];
  error?: string;
};

export type CodexPatchActionApplyInput = {
  root: string;
  patch: string;
  reverse: boolean;
};

type ApplyResult = { ok: true } | { ok: false; error: string };

type PersistedState = {
  version: 1;
  actions: Record<string, CodexPatchAction>;
};

export type CodexPatchActionServiceDeps = {
  readTranscript: (sessionId: string) => Promise<TranscriptEntry[] | null>;
  resolveCwd: (sessionId: string) => Promise<string | null>;
  statePath?: string;
  applyPatch?: (input: CodexPatchActionApplyInput) => Promise<ApplyResult>;
};

const COMPLETED_REQUEST_LIMIT = 256;
const PATCH_CHANGE_LIMIT = 512;
const PATCH_DIFF_CHARACTER_LIMIT = 8_000_000;

function supportedPatchSize(changes: FileUpdateChange[]): boolean {
  if (changes.length === 0 || changes.length > PATCH_CHANGE_LIMIT) return false;
  let characters = 0;
  for (const change of changes) {
    characters += change.diff.length;
    if (characters > PATCH_DIFF_CHARACTER_LIMIT) return false;
  }
  return true;
}

function canonicalChanges(changes: FileUpdateChange[]) {
  return changes.map((change) => ({
    path: change.path,
    kind: change.kind,
    diff: change.diff.replace(/\r\n/g, "\n"),
  }));
}

export function codexPatchFingerprint(
  cwd: string,
  itemId: string,
  changes: FileUpdateChange[],
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        cwd: path.resolve(cwd),
        itemId,
        changes: canonicalChanges(changes),
      }),
    )
    .digest("hex");
}

function emptyResult(
  request: CodexPatchActionRequest,
  status: CodexPatchActionResult["status"],
  error: string,
  paths: string[] = [],
): CodexPatchActionResult {
  return { ...request, status, paths, error };
}

async function run(
  command: string,
  args: string[],
  cwd: string,
  input?: string,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return await new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, LC_ALL: "C" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.once("error", (error) => {
      resolve({ ok: false, stdout, stderr: error.message });
    });
    child.once("close", (code) => {
      resolve({ ok: code === 0, stdout, stderr });
    });
    child.stdin.end(input);
  });
}

async function resolveGitRoot(cwd: string): Promise<string | null> {
  const result = await run(
    "git",
    ["rev-parse", "--show-toplevel"],
    path.resolve(cwd),
  );
  if (!result.ok) return null;
  const root = result.stdout.trim();
  return root ? path.resolve(root) : null;
}

function insideRoot(root: string, target: string): boolean {
  return target !== root && target.startsWith(`${root}${path.sep}`);
}

async function rejectsSymlink(root: string, relativePath: string) {
  const components = relativePath.split(/[\\/]+/).filter(Boolean);
  let cursor = root;
  for (const component of components) {
    cursor = path.join(cursor, component);
    try {
      if ((await fsp.lstat(cursor)).isSymbolicLink()) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }
  return false;
}

function quotePatchPath(value: string): string {
  const normalized = value.split(path.sep).join("/");
  if (/^[A-Za-z0-9._+@%/=-]+$/.test(normalized)) return normalized;
  return JSON.stringify(normalized);
}

function hunkBody(diff: string): string | null {
  const normalized = diff.replace(/\r\n/g, "\n");
  const firstHunk = normalized.indexOf("@@");
  if (firstHunk < 0) return null;
  const body = normalized.slice(firstHunk);
  const lines = body.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (index === lines.length - 1 && line === "") continue;
    if (
      line.startsWith("@@") ||
      line.startsWith(" ") ||
      line.startsWith("+") ||
      line.startsWith("-") ||
      line.startsWith("\\")
    ) {
      continue;
    }
    // Never let transcript data smuggle a second patch header around the path
    // validation performed for the structured change.
    return null;
  }
  return body.endsWith("\n") ? body : `${body}\n`;
}

type ResolvedChange = {
  oldPath: string | null;
  newPath: string | null;
  oldMode: "100644" | "100755" | null;
  newMode: "100644" | "100755" | null;
  hunk: string;
};

async function indexedFileMode(
  root: string,
  relativePath: string,
): Promise<"100644" | "100755" | null> {
  const result = await run(
    "git",
    ["--literal-pathspecs", "ls-files", "--stage", "--", relativePath],
    root,
  );
  if (!result.ok) return null;
  const match = /^(100644|100755)\s/.exec(result.stdout);
  return match?.[1] === "100644" || match?.[1] === "100755" ? match[1] : null;
}

async function workingTreeFileMode(
  root: string,
  relativePath: string,
): Promise<"100644" | "100755" | null> {
  try {
    const stat = await fsp.lstat(path.join(root, relativePath));
    if (!stat.isFile()) return null;
    return stat.mode & 0o111 ? "100755" : "100644";
  } catch {
    return null;
  }
}

async function resolveChange(
  root: string,
  cwd: string,
  change: FileUpdateChange,
  expectedAction: CodexPatchAction,
): Promise<ResolvedChange | null> {
  const resolveOne = async (raw: string): Promise<string | null> => {
    if (!raw || raw.includes("\0") || /[\r\n]/.test(raw)) return null;
    const absolute = path.resolve(cwd, raw);
    if (!insideRoot(root, absolute)) return null;
    const relative = path.relative(root, absolute);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      return null;
    }
    if (await rejectsSymlink(root, relative)) return null;
    return relative;
  };

  const hunk = hunkBody(change.diff);
  if (!hunk) return null;
  if (change.kind.type === "add") {
    const newPath = await resolveOne(change.path);
    if (!newPath) return null;
    const newMode =
      expectedAction === "undo"
        ? await workingTreeFileMode(root, newPath)
        : "100644";
    // Codex's structured FileUpdateChange omits mode metadata. A regular file
    // is reconstructable; an executable add is not, because a later manual
    // chmod is indistinguishable from the captured patch. Fail closed.
    return newMode === "100644"
      ? { oldPath: null, newPath, oldMode: null, newMode, hunk }
      : null;
  }
  if (change.kind.type === "delete") {
    const oldPath = await resolveOne(change.path);
    if (!oldPath) return null;
    const oldMode = await indexedFileMode(root, oldPath);
    return oldMode
      ? { oldPath, newPath: null, oldMode, newMode: null, hunk }
      : null;
  }
  const oldPath = await resolveOne(change.path);
  const newPath = change.kind.move_path
    ? await resolveOne(change.kind.move_path)
    : oldPath;
  if (!oldPath || !newPath) return null;
  if (oldPath !== newPath) {
    const [oldMode, newMode] = await Promise.all([
      indexedFileMode(root, oldPath),
      workingTreeFileMode(root, expectedAction === "undo" ? newPath : oldPath),
    ]);
    if (!oldMode || oldMode !== newMode) return null;
    return { oldPath, newPath, oldMode, newMode, hunk };
  }
  return { oldPath, newPath, oldMode: null, newMode: null, hunk };
}

async function buildPatch(
  root: string,
  cwd: string,
  changes: FileUpdateChange[],
  expectedAction: CodexPatchAction,
): Promise<string | null> {
  const parts: string[] = [];
  for (const change of changes) {
    const resolved = await resolveChange(root, cwd, change, expectedAction);
    if (!resolved) return null;
    const oldLabel = resolved.oldPath
      ? quotePatchPath(`a/${resolved.oldPath}`)
      : "/dev/null";
    const newLabel = resolved.newPath
      ? quotePatchPath(`b/${resolved.newPath}`)
      : "/dev/null";
    const diffOld = resolved.oldPath ?? resolved.newPath!;
    const diffNew = resolved.newPath ?? resolved.oldPath!;
    const modeLine = !resolved.oldPath
      ? `new file mode ${resolved.newMode!}\n`
      : !resolved.newPath
        ? `deleted file mode ${resolved.oldMode!}\n`
        : "";
    parts.push(
      `diff --git ${quotePatchPath(`a/${diffOld}`)} ${quotePatchPath(`b/${diffNew}`)}\n` +
        modeLine +
        `--- ${oldLabel}\n` +
        `+++ ${newLabel}\n` +
        resolved.hunk,
    );
  }
  return parts.join("");
}

async function defaultApplyPatch(
  input: CodexPatchActionApplyInput,
): Promise<ApplyResult> {
  const reverseArgs = input.reverse ? ["--reverse"] : [];
  const check = await run(
    "git",
    [
      "-c",
      "core.autocrlf=false",
      "apply",
      "--check",
      "--whitespace=nowarn",
      ...reverseArgs,
      "-",
    ],
    input.root,
    input.patch,
  );
  if (!check.ok) {
    return { ok: false, error: check.stderr.trim() || "patch_conflict" };
  }
  const applied = await run(
    "git",
    [
      "-c",
      "core.autocrlf=false",
      "apply",
      "--whitespace=nowarn",
      ...reverseArgs,
      "-",
    ],
    input.root,
    input.patch,
  );
  return applied.ok
    ? { ok: true }
    : { ok: false, error: applied.stderr.trim() || "patch_apply_failed" };
}

async function readState(statePath: string): Promise<PersistedState> {
  try {
    const parsed = JSON.parse(
      await fsp.readFile(statePath, "utf8"),
    ) as Partial<PersistedState>;
    if (
      parsed.version === 1 &&
      parsed.actions &&
      typeof parsed.actions === "object"
    ) {
      return { version: 1, actions: parsed.actions };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      // Corrupt state must never make file mutation less safe. Ignore it and
      // require a fresh Undo from the authoritative post-image instead.
    }
  }
  return { version: 1, actions: {} };
}

async function writeState(statePath: string, state: PersistedState) {
  await fsp.mkdir(path.dirname(statePath), { recursive: true, mode: 0o700 });
  const temporary = `${statePath}.${process.pid}.${randomUUID()}.tmp`;
  await fsp.writeFile(temporary, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  await fsp.rename(temporary, statePath);
}

export function createCodexPatchActionService(
  deps: CodexPatchActionServiceDeps,
) {
  const statePath =
    deps.statePath ??
    path.join(bridgeStateDir(os.homedir()), "codex-patch-actions.json");
  const applyPatch = deps.applyPatch ?? defaultApplyPatch;
  const completed = new Map<string, CodexPatchActionResult>();
  const inFlight = new Map<string, Promise<CodexPatchActionResult>>();
  const rootTails = new Map<string, Promise<void>>();
  let stateTail: Promise<void> = Promise.resolve();
  let statePromise: Promise<PersistedState> | null = null;

  const state = () => (statePromise ??= readState(statePath));

  const remember = (result: CodexPatchActionResult) => {
    completed.set(result.requestId, result);
    while (completed.size > COMPLETED_REQUEST_LIMIT) {
      completed.delete(completed.keys().next().value!);
    }
  };

  async function serialized<T>(
    root: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const previous = rootTails.get(root) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => {}).then(() => gate);
    rootTails.set(root, tail);
    await previous.catch(() => {});
    try {
      return await work();
    } finally {
      release();
      if (rootTails.get(root) === tail) rootTails.delete(root);
    }
  }

  async function serializedState<T>(work: () => Promise<T>): Promise<T> {
    const previous = stateTail;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    stateTail = previous.catch(() => {}).then(() => gate);
    await previous.catch(() => {});
    try {
      return await work();
    } finally {
      release();
    }
  }

  async function performOnce(
    request: CodexPatchActionRequest,
  ): Promise<CodexPatchActionResult> {
    if (!/^[a-f0-9]{64}$/.test(request.fingerprint)) {
      return emptyResult(request, "unavailable", "invalid_fingerprint");
    }
    const [entries, cwd] = await Promise.all([
      deps.readTranscript(request.sessionId),
      deps.resolveCwd(request.sessionId),
    ]);
    if (!entries || !cwd) {
      return emptyResult(request, "unavailable", "session_not_found");
    }
    const entry = entries.find(
      (candidate) =>
        candidate.kind === "file_change" && candidate.uuid === request.itemId,
    );
    const changes = entry?.fileChanges ?? [];
    const paths = changes.map((change) => change.path);
    if (
      !entry ||
      entry.fileChangeStatus === "inProgress" ||
      !supportedPatchSize(changes)
    ) {
      return emptyResult(request, "unavailable", "patch_not_completed", paths);
    }
    const authoritative = codexPatchFingerprint(cwd, request.itemId, changes);
    if (authoritative !== request.fingerprint) {
      return emptyResult(request, "unavailable", "stale_fingerprint", paths);
    }
    const canonicalCwd = await fsp.realpath(cwd).catch(() => path.resolve(cwd));
    const root = await resolveGitRoot(canonicalCwd);
    if (!root) {
      return emptyResult(request, "unavailable", "non_git_workspace", paths);
    }
    return await serialized(root, async () =>
      serializedState(async () => {
        const persisted = await state();
        const expectedAction = persisted.actions[request.fingerprint] ?? "undo";
        if (request.action !== expectedAction) {
          return emptyResult(request, "conflict", "stale_action", paths);
        }
        const patch = await buildPatch(
          root,
          canonicalCwd,
          changes,
          expectedAction,
        );
        if (!patch) {
          return emptyResult(
            request,
            "unavailable",
            "unsupported_patch",
            paths,
          );
        }
        const result = await applyPatch({
          root,
          patch,
          reverse: request.action === "undo",
        });
        if (!result.ok) {
          return emptyResult(request, "conflict", result.error, paths);
        }
        const nextAction: CodexPatchAction =
          request.action === "undo" ? "reapply" : "undo";
        persisted.actions[request.fingerprint] = nextAction;
        try {
          await writeState(statePath, persisted);
        } catch (error) {
          const rollback = await applyPatch({
            root,
            patch,
            reverse: request.action !== "undo",
          });
          if (expectedAction === "undo")
            delete persisted.actions[request.fingerprint];
          else persisted.actions[request.fingerprint] = expectedAction;
          return emptyResult(
            request,
            "failed",
            `state_persist_failed:${(error as Error).message}` +
              (rollback.ok ? "" : `;rollback_failed:${rollback.error}`),
            paths,
          );
        }
        return { ...request, status: "success", nextAction, paths };
      }),
    );
  }

  async function perform(
    request: CodexPatchActionRequest,
  ): Promise<CodexPatchActionResult> {
    const replay = completed.get(request.requestId);
    if (replay) return replay;
    const active = inFlight.get(request.requestId);
    if (active) return active;
    const promise = performOnce(request).then((result) => {
      remember(result);
      return result;
    });
    inFlight.set(request.requestId, promise);
    try {
      return await promise;
    } finally {
      inFlight.delete(request.requestId);
    }
  }

  async function annotate(
    sessionId: string,
    cwd: string,
    entries: TranscriptEntry[],
  ): Promise<TranscriptEntry[]> {
    const canonicalCwd = await fsp.realpath(cwd).catch(() => path.resolve(cwd));
    const root = await resolveGitRoot(canonicalCwd);
    const persisted = await state();
    return await Promise.all(
      entries.map(async (entry) => {
        if (entry.kind !== "file_change") return entry;
        const changes = entry.fileChanges ?? [];
        if (
          !entry.uuid ||
          entry.fileChangeStatus === "inProgress" ||
          changes.length === 0
        ) {
          return {
            ...entry,
            patchAction: "unavailable" as const,
            patchActionReason: "missingPatch" as const,
          };
        }
        if (!supportedPatchSize(changes)) {
          return {
            ...entry,
            patchAction: "unavailable" as const,
            patchActionReason: "unsupported" as const,
          };
        }
        const fingerprint = codexPatchFingerprint(cwd, entry.uuid, changes);
        if (!root) {
          return {
            ...entry,
            patchFingerprint: fingerprint,
            patchAction: "unavailable" as const,
            patchActionReason: "nonGitWorkspace" as const,
          };
        }
        const expectedAction = persisted.actions[fingerprint] ?? "undo";
        const patch = await buildPatch(
          root,
          canonicalCwd,
          changes,
          expectedAction,
        );
        if (!patch) {
          return {
            ...entry,
            patchFingerprint: fingerprint,
            patchAction: "unavailable" as const,
            patchActionReason: "unsupported" as const,
          };
        }
        return {
          ...entry,
          patchFingerprint: fingerprint,
          patchAction: expectedAction,
        };
      }),
    );
  }

  return { perform, annotate };
}
