import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TaskBudgetController, type TaskLedgerView } from "./budget.js";
import { OperatorModelClient, type ChatMessage, type ChatToolDefinition, type OperatorModelConfig } from "./operator-model.js";
import type { Ledger } from "./scheduler/ledger.js";
import type { SchedulerEngineId, Usage } from "./scheduler/types.js";
import { SessionSnapshotStore, type SessionCard } from "./snapshot.js";

const MAX_READ_BYTES = 256 * 1024, MAX_WRITE_BYTES = 2 * 1024 * 1024, MAX_SHELL_BYTES = 64 * 1024, STREAM_CHUNK_BYTES = 64 * 1024;
const DEFAULT_MAX_STEPS = 12, DEFAULT_SHELL_TIMEOUT_MS = 15_000, DEFAULT_MAX_SCAN_FILES = 2_000;
const IGNORED_SCAN_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", ".venv", "__pycache__"]);
const BLOCKED_HOME_SUBDIRS = [".ssh", ".gnupg", ".aws", ".kube"] as const;
const SAFE_SHELL_ENV_KEYS = ["PATH", "HOME", "LANG", "LC_ALL", "SYSTEMROOT", "COMSPEC"] as const;
const NOFOLLOW_FLAG = fs.constants.O_NOFOLLOW ?? 0;
const NONBLOCK_FLAG = fs.constants.O_NONBLOCK ?? 0;

export type OperatorArtifact = { path: string; absolutePath: string; bytes: number; sha256: string };
export type ExecutedToolRecord = { id: string; name: string; ok: boolean; summary: string };
export type OperatorTaskStatus = "completed" | "budget_exceeded" | "max_steps_exceeded";
export type ShellSandboxCommand = (params: { command: string; cwd: string; workspaceRoot: string; tmpDir: string }) => { file: string; args: string[] };

export type OperatorTaskOptions = {
  taskId?: string; sessionId?: string; computerId?: string; engine?: SchedulerEngineId;
  workspaceDir: string; prompt: string; systemPrompt?: string; model: OperatorModelConfig | OperatorModelClient;
  maxSteps?: number; maxTokens?: number; allowShell?: boolean; allowUnsandboxedShell?: boolean;
  sandboxCommand?: ShellSandboxCommand; platform?: NodeJS.Platform; maxScanFiles?: number;
  readOnly?: boolean; shellTimeoutMs?: number;
  approveTool?: (call: { name: string; arguments: Record<string, unknown> }) => boolean | Promise<boolean>;
  budget?: TaskBudgetController; snapshots?: SessionSnapshotStore; ledger?: Ledger | null; now?: () => number; signal?: AbortSignal;
};

export type OperatorTaskResult = {
  status: OperatorTaskStatus; taskId: string; sessionId: string; finalText: string;
  artifacts: OperatorArtifact[]; artifactsComplete: boolean; toolCalls: ExecutedToolRecord[];
  usage: Usage; taskLedger: TaskLedgerView; sessionCard: SessionCard | undefined;
};

type DirIdentity = { path: string; dev: number; ino: number };

const realpathNative = (p: string): string => (fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p));
const isInsideRoot = (candidate: string, rootReal: string): boolean => candidate === rootReal || candidate.startsWith(`${rootReal}${path.sep}`);
function lstatOrNull(target: string): fs.Stats | null { try { return fs.lstatSync(target); } catch { return null; } }

export function resolveWorkspaceRoot(workspaceDir: string): string {
  if (typeof workspaceDir !== "string" || !workspaceDir.trim() || workspaceDir.includes("\0")) throw new Error("workspace_invalid");
  const resolved = realpathNative(path.resolve(workspaceDir));
  if (!fs.statSync(resolved).isDirectory()) throw new Error("workspace_not_directory");
  if (resolved === path.parse(resolved).root) throw new Error("workspace_root_forbidden");
  const homeReal = (() => { try { return realpathNative(os.homedir()); } catch { return path.resolve(os.homedir()); } })();
  if (resolved === homeReal) throw new Error("workspace_home_root_forbidden");
  for (const sub of BLOCKED_HOME_SUBDIRS) {
    const blocked = path.join(homeReal, sub);
    if (resolved === blocked || resolved.startsWith(`${blocked}${path.sep}`)) throw new Error("workspace_sensitive_forbidden");
  }
  return resolved;
}

