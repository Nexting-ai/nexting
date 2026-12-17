import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import type { Usage } from "../../scheduler/types.js";
import {
  AUTH_OR_UNAVAILABLE_RE,
  hasAnyEnvKey,
  hasNonEmptyFile,
  isPathWithinWorkspace,
  isPlainObject,
  parseFlexibleUsage,
  parseJsonObject,
  probeBinaryVersion,
  resolveHomeDir,
  terminateChildProcess,
} from "./shared.js";
import type {
  DriverDeliveryAck,
  DriverTurnContext,
  DriverTurnHandle,
  DriverTurnOutcome,
  RealBenchEngineId,
  RealEngineCapabilities,
  RealEngineDriver,
} from "./types.js";

export type AcpBenchDriverSpec = {
  id: RealBenchEngineId;
  defaultBin: string;
  binEnvKeys: readonly string[];
  acpArgs: readonly string[];
  authEnvKeys: readonly string[];
  configHints?: (env: NodeJS.ProcessEnv, home: string) => readonly string[];
  supportsIsolatedHome?: boolean;
};

type AcpPermissionOption = {
  optionId: string;
  kind: string;
  name?: string;
};

type AcpPermissionDecision = {
  response: { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } };
  waitingUser: boolean;
};

type TrackedToolCall = {
  kind: string;
  name: string;
  title: string;
  locations: string[];
  contentPaths: string[];
  rawInputs: unknown[];
};

const SAFE_READ_KINDS = new Set(["read", "search", "think"]);
const FILE_WRITE_KINDS = new Set(["edit", "delete", "move"]);
const READ_TOOL_RE = /\b(?:read|cat|view|list|ls|glob|grep|search|find|stat|tree)\b/i;
const SAFE_CWD_ONLY_READ_RE = /\b(?:list|ls|tree|git[_ ]?status|pwd|workspace[_ ]?files)\b/i;
const WRITE_TOOL_RE = /\b(?:edit|write|create|patch|apply_patch|replace|delete|remove|move|rename|mkdir|touch)\b/i;
const EXEC_OR_NET_RE = /\b(?:exec|execute|bash|sh|zsh|shell|terminal|command|run|fetch|http|curl|wget|mcp)\b/i;
const DANGEROUS_CMD_RE = /\b(?:git\s+push|rm\s+-[a-z]*r[a-z]*f|sudo\s+|mkfs|dd\s+if=|shutdown|reboot)\b/i;

const SINGLE_PATH_KEYS = new Set([
  "path", "file", "file_path", "filepath", "target_file", "targetfile", "target_path", "targetpath",
  "old_path", "oldpath", "new_path", "newpath", "from", "to", "source", "destination", "dest",
  "directory", "dir", "cwd", "root", "folder", "notebook_path", "notebookpath", "uri", "target",
]);
const ARRAY_PATH_KEYS = new Set(["paths", "files", "uris", "targets"]);
const COMMAND_STRING_KEYS = new Set([
  "command", "cmd", "script", "shell", "bash", "sh", "zsh", "powershell", "pwsh", "executable", "program",
]);
const SAFE_READ_META_KEYS = new Set([
  "pattern", "query", "regex", "glob", "include", "exclude", "offset", "limit",
  "start_line", "end_line", "line", "max_results", "case_sensitive", "recursive",
  "depth", "max_depth", "all", "hidden", "format", "summary", "thought", "thinking", "description",
]);
const SUSPICIOUS_PATH_LIKE_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)|^\/|^[a-zA-Z]:[\\/]|^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

function extractPathsFromRawInput(raw: unknown, depth = 0): string[] {
  if (!raw || typeof raw !== "object" || depth > 4) return [];
  if (Array.isArray(raw)) {
    return raw.flatMap(item => extractPathsFromRawInput(item, depth + 1));
  }
  const out: string[] = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const lk = k.toLowerCase();
    if (SINGLE_PATH_KEYS.has(lk) && typeof v === "string" && v.trim()) {
      out.push(v.trim());
    } else if (ARRAY_PATH_KEYS.has(lk) && Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === "string" && item.trim()) out.push(item.trim());
      }
    } else if (v && typeof v === "object") {
      out.push(...extractPathsFromRawInput(v, depth + 1));
    }
  }
  return out;
}