function parseRelativeSegments(rawRel: unknown): string[] {
  const rel = typeof rawRel === "string" ? rawRel.trim() : "";
  const win = process.platform === "win32";
  if (!rel || rel.includes("\0") || path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel) || rel.startsWith("/") || (win && rel.startsWith("\\"))) {
    throw new Error("workspace_path_outside_root");
  }
  const splitRe = win ? /[\\/]+/ : /\/+/;
  const stack: string[] = [];
  for (const seg of rel.split(splitRe)) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) throw new Error("workspace_path_outside_root");
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return stack;
}

export function verifyAncestorChain(rootReal: string, chain: readonly DirIdentity[]): void {
  for (const node of chain) {
    const lst = lstatOrNull(node.path);
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory() || lst.dev !== node.dev || lst.ino !== node.ino) {
      throw new Error("workspace_symlink_escape_forbidden");
    }
  }
  const deepest = chain.at(-1);
  if (deepest) {
    let resolved: string;
    try { resolved = realpathNative(deepest.path); } catch { throw new Error("workspace_symlink_escape_forbidden"); }
    if (!isInsideRoot(resolved, rootReal)) throw new Error("workspace_symlink_escape_forbidden");
  }
}

function walkVerifiedParents(rootReal: string, parentSegments: readonly string[], createMissing: boolean): { dirPath: string; chain: DirIdentity[] } {
  const rootLst = lstatOrNull(rootReal);
  if (!rootLst || rootLst.isSymbolicLink() || !rootLst.isDirectory()) throw new Error("workspace_symlink_escape_forbidden");
  const chain: DirIdentity[] = [{ path: rootReal, dev: rootLst.dev, ino: rootLst.ino }];
  let cur = rootReal;
  for (const seg of parentSegments) {
    if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\0") || (process.platform === "win32" && seg.includes("\\"))) {
      throw new Error("workspace_path_outside_root");
    }
    const next = path.join(cur, seg);
    let lst = lstatOrNull(next);
    if (!lst) {
      if (!createMissing) throw new Error("ENOENT");
      verifyAncestorChain(rootReal, chain);
      fs.mkdirSync(next, { mode: 0o755 });
      verifyAncestorChain(rootReal, chain);
      lst = fs.lstatSync(next);
    }
    if (lst.isSymbolicLink()) throw new Error("workspace_symlink_escape_forbidden");
    if (!lst.isDirectory()) throw new Error("not_a_directory");
    chain.push({ path: next, dev: lst.dev, ino: lst.ino });
    cur = next;
  }
  verifyAncestorChain(rootReal, chain);
  return { dirPath: cur, chain };
}

export function resolveConfinedPath(rootReal: string, rawRel: unknown, createMissingParents = false): { absPath: string; relPosix: string; segments: string[] } {
  const segments = parseRelativeSegments(rawRel);
  if (segments.length === 0) return { absPath: rootReal, relPosix: ".", segments: [] };
  const { dirPath } = walkVerifiedParents(rootReal, segments.slice(0, -1), createMissingParents);
  const absPath = path.join(dirPath, segments.at(-1)!);
  if (lstatOrNull(absPath)?.isSymbolicLink()) throw new Error("workspace_symlink_escape_forbidden");
  return { absPath, relPosix: segments.join("/"), segments };
}