function extractCommandStrings(raw: unknown, depth = 0): string[] {
  if (!raw || typeof raw !== "object" || depth > 4) return [];
  if (Array.isArray(raw)) {
    return raw.flatMap(item => extractCommandStrings(item, depth + 1));
  }
  const out: string[] = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const lk = k.toLowerCase();
    if (COMMAND_STRING_KEYS.has(lk) && typeof v === "string" && v.trim()) {
      out.push(v.trim());
    } else if ((lk === "args" || lk === "argv") && Array.isArray(v)) {
      const joined = v.filter((x): x is string => typeof x === "string").join(" ").trim();
      if (joined) out.push(joined);
    } else if (v && typeof v === "object") {
      out.push(...extractCommandStrings(v, depth + 1));
    }
  }
  return out;
}

function exceedsMaxDepth(raw: unknown, depth = 0, maxDepth = 4): boolean {
  if (!raw || typeof raw !== "object") return false;
  if (depth > maxDepth) return true;
  if (Array.isArray(raw)) return raw.some(item => exceedsMaxDepth(item, depth + 1, maxDepth));
  return Object.values(raw as Record<string, unknown>).some(v => exceedsMaxDepth(v, depth + 1, maxDepth));
}

function hasUnrecognizedStringValues(raw: unknown, depth = 0): boolean {
  if (raw === null || raw === undefined || typeof raw === "number" || typeof raw === "boolean") return false;
  if (depth > 4) return true;
  if (typeof raw === "string") return raw.trim().length > 0;
  if (Array.isArray(raw)) return raw.some(item => hasUnrecognizedStringValues(item, depth + 1));
  if (!isPlainObject(raw)) return true;
  for (const [k, v] of Object.entries(raw)) {
    const lk = k.toLowerCase();
    if (SINGLE_PATH_KEYS.has(lk)) {
      if (v !== null && v !== undefined && typeof v !== "string") return true;
      continue;
    }
    if (ARRAY_PATH_KEYS.has(lk)) {
      if (v !== null && v !== undefined && (!Array.isArray(v) || !v.every(item => typeof item === "string"))) return true;
      continue;
    }
    if (SAFE_READ_META_KEYS.has(lk)) {
      if (typeof v === "string" && SUSPICIOUS_PATH_LIKE_RE.test(v.trim())) return true;
      if (v !== null && v !== undefined && typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") return true;
      continue;
    }
    if (hasUnrecognizedStringValues(v, depth + 1)) return true;
  }
  return false;
}

function extractLocationPaths(locations: unknown): string[] {
  if (!Array.isArray(locations)) return [];
  const out: string[] = [];
  for (const loc of locations) {
    if (isPlainObject(loc) && typeof loc.path === "string" && loc.path.trim()) {
      out.push(loc.path.trim());
    }
  }
  return out;
}

function extractContentDiffPaths(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  for (const item of content) {
    if (!isPlainObject(item)) continue;
    if (item.type === "diff" && typeof item.path === "string" && item.path.trim()) {
      out.push(item.path.trim());
    }
  }
  return out;
}

function trackToolCallUpdate(store: Map<string, TrackedToolCall>, update: Record<string, unknown>): TrackedToolCall | null {
  const id = typeof update.toolCallId === "string" && update.toolCallId.trim() ? update.toolCallId.trim() : "";
  if (!id) return null;
  let entry = store.get(id);
  if (!entry) {
    entry = { kind: "", name: "", title: "", locations: [], contentPaths: [], rawInputs: [] };
    store.set(id, entry);
  }
  if (typeof update.kind === "string" && update.kind.trim()) entry.kind = update.kind.trim().toLowerCase();
  if (typeof update.name === "string" && update.name.trim()) entry.name = update.name.trim();
  if (typeof update.title === "string" && update.title.trim()) entry.title = update.title.trim();
  entry.locations.push(...extractLocationPaths(update.locations));
  entry.contentPaths.push(...extractContentDiffPaths(update.content));
  if (update.rawInput !== undefined) entry.rawInputs.push(update.rawInput);
  return entry;
}

function parsePermissionOptions(raw: unknown): AcpPermissionOption[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpPermissionOption[] = [];
  for (const item of raw) {
    if (isPlainObject(item) && typeof item.optionId === "string" && typeof item.kind === "string") {
      out.push({
        optionId: item.optionId,
        kind: item.kind,
        ...(typeof item.name === "string" ? { name: item.name } : {}),
      });
    }
  }
  return out;
}

/**
 * Evaluates an incoming ACP `session/request_permission` request for benchmark runs:
 * - Auto-approves read/write operations strictly inside `workspaceDir` via `allow_once`.
 * - Cleanly rejects any out-of-workspace path or dangerous command (`waitingUser: false`).
 * - Marks unresolvable requests (unverifiable writes, interactive prompts, exec/net tools,
 *   or missing `allow_once` option) as `waitingUser: true` and returns reject/cancelled.
 */
export function evaluateAcpBenchPermission(
  params: Record<string, unknown>,
  workspaceDir: string,
  activeSessionId: string | null,
  tracked?: TrackedToolCall | null,
): AcpPermissionDecision {
  const options = parsePermissionOptions(params.options);
  const rejectOrCancel = (): AcpPermissionDecision["response"] => {
    const rej = options.find(o => o.kind === "reject_once") ?? options.find(o => o.kind === "reject_always");
    return rej ? { outcome: { outcome: "selected", optionId: rej.optionId } } : { outcome: { outcome: "cancelled" } };
  };
  const allowOnce = (): AcpPermissionDecision => {
    const opt = options.find(o => o.kind === "allow_once");
    if (!opt) return { response: rejectOrCancel(), waitingUser: true };
    return { response: { outcome: { outcome: "selected", optionId: opt.optionId } }, waitingUser: false };
  };

  const reqSid = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
  if (activeSessionId && reqSid && reqSid !== activeSessionId) {
    return { response: rejectOrCancel(), waitingUser: false };
  }

  const tool = isPlainObject(params.toolCall) ? params.toolCall : {};
  const kind = (typeof tool.kind === "string" && tool.kind.trim() ? tool.kind.trim() : tracked?.kind ?? "").toLowerCase();
  const name = typeof tool.name === "string" && tool.name.trim() ? tool.name.trim() : tracked?.name ?? "";
  const title = typeof tool.title === "string" && tool.title.trim() ? tool.title.trim() : tracked?.title ?? "";
  const label = `${kind} ${name} ${title}`.trim();

  const rawInputs = [
    ...(tracked?.rawInputs ?? []),
    ...(tool.rawInput !== undefined ? [tool.rawInput] : []),
  ];
  const paths = [...new Set([
    ...(tracked?.locations ?? []),
    ...extractLocationPaths(tool.locations),
    ...(tracked?.contentPaths ?? []),
    ...extractContentDiffPaths(tool.content),
    ...rawInputs.flatMap(inp => extractPathsFromRawInput(inp)),
  ])];
  const cmdText = [name, title, ...rawInputs.flatMap(inp => extractCommandStrings(inp))].join(" ");

  if (rawInputs.some(inp => exceedsMaxDepth(inp))) {
    return { response: rejectOrCancel(), waitingUser: true };
  }
  if (DANGEROUS_CMD_RE.test(cmdText)) {
    return { response: rejectOrCancel(), waitingUser: false };
  }
  if (paths.some(p => !isPathWithinWorkspace(workspaceDir, p))) {
    return { response: rejectOrCancel(), waitingUser: false };
  }

  const isExecOrNet = kind === "execute" || kind === "fetch" || EXEC_OR_NET_RE.test(label) || rawInputs.some(inp => extractCommandStrings(inp).length > 0);
  if (isExecOrNet) {
    return { response: rejectOrCancel(), waitingUser: true };
  }

  const isWrite = FILE_WRITE_KINDS.has(kind) || extractContentDiffPaths(tool.content).length > 0 || (tracked?.contentPaths.length ?? 0) > 0 || WRITE_TOOL_RE.test(label);
  if (isWrite) {
    if (paths.length === 0) {
      return { response: rejectOrCancel(), waitingUser: true };
    }
    return allowOnce();
  }

  const isRead = SAFE_READ_KINDS.has(kind) || READ_TOOL_RE.test(label);
  if (isRead) {
    if (paths.length > 0) {
      return allowOnce();
    }
    const safeCwdOnlyRead = SAFE_CWD_ONLY_READ_RE.test(label) && !rawInputs.some(inp => hasUnrecognizedStringValues(inp));
    if (safeCwdOnlyRead) {
      return allowOnce();
    }
    return { response: rejectOrCancel(), waitingUser: true };
  }

  return { response: rejectOrCancel(), waitingUser: true };
}

function extractAcpPromptUsage(rec: Record<string, unknown>): Usage | null {
  const direct = parseFlexibleUsage(rec.usage);
  if (direct) return direct;
  if (isPlainObject(rec.meta)) {
    const metaUsage = parseFlexibleUsage(rec.meta.usage);
    if (metaUsage) return metaUsage;
  }
  return null;
}

export function createAcpBenchDriver(spec: AcpBenchDriverSpec): RealEngineDriver {
  const capabilities: RealEngineCapabilities = {
    transport: "acp",
    supportsResume: true,
    supportsIsolatedHome: Boolean(spec.supportsIsolatedHome),
    supportsNativeUsageAudit: false,
    supportsModelSelection: true,
  };

  return {
    id: spec.id,
    defaultBin: spec.defaultBin,
    binEnvKeys: spec.binEnvKeys,
    capabilities,

    probeVersion(bin: string, env: NodeJS.ProcessEnv): string | null {
      return probeBinaryVersion(bin, env);
    },

    probeReadiness(bin: string, env: NodeJS.ProcessEnv): boolean {
      if (!probeBinaryVersion(bin, env)) return false;
      if (hasAnyEnvKey(env, spec.authEnvKeys)) return true;
      if (spec.configHints) {
        const home = resolveHomeDir(env);
        return spec.configHints(env, home).some(file => hasNonEmptyFile(file));
      }
      return false;
    },

    executeTurn(ctx: DriverTurnContext): DriverTurnHandle {
      const detached = process.platform !== "win32";
      let child: ChildProcess;
      try {
        child = spawn(ctx.bin, [...spec.acpArgs], {
          cwd: ctx.workspaceDir,
          env: ctx.env,
          stdio: ["pipe", "pipe", "pipe"],
          detached,
        });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return {
          delivered: Promise.resolve({ status: "target_unavailable", detail }),
          done: Promise.resolve({
            code: null,
            signal: null,
            timedOut: false,
            assistantText: "",
            hasReply: false,
            usage: null,
            sessionId: null,
            stderr: "",
            waitingUser: false,
            errorDetail: detail,
          }),
          abort: () => {},
        };
      }

      child.stdin?.on("error", () => {});
      child.stdout?.on("error", () => {});
      child.stderr?.on("error", () => {});

      let stderr = "";
      let assistantText = "";
      let usage: Usage | null = null;
      let observedModel: string | undefined;
      let waitingUser = false;
      let activeSessionId: string | null = null;
      let aborted = false;
      let execTimedOut = false;
      let shuttingDown = false;
      let killTimer: NodeJS.Timeout | undefined;
      let termTimer: NodeJS.Timeout | undefined;

      const toolCalls = new Map<string, TrackedToolCall>();
      const pending = new Map<number, { resolve: (res: Record<string, unknown>) => void; reject: (err: Error) => void }>();
      let nextRpcId = 1;

      const rejectAllPending = (err: Error) => {
        for (const [id, p] of pending.entries()) {
          pending.delete(id);
          p.reject(err);
        }
      };

      let resolvedDelivery = false;
      let resolveDelivery!: (ack: DriverDeliveryAck) => void;
      const delivered = new Promise<DriverDeliveryAck>(resolve => { resolveDelivery = resolve; });
      const settleDelivery = (ack: DriverDeliveryAck) => {
        if (resolvedDelivery) return;
        resolvedDelivery = true;
        clearTimeout(deliveryTimer);
        resolveDelivery(ack);
      };

      const clearShutdownTimers = () => {
        if (termTimer) { clearTimeout(termTimer); termTimer = undefined; }
        if (killTimer) { clearTimeout(killTimer); killTimer = undefined; }
      };

      let childExitCode: number | null = null;
      let childSignal: NodeJS.Signals | null = null;
      const childClosed = new Promise<void>(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) {
          childExitCode = child.exitCode;
          childSignal = child.signalCode;
          resolve();
          return;
        }
        let closed = false;
        const finishClose = (code: number | null, signal: NodeJS.Signals | null) => {
          if (closed) return;
          closed = true;
          childExitCode = code;
          childSignal = signal;
          clearShutdownTimers();
          resolve();
        };
        child.once("close", (code, signal) => finishClose(code, signal));
        child.once("error", () => finishClose(null, null));
      });

      const shutdownChild = (immediateSignal: boolean) => {
        if (shuttingDown) return;
        shuttingDown = true;
        try { child.stdin?.end(); } catch { /* ignore */ }
        const startTerminate = () => {
          if (child.exitCode !== null || child.signalCode !== null) return;
          terminateChildProcess(child, detached, "SIGTERM");
          killTimer = setTimeout(() => {
            killTimer = undefined;
            if (child.exitCode === null && child.signalCode === null) {
              terminateChildProcess(child, detached, "SIGKILL");
              child.stdout?.destroy();
              child.stderr?.destroy();
            }
          }, 500);
          killTimer.unref?.();
        };
        if (immediateSignal) {
          startTerminate();
        } else {
          termTimer = setTimeout(() => {
            termTimer = undefined;
            startTerminate();
          }, 250);
          termTimer.unref?.();
        }
      };

      const writeJsonLine = (payload: Record<string, unknown>) => {
        if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
          throw new Error("ACP stdin is closed");
        }
        child.stdin.write(`${JSON.stringify(payload)}\n`);
      };

      const sendRequest = (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const id = nextRpcId++;
        return new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          try {
            writeJsonLine({ jsonrpc: "2.0", id, method, params });
          } catch (err) {
            pending.delete(id);
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
      };

      const sendNotification = (method: string, params: Record<string, unknown>) => {
        try {
          writeJsonLine({ jsonrpc: "2.0", method, params });
        } catch { /* ignore */ }
      };

      const deliveryTimer = setTimeout(() => {
        aborted = true;
        settleDelivery({ status: "delivery_uncertain", detail: `no ACP session ack within ${ctx.deliveryTimeoutMs}ms` });
        rejectAllPending(new Error(`ACP delivery timed out after ${ctx.deliveryTimeoutMs}ms`));
        shutdownChild(true);
      }, ctx.deliveryTimeoutMs);

      const execTimer = setTimeout(() => {
        execTimedOut = true;
        aborted = true;
        if (activeSessionId) sendNotification("session/cancel", { sessionId: activeSessionId });
        rejectAllPending(new Error(`ACP execution timed out after ${ctx.executionTimeoutMs}ms`));
        shutdownChild(true);
      }, ctx.executionTimeoutMs);

      child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
        stderr = (stderr + chunk).slice(-8_000);
      });

      const rl = readline.createInterface({ input: child.stdout!, crlfDelay: Infinity });
      rl.on("line", (line: string) => {
        const rec = parseJsonObject(line);
        if (!rec) return;

        const hasRpcId = rec.id !== null && rec.id !== undefined;

        // 1. JSON-RPC response to our outgoing request
        if (hasRpcId && !("method" in rec)) {
          const numId = typeof rec.id === "number" ? rec.id : typeof rec.id === "string" ? Number(rec.id) : NaN;
          const waiter = Number.isInteger(numId) ? pending.get(numId) : undefined;
          if (!waiter) return;
          pending.delete(numId);
          if ("error" in rec && rec.error) {
            const errObj = isPlainObject(rec.error) ? rec.error : {};
            const msg = typeof errObj.message === "string" ? errObj.message : "ACP RPC error";
            const data = errObj.data !== undefined ? ` ${JSON.stringify(errObj.data)}` : "";
            waiter.reject(new Error(`${msg}${data}`.trim()));
          } else {
            waiter.resolve(isPlainObject(rec.result) ? rec.result : {});
          }
          return;
        }

        // 2. Incoming notification (no non-null id)
        if (typeof rec.method === "string" && !hasRpcId) {
          if (rec.method === "session/update" && isPlainObject(rec.params)) {
            const params = rec.params;
            const sid = typeof params.sessionId === "string" ? params.sessionId.trim() : "";
            if (activeSessionId && sid && sid !== activeSessionId) return;
            const update = isPlainObject(params.update) ? params.update : null;
            if (!update) return;

            const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
            if (kind === "agent_message_chunk") {
              if (isPlainObject(update.content) && update.content.type === "text" && typeof update.content.text === "string") {
                assistantText += update.content.text;
              } else if (typeof update.text === "string") {
                assistantText += update.text;
              }
            } else if (kind === "tool_call" || kind === "tool_call_update") {
              trackToolCallUpdate(toolCalls, update);
            }

            const u = parseFlexibleUsage(update.usage ?? params.usage);
            if (u) usage = u;
          }
          return;
        }

        // 3. Incoming server -> client request (has method + non-null id)
        if (typeof rec.method === "string" && hasRpcId) {
          if (rec.method === "session/request_permission") {
            const params = isPlainObject(rec.params) ? rec.params : {};
            const tc = isPlainObject(params.toolCall) ? params.toolCall : null;
            const tracked = tc ? trackToolCallUpdate(toolCalls, tc) : null;
            const decision = evaluateAcpBenchPermission(params, ctx.workspaceDir, activeSessionId, tracked);
            if (decision.waitingUser) waitingUser = true;
            try {
              writeJsonLine({ jsonrpc: "2.0", id: rec.id, result: decision.response });
            } catch { /* ignore */ }
            return;
          }
          try {
            writeJsonLine({
              jsonrpc: "2.0",
              id: rec.id,
              error: { code: -32601, message: `Unsupported ACP client method: ${rec.method}` },
            });
          } catch { /* ignore */ }
        }
      });

      let spawnErrMessage: string | null = null;
      child.once("error", err => {
        spawnErrMessage = err.message;
        rejectAllPending(err);
      });
      child.once("close", (code, signal) => {
        rejectAllPending(new Error(`ACP process exited (${code ?? signal ?? "unknown"})`));
      });

      const done = (async (): Promise<DriverTurnOutcome> => {
        let errorDetail: string | null = null;
        let promptSucceeded = false;
        try {
          const initRes = await sendRequest("initialize", {
            protocolVersion: 1,
            clientInfo: { name: "nexting-bench", version: "1.0" },
            clientCapabilities: {},
          });
          const agentCaps = isPlainObject(initRes.agentCapabilities) ? initRes.agentCapabilities : {};
          const supportsLoadSession = agentCaps.loadSession === true;

          let sessionRes: Record<string, unknown>;
          if (ctx.action !== "open_new" && ctx.sessionId) {
            if (!supportsLoadSession) {
              const detail = `ACP agent does not advertise loadSession; cannot resume session ${ctx.sessionId}`;
              settleDelivery({ status: "delivery_uncertain", detail });
              throw new Error(detail);
            }
            sessionRes = await sendRequest("session/load", {
              sessionId: ctx.sessionId,
              cwd: ctx.workspaceDir,
              mcpServers: [],
            });
            const loadedSid = typeof sessionRes.sessionId === "string" && sessionRes.sessionId.trim()
              ? sessionRes.sessionId.trim()
              : ctx.sessionId;
            if (loadedSid !== ctx.sessionId) {
              settleDelivery({ status: "delivery_uncertain", detail: `resume returned session ${loadedSid} instead of ${ctx.sessionId}` });
              throw new Error(`ACP resume returned session ${loadedSid} instead of ${ctx.sessionId}`);
            }
            activeSessionId = loadedSid;
          } else {
            sessionRes = await sendRequest("session/new", {
              cwd: ctx.workspaceDir,
              mcpServers: [],
            });
            if (typeof sessionRes.sessionId !== "string" || !sessionRes.sessionId.trim()) {
              throw new Error("ACP session/new returned invalid sessionId");
            }
            activeSessionId = sessionRes.sessionId.trim();
          }

          if (isPlainObject(sessionRes.models) && typeof sessionRes.models.currentModelId === "string" && sessionRes.models.currentModelId.trim()) {
            observedModel = sessionRes.models.currentModelId.trim();
          }

          if (ctx.model && !aborted) {
            const configOpts = Array.isArray(sessionRes.configOptions) ? sessionRes.configOptions : [];
            const modelOpt = configOpts.find(
              item => isPlainObject(item) && item.category === "model" && item.type === "select" && typeof item.id === "string",
            ) as Record<string, unknown> | undefined;
            if (modelOpt && modelOpt.currentValue !== ctx.model) {
              await sendRequest("session/set_config_option", {
                sessionId: activeSessionId,
                configId: modelOpt.id as string,
                value: ctx.model,
              }).then(() => { observedModel = ctx.model; }, () => {});
            } else if (isPlainObject(sessionRes.models) && sessionRes.models.currentModelId !== ctx.model) {
              await sendRequest("session/set_model", {
                sessionId: activeSessionId,
                modelId: ctx.model,
              }).then(() => { observedModel = ctx.model; }, () => {});
            }
          }

          ctx.onSessionObserved?.(activeSessionId);
          settleDelivery({ status: "delivered", sessionId: activeSessionId, resumable: supportsLoadSession });

          const promptRes = await sendRequest("session/prompt", {
            sessionId: activeSessionId,
            prompt: [{ type: "text", text: ctx.decoratedPrompt }],
          });
          const promptUsage = extractAcpPromptUsage(promptRes);
          if (promptUsage) usage = promptUsage;
          const stopReason = typeof promptRes.stopReason === "string" ? promptRes.stopReason : "";
          if (stopReason === "refusal" || stopReason === "cancelled") {
            errorDetail = `ACP prompt stopped with ${stopReason}`;
          } else {
            promptSucceeded = true;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const stderrTail = stderr.trim().split(/\r?\n/).slice(-2).join(" ");
          errorDetail = spawnErrMessage ?? (msg || stderrTail || "ACP execution failed");
          if (!resolvedDelivery) {
            const combined = [errorDetail, stderrTail].filter(Boolean).join(" ");
            const unavailable = Boolean(spawnErrMessage || AUTH_OR_UNAVAILABLE_RE.test(combined));
            settleDelivery(
              unavailable
                ? { status: "target_unavailable", detail: errorDetail }
                : { status: "delivery_uncertain", detail: errorDetail },
            );
          }
        } finally {
          clearTimeout(deliveryTimer);
          clearTimeout(execTimer);
          shutdownChild(aborted || execTimedOut);
          await Promise.race([
            childClosed,
            new Promise<void>(r => { const t = setTimeout(r, 1_000); t.unref?.(); }),
          ]);
          clearShutdownTimers();
          rl.close();
        }

        return {
          code: promptSucceeded && !execTimedOut && !aborted ? 0 : (childExitCode && childExitCode !== 0 ? childExitCode : 1),
          signal: childSignal,
          timedOut: execTimedOut,
          assistantText,
          hasReply: promptSucceeded && assistantText.trim().length > 0,
          usage,
          sessionId: activeSessionId,
          ...(observedModel ? { model: observedModel } : {}),
          stderr,
          waitingUser,
          errorDetail,
        };
      })();

      return {
        delivered,
        done,
        abort: () => {
          aborted = true;
          if (activeSessionId) sendNotification("session/cancel", { sessionId: activeSessionId });
          rejectAllPending(new Error("ACP turn aborted"));
          shutdownChild(true);
        },
      };
    },
  };
}

export const opencodeDriver: RealEngineDriver = createAcpBenchDriver({
  id: "opencode",
  defaultBin: "opencode",
  binEnvKeys: ["HARNESS_OPENCODE_BIN", "NEXTING_OPENCODE_BIN"],
  acpArgs: ["acp"],
  authEnvKeys: [
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "OPENROUTER_API_KEY",
    "DEEPSEEK_API_KEY",
    "XAI_API_KEY",
  ],
  configHints: (_env, home) => [
    path.join(home, ".local", "share", "opencode", "auth.json"),
    path.join(home, ".config", "opencode", "opencode.json"),
  ],
});

export const kimiDriver: RealEngineDriver = createAcpBenchDriver({
  id: "kimi",
  defaultBin: "kimi",
  binEnvKeys: ["HARNESS_KIMI_BIN", "NEXTING_KIMI_BIN"],
  acpArgs: ["acp"],
  authEnvKeys: ["KIMI_API_KEY", "MOONSHOT_API_KEY", "KIMI_CODE_API_KEY"],
  configHints: (env, home) => {
    const base = env.KIMI_CODE_HOME?.trim() || path.join(home, ".kimi");
    return [
      path.join(base, "config.toml"),
      path.join(base, "credentials.json"),
      path.join(base, "auth.json"),
      path.join(home, ".kimi-code", "config.toml"),
    ];
  },
});