export function openVerifiedRegularFile(
  rootReal: string,
  segments: readonly string[],
  flags: number,
  createMissingParents: boolean,
  mode?: number,
  afterOpenHook?: () => void,
): { fd: number; size: number; absPath: string; relPosix: string } {
  if (segments.length === 0) throw new Error("not_a_regular_file");
  const { dirPath, chain } = walkVerifiedParents(rootReal, segments.slice(0, -1), createMissingParents);
  const leaf = segments.at(-1)!;
  if (!leaf || leaf === "." || leaf === ".." || leaf.includes("/") || leaf.includes("\0") || (process.platform === "win32" && leaf.includes("\\"))) {
    throw new Error("workspace_path_outside_root");
  }
  const absPath = path.join(dirPath, leaf);
  if ((flags & fs.constants.O_CREAT) !== 0) {
    const existing = lstatOrNull(absPath);
    if (existing && !existing.isFile()) throw new Error(existing.isSymbolicLink() ? "workspace_symlink_escape_forbidden" : "not_a_regular_file");
  }
  let fd: number;
  try {
    fd = fs.openSync(absPath, (flags & ~fs.constants.O_TRUNC) | NOFOLLOW_FLAG | NONBLOCK_FLAG, mode);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ELOOP") throw new Error("workspace_symlink_escape_forbidden");
    throw err;
  }
  try {
    afterOpenHook?.();
    verifyAncestorChain(rootReal, chain);
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) throw new Error("not_a_regular_file");
    const postLeaf = lstatOrNull(absPath);
    if (!postLeaf || postLeaf.isSymbolicLink() || postLeaf.dev !== fst.dev || postLeaf.ino !== fst.ino) {
      throw new Error("workspace_symlink_escape_forbidden");
    }
    return { fd, size: fst.size, absPath, relPosix: segments.join("/") };
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    throw err;
  }
}

function readRegularFileBounded(rootReal: string, rawRel: unknown, maxBytes: number): { relPosix: string; bytes: number; content: string } {
  const segments = parseRelativeSegments(rawRel);
  if (segments.length === 0) throw new Error("not_a_regular_file");
  const { fd, size, relPosix } = openVerifiedRegularFile(rootReal, segments, fs.constants.O_RDONLY, false);
  try {
    if (size > maxBytes) throw new Error("file_exceeds_read_limit");
    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, Math.max(1, size || 4_096)));
    let total = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) throw new Error("file_exceeds_read_limit");
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return { relPosix, bytes: total, content: Buffer.concat(chunks).toString("utf8") };
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