export const hermesDriver: RealEngineDriver = createAcpBenchDriver({
  id: "hermes",
  defaultBin: "hermes",
  binEnvKeys: ["HARNESS_HERMES_BIN", "NEXTING_HERMES_BIN"],
  acpArgs: ["acp"],
  authEnvKeys: ["OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY"],
  configHints: (_env, home) => [
    path.join(home, ".hermes", "config.yaml"),
    path.join(home, ".hermes", "config.json"),
    path.join(home, ".hermes", "auth.json"),
    path.join(home, ".hermes", ".env"),
  ],
});

export const openclawDriver: RealEngineDriver = createAcpBenchDriver({
  id: "openclaw",
  defaultBin: "openclaw",
  binEnvKeys: ["HARNESS_OPENCLAW_BIN", "NEXTING_OPENCLAW_BIN"],
  acpArgs: ["acp"],
  authEnvKeys: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY", "DEEPSEEK_API_KEY"],
  configHints: (_env, home) => [
    path.join(home, ".openclaw", "openclaw.json"),
    path.join(home, ".openclaw", "auth.json"),
    path.join(home, ".openclaw", "config.json"),
  ],
});

export const dshDriver: RealEngineDriver = createAcpBenchDriver({
  id: "dsh",
  defaultBin: "dsh",
  binEnvKeys: ["HARNESS_DSH_BIN", "NEXTING_DSH_BIN"],
  acpArgs: ["acp"],
  authEnvKeys: ["DEEPSEEK_API_KEY"],
  configHints: (env, home) => {
    const base = env.DSH_HOME?.trim() || path.join(home, ".dsh");
    return [
      path.join(base, "config.json"),
      path.join(base, "auth.json"),
      path.join(base, "config.toml"),
    ];
  },
});

export const antigravityDriver: RealEngineDriver = createAcpBenchDriver({
  id: "antigravity",
  defaultBin: "agy",
  binEnvKeys: ["HARNESS_ANTIGRAVITY_BIN", "NEXTING_ANTIGRAVITY_BIN"],
  acpArgs: ["acp"],
  authEnvKeys: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  configHints: (_env, home) => [
    path.join(home, ".gemini", "antigravity", "config.json"),
    path.join(home, ".paradev", "config.json"),
    path.join(home, ".config", "antigravity", "config.json"),
  ],
});