export function writeRegularFileConfined(
  rootReal: string,
  rawRel: unknown,
  content: string,
  maxBytes: number,
  afterOpenHook?: () => void,
): { relPosix: string; segments: string[]; bytesWritten: number } {
  const data = Buffer.from(content, "utf8");
  if (data.byteLength > maxBytes) throw new Error("content_exceeds_write_limit");
  const segments = parseRelativeSegments(rawRel);
  if (segments.length === 0) throw new Error("cannot_overwrite_workspace_root");
  const { fd, relPosix } = openVerifiedRegularFile(rootReal, segments, fs.constants.O_WRONLY | fs.constants.O_CREAT, true, 0o644, afterOpenHook);
  try {
    fs.ftruncateSync(fd, 0);
    let offset = 0;
    while (offset < data.byteLength) {
      offset += fs.writeSync(fd, data, offset, data.byteLength - offset, offset);
    }
    return { relPosix, segments, bytesWritten: data.byteLength };
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

function streamRegularFileHashSegments(rootReal: string, segments: readonly string[]): { absPath: string; relPosix: string; bytes: number; sha256: string } | null {
  try {
    const { fd, absPath, relPosix } = openVerifiedRegularFile(rootReal, segments, fs.constants.O_RDONLY, false);
    try {
      const hash = createHash("sha256");
      const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
      let bytes = 0;
      while (true) {
        const n = fs.readSync(fd, buf, 0, buf.length, null);
        if (n <= 0) break;
        bytes += n;
        hash.update(n === buf.length ? buf : buf.subarray(0, n));
      }
      return { absPath, relPosix, bytes, sha256: hash.digest("hex") };
    } finally {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  } catch {
    return null;
  }
}

const segKey = (segments: readonly string[]): string => JSON.stringify(segments);

function snapshotWorkspaceFiles(
  rootReal: string,
  maxFiles: number,
  ephemeralRootEntry: string | null,
): { files: Map<string, { segments: string[]; sha256: string }>; complete: boolean } {
  const files = new Map<string, { segments: string[]; sha256: string }>(), stack: string[][] = [[]];
  let complete = true;
  while (stack.length > 0) {
    const relSegs = stack.pop()!;
    let dirPath: string;
    try {
      dirPath = walkVerifiedParents(rootReal, relSegs, false).dirPath;
    } catch {
      complete = false;
      continue;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      complete = false;
      continue;
    }
    for (const entry of entries) {
      if (relSegs.length === 0 && ephemeralRootEntry && entry.name === ephemeralRootEntry) continue;
      if (entry.isSymbolicLink()) { complete = false; continue; }
      if (entry.isDirectory()) {
        if (!IGNORED_SCAN_DIRS.has(entry.name)) stack.push([...relSegs, entry.name]);
      } else if (entry.isFile()) {
        if (files.size >= maxFiles) { complete = false; break; }
        const itemSegs = [...relSegs, entry.name];
        const hashed = streamRegularFileHashSegments(rootReal, itemSegs);
        if (hashed) files.set(segKey(itemSegs), { segments: itemSegs, sha256: hashed.sha256 });
        else complete = false;
      } else {
        complete = false;
      }
    }
    if (!complete && files.size >= maxFiles) break;
  }
  return { files, complete };
}

export function buildDarwinSeatbeltProfile(workspaceRoot: string, tmpDir: string): string {
  for (const p of [workspaceRoot, tmpDir]) {
    if (!p || /[\x00\r\n]/.test(p)) throw new Error("invalid_sandbox_path");
  }
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `(version 1) (allow default) (deny file-write*) (allow file-write* (subpath "${esc(workspaceRoot)}") (subpath "${esc(tmpDir)}") (literal "/dev/null") (literal "/dev/tty"))`;
}

function assertShellSandboxAvailable(platform: NodeJS.Platform, allowUnsandboxedShell: boolean, sandboxCommand?: ShellSandboxCommand): void {
  if (sandboxCommand) return;
  if (platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec")) return;
  if (!allowUnsandboxedShell) throw new Error("shell_sandbox_unavailable");
}

function buildShellInvocation(opts: {
  command: string; cwd: string; workspaceRoot: string; tmpDir: string;
  platform: NodeJS.Platform; sandboxCommand?: ShellSandboxCommand;
}): { file: string; args: string[] } {
  if (opts.sandboxCommand) return opts.sandboxCommand({ command: opts.command, cwd: opts.cwd, workspaceRoot: opts.workspaceRoot, tmpDir: opts.tmpDir });
  if (opts.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec")) {
    return { file: "/usr/bin/sandbox-exec", args: ["-p", buildDarwinSeatbeltProfile(opts.workspaceRoot, opts.tmpDir), "/bin/sh", "-c", opts.command] };
  }
  return opts.platform === "win32"
    ? { file: "cmd.exe", args: ["/d", "/s", "/c", opts.command] }
    : { file: "/bin/sh", args: ["-c", opts.command] };
}

function execConfinedShell(
  spec: { file: string; args: string[] }, cwd: string, tmpDir: string, timeoutMs: number, signal?: AbortSignal,
): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise(resolve => {
    const env: NodeJS.ProcessEnv = { NO_COLOR: "1", TMPDIR: tmpDir, TEMP: tmpDir, TMP: tmpDir };
    for (const k of SAFE_SHELL_ENV_KEYS) if (process.env[k] !== undefined) env[k] = process.env[k];
    const child = spawn(spec.file, spec.args, { cwd, env, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", timedOut = false, settled = false;
    const killTree = () => { try { if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); } catch { /* exited */ } };
    const timer = setTimeout(() => { timedOut = true; killTree(); }, timeoutMs);
    const onAbort = () => killTree();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (c: Buffer) => { if (stdout.length < MAX_SHELL_BYTES) stdout += c.toString("utf8").slice(0, MAX_SHELL_BYTES - stdout.length); });
    child.stderr?.on("data", (c: Buffer) => { if (stderr.length < MAX_SHELL_BYTES) stderr += c.toString("utf8").slice(0, MAX_SHELL_BYTES - stderr.length); });
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true; clearTimeout(timer); signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode: code, stdout, stderr, timedOut });
    };
    child.on("error", err => { stderr += err.message; finish(1); });
    child.on("close", code => finish(code));
  });
}

function buildToolSchemas(allowShell: boolean, readOnly: boolean): ChatToolDefinition[] {
  const tools: ChatToolDefinition[] = [
    { type: "function", function: { name: "list_dir", description: "List files and directories at a workspace-relative path.", parameters: { type: "object", properties: { path: { type: "string" } }, additionalProperties: false } } },
    { type: "function", function: { name: "read_file", description: "Read a UTF-8 text file at a workspace-relative path.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false } } },
  ];
  if (!readOnly) {
    tools.push({ type: "function", function: { name: "write_file", description: "Write UTF-8 text content to a workspace-relative file path.", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"], additionalProperties: false } } });
    if (allowShell) {
      tools.push({ type: "function", function: { name: "run_command", description: "Execute a shell command confined inside the workspace directory.", parameters: { type: "object", properties: { command: { type: "string" }, cwd: { type: "string" } }, required: ["command"], additionalProperties: false } } });
    }
  }
  return tools;
}

export async function runOperatorTask(options: OperatorTaskOptions): Promise<OperatorTaskResult> {
  const now = options.now ?? Date.now, maxSteps = options.maxSteps ?? DEFAULT_MAX_STEPS;
  const maxScanFiles = options.maxScanFiles ?? DEFAULT_MAX_SCAN_FILES;
  if (!Number.isFinite(maxSteps) || maxSteps < 1) throw new RangeError("maxSteps must be a positive integer");
  if (!Number.isFinite(maxScanFiles) || maxScanFiles < 1) throw new RangeError("maxScanFiles must be a positive integer");
  const rootReal = resolveWorkspaceRoot(options.workspaceDir);
  const client = options.model instanceof OperatorModelClient ? options.model : new OperatorModelClient(options.model);
  const runId = randomUUID();
  const taskId = options.taskId?.trim() || `task_${runId.slice(0, 8)}`, sessionId = options.sessionId?.trim() || `ses_${taskId}`;
  const engine: SchedulerEngineId = options.engine ?? "dsh";
  const budget = options.budget ?? new TaskBudgetController({ ledger: options.ledger ?? null, now });
  if (options.maxTokens !== undefined) budget.configureTask(taskId, options.maxTokens);
  const snapshots = options.snapshots ?? new SessionSnapshotStore({ now });

  const baseline = snapshotWorkspaceFiles(rootReal, maxScanFiles, null);
  const toolEdited = new Map<string, string[]>(), shellTouched = new Map<string, string[]>(), toolCalls: ExecutedToolRecord[] = [];
  const totalUsage: Usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  const tools = buildToolSchemas(Boolean(options.allowShell), Boolean(options.readOnly));
  const messages: ChatMessage[] = [
    { role: "system", content: options.systemPrompt ?? "You are an autonomous local coding harness confined strictly inside the workspace directory. Use the provided tools to inspect files and create requested deliverables accurately." },
    { role: "user", content: options.prompt },
  ];

  const turnId = `turn_${runId}`;
  snapshots.apply({ type: "turn_started", sessionId, turnId, engine, computerId: options.computerId ?? "local", workspaceDir: rootReal, at: now(), humanMessage: options.prompt });
  let status: OperatorTaskStatus = "max_steps_exceeded", finalText = "", settledTurn = false, runTmpDir: string | null = null;
  const completeSnapshot = () => {
    if (settledTurn) return;
    settledTurn = true;
    snapshots.apply({
      type: "turn_completed", sessionId, turnId, at: now(),
      toolEditedFiles: [...toolEdited.values()].map(s => s.join("/")),
      shellTouchedFiles: [...shellTouched.values()].map(s => s.join("/")),
      contextTokens: totalUsage.input + totalUsage.cacheRead + totalUsage.output,
    });
  };

  try {
    for (let step = 1; step <= maxSteps; step++) {
      const estInput = Math.max(1, Math.ceil(Buffer.byteLength(JSON.stringify({ messages, tools }), "utf8") / 4));
      const preGate = budget.canDispatch(taskId, estInput + 1);
      if (!preGate.allowed) { status = "budget_exceeded"; break; }
      const remainingForOutput = preGate.remainingTokens - estInput;
      const stepMaxTokens = client.resolved.maxTokens !== undefined ? Math.min(client.resolved.maxTokens, remainingForOutput) : remainingForOutput;

      const completion = await client.complete({ messages, tools, maxTokens: stepMaxTokens, signal: options.signal });
      totalUsage.input += completion.usage.input; totalUsage.cacheRead += completion.usage.cacheRead;
      totalUsage.cacheWrite += completion.usage.cacheWrite; totalUsage.output += completion.usage.output;
      const receipt = budget.recordReceipt({ receiptId: `${taskId}:${runId}:step:${step}`, taskId, category: "execution", usage: completion.usage, engine, at: now() });
      if (receipt.ledger.totalTokens > receipt.ledger.maxTokens) { finalText = completion.message.content; status = "budget_exceeded"; break; }
      if (completion.message.toolCalls.length === 0) { finalText = completion.message.content; status = "completed"; break; }
      if (receipt.ledger.halted) { finalText = completion.message.content; status = "budget_exceeded"; break; }

      messages.push({ role: "assistant", content: completion.message.content || null, tool_calls: completion.message.toolCalls });
      for (const call of completion.message.toolCalls) {
        let parsedArgs: Record<string, unknown> = {};
        try {
          const raw = JSON.parse(call.function.arguments || "{}");
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid_json_arguments");
          parsedArgs = raw as Record<string, unknown>;
        } catch {
          toolCalls.push({ id: call.id, name: call.function.name, ok: false, summary: "invalid_json_arguments" });
          messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ ok: false, error: "invalid_json_arguments" }) });
          continue;
        }
        if (options.approveTool && !(await options.approveTool({ name: call.function.name, arguments: parsedArgs }))) {
          toolCalls.push({ id: call.id, name: call.function.name, ok: false, summary: "tool_rejected_by_policy" });
          messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ ok: false, error: "tool_rejected_by_policy" }) });
          continue;
        }
        try {
          let resultPayload: Record<string, unknown>;
          if (call.function.name === "list_dir") {
            const relSegs = !parsedArgs.path || parsedArgs.path === "." ? [] : parseRelativeSegments(parsedArgs.path);
            const { dirPath } = walkVerifiedParents(rootReal, relSegs, false);
            const relPosix = relSegs.join("/") || ".";
            const tmpBase = runTmpDir ? path.basename(runTmpDir) : null;
            const entries = fs.readdirSync(dirPath, { withFileTypes: true })
              .filter(e => !(relSegs.length === 0 && tmpBase && e.name === tmpBase))
              .slice(0, 200)
              .map(e => ({ name: e.name, type: e.isSymbolicLink() ? "symlink" : e.isDirectory() ? "dir" : e.isFile() ? "file" : "other" }));
            resultPayload = { ok: true, path: relPosix, entries };
            toolCalls.push({ id: call.id, name: "list_dir", ok: true, summary: relPosix });
          } else if (call.function.name === "read_file") {
            const readRes = readRegularFileBounded(rootReal, parsedArgs.path, MAX_READ_BYTES);
            resultPayload = { ok: true, path: readRes.relPosix, bytes: readRes.bytes, content: readRes.content };
            toolCalls.push({ id: call.id, name: "read_file", ok: true, summary: readRes.relPosix });
          } else if (call.function.name === "write_file") {
            if (options.readOnly) throw new Error("write_disabled_in_readonly_mode");
            if (typeof parsedArgs.content !== "string") throw new Error("content_must_be_string");
            const writeRes = writeRegularFileConfined(rootReal, parsedArgs.path, parsedArgs.content, MAX_WRITE_BYTES);
            toolEdited.set(segKey(writeRes.segments), writeRes.segments);
            resultPayload = { ok: true, path: writeRes.relPosix, bytesWritten: writeRes.bytesWritten };
            toolCalls.push({ id: call.id, name: "write_file", ok: true, summary: writeRes.relPosix });
          } else if (call.function.name === "run_command") {
            if (!options.allowShell || options.readOnly) throw new Error("shell_execution_disabled");
            if (typeof parsedArgs.command !== "string" || !parsedArgs.command.trim()) throw new Error("command_required");
            const effectivePlatform = options.platform ?? process.platform;
            assertShellSandboxAvailable(effectivePlatform, Boolean(options.allowUnsandboxedShell), options.sandboxCommand);
            const cwdSegs = !parsedArgs.cwd || parsedArgs.cwd === "." ? [] : parseRelativeSegments(parsedArgs.cwd);
            const { dirPath: cwdAbs } = walkVerifiedParents(rootReal, cwdSegs, false);
            if (!runTmpDir) {
              walkVerifiedParents(rootReal, [], false);
              runTmpDir = fs.mkdtempSync(path.join(rootReal, ".harness-tmp-"));
            }
            const tmpBase = path.basename(runTmpDir);
            const invoke = buildShellInvocation({
              command: parsedArgs.command, cwd: cwdAbs, workspaceRoot: rootReal, tmpDir: runTmpDir,
              platform: effectivePlatform, sandboxCommand: options.sandboxCommand,
            });
            const beforeShell = snapshotWorkspaceFiles(rootReal, maxScanFiles, tmpBase);
            const execRes = await execConfinedShell(invoke, cwdAbs, runTmpDir, options.shellTimeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS, options.signal);
            const afterShell = snapshotWorkspaceFiles(rootReal, maxScanFiles, tmpBase);
            for (const [k, row] of afterShell.files) if (beforeShell.files.get(k)?.sha256 !== row.sha256) shellTouched.set(k, row.segments);
            resultPayload = { ok: execRes.exitCode === 0 && !execRes.timedOut, ...execRes };
            toolCalls.push({ id: call.id, name: "run_command", ok: execRes.exitCode === 0 && !execRes.timedOut, summary: parsedArgs.command.slice(0, 80) });
          } else { throw new Error(`unknown_tool:${call.function.name}`); }
          messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(resultPayload) });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          toolCalls.push({ id: call.id, name: call.function.name, ok: false, summary: msg });
          messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ ok: false, error: msg }) });
        }
      }
    }
    completeSnapshot();
  } catch (err) {
    snapshots.apply({ type: "process_exited", sessionId, at: now() });
    throw err;
  } finally {
    if (runTmpDir && !lstatOrNull(runTmpDir)?.isSymbolicLink()) {
      try { fs.rmSync(runTmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  const finalScan = snapshotWorkspaceFiles(rootReal, maxScanFiles, null);
  const changedSegments = new Map<string, string[]>([...toolEdited, ...shellTouched]);
  for (const [k, row] of finalScan.files) {
    if (baseline.files.get(k)?.sha256 !== row.sha256) changedSegments.set(k, row.segments);
  }
  let artifactsComplete = baseline.complete && finalScan.complete;
  const artifacts: OperatorArtifact[] = [];
  for (const segs of [...changedSegments.values()].sort((a, b) => a.join("/").localeCompare(b.join("/")))) {
    const hashed = streamRegularFileHashSegments(rootReal, segs);
    if (hashed) {
      artifacts.push({ path: hashed.relPosix, absolutePath: hashed.absPath, bytes: hashed.bytes, sha256: hashed.sha256 });
    } else if (lstatOrNull(path.join(rootReal, ...segs)) !== null) {
      artifactsComplete = false;
    }
  }
  return {
    status, taskId, sessionId, finalText, artifacts, artifactsComplete,
    toolCalls, usage: totalUsage, taskLedger: budget.taskView(taskId), sessionCard: snapshots.get(sessionId),
  };
}
