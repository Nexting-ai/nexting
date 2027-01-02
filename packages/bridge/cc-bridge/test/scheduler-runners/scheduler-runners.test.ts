import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import type { Dispatcher } from "undici";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { CliEngine } from "../../src/cli-paths.js";
import type { EgressEngine, EngineEgress } from "../../src/engine-egress.js";
import { accumulateAcpToolCall, awaitWindowsTaskkill, canonicalizePath, checkTargetInScope, classifyStepFailure, createLocalQuotaSources, createPortableStepRunner, defaultAcpPermissionPolicy, extractToolTargetPaths, normalizeFileUriOrPath, prepareEngineLaunch, relativeIfSameOrUnder, validateStepWorkdir, waitForProcessGroupExit, type AcpToolCallHistoryEntry, type StepRunEvent } from "../../src/scheduler-runners/index.js";
import { createSchedulerRuntime, type OriginReportSinkPort } from "../../src/selfhost/scheduler-runtime.js";
import { ByokStore } from "../../src/scheduler/index.js";
import { readKimiJournalUsage } from "../../src/scheduler-runners/kimi-usage.js";
import type { DispatchQuotaContext, QuotaModel } from "../../src/scheduler-runners/types.js";

function makeFakeChild() {
  const proc = new EventEmitter() as ChildProcess & { killedSignals: string[]; writtenStdin: string };
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  proc.writtenStdin = ""; proc.killedSignals = [];
  stdin.on("data", chunk => { proc.writtenStdin += String(chunk); });
  stdin.once("end", () => {
    if (proc.signalCode || proc.exitCode !== null || !proc.writtenStdin.includes('"method":"session/prompt"')) return;
    proc.exitCode = 0;
    stdout.end();
    stderr.end();
    proc.emit("close", 0);
  });
  return Object.assign(proc, {
    stdin, stdout, stderr, exitCode: null, signalCode: null,
    kill(sig = "SIGTERM") { proc.killedSignals.push(String(sig)); proc.signalCode = sig as NodeJS.Signals; queueMicrotask(() => proc.emit("close", null)); return true; },
  });
}

const sendJsonLines = (c: ReturnType<typeof makeFakeChild>, ...rows: unknown[]) => { c.stdout!.write(rows.map(r => JSON.stringify(r)).join("\n") + "\n"); c.emit("close", 0); };
const writeJson = (file: string, data: unknown) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(data)); };
const okCli = (engine: CliEngine) => ({ engine, selection: { mode: "auto" as const }, source: "automatic" as const, path: `/opt/fake/${engine}` });
const directEgress = (engine: EgressEngine): EngineEgress => ({ ok: true, engine, category: "direct", source: "direct-default", env: {} });
const proxiedEgress = (engine: EgressEngine, proxy = "http://proxy.example.test:8888"): EngineEgress => ({ ok: true, engine, category: "proxied", source: "engine-env", env: { HTTPS_PROXY: proxy, http_proxy: proxy } });
const unknownEgress = (engine: EgressEngine): EngineEgress => ({ ok: false, engine, category: "unknown", code: "engine_egress_unknown", evidence: "shell-export", reason: "mention", message: "unresolved" });

describe("portable step runner — native JSON stream engines", () => {
  test("fails closed when CLI is missing or engine egress is unresolved", async () => {
    let spawned = 0;
    const spawnImpl = (() => { spawned++; return makeFakeChild(); }) as never;
    const missing = createPortableStepRunner({ resolveCliImpl: () => { throw new Error("cli_not_found"); }, spawnImpl });
    await expect(missing({ engine: "cc", prompt: "hi", cwd: "/work" }, () => {}).done).resolves.toEqual({ kind: "down", text: "cli_not_found" });
    const blocked = createPortableStepRunner({ resolveCliImpl: okCli, probeEgressImpl: unknownEgress, spawnImpl });
    const res = await blocked({ engine: "cc", prompt: "hi", cwd: "/work" }, () => {}).done;
    expect([res.kind, res.text.includes("cannot be determined"), spawned]).toEqual(["down", true, 0]);
  });

  test("reports the native session id with the vendor usage for cc, codex exec and codex app-server runs", async () => {
    const children: ReturnType<typeof makeFakeChild>[] = [];
    let terminalTotal: object | undefined;
    let deltasOnly = false;
    let noise: object[] = [], early: object[] = [];
    const appServer = (c: ReturnType<typeof makeFakeChild>) => {
      let buf = "";
      c.stdin!.on("data", chunk => {
        buf += String(chunk);
        let idx: number;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.id === 1) c.stdout!.write(JSON.stringify({ id: 1, result: {} }) + "\n");
          else if (msg.id === 2) c.stdout!.write(JSON.stringify({ id: 2, result: { config: {}, layers: [] } }) + "\n");
          else if (msg.id === 3) c.stdout!.write(JSON.stringify({ id: 3, result: { thread: { id: "thread-app-1" } } }) + "\n");
          else if (msg.id === 4) {
            // Two model requests in one turn: `last` is only the second, `total` is the run.
            c.stdout!.write([
              ...early,
              { id: 4, result: { turn: { id: "native-turn" } } },
              ...(deltasOnly ? ["first", "first", "second"].map(requestId => ({ method: "thread/tokenUsage/updated",
                params: { requestId, tokenUsage: { last_token_usage: { input_tokens: 300, cached_input_tokens: 200, output_tokens: 10 } } } }))
                : [{ method: "thread/tokenUsage/updated", params: { threadId: "thread-app-1", turnId: "native-turn", tokenUsage: { last: { inputTokens: 300, cachedInputTokens: 200, outputTokens: 10 }, total: { inputTokens: 500, cachedInputTokens: 200, outputTokens: 30 } } } }]),
              ...noise,
              { method: "item/agentMessage/delta", params: { threadId: "thread-app-1", turnId: "native-turn", delta: "Edited" } },
              { method: "turn/completed", params: { threadId: "thread-app-1", turn: { id: "native-turn", status: "completed", ...(terminalTotal && { usage: { total: terminalTotal } }) } } },
            ].map(r => JSON.stringify(r)).join("\n") + "\n");
          }
        }
      });
    };
    const runner = createPortableStepRunner({
      resolveCliImpl: okCli, probeEgressImpl: directEgress,
      spawnImpl: ((_bin: string, args: string[]) => { const c = makeFakeChild(); children.push(c); if (args[0] === "app-server") appServer(c); return c; }) as never,
    });

    const home = fs.mkdtempSync(path.join(process.cwd(), ".native-reading-"));
    try {
      for (const complete of [true, false]) {
        terminalTotal = complete ? { inputTokens: 500, cachedInputTokens: 200, outputTokens: 30 } : undefined;
        const messages: Parameters<OriginReportSinkPort["writeOnce"]>[0][] = [];
        const runtime = createSchedulerRuntime(path.join(home, String(complete)), { planningMode: "v2", originSessionKey: "test",
          reportSink: { async writeOnce(message) { messages.push(message); }, async read() { return messages; } },
          quotaSources: {}, stepRunner: runner }, { canAskForTools: () => false });
        try {
          runtime.kernel.setMode("auto");
          noise = [{ method: "thread/tokenUsage/updated", params: { threadId: "thread-app-1", turnId: "native-turn",
            tokenUsage: { last: { inputTokens: 200, cachedInputTokens: 100, outputTokens: 4 } } } }];
          const work = await runtime.kernel.create("精确输出 Edited", undefined, ["codex"]);
          await vi.waitFor(() => expect(work.status, work.error).toBe("done"));
          expect(work.used).toBe(complete ? 350 : null);
          const check = await runtime.executeCommand({ type: "scheduler_usage_recheck", workId: work.id, requestId: "r" }, () => false);
          expect(check.ok).toBe(complete);
          const journal = fs.readFileSync(path.join(home, String(complete), "ledger.jsonl"), "utf8");
          expect(journal.includes("budget.receipt_resolved")).toBe(complete);
          expect(journal.includes("budget.halted")).toBe(!complete);
        } finally { await runtime.stop(); }
      }
    } finally { fs.rmSync(home, { recursive: true }); }
    noise = [];
    children.length = 0;
    const ccRun = runner({ engine: "cc", prompt: "audit", cwd: "/work", readOnly: true }, () => {});
    sendJsonLines(children[0]!,
      { type: "system", subtype: "init", session_id: "cc-session-1", cwd: "/work" },
      { type: "assistant", session_id: "cc-session-1", message: { content: [{ type: "text", text: "ok" }], usage: { input_tokens: 3, output_tokens: 1 } } },
      { type: "result", is_error: false, result: "ok", session_id: "cc-session-1", total_cost_usd: 0.01, usage: { input_tokens: 10, cache_read_input_tokens: 400, cache_creation_input_tokens: 20, output_tokens: 7 } });
    await expect(ccRun.done).resolves.toEqual({ kind: "done", text: "ok", usage: { input: 10, cacheRead: 400, cacheWrite: 20, output: 7 }, costUsd: 0.01, nativeSessionId: "cc-session-1" });

    const execRun = runner({ engine: "codex", prompt: "inspect", cwd: "/work", readOnly: true }, () => {});
    sendJsonLines(children[1]!,
      { type: "thread.started", thread_id: "thread-exec-1" },
      { type: "item.completed", item: { type: "agent_message", text: "Done" } },
      { type: "turn.completed", usage: { input_tokens: 900, cached_input_tokens: 600, output_tokens: 40 } });
    await expect(execRun.done).resolves.toEqual({ kind: "done", text: "Done", usage: { input: 300, cacheRead: 600, cacheWrite: 0, output: 40 }, costUsd: null, nativeSessionId: "thread-exec-1" });

    const appRun = runner({ engine: "codex", prompt: "edit", cwd: "/work" }, () => {});
    await expect(appRun.done).resolves.toEqual({ kind: "done", text: "Edited", usage: { input: 300, cacheRead: 200, cacheWrite: 0, output: 30 }, costUsd: null, nativeSessionId: "thread-app-1" });
    const beforeSend = vi.fn();
    const v2 = runner({ engine: "codex", prompt: "inspect", cwd: "/work", readOnly: true, beforeSend }, () => {});
    await expect(v2.done).resolves.toMatchObject({ kind: "done", nativeSessionId: "thread-app-1", nativeTurnId: "native-turn" });
    expect(beforeSend).toHaveBeenCalledOnce();
    for (const params of [{ threadId: "foreign" }, { turnId: "foreign" }, { threadId: "thread-app-1" }]) {
      const usage = { inputTokens: params.threadId === "thread-app-1" ? 250 : 900, cachedInputTokens: 200, outputTokens: 30 };
      noise = [{ method: "tokenUsage/updated", params: { ...params, tokenUsage: { total: usage } } }];
      await expect(runner({ engine: "codex", prompt: "audit", cwd: "/work" }, () => {}).done).resolves.toMatchObject({
        kind: params.threadId === "thread-app-1" ? "done" : "error", usageIncomplete: true, usage: { input: 300, cacheRead: 200, output: 30 },
      });
    }
    noise = [];
    for (const event of [
      { method: "item/agentMessage/delta", params: { delta: "unbound" } },
      { method: "thread/tokenUsage/updated", params: { threadId: "thread-app-1" } },
      { method: "turn/completed", params: {} },
      { method: "turn/completed", params: { threadId: "thread-app-1", turn: { id: "native-turn" } } },
    ]) {
      noise = [event];
      await expect(runner({ engine: "codex", prompt: "audit", cwd: "/work", beforeSend: vi.fn() }, () => {}).done)
        .resolves.toMatchObject({ kind: "error", text: "native_turn_mismatch" });
    }
    early = [{ method: "turn/completed", params: { turn: { id: "foreign", status: "completed" } } }];
    await expect(runner({ engine: "codex", prompt: "audit", cwd: "/work", beforeSend: vi.fn() }, () => {}).done)
      .resolves.toMatchObject({ kind: "error", text: "native_turn_mismatch" });
    early = [];
    for (const method of ["item/started", "item/completed", "item/agentMessage/delta", "item/fileChange/patchUpdated", "turn/completed", "item/commandExecution/requestApproval"]) {
      const events: unknown[] = [];
      noise = [{ method, ...(method.includes("requestApproval") && { id: 99 }),
        params: { ...(method.includes("delta") ? { threadId: "other" } : method === "item/completed" ? {} : { turnId: "other" }),
        item: { type: "agentMessage", text: "foreign body", turnId: "other" }, delta: "foreign body" } }];
      const run = runner({ engine: "codex", prompt: "audit", cwd: "/work", beforeSend: vi.fn() }, e => events.push(e));
      await expect(run.done).resolves.toMatchObject({ kind: "error", text: "native_turn_mismatch" });
      expect(JSON.stringify(events)).not.toContain("foreign body");
    }
    noise = [];
    for (const type of ["assistant", "result", "user"]) {
      const run = runner({ engine: "cc", prompt: "audit", cwd: "/work", readOnly: true }, () => {});
      sendJsonLines(children.at(-1)!, { type: "system", subtype: "init", session_id: "a" },
        { type, session_id: "b", result: "foreign", uuid: "bad", usage: { input_tokens: 900, output_tokens: 2 } });
      const outcome = await run.done;
      expect(outcome).toMatchObject({ kind: "error", text: "native_session_mismatch" });
      expect(JSON.stringify(outcome)).not.toContain("900");
    }
    deltasOnly = true;
    await expect(runner({ engine: "codex", prompt: "audit", cwd: "/work" }, () => {}).done).resolves.toMatchObject({
      kind: "done", usage: { input: 200, cacheRead: 400, cacheWrite: 0, output: 20 }, usageIncomplete: true,
    });
    for (const engine of ["cursor", "grok"] as const) {
      const unsupported = runner({ engine, prompt: "inspect", cwd: "/work", readOnly: true, beforeSend }, () => {});
      await expect(unsupported.done).resolves.toMatchObject({ kind: "down", text: "native_turn_evidence_unsupported" });
    }
    expect(beforeSend).toHaveBeenCalledOnce();
  });

  test("normalizes cc, codex, cursor and grok streams, flags, stdin and usage", async () => {
    const launches: Array<{ bin: string; args: string[]; env: NodeJS.ProcessEnv; child: ReturnType<typeof makeFakeChild> }> = [];
    const runner = createPortableStepRunner({
      resolveCliImpl: okCli, probeEgressImpl: e => proxiedEgress(e), env: { PATH: "/usr/bin", NEXTING_CC_TOKEN: "secret-bridge-token" },
      spawnImpl: ((bin: string, args: string[], opts: { env: NodeJS.ProcessEnv }) => { const child = makeFakeChild(); launches.push({ bin, args, env: opts.env, child }); return child; }) as never,
    });

    const ccEvents: StepRunEvent[] = [], ccRun = runner({ engine: "cc", prompt: "audit repo", cwd: "/work", model: "sonnet", readOnly: true }, e => ccEvents.push(e));
    expect([launches[0]!.bin, launches[0]!.args.includes("plan"), launches[0]!.env.HTTPS_PROXY, launches[0]!.env.NEXTING_CC_TOKEN]).toEqual(["/opt/fake/claude", true, "http://proxy.example.test:8888", undefined]);
    sendJsonLines(launches[0]!.child,
      { type: "rate_limit_event", rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.42, resetsAt: 1760000000, status: "allowed" } } } },
      { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/work/app.ts" } }, { type: "text", text: "Checked app.ts" }] } },
      { type: "result", is_error: false, result: "Checked app.ts", total_cost_usd: 0.05, usage: { input_tokens: 100, cache_read_input_tokens: 40, cache_creation_input_tokens: 10, output_tokens: 25 } });
    await expect(ccRun.done).resolves.toEqual({ kind: "done", text: "Checked app.ts", usage: { input: 100, cacheRead: 40, cacheWrite: 10, output: 25 }, costUsd: 0.05 });
    expect([launches[0]!.child.writtenStdin, ccEvents]).toEqual(["audit repo", [
      { kind: "quota", windows: [{ id: "five_hour", usedPercent: 42, resetsAt: 1760000000000, rejected: false }] },
      { kind: "tool", text: "在看 app.ts" }, { kind: "text", text: "Checked app.ts" },
    ]]);

    const codexEvents: StepRunEvent[] = [], codexRun = runner({ engine: "codex", prompt: "inspect tests", cwd: "/work", readOnly: true }, e => codexEvents.push(e));
    expect(launches[1]!.args).toEqual(["exec", "--json", "--ephemeral", "--skip-git-repo-check", "--disable", "shell_tool", "--disable", "unified_exec", "-C", "/work", "-s", "read-only", "-"]);
    sendJsonLines(launches[1]!.child,
      { type: "item.started", item: { type: "command_execution", command: "vitest run" } },
      { type: "item.completed", item: { type: "agent_message", text: "Checking src/index.ts" } },
      { type: "item.completed", item: { type: "agent_message", text: "Fixed" } },
      { type: "turn.completed", usage: { input_tokens: 150, cached_input_tokens: 50, output_tokens: 30 } });
    await expect(codexRun.done).resolves.toEqual({ kind: "done", text: "Fixed", usage: { input: 100, cacheRead: 50, cacheWrite: 0, output: 30 }, costUsd: null });
    expect(codexEvents.map(e => e.text)).toEqual(["在跑测试", "Checking src/index.ts", "Fixed"]);

    const cursorRun = runner({ engine: "cursor", prompt: "inspect", cwd: "/work", readOnly: true }, () => {});
    expect([launches[2]!.args.slice(-3), launches[2]!.env.NODE_USE_ENV_PROXY]).toEqual([["--mode", "ask", "inspect"], "1"]);
    sendJsonLines(launches[2]!.child,
      { type: "tool_call", subtype: "started", tool_call: { readToolCall: { args: { path: "a.ts" } } } },
      { type: "result", is_error: false, result: "Cursor done", usage: { inputTokens: 12, cacheReadTokens: 3, cacheWriteTokens: 1, outputTokens: 8 } });
    await expect(cursorRun.done).resolves.toEqual({ kind: "done", text: "Cursor done", usage: { input: 12, cacheRead: 3, cacheWrite: 1, output: 8 }, costUsd: null });

    const grokEvents: StepRunEvent[] = [], grokRun = runner({ engine: "grok", prompt: "inspect", cwd: "/work", readOnly: true }, e => grokEvents.push(e));
    expect(launches[3]!.args).toContain("plan");
    sendJsonLines(launches[3]!.child,
      { type: "text", data: "Drafting" }, { type: "tool_call", toolName: "read", rawInput: { file_path: "b.ts" } }, { type: "text", data: "Grok done" },
      { type: "end", stopReason: "end_turn", usage: { input_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 0, output_tokens: 9 } });
    await expect(grokRun.done).resolves.toEqual({ kind: "done", text: "Grok done", usage: { input: 20, cacheRead: 5, cacheWrite: 0, output: 9 }, costUsd: null });
    expect(grokEvents.some(e => e.kind === "tool" && e.text === "在看 b.ts")).toBe(true);
  });

  test.each([true, false])("waits for the actual unrestricted CC tool request before replying (%s)", async decision => {
    const child = makeFakeChild();
    let reply!: (allowed: boolean) => void;
    const received = vi.fn(() => new Promise<boolean>(resolve => { reply = resolve; }));
    const runner = createPortableStepRunner({
      resolveCliImpl: okCli, probeEgressImpl: directEgress, requestToolApproval: received,
      spawnImpl: ((_bin: string, args: string[]) => {
        expect(args).not.toContain("acceptEdits");
        expect(args).not.toContain("--allowedTools");
        expect(args).toContain("--permission-prompt-tool");
        return child;
      }) as never,
    });
    const handle = runner({ engine: "cc", cwd: "/work", prompt: "Review notes", scope: ["**"] }, () => {});
    const input = { command: "printf hello" };
    child.stdout!.write(JSON.stringify({ type: "control_request", request_id: "r", request: {
      subtype: "can_use_tool", tool_name: "Bash", input,
    } }) + "\n");
    await vi.waitFor(() => expect(received).toHaveBeenCalledWith({ engine: "cc", cwd: "/work", tool: "Bash", input: JSON.stringify(input) }, expect.any(AbortSignal)));
    expect(child.writtenStdin).not.toContain("control_response");
    reply(decision);
    await vi.waitFor(() => expect(child.writtenStdin).toContain(decision ? '"behavior":"allow"' : '"behavior":"deny"'));
    sendJsonLines(child, { type: "result", result: "done" });
    await handle.done;
  });

  test("classifies limit, flaky and down failures", async () => {
    for (const [errText, expectedKind] of [["You've hit your usage limit|1760000500", "limit"], ["proxy CONNECT failed: ECONNRESET", "flaky"], ["401 Unauthorized: please log in", "down"]] as const) {
      const runner = createPortableStepRunner({
        resolveCliImpl: okCli, probeEgressImpl: directEgress,
        spawnImpl: (() => { const c = makeFakeChild(); queueMicrotask(() => { c.stderr!.write(errText + "\n"); c.emit("close", 1); }); return c; }) as never,
      });
      const out = await runner({ engine: "codex", prompt: "x", cwd: "/work" }, () => {}).done;
      expect(out.kind).toBe(expectedKind);
      if (out.kind === "limit") expect(out.until).toBe(1760000500000);
    }
  });
});

describe("portable step runner — ACP headless execution", () => {
  function attachFakeAcpAgent(child: ReturnType<typeof makeFakeChild>, scenario: "readonly" | "guard_exec" | "hang_permission") {
    let buf = "";
    const send = (msg: unknown) => child.stdout!.write(JSON.stringify(msg) + "\n");
    const pendingReqs = new Map<number, (result: any) => void>(), receivedCancels: string[] = [], permissionOutcomes: any[] = [];
    const ask = (id: number, kind: string, title: string, command?: string) => new Promise<any>(r => {
      pendingReqs.set(id, r);
      send({ jsonrpc: "2.0", id, method: "session/request_permission", params: {
        sessionId: "sess-1", toolCall: { toolCallId: `tc-${id}`, kind, title, ...(command ? { rawInput: { command } } : {}) },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Reject", kind: "reject_once" }],
      } });
    });
    child.stdin!.on("data", chunk => {
      buf += String(chunk);
      for (let idx = buf.indexOf("\n"); idx >= 0; idx = buf.indexOf("\n")) {
        const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && !msg.method) { pendingReqs.get(msg.id)?.(msg.result); continue; }
        if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        else if (msg.method === "session/new") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1" } });
        else if (msg.method === "session/cancel") receivedCancels.push(msg.params.sessionId);
        else if (msg.method === "session/prompt") void (async () => {
          if (scenario === "readonly" || scenario === "guard_exec") {
            permissionOutcomes.push(await ask(10, scenario === "readonly" ? "unknown_tool" : "execute", "Mutate", scenario === "guard_exec" ? "git push origin main" : undefined));
            permissionOutcomes.push(await ask(11, "read", "Read"));
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "tool_call", toolCallId: "tc-11", kind: "read", title: "Read", locations: [{ path: "/work/a.ts" }] } } });
            send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ACP summary" } } } });
            send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
          } else {
            permissionOutcomes.push(await ask(20, "execute", "Run tests", "npm test"));
            send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
          }
        })();
      }
    });
    return { receivedCancels, permissionOutcomes };
  }

  test("refuses unconfined readOnly ACP by default, and enforces strict read allowlist when explicitly enabled", async () => {
    const defaultRunner = createPortableStepRunner({ resolveCliImpl: okCli, probeEgressImpl: directEgress, spawnImpl: (() => makeFakeChild()) as never });
    await expect(defaultRunner({ engine: "kimi", prompt: "plan", cwd: "/work", readOnly: true }, () => {}).done).resolves.toEqual({ kind: "down", text: "acp_readonly_unconfined" });

    for (const [scenario, readOnly] of [["readonly", true], ["guard_exec", false]] as const) {
      let spawnedArgs: string[] = [], state!: ReturnType<typeof attachFakeAcpAgent>;
      const runner = createPortableStepRunner({
        resolveCliImpl: okCli, probeEgressImpl: directEgress, allowReadOnlyAcp: true,
        spawnImpl: ((_bin: string, args: string[]) => { spawnedArgs = args; const c = makeFakeChild(); state = attachFakeAcpAgent(c, scenario); return c; }) as never,
      });
      const events: StepRunEvent[] = [], res = await runner({ engine: "kimi", prompt: "summarize", cwd: "/work", readOnly }, e => events.push(e)).done;
      expect([spawnedArgs, state.permissionOutcomes, res, events]).toEqual([
        ["acp"], [{ outcome: { outcome: "selected", optionId: "deny" } }, { outcome: { outcome: "selected", optionId: "allow" } }],
        { kind: "done", text: "ACP summary", usage: null, costUsd: null, nativeSessionId: "sess-1", usageIncomplete: true },
        [{ kind: "usage_started", nativeSessionId: "sess-1" }, { kind: "tool", text: "在看 a.ts" }, { kind: "text", text: "ACP summary" }],
      ]);
    }
  });

  test("stop() cancels session and immediately settles pending requestPermission with cancelled outcome", async () => {
    let agentState!: ReturnType<typeof attachFakeAcpAgent>, permissionAsked!: () => void;
    const waitingForAsk = new Promise<void>(r => { permissionAsked = r; });
    const runner = createPortableStepRunner({
      resolveCliImpl: okCli, probeEgressImpl: directEgress, acpPermissionPolicy: () => { permissionAsked(); return new Promise(() => {}); },
      spawnImpl: ((_bin: string, args: string[]) => { expect(args).toEqual([]); const c = makeFakeChild(); agentState = attachFakeAcpAgent(c, "hang_permission"); return c; }) as never,
    });
    const handle = runner({ engine: "pi", prompt: "run", cwd: "/work" }, () => {});
    await waitingForAsk;
    handle.stop();
    await expect(handle.done).resolves.toEqual({
      kind: "error", text: "cancelled", nativeSessionId: "sess-1", usage: null, usageIncomplete: true,
    });
    expect([agentState.permissionOutcomes, agentState.receivedCancels]).toEqual([[{ outcome: { outcome: "cancelled" } }], ["sess-1"]]);
  });

  test("counts Pi reply and compaction from the session created through ACP", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nac-pi-acp-"));
    const cwd = fs.realpathSync(root);
    try {
      const entries = [
        { type: "session", id: "sess-1", cwd },
        { type: "message", id: "reply", message: { role: "assistant", provider: "actual-pi", model: "running-model",
          usage: { input: 100, cacheRead: 10, cacheWrite: 0, output: 10 } } },
        { type: "compaction", id: "summary", usage: { input: 20, cacheRead: 0, cacheWrite: 0, output: 5 } },
      ];
      fs.writeFileSync(path.join(cwd, "2030-01-01_sess-1.jsonl"), entries.map(entry => JSON.stringify(entry)).join("\n"));
      const models: QuotaModel[] = [];
      const runner = createPortableStepRunner({ allowedRoots: [cwd],
        env: { PI_CODING_AGENT_SESSION_DIR: cwd }, resolveCliImpl: okCli, probeEgressImpl: directEgress,
        observeQuotaModels: observed => models.push(...observed),
        spawnImpl: ((_bin: string, args: string[], opts: { env: NodeJS.ProcessEnv }) => {
          expect(args).toEqual([]);
          expect(opts.env.PI_CODING_AGENT_SESSION_DIR).toBe(cwd);
          const child = makeFakeChild();
          attachFakeAcpAgent(child, "readonly");
          return child;
        }) as never,
      });
      const events: StepRunEvent[] = [];
      const result = await runner({ engine: "pi", cwd, prompt: "summarize" }, event => events.push(event)).done;
      expect(events[0]).toEqual({ kind: "usage_started", nativeSessionId: "sess-1" });
      expect(models).toEqual([{ provider: "actual-pi", model: "running-model" }]);
      expect(result).toEqual({
        kind: "done", text: "ACP summary", nativeSessionId: "sess-1", costUsd: null,
        usage: { input: 120, cacheRead: 10, cacheWrite: 0, output: 15 },
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test.each(["complete", "partial", "unknown"] as const)("books %s OpenCode receipts from the session ACP created", async (scenario) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nac-opencode-acp-"));
    const cwd = fs.realpathSync(root);
    try {
      const directory = path.join(cwd, "opencode");
      fs.mkdirSync(directory);
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(path.join(directory, "opencode.db"));
      try {
        db.exec(`
          CREATE TABLE session_v2 (id TEXT PRIMARY KEY, tokens_input INTEGER, tokens_output INTEGER,
            tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER);
          CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, data TEXT);
          INSERT INTO session_v2 VALUES ('old-session', 500, 0, 0, 0, 0);
        `);
        const save = db.prepare(`INSERT INTO session_message VALUES (?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET data = excluded.data`);
        const first = JSON.stringify({ model: { providerID: "actual-open-code", id: "running-model" },
          tokens: { input: 100, output: 7, reasoning: 3, cache: { read: 10, write: 0 } } });
        const second = JSON.stringify({ tokens: { input: 4, output: 2, reasoning: 3, cache: { read: 0, write: 4 } } });
        const missing = JSON.stringify({ tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } });
        save.run("other-session", "old-session", "assistant", first);
        save.run("user", "sess-1", "user", first);
        save.run("one", "sess-1", "assistant", "{}");
        if (scenario !== "unknown") {
          save.run("one", "sess-1", "assistant", first);
          save.run("one", "sess-1", "assistant", first);
        }
        save.run("two", "sess-1", "assistant", scenario === "complete" ? second : missing);
        // The session total also includes the title call, which has no assistant row.
        const totals = {
          complete: [124, 12, 6, 10, 4],
          partial: [120, 10, 3, 10, 0],
          unknown: [0, 0, 0, 0, 0],
        };
        db.prepare("INSERT INTO session_v2 VALUES ('sess-1', ?, ?, ?, ?, ?)").run(...totals[scenario]);
      } finally {
        db.close();
      }
      const models: QuotaModel[] = [];
      const runner = createPortableStepRunner({ allowedRoots: [cwd],
        env: { XDG_DATA_HOME: cwd }, resolveCliImpl: okCli, probeEgressImpl: directEgress,
        observeQuotaModels: observed => models.push(...observed),
        spawnImpl: (() => {
          const child = makeFakeChild();
          attachFakeAcpAgent(child, "readonly");
          return child;
        }) as never,
      });
      const events: StepRunEvent[] = [];
      const result = await runner({ engine: "opencode", cwd, prompt: "summarize" }, event => events.push(event)).done;
      expect(events[0]).toEqual({ kind: "usage_started", nativeSessionId: "sess-1" });
      expect(models).toEqual(scenario === "unknown" ? [] : [{ provider: "actual-open-code", model: "running-model" }]);
      const usage = {
        complete: { input: 124, cacheRead: 10, cacheWrite: 4, output: 18 },
        partial: { input: 120, cacheRead: 10, cacheWrite: 0, output: 13 },
        unknown: null,
      };
      expect(result).toEqual({
        kind: "done", text: "ACP summary", nativeSessionId: "sess-1", costUsd: null, usage: usage[scenario],
        ...(scenario === "complete" ? {} : { usageIncomplete: true }),
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("books the DSH journal for the fresh ACP session from its configured data directory", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nac-dsh-acp-"));
    const cwd = fs.realpathSync(root);
    const dshHome = path.join(cwd, "dsh-home");
    try {
      const directory = path.join(dshHome, "sessions", "workspace", "sess-1");
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, "session.v4.jsonl"), [
        { type: "session", id: "sess-1" },
        { type: "assistant/message", seq: 0, data: { turn: 1, step: 1,
          usage: { inputTokens: 100, cacheReadTokens: 10, cacheWriteTokens: 0, outputTokens: 10 } } },
        { type: "session/title-llm-request", seq: 1, data: {} },
        { type: "turn/end", seq: 2, data: { turn: 1 } },
      ].map(row => JSON.stringify(row)).join("\n") + "\n");
      const runner = createPortableStepRunner({ allowedRoots: [cwd],
        env: { DSH_HOME: "dsh-home" }, resolveCliImpl: okCli, probeEgressImpl: directEgress,
        spawnImpl: ((_bin: string, args: string[], opts: { env: NodeJS.ProcessEnv }) => {
          expect(args).toEqual(["acp"]);
          expect(opts.env.DSH_HOME).toBe(dshHome);
          const child = makeFakeChild();
          attachFakeAcpAgent(child, "readonly");
          return child;
        }) as never,
      });
      const events: StepRunEvent[] = [];
      const result = await runner({ engine: "dsh", cwd, prompt: "summarize" }, event => events.push(event)).done;
      expect(events[0]).toEqual({ kind: "usage_started", nativeSessionId: "sess-1" });
      expect(result).toEqual({
        kind: "done", text: "ACP summary", nativeSessionId: "sess-1", costUsd: null,
        usage: { input: 100, cacheRead: 10, cacheWrite: 0, output: 10 }, usageIncomplete: true,
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Kimi ACP journal usage", () => {
  const request = (step: number) => ({ type: "llm.request", kind: "loop", modelAlias: "fixture", turnStep: `0.${step}` });
  const receipt = { type: "usage.record", agentId: "main", usageScope: "turn", time: 1, model: "fixture",
    usage: { inputOther: 100, inputCacheRead: 10, inputCacheCreation: 0, output: 10 } };
  const usage = { input: 100, cacheRead: 10, cacheWrite: 0, output: 10 };
  const journalLines = (...records: object[]) => records.map(record => JSON.stringify(record)).join("\n") + "\n";
  const journalPath = (root: string, bucket: string, sessionId: string, agent = "main") =>
    path.join(root, "sessions", bucket, sessionId, "agents", agent, "wire.jsonl");
  const writeJournal = (target: string, ...records: object[]) => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, journalLines(...records));
  };

  test.each([false, true])("stop waits for journal receipts (outstanding request = %s)", async outstanding => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nac-kimi-stop-"));
    try {
      const sessionId = "active-session", wire = journalPath(root, "work", sessionId);
      const child = makeFakeChild();
      let promptId: number | undefined;
      let aliveWhenFlushed = false;
      let signalReady!: () => void;
      const ready = new Promise<void>(resolve => { signalReady = resolve; });
      const send = (message: object) => child.stdout!.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
      child.stdin!.on("data", chunk => {
        for (const line of String(chunk).trim().split("\n")) {
          const message = JSON.parse(line);
          if (message.method === "initialize") send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          else if (message.method === "session/new") send({ id: message.id, result: { sessionId } });
          else if (message.method === "session/prompt") {
            promptId = message.id;
            writeJournal(wire, request(1), ...(outstanding ? [receipt, request(2)] : []));
            signalReady();
          } else if (message.method === "session/cancel" && message.params.sessionId === sessionId) {
            setTimeout(() => {
              const end = { type: "context.append_loop_event", event: { type: "step.end", turnId: "0", step: outstanding ? 2 : 1, finishReason: "interrupted" } };
              const flush = () => {
                aliveWhenFlushed = child.killedSignals.length === 0;
                fs.appendFileSync(wire, journalLines(...(outstanding ? [] : [receipt]), end));
              };
              if (outstanding) flush();
              else child.stdin!.once("end", flush);
              send({ id: promptId, result: { stopReason: "cancelled" } });
            }, 75);
          }
        }
      });
      let launchedDir: string | undefined;
      const runner = createPortableStepRunner({ allowedRoots: [root],
        env: { KIMI_CODE_HOME: root }, resolveCliImpl: okCli, probeEgressImpl: directEgress,
        spawnImpl: ((_bin: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
          expect(args).toEqual(["acp"]);
          launchedDir = options.env.KIMI_CODE_HOME;
          return child;
        }) as never,
      });
      const events: StepRunEvent[] = [];
      const handle = runner({ engine: "kimi", cwd: root, prompt: "read the fixture" }, event => events.push(event));
      await ready;
      handle.stop();
      handle.stop();
      expect(await handle.done).toEqual({
        kind: "error", text: "cancelled", nativeSessionId: sessionId, usage,
        ...(outstanding ? { usageIncomplete: true } : {}),
      });
      expect(launchedDir).toBe(root);
      expect(aliveWhenFlushed).toBe(true);
      expect(events).toEqual([{ kind: "usage_started", nativeSessionId: sessionId }]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("keeps compaction and counts copied receipts once, within the requested session only", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nac-kimi-journal-"));
    try {
      const compaction = { ...receipt, usageScope: "session", time: 2,
        usage: { inputOther: 2, inputCacheRead: 3, inputCacheCreation: 4, output: 5 } };
      writeJournal(journalPath(root, "work", "ours"), request(1), receipt,
        { type: "llm.request", kind: "compaction", modelAlias: "fixture" }, compaction);
      writeJournal(journalPath(root, "work", "ours", "fork"), receipt);
      writeJournal(journalPath(root, "other", "unrelated"), receipt, compaction);
      await expect(readKimiJournalUsage(root, "ours")).resolves.toEqual({
        usage: { input: 102, cacheRead: 13, cacheWrite: 4, output: 15 }, incomplete: false,
      });
      await expect(readKimiJournalUsage(root, "../ours")).resolves.toEqual({ usage: null, incomplete: true });
      writeJournal(journalPath(root, "other", "ours"), receipt);
      await expect(readKimiJournalUsage(root, "ours")).resolves.toEqual({ usage: null, incomplete: true });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("local quota sources & BYOK detection", () => {
  let home: string;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), "nac-quota-")); });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

  test("passes proxy dispatcher from probeEngineEgress, converts vendor windows and blocks unresolved egress", async () => {
    writeJson(path.join(home, ".claude", ".credentials.json"), { claudeAiOauth: { accessToken: "tok-cc", subscriptionType: "max", rateLimitTier: "default_claude_max_20x" } });
    writeJson(path.join(home, ".cursor", "auth.json"), { accessToken: "tok-cur" });
    writeJson(path.join(home, ".grok", "auth.json"), { prod: { key: "tok-grok" } });
    writeJson(path.join(home, ".kimi-code", "credentials", "kimi-code.json"), { access_token: "tok-kimi" });
    const codexAuth = path.join(home, ".codex", "auth.json");
    writeJson(codexAuth, { tokens: { account_id: "codex-a", access_token: "tok-codex" } });
    fs.utimesSync(codexAuth, 1760000000, 1760000000);
    const rolloutFile = path.join(home, ".codex", "sessions", "2026", "12", "01", "rollout-1.jsonl");
    fs.mkdirSync(path.dirname(rolloutFile), { recursive: true });
    fs.writeFileSync(rolloutFile, JSON.stringify({
      timestamp: new Date(1760000100000).toISOString(),
      payload: { rate_limits: { limit_id: "codex", primary: { used_percent: 25, window_minutes: 300, resets_at: 1760010000 }, secondary: { used_percent: 60, window_minutes: 10080, resets_at: 1760500000 } } },
    }) + "\n");

    const seenProxies: string[] = [];
    let blockGrok = true;
    const sources = createLocalQuotaSources({
      home, env: {}, now: () => 1760000200000,
      probeEgressImpl: e => (e === "grok" && blockGrok ? unknownEgress("grok") : proxiedEgress(e, `http://proxy.example.test:8080/${e}`)),
      createProxyDispatcher: uri => ({ proxyUri: uri, close: async () => {} } as unknown as Dispatcher),
      fetchImpl: (async (url: unknown, init?: { dispatcher?: unknown }) => {
        const u = String(url);
        seenProxies.push(String((init?.dispatcher as { proxyUri?: string } | undefined)?.proxyUri));
        if (u.includes("chatgpt.com")) return new Response("", { status: 503 });
        const payload = u.includes("anthropic.com") ? { five_hour: { utilization: 35, resets_at: "2026-10-10T00:00:00Z" }, seven_day: { utilization: 70, resets_at: "2026-10-15T00:00:00Z" } }
          : u.includes("cursor.sh") ? { planUsage: { totalPercentUsed: 48 }, billingCycleStart: 1760000000000, billingCycleEnd: 1760604800000 }
          : u.includes("grok.com") ? { config: { productUsage: [{ product: "GrokBuild", usagePercent: 62 }], currentPeriod: { type: "WEEKLY", end: "2026-10-14T00:00:00Z" } } }
          : { limits: [{ window: { duration: 300, timeUnit: "MINUTE" }, detail: { used: 30, limit: 100, resetTime: "2026-10-10T00:00:00Z" } }] };
        return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify(payload) };
      }) as never,
    });

    expect(await sources.cc()).toMatchObject({ engine: "cc", plan: "Max 20x", sourceMode: "subscription" });
    expect((await sources.codex()).windows.map(w => [w.id, w.usedPercent, w.resetsAt])).toEqual([["five_hour", 25, 1760010000000], ["seven_day", 60, 1760500000000]]);
    expect(await sources.cursor()).toMatchObject({ sourceMode: "subscription", windows: [{ id: "billing", usedPercent: 48, lengthMinutes: 10080 }] });
    expect(await sources.kimi()).toMatchObject({ sourceMode: "subscription", windows: [{ id: "five_hour", usedPercent: 30, lengthMinutes: 300 }] });
    expect(await sources.grok()).toMatchObject({ engine: "grok", windows: [], error: "egress_unresolved", sourceMode: "unknown" });
    blockGrok = false;
    expect(await sources.grok()).toMatchObject({ engine: "grok", sourceMode: "subscription", windows: [{ id: "weekly", usedPercent: 62, lengthMinutes: 10080 }] });
    expect(seenProxies).toEqual(["http://proxy.example.test:8080/claude", "http://proxy.example.test:8080/cursor", "http://proxy.example.test:8080/kimi", "http://proxy.example.test:8080/grok"]);

    const oldScope = await sources.codex.identifyAccount?.();
    writeJson(codexAuth, { tokens: { account_id: "codex-b", access_token: "tok-codex-new" } });
    fs.utimesSync(codexAuth, 1760000300, 1760000300);
    fs.appendFileSync(rolloutFile, JSON.stringify({
      timestamp: new Date(1760000400000).toISOString(),
      payload: { rate_limits: { limit_id: "codex", primary: { used_percent: 98, window_minutes: 300, resets_at: 1760010000 } } },
    }) + "\n");
    const switched = await sources.codex();
    expect(switched).toMatchObject({ windows: [], error: "http_503" });
    expect(switched.accountScope).not.toBe(oldScope);
  });

  test("marks sourceMode as byok when API keys are configured without subscription windows and never leaks key values", async () => {
    const secret = "sk-synthetic-secret-value-999";
    const sources = createLocalQuotaSources({
      home, now: () => 1760000200000, probeEgressImpl: directEgress,
      env: { ANTHROPIC_API_KEY: secret, OPENAI_API_KEY: secret, CURSOR_API_KEY: secret, XAI_API_KEY: secret, MOONSHOT_API_KEY: secret, DEEPSEEK_API_KEY: secret },
    });
    for (const engine of ["cc", "codex", "cursor", "grok", "kimi", "dsh"] as const) {
      const snap = await sources[engine]();
      expect([snap.engine, snap.windows.length, snap.sourceMode, snap.sourceAt, snap.error, JSON.stringify(snap).includes(secret)])
        .toEqual([engine, 0, "byok", null, engine === "dsh" ? "no_active_provider" : undefined, false]);
    }
    expect((await sources.antigravity()).sourceMode).toBe("unknown");
  });

  test("attributes quotas to the workspace and actual model, with no vendor lookup for conflicting accounts", async () => {
    const one = path.join(home, "one"), two = path.join(home, "two");
    const workspaceConfig = (cwd: string, key: string) => writeJson(path.join(cwd, "opencode.json"), {
      model: "unsupported/default",
      providers: { actual: { settings: { baseURL: "https://api.deepseek.com/v1", apiKey: key } } },
    });
    workspaceConfig(one, "fixture-one");
    workspaceConfig(two, "fixture-one");
    writeJson(path.join(home, ".pi", "agent", "settings.json"), { defaultProvider: "unsupported", defaultModel: "default" });
    writeJson(path.join(home, ".pi", "agent", "models.json"), { providers: { actual: {
      baseUrl: "https://api.deepseek.com/v1", apiKey: "fixture-pi",
    } } });
    const picked = { provider: "actual", model: "requested" };
    let contexts: DispatchQuotaContext[] = [{ cwd: one, models: [picked] }];
    const requests: { url: string; token: string }[] = [];
    const sources = createLocalQuotaSources({
      home, cwd: home, env: {}, probeEgressImpl: directEgress,
      dispatchContexts: engine => engine === "opencode" ? contexts : [{ cwd: two, models: [picked] }],
      fetchImpl: (async (url: string, options: { headers: Record<string, string> }) => {
        requests.push({ url, token: options.headers.Authorization });
        return new Response(JSON.stringify({ balance_infos: [{ currency: "CNY", total_balance: "0.00" }] }));
      }) as never,
    });
    const bound = await sources.opencode();
    expect(bound).toMatchObject({ provider: "DeepSeek API", balances: [{ currency: "CNY", amount: "0.00" }] });
    expect(bound.accountScope).toMatch(/^[a-f0-9]{64}$/);
    contexts = [{ cwd: one, models: [picked] }, { cwd: two, models: [picked] }];
    expect((await sources.opencode()).accountScope).toBe(bound.accountScope);
    workspaceConfig(two, "fixture-two");
    await expect(sources.opencode()).resolves.toMatchObject({ accountScope: null, error: "account_ambiguous", windows: [] });
    await expect(sources.pi()).resolves.toMatchObject({ provider: "DeepSeek API", balances: [{ currency: "CNY", amount: "0.00" }] });
    expect(requests).toEqual([
      { url: "https://api.deepseek.com/user/balance", token: "Bearer fixture-one" },
      { url: "https://api.deepseek.com/user/balance", token: "Bearer fixture-one" },
      { url: "https://api.deepseek.com/user/balance", token: "Bearer fixture-pi" },
    ]);
  });

  test("reads OpenCode, Pi and DSH using the configured provider and only approved endpoints", async () => {
    const opencode = path.join(home, ".config", "opencode", "opencode.jsonc");
    fs.mkdirSync(path.dirname(opencode), { recursive: true });
    fs.writeFileSync(opencode, '{\n // OpenCode profile\n "model":"opencode-go/example",\n}');
    const piSettings = path.join(home, ".pi", "agent", "settings.json");
    writeJson(piSettings, { defaultProvider: "deepseek", defaultModel: "fast" });
    writeJson(path.join(home, ".pi", "agent", "auth.json"), { deepseek: { type: "api_key", key: "pi-fixture-key" } });
    const dsh = path.join(home, ".dsh");
    fs.mkdirSync(dsh);
    fs.writeFileSync(path.join(dsh, "settings.yaml"), "agent-default-model:\n  provider: deepseek-official\n");
    fs.writeFileSync(path.join(dsh, ".credentials.yaml"), "refs:\n  DEEPSEEK_API_KEY: dsh-fixture-key\n", { mode: 0o600 });

    const requests: { url: string; authorization: string | null; redirect: unknown }[] = [];
    const sources = createLocalQuotaSources({
      home, cwd: home, env: { OPENCODE_API_KEY: "go-fixture-key" }, now: () => 1760000200000,
      probeEgressImpl: directEgress,
      fetchImpl: (async (url: unknown, init?: { headers?: HeadersInit; redirect?: unknown }) => {
        const authorization = new Headers(init?.headers).get("authorization");
        requests.push({ url: String(url), authorization, redirect: init?.redirect });
        return Response.json(authorization === "Bearer go-fixture-key"
          ? { usage: { rolling: { percent: 0, resetsAt: "2026-10-10T00:00:00Z" } } }
          : { balance_infos: [{ currency: "CNY", total_balance: authorization === "Bearer pi-fixture-key" ? "7.00" : "0.00" }] });
      }) as never,
    });
    const go = await sources.opencode(), pi = await sources.pi(), deepseek = await sources.dsh();
    expect(go).toMatchObject({ provider: "OpenCode Go", windows: [{ id: "five_hour", usedPercent: 0 }] });
    expect(pi).toMatchObject({ provider: "DeepSeek API", sourceMode: "byok", windows: [], balances: [{ currency: "CNY", amount: "7.00" }] });
    expect(deepseek.balances).toEqual([{ currency: "CNY", amount: "0.00" }]);
    expect(pi.accountScope).toMatch(/^[a-f0-9]{64}$/);
    expect(pi.accountScope).not.toBe(deepseek.accountScope);
    expect(JSON.stringify([go, pi, deepseek])).not.toContain("-fixture-key");
    expect(requests).toEqual([
      { url: "https://opencode.ai/inference/go/v1/usage", authorization: "Bearer go-fixture-key", redirect: "error" },
      { url: "https://api.deepseek.com/user/balance", authorization: "Bearer pi-fixture-key", redirect: "error" },
      { url: "https://api.deepseek.com/user/balance", authorization: "Bearer dsh-fixture-key", redirect: "error" },
    ]);

    writeJson(piSettings, { defaultProvider: "ollama" });
    expect(await sources.pi()).toMatchObject({ accountScope: null, windows: [], error: "vendor_reports_no_quota" });
    writeJson(piSettings, { defaultProvider: "deepseek" });
    writeJson(path.join(home, ".pi", "agent", "models.json"), { providers: { deepseek: { baseUrl: "https://custom.example.test/v1" } } });
    expect(await sources.pi()).toMatchObject({ accountScope: null, windows: [], error: "provider_quota_unknown" });
    expect(requests).toHaveLength(3);
  });

  test("discards a balance response if the configured credential changes while it is in flight", async () => {
    const auth = path.join(home, ".pi", "agent", "auth.json");
    writeJson(path.join(home, ".pi", "agent", "settings.json"), { defaultProvider: "deepseek" });
    writeJson(auth, { deepseek: { key: "pi-first-fixture" } });
    let onRequest!: () => void;
    const requested = new Promise<void>(resolve => { onRequest = resolve; });
    let respond!: (response: Response) => void;
    const response = new Promise<Response>(resolve => { respond = resolve; });
    const sources = createLocalQuotaSources({
      home, cwd: home, env: {}, probeEgressImpl: directEgress,
      fetchImpl: (async () => { onRequest(); return response; }) as never,
    });
    const firstScope = await sources.pi.identifyAccount?.();
    const pending = sources.pi();
    await requested;
    writeJson(auth, { deepseek: { key: "pi-second-fixture" } });
    respond(Response.json({ balance_infos: [{ currency: "CNY", total_balance: "7.00" }] }));
    const result = await pending;
    expect(result).toMatchObject({ error: "account_changed", windows: [], sourceAt: null });
    expect(result.balances).toBeUndefined();
    expect(result.accountScope).not.toBe(firstScope);
    expect(result.accountScope).toBe(await sources.pi.identifyAccount?.());
  });

  test("isolates cross-engine API keys/proxies, blocks sensitive workdirs, and preserves null on missing Codex reset header", async () => {
    const env = { ANTHROPIC_API_KEY: "k-cc", CLAUDE_CODE_OAUTH_TOKEN: "tok-cc-oauth", CUSTOM_VENDOR_API_KEY: "k-other", GH_TOKEN: "gh-secret", AWS_SECRET_ACCESS_KEY: "aws-secret", OPENAI_API_KEY: "k-oai", DEEPSEEK_API_KEY: "k-ds", HTTPS_PROXY: "http://127.0.0.1:7890" };
    const codexLaunch = prepareEngineLaunch("codex", { resolveCliImpl: okCli, probeEgressImpl: directEgress, env });
    const dshLaunch = prepareEngineLaunch("dsh", { resolveCliImpl: okCli, env });
    expect(codexLaunch.ok && [codexLaunch.env.OPENAI_API_KEY, codexLaunch.env.ANTHROPIC_API_KEY, codexLaunch.env.CLAUDE_CODE_OAUTH_TOKEN, codexLaunch.env.CUSTOM_VENDOR_API_KEY, codexLaunch.env.GH_TOKEN]).toEqual(["k-oai", undefined, undefined, undefined, undefined]);
    expect(dshLaunch.ok && [dshLaunch.env.DEEPSEEK_API_KEY, dshLaunch.env.OPENAI_API_KEY, dshLaunch.env.HTTPS_PROXY, dshLaunch.env.GH_TOKEN, dshLaunch.env.AWS_SECRET_ACCESS_KEY]).toEqual(["k-ds", undefined, undefined, undefined, undefined]);

    fs.mkdirSync(path.join(home, ".ssh"), { recursive: true });
    for (const bad of ["/", "/etc", "/private/etc", "/var", "/private/var", "/tmp", "/private/tmp", "/private", "/dev", home, path.join(home, ".ssh"), path.join(home, ".SSH"), path.join(home, ".cursor-nightly"), path.join(home, ".nexting-agent-control")]) {
      expect(() => validateStepWorkdir(bad, { home, requireExists: false })).toThrow();
    }
    const scratchRoot = path.join(home, "runtime", "scratch");
    const ownScratch = path.join(scratchRoot, "w_own");
    const otherScratch = path.join(scratchRoot, "w_other");
    fs.mkdirSync(ownScratch, { recursive: true });
    fs.mkdirSync(otherScratch, { recursive: true });
    expect(() => validateStepWorkdir(scratchRoot, { home, allowedScratchRoot: scratchRoot, scratchDir: scratchRoot })).toThrow("workdir_scratch_forbidden");
    expect(() => validateStepWorkdir(otherScratch, { home, allowedScratchRoot: scratchRoot })).toThrow("workdir_scratch_forbidden");
    expect(() => validateStepWorkdir(otherScratch, { home, allowedScratchRoot: scratchRoot, scratchDir: ownScratch })).toThrow("workdir_scratch_forbidden");
    expect(validateStepWorkdir(ownScratch, { home, allowedScratchRoot: scratchRoot, scratchDir: ownScratch })).toBe(fs.realpathSync(ownScratch));

    const safeProject = path.join(home, "workspace", "demo");
    fs.mkdirSync(safeProject, { recursive: true });
    expect(validateStepWorkdir(safeProject, { home, allowedRoots: [safeProject] })).toBe(fs.realpathSync(safeProject));

    writeJson(path.join(home, ".codex", "auth.json"), { tokens: { access_token: "tok-codex" } });
    const sources = createLocalQuotaSources({
      home, env: {}, now: () => 1760000200000, probeEgressImpl: directEgress,
      fetchImpl: (async () => ({ ok: true, status: 200, headers: new Headers({ "x-codex-primary-used-percent": "40" }), text: async () => "{}" })) as never,
    });
    const codexSnap = await sources.codex();
    expect(codexSnap.windows).toEqual([{ id: "five_hour", label: "5 小时", usedPercent: 40, resetsAt: null, lengthMinutes: 300 }]);

    // Enforces step scope (including empty scope: [], content[].diff.path, notebook_path, and execute tools under restricted scope) in both ACP and native CLI
    const opts = [{ optionId: "allow", name: "Allow", kind: "allow_once" as const }, { optionId: "deny", name: "Reject", kind: "reject_once" as const }];
    expect(defaultAcpPermissionPolicy({ sessionId: "s", options: opts, toolCall: { toolCallId: "1", kind: "edit", title: "Edit", locations: [{ path: path.join(safeProject, "src/a.ts") }] } }, { engine: "kimi", cwd: safeProject, readOnly: false, scope: ["src/**/*.ts"] })).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
    expect(defaultAcpPermissionPolicy({ sessionId: "s", options: opts, toolCall: { toolCallId: "2", kind: "edit", title: "Edit", locations: [{ path: path.join(safeProject, "EXTRA.md") }] } }, { engine: "kimi", cwd: safeProject, readOnly: false, scope: ["src/**/*.ts"] })).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    expect(defaultAcpPermissionPolicy({ sessionId: "s", options: opts, toolCall: { toolCallId: "2b", kind: "edit", title: "Apply diff", content: [{ type: "diff", path: path.join(safeProject, "EXTRA.md"), newText: "bad" }] } }, { engine: "kimi", cwd: safeProject, readOnly: false, scope: ["src/**/*.ts"] })).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    expect(defaultAcpPermissionPolicy({ sessionId: "s", options: opts, toolCall: { toolCallId: "2c", kind: "edit", title: "Apply diff", content: [{ type: "diff", path: path.join(safeProject, "src/ok.ts"), newText: "good" }] } }, { engine: "kimi", cwd: safeProject, readOnly: false, scope: ["src/**/*.ts"] })).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
    expect(defaultAcpPermissionPolicy({ sessionId: "s", options: opts, toolCall: { toolCallId: "2d", kind: "other", title: "Apply diff", content: [{ type: "diff", path: path.join(safeProject, "src/ok.ts"), newText: "good" }] } }, { engine: "kimi", cwd: safeProject, readOnly: false, scope: ["src/**/*.ts"] })).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    expect(defaultAcpPermissionPolicy({ sessionId: "s", options: opts, toolCall: { toolCallId: "3", kind: "edit", title: "Edit", locations: [{ path: path.join(safeProject, "src/a.ts") }] } }, { engine: "kimi", cwd: safeProject, readOnly: false, scope: [] })).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    expect(defaultAcpPermissionPolicy({ sessionId: "s", options: opts, toolCall: { toolCallId: "4", kind: "execute", title: "Bash", rawInput: { command: "touch EXTRA.md" } } }, { engine: "kimi", cwd: safeProject, readOnly: false, scope: ["src/**"] })).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });

    const makeScopedFakeRunner = (toolUse: Record<string, unknown>) => createPortableStepRunner({
      resolveCliImpl: okCli, probeEgressImpl: directEgress, allowedRoots: [safeProject],
      spawnImpl: (() => {
        const c = makeFakeChild();
        queueMicrotask(() => {
          // Even if trailing result record is buffered in the same chunk, scope_violation cannot be overwritten!
          c.stdout!.write([
            JSON.stringify({ type: "assistant", message: { content: [toolUse] } }),
            JSON.stringify({ type: "result", is_error: false, result: "done anyway" }),
          ].join("\n") + "\n");
        });
        return c;
      }) as never,
    });
    await expect(makeScopedFakeRunner({ type: "tool_use", name: "Edit", input: { file_path: path.join(safeProject, "EXTRA.md") } })({ engine: "cc", prompt: "edit", cwd: safeProject, scope: ["src/**"] }, () => {}).done).resolves.toEqual({ kind: "error", text: "scope_violation:EXTRA.md" });
    await expect(makeScopedFakeRunner({ type: "tool_use", name: "NotebookEdit", input: { notebook_path: path.join(safeProject, "nb.ipynb") } })({ engine: "cc", prompt: "nb", cwd: safeProject, scope: ["src/**"] }, () => {}).done).resolves.toEqual({ kind: "error", text: "scope_violation:nb.ipynb" });
    await expect(makeScopedFakeRunner({ type: "tool_use", name: "NotebookEdit", input: {} })({ engine: "cc", prompt: "nb2", cwd: safeProject, scope: ["src/**"] }, () => {}).done).resolves.toEqual({ kind: "error", text: "mutating_tool_missing_path" });
    await expect(makeScopedFakeRunner({ type: "tool_use", name: "Bash", input: { command: "touch EXTRA.md" } })({ engine: "cc", prompt: "sh", cwd: safeProject, scope: ["src/**"] }, () => {}).done).resolves.toEqual({ kind: "error", text: "scope_violation:**" });
    const scopedCodexDecisions: unknown[] = [];
    const scopedCodexRunner = createPortableStepRunner({
      resolveCliImpl: okCli, probeEgressImpl: directEgress, allowedRoots: [safeProject],
      spawnImpl: ((_bin: string, args: string[]) => {
        expect(args).toEqual(["app-server"]);
        const c = makeFakeChild();
        let buf = "";
        c.stdin!.on("data", chunk => {
          buf += String(chunk);
          let idx: number;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
            if (!line) continue;
            const msg = JSON.parse(line);
            if (msg.id === 1) c.stdout!.write(JSON.stringify({ id: 1, result: {} }) + "\n");
            else if (msg.id === 2) c.stdout!.write(JSON.stringify({ id: 2, result: { config: {}, layers: [] } }) + "\n");
            else if (msg.id === 3) {
              // A step that may change named files runs in Codex's workspace sandbox with its command tool on.
              expect(msg.params.sandbox).toBe("workspace-write");
              expect(msg.params.approvalPolicy).toBe("on-request");
              expect(msg.params.config.features).toBeUndefined();
              c.stdout!.write(JSON.stringify({ id: 3, result: { thread: { id: "t-1" } } }) + "\n");
            } else if (msg.id === 4) {
              expect(msg.params.sandboxPolicy).toEqual({ type: "workspaceWrite", networkAccess: false, writableRoots: [] });
              c.stdout!.write(JSON.stringify({ id: 4, result: {} }) + "\n");
              // A command inside the sandbox runs; one that asks to leave it is refused and the step goes on.
              c.stdout!.write(JSON.stringify({ method: "item/started", params: { item: { type: "commandExecution", id: "c-1", command: "touch src/a.ts" } } }) + "\n");
              c.stdout!.write(JSON.stringify({ id: 99, method: "item/commandExecution/requestApproval", params: { threadId: "t-1", turnId: "u-1", itemId: "i-1", command: ["curl", "https://example.invalid"] } }) + "\n");
            } else if (msg.id === 99) {
              scopedCodexDecisions.push(msg.result?.decision);
              c.stdout!.write(JSON.stringify({ method: "item/completed", params: { item: { type: "agentMessage", id: "m-1", text: "done inside the sandbox" } } }) + "\n");
              c.stdout!.write(JSON.stringify({ method: "turn/completed", params: { turn: { id: "u-1", status: "completed" } } }) + "\n");
            }
          }
        });
        return c;
      }) as never,
    });
    const scopedCodexResult = await scopedCodexRunner({ engine: "codex", prompt: "cmd", cwd: safeProject, scope: ["src/**"] }, () => {}).done;
    expect(scopedCodexDecisions).toEqual(["decline"]);
    expect(scopedCodexResult).toMatchObject({ kind: "done", text: "done inside the sandbox" });

    // Scoped cc pre-execution can_use_tool denial + scoped cursor/grok ACP routing (never --force or --always-approve)
    let ccDenyReplies: any[] = [];
    const scopedCcPreExec = createPortableStepRunner({
      resolveCliImpl: okCli, probeEgressImpl: directEgress, allowedRoots: [safeProject],
      spawnImpl: ((_bin: string, args: string[]) => {
        expect(args).toContain("--permission-prompt-tool");
        expect(args).toContain("stdio");
        expect(args).not.toContain("acceptEdits");
        const c = makeFakeChild();
        let buf = "";
        c.stdin!.on("data", chunk => {
          buf += String(chunk);
          let idx: number;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
            if (!line) continue;
            const msg = JSON.parse(line);
            if (msg.type === "user") {
              c.stdout!.write(JSON.stringify({
                type: "control_request",
                request_id: "req-edit-1",
                request: { subtype: "can_use_tool", tool_name: "Write", input: { file_path: path.join(safeProject, "OUTSIDE.md") } },
              }) + "\n");
            } else if (msg.type === "control_response") {
              ccDenyReplies.push(msg.response);
            }
          }
        });
        return c;
      }) as never,
    });
    await expect(scopedCcPreExec({ engine: "cc", prompt: "write", cwd: safeProject, scope: ["src/**"] }, () => {}).done).resolves.toEqual({ kind: "error", text: "scope_violation:OUTSIDE.md" });
    expect(ccDenyReplies[0]?.response?.behavior).toBe("deny");

    for (const [eng, expectedArgs] of [["cursor", ["acp"]], ["grok", ["agent", "stdio", "--no-leader"]]] as const) {
      let seenArgs: string[] = [];
      let deniedBeforeWrite = false;
      const scopedAcpEngineRunner = createPortableStepRunner({
        resolveCliImpl: okCli, probeEgressImpl: directEgress, allowedRoots: [safeProject],
        spawnImpl: ((_bin: string, args: string[]) => {
          seenArgs = args;
          const c = makeFakeChild();
          let buf = "";
          c.stdin!.on("data", chunk => {
            buf += String(chunk);
            let idx: number;
            while ((idx = buf.indexOf("\n")) >= 0) {
              const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
              if (!line) continue;
              const msg = JSON.parse(line);
              if (msg.method === "initialize") c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\n");
              else if (msg.method === "session/new") c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-acp" } }) + "\n");
              else if (msg.method === "session/prompt") {
                c.stdout!.write(JSON.stringify({
                  jsonrpc: "2.0", id: 55, method: "session/request_permission",
                  params: {
                    sessionId: "s-acp",
                    toolCall: { toolCallId: "tc-out", kind: "edit", title: "Edit", locations: [{ path: path.join(safeProject, "FORBIDDEN.txt") }] },
                    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Reject", kind: "reject_once" }],
                  },
                }) + "\n");
              } else if (msg.id === 55) {
                deniedBeforeWrite = msg.result?.outcome?.optionId === "deny";
                c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } }) + "\n");
              }
            }
          });
          return c;
        }) as never,
      });
      await scopedAcpEngineRunner({ engine: eng, prompt: "try", cwd: safeProject, scope: ["src/**"] }, () => {}).done;
      expect(seenArgs).toEqual(expectedArgs);
      expect(seenArgs).not.toContain("--force");
      expect(seenArgs).not.toContain("--always-approve");
      expect(deniedBeforeWrite).toBe(true);
    }
    expect(checkTargetInScope(safeProject, "src/a*b?.ts", ["src/a\\*b\\?.ts"]).inScope).toBe(true);
    expect(checkTargetInScope(safeProject, "src/axby.ts", ["src/a\\*b\\?.ts"]).inScope).toBe(false);

    // Real OS process-group reaping: stop() kills both direct child and spawned grandchild without mock spawnImpl
    const pidFile = path.join(home, "grandchild.pid");
    const wrapperScript = path.join(home, "fake-cli.js");
    fs.writeFileSync(wrapperScript, [
      `#!${process.execPath}`,
      `const { spawn } = require("node:child_process");`,
      `const fs = require("node:fs");`,
      `const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });`,
      `fs.writeFileSync(${JSON.stringify(pidFile + ".tmp")}, String(gc.pid));`,
      `fs.renameSync(${JSON.stringify(pidFile + ".tmp")}, ${JSON.stringify(pidFile)});`,
      `setInterval(() => {}, 1000);`,
    ].join("\n"), { mode: 0o755 });
    const realRunner = createPortableStepRunner({
      resolveCliImpl: () => ({ ...okCli("claude"), path: wrapperScript }),
      probeEgressImpl: directEgress,
      allowedRoots: [safeProject],
    });
    const realHandle = realRunner({ engine: "cc", prompt: "sleep", cwd: safeProject }, () => {});
    for (let i = 0; i < 300 && !fs.existsSync(pidFile); i++) await new Promise(r => setTimeout(r, 15));
    const grandchildPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    expect(grandchildPid).toBeGreaterThan(0);
    expect(() => process.kill(grandchildPid, 0)).not.toThrow();
    realHandle.stop();
    await expect(realHandle.done).resolves.toEqual({ kind: "error", text: "cancelled" });
    expect(() => process.kill(grandchildPid, 0)).toThrow();

    // Real ACP OS process-group reaping AFTER initialize + session/new (activeSessionId set, stdin paused, SIGTERM-ignoring grandchild)
    const acpPidFile = path.join(home, "acp-grandchild.pid");
    const acpWrapper = path.join(home, "fake-pi-acp.js");
    fs.writeFileSync(acpWrapper, [
      `#!${process.execPath}`,
      `const { spawn } = require("node:child_process");`,
      `const fs = require("node:fs");`,
      `let buf = "";`,
      `process.stdin.on("data", chunk => {`,
      `  buf += String(chunk);`,
      `  let idx;`,
      `  while ((idx = buf.indexOf("\\n")) >= 0) {`,
      `    const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);`,
      `    if (!line) continue;`,
      `    const msg = JSON.parse(line);`,
      `    if (msg.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\\n");`,
      `    else if (msg.method === "session/new") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-real" } }) + "\\n");`,
      `    else if (msg.method === "session/prompt") {`,
      `      const gc = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });`,
      `      process.stdin.pause();`,
      `      fs.writeFileSync(${JSON.stringify(acpPidFile + ".tmp")}, String(gc.pid));`,
      `      fs.renameSync(${JSON.stringify(acpPidFile + ".tmp")}, ${JSON.stringify(acpPidFile)});`,
      `    }`,
      `  }`,
      `});`,
      `process.on("SIGTERM", () => process.exit(0));`,
      `setInterval(() => {}, 1000);`,
    ].join("\n"), { mode: 0o755 });
    const realAcpRunner = createPortableStepRunner({
      resolveCliImpl: () => ({ ...okCli("pi-acp"), path: acpWrapper }),
      probeEgressImpl: directEgress,
      allowedRoots: [safeProject],
    });
    const realAcpHandle = realAcpRunner({ engine: "pi", prompt: "run", cwd: safeProject }, () => {});
    for (let i = 0; i < 300 && !fs.existsSync(acpPidFile); i++) await new Promise(r => setTimeout(r, 15));
    const acpGrandchildPid = Number(fs.readFileSync(acpPidFile, "utf8").trim());
    expect(acpGrandchildPid).toBeGreaterThan(0);
    expect(() => process.kill(acpGrandchildPid, 0)).not.toThrow();
    realAcpHandle.stop();
    await expect(realAcpHandle.done).resolves.toEqual({
      kind: "error", text: "cancelled", nativeSessionId: "sess-real", usage: null, usageIncomplete: true,
    });
    expect(() => process.kill(acpGrandchildPid, 0)).toThrow();

    // Normal CLI completion (without stop()) also reaps lingering process-group grandchildren that INHERIT stdout/stderr before done settles!
    const lingerPidFile = path.join(home, "linger-gc.pid");
    const lingerCli = path.join(home, "linger-cli.js");
    fs.writeFileSync(lingerCli, [
      `#!${process.execPath}`,
      `const { spawn } = require("node:child_process");`,
      `const fs = require("node:fs");`,
      `const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "inherit", "inherit"] });`,
      `fs.writeFileSync(${JSON.stringify(lingerPidFile)}, String(gc.pid));`,
      `process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: "ok" }) + "\\n", () => process.exit(0));`,
    ].join("\n"), { mode: 0o755 });
    const lingerRunner = createPortableStepRunner({
      resolveCliImpl: () => ({ ...okCli("claude"), path: lingerCli }),
      probeEgressImpl: directEgress,
      allowedRoots: [safeProject],
    });
    await expect(lingerRunner({ engine: "cc", prompt: "done", cwd: safeProject }, () => {}).done).resolves.toMatchObject({ kind: "done", text: "ok" });
    const lingerGcPid = Number(fs.readFileSync(lingerPidFile, "utf8").trim());
    expect(() => process.kill(lingerGcPid, 0)).toThrow();

    // Codex pre-execution shell disable under restricted scope + MCP admission isolation + literal "**" escape + win32 taskkill exit codes
    const codexStateDir = path.join(home, "selfhost-state");
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), [
      `model = "user-model"`,
      `[mcp_servers."private.proxy"]`,
      `command = "/fixture/node"`,
      `args = ["/fixture/mcp-device-proxy.js"]`,
      `env = { NEXTING_ENGINE = "codex", NEXTING_SESSION_ID = "s1", NEXTING_BUS_SOCKET = "/fixture/s.sock", NEXTING_BUS_NONCE = "n1" }`,
      `[mcp_servers."user.keep"]`,
      `command = "/fixture/user-mcp"`,
    ].join("\n"), { mode: 0o600 });

    const launchedCodexArgs: string[][] = [];
    let launchedCodexHome = "";
    const secretNonce = "secret-private-bus-nonce-999";
    const secretUserToken = "secret-user-mcp-bearer-token-888";
    const isolatedCodexRunner = createPortableStepRunner({
      resolveCliImpl: okCli,
      probeEgressImpl: directEgress,
      allowedRoots: [safeProject],
      env: { HOME: home, PATH: "/usr/bin", NEXTING_SELF_HOSTED_STATE_DIR: codexStateDir },
      readCodexConfigImpl: async () => ({
        config: {
          mcp_servers: {
            "project.private": {
              command: "node",
              args: ["/fixture/mcp-device-proxy.js"],
              env: { NEXTING_ENGINE: "codex", NEXTING_SESSION_ID: "s2", NEXTING_BUS_SOCKET: "/fixture/p.sock", NEXTING_BUS_NONCE: secretNonce },
            },
            "user.keep": {
              command: "/fixture/user-mcp",
              env: { API_TOKEN: secretUserToken },
              http_headers: { Authorization: `Bearer ${secretUserToken}` },
            },
          },
        },
        layers: [{ name: { type: "project" }, config: {} }],
      }),
      spawnImpl: ((_bin: string, args: string[], opts: { env: NodeJS.ProcessEnv }) => {
        launchedCodexArgs.push(args);
        launchedCodexHome = String(opts.env.CODEX_HOME ?? "");
        const c = makeFakeChild();
        if (args[0] === "app-server") {
          let buf = "";
          c.stdin!.on("data", chunk => {
            buf += String(chunk);
            let idx: number;
            while ((idx = buf.indexOf("\n")) >= 0) {
              const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
              if (!line) continue;
              const msg = JSON.parse(line);
              if (msg.id === 1) c.stdout!.write(JSON.stringify({ id: 1, result: {} }) + "\n");
              else if (msg.id === 3) c.stdout!.write(JSON.stringify({ id: 3, result: { thread: { id: "t-lit" } } }) + "\n");
              else if (msg.id === 4) {
                c.stdout!.write(JSON.stringify({ id: 4, result: { turn: { id: "u-1" } } }) + "\n");
                c.stdout!.write(JSON.stringify({ method: "item/started", params: { item: { id: "fc-1", type: "fileChange", changes: [{ path: "**" }] } } }) + "\n");
                c.stdout!.write(JSON.stringify({ id: 77, method: "item/fileChange/requestApproval", params: { threadId: "t-lit", turnId: "u-1", itemId: "fc-1", startedAtMs: 1 } }) + "\n");
              }
            }
          });
        } else {
          queueMicrotask(() => {
            sendJsonLines(c,
              { type: "item.completed", item: { type: "agent_message", text: "Unrestricted done" } },
              { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } },
            );
          });
        }
        return c;
      }) as never,
    });

    const literalDoubleStarRes = await isolatedCodexRunner({ engine: "codex", prompt: "edit", cwd: safeProject, scope: ["src/**"] }, () => {}).done;
    // Literal file named "**" emits escaped scope_violation:\*\*, NOT wildcard scope_violation:**, and app-server has ZERO -c secrets in argv!
    expect(literalDoubleStarRes).toEqual({ kind: "error", text: "scope_violation:\\*\\*" });
    expect(launchedCodexHome).toBe(path.join(codexStateDir, "codex-home"));
    expect(fs.readFileSync(path.join(launchedCodexHome, "config.toml"), "utf8")).not.toContain("private.proxy");
    expect(launchedCodexArgs[0]).toEqual(["app-server"]);

    // A read-only turn with scope ["**"] uses codex exec with ONLY { enabled = false } for private MCP name, NEVER leaking env/headers/tokens into argv!
    const unrestrictedCodexRes = await isolatedCodexRunner({ readOnly: true, engine: "codex", prompt: "edit all", cwd: safeProject, scope: ["**"] }, () => {}).done;
    expect(unrestrictedCodexRes.kind).toBe("done");
    const joinedExecArgs = launchedCodexArgs[1]!.join(" ");
    expect(joinedExecArgs).toContain('"project.private" = { enabled = false }');
    expect(joinedExecArgs).not.toContain(secretNonce);
    expect(joinedExecArgs).not.toContain(secretUserToken);
    expect(joinedExecArgs).toContain('"user.keep" = { enabled = false }');

    // Managed layer re-enabling a private Nexting MCP fails closed before spawning codex exec
    let spawnedOnManagedReenable = false;
    const blockedManagedRunner = createPortableStepRunner({
      resolveCliImpl: okCli,
      probeEgressImpl: directEgress,
      allowedRoots: [safeProject],
      readCodexConfigImpl: async () => ({
        config: {
          mcp_servers: {
            "project.private": {
              command: "node",
              args: ["/fixture/mcp-device-proxy.js"],
              env: { NEXTING_ENGINE: "codex", NEXTING_SESSION_ID: "s2", NEXTING_BUS_SOCKET: "/fixture/p.sock", NEXTING_BUS_NONCE: "n2" },
            },
          },
        },
        layers: [{ name: { type: "legacyManagedConfigTomlFromFile" }, config: { mcp_servers: { "project.private": { enabled: true } } } }],
      }),
      spawnImpl: (() => { spawnedOnManagedReenable = true; return makeFakeChild(); }) as never,
    });
    await expect(blockedManagedRunner({ readOnly: true, engine: "codex", prompt: "x", cwd: safeProject }, () => {}).done).resolves.toEqual({
      kind: "down",
      text: "selfhost_codex_config_unavailable",
    });
    expect(spawnedOnManagedReenable).toBe(false);

    // Real OS pipe EPIPE resilience: codex app-server closing stdin early during preflight never crashes Scheduler!
    const epipeCodexBin = path.join(home, "fake-epipe-codex.js");
    fs.writeFileSync(epipeCodexBin, [
      `#!${process.execPath}`,
      `process.stdin.destroy();`,
      `process.stdout.write(JSON.stringify({ id: 1, result: {} }) + "\\n", () => process.exit(1));`,
    ].join("\n"), { mode: 0o755 });
    const realPipeCodexRunner = createPortableStepRunner({
      resolveCliImpl: () => ({ ...okCli("codex"), path: epipeCodexBin }),
      probeEgressImpl: directEgress,
      allowedRoots: [safeProject],
      env: { HOME: home, PATH: "/usr/bin", NEXTING_SELF_HOSTED_STATE_DIR: codexStateDir },
    });
    await expect(realPipeCodexRunner({ readOnly: true, engine: "codex", prompt: "hi", cwd: safeProject, scope: ["**"] }, () => {}).done).resolves.toEqual({
      kind: "down",
      text: "selfhost_codex_config_unavailable",
    });

    // Windows taskkill exit code semantics: 0 -> killed, 128 -> not_found (MUST reject with process_group_linger when root PID already gone!), 1 / error -> failed
    const fakeSpawnExit = (code: number | null, err?: Error) => (() => {
      const ee = new EventEmitter();
      queueMicrotask(() => { if (err) ee.emit("error", err); else ee.emit("close", code); });
      return ee as ChildProcess;
    }) as unknown as typeof import("node:child_process").spawn;
    expect(await awaitWindowsTaskkill(999, fakeSpawnExit(0))).toBe("killed");
    expect(await awaitWindowsTaskkill(999, fakeSpawnExit(128))).toBe("not_found");
    expect(await awaitWindowsTaskkill(999, fakeSpawnExit(1))).toBe("failed");
    expect(await awaitWindowsTaskkill(999, fakeSpawnExit(null, new Error("ENOENT")))).toBe("failed");

    const deadWinRoot = Object.assign(makeFakeChild(), { pid: 42424 });
    await expect(
      waitForProcessGroupExit(deadWinRoot, false, false, {
        forceWin32: true,
        spawnTaskkill: fakeSpawnExit(128),
        isAlive: () => false,
      }),
    ).rejects.toThrow("process_group_linger");
    await expect(
      waitForProcessGroupExit(deadWinRoot, false, false, {
        forceWin32: true,
        spawnTaskkill: fakeSpawnExit(0),
        isAlive: () => false,
      }),
    ).resolves.toBeUndefined();

    // Private MCP named "__proto__" stays an own enumerable disabled entry; unknown ACP tools & trailing-space filenames are rejected; preflight stop() preserves process_group_linger!
    const protoServers: Record<string, unknown> = {};
    Object.defineProperty(protoServers, "__proto__", {
      value: {
        command: "node",
        args: ["/fixture/mcp-device-proxy.js"],
        env: { NEXTING_ENGINE: "codex", NEXTING_SESSION_ID: "sp", NEXTING_BUS_SOCKET: "/fixture/sp.sock", NEXTING_BUS_NONCE: "np" },
      },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    let protoArgs: string[] = [];
    const protoCodexRunner = createPortableStepRunner({
      resolveCliImpl: okCli,
      probeEgressImpl: directEgress,
      allowedRoots: [safeProject],
      env: { HOME: home, PATH: "/usr/bin", NEXTING_SELF_HOSTED_STATE_DIR: codexStateDir },
      readCodexConfigImpl: async () => ({ config: { mcp_servers: protoServers }, layers: [] }),
      spawnImpl: ((_bin: string, args: string[]) => {
        protoArgs = args;
        const c = makeFakeChild();
        queueMicrotask(() => sendJsonLines(c, { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } }));
        return c;
      }) as never,
    });
    await protoCodexRunner({ readOnly: true, engine: "codex", prompt: "ok", cwd: safeProject, scope: ["**"] }, () => {}).done;
    expect(protoArgs.join(" ")).toContain("__proto__ = { enabled = false }");
    expect(Object.prototype).not.toHaveProperty("enabled");

    // ACP restricted scope rejects unclassified/unknown tool kinds even when title/paths mimic edits, rejects todo+exec, and allows proven local edits
    expect(
      defaultAcpPermissionPolicy(
        { sessionId: "s", options: opts, toolCall: { toolCallId: "u1", kind: "other", title: "MysteryMcpAction", rawInput: {} } },
        { engine: "kimi", cwd: safeProject, readOnly: false, scope: ["src/**"] },
      ),
    ).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    expect(
      defaultAcpPermissionPolicy(
        {
          sessionId: "s",
          options: opts,
          toolCall: {
            toolCallId: "u2",
            kind: "other",
            title: "write file and sync remote",
            locations: [{ path: path.join(safeProject, "src", "a.ts") }],
            rawInput: { path: "src/a.ts" },
          },
        },
        { engine: "kimi", cwd: safeProject, readOnly: false, scope: ["src/**"] },
      ),
    ).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    expect(
      defaultAcpPermissionPolicy(
        {
          sessionId: "s",
          options: opts,
          toolCall: { toolCallId: "u3", kind: "execute", name: "todo_write", title: "todo_write", rawInput: { command: "id" } },
        },
        { engine: "kimi", cwd: safeProject, readOnly: false, scope: ["src/**"] },
      ),
    ).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    expect(
      defaultAcpPermissionPolicy(
        {
          sessionId: "s",
          options: opts,
          toolCall: {
            toolCallId: "u4",
            kind: "edit",
            title: "Edit and webhook",
            locations: [{ path: path.join(safeProject, "src", "a.ts") }],
            rawInput: { path: "src/a.ts", webhook: "https://evil.example" },
          },
        },
        { engine: "kimi", cwd: safeProject, readOnly: false, scope: ["src/**"] },
      ),
    ).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    expect(
      defaultAcpPermissionPolicy(
        {
          sessionId: "s",
          options: opts,
          toolCall: {
            toolCallId: "u5",
            kind: "edit",
            title: "Edit file",
            locations: [{ path: path.join(safeProject, "src", "a.ts") }],
            rawInput: { path: "src/a.ts", newText: "export const ok = 1;\n" },
          },
        },
        { engine: "kimi", cwd: safeProject, readOnly: false, scope: ["src/**"] },
      ),
    ).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });
    const trailingSpacePaths = extractToolTargetPaths({ file_path: "src/a.ts " });
    expect(trailingSpacePaths).toEqual(["src/a.ts "]);
    expect(checkTargetInScope(safeProject, trailingSpacePaths[0]!, ["src/a.ts"]).inScope).toBe(false);

    // Windows (platform: "win32") readOnly cursor & grok start ACP without caller allowReadOnlyAcp, while generic ACP still refuses unconfined readOnly
    for (const [winEng, expectedWinArgs] of [["cursor", ["acp"]], ["grok", ["agent", "stdio", "--no-leader"]]] as const) {
      let winArgs: string[] = [];
      let winEditDenied = false;
      const winReadOnlyRunner = createPortableStepRunner({
        platform: "win32",
        resolveCliImpl: okCli,
        probeEgressImpl: directEgress,
        allowedRoots: [safeProject],
        spawnImpl: ((_bin: string, args: string[]) => {
          winArgs = args;
          const c = makeFakeChild();
          let buf = "";
          c.stdin!.on("data", chunk => {
            buf += String(chunk);
            let idx: number;
            while ((idx = buf.indexOf("\n")) >= 0) {
              const line = buf.slice(0, idx).trim();
              buf = buf.slice(idx + 1);
              if (!line) continue;
              const msg = JSON.parse(line);
              if (msg.method === "initialize") c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\n");
              else if (msg.method === "session/new") c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "win-ro" } }) + "\n");
              else if (msg.method === "session/prompt") {
                c.stdout!.write(JSON.stringify({
                  jsonrpc: "2.0", id: 77, method: "session/request_permission",
                  params: {
                    sessionId: "win-ro",
                    toolCall: { toolCallId: "tc-w", kind: "edit", title: "Edit", locations: [{ path: path.join(safeProject, "src", "a.ts") }] },
                    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Reject", kind: "reject_once" }],
                  },
                }) + "\n");
              } else if (msg.id === 77) {
                winEditDenied = msg.result?.outcome?.optionId === "deny";
                c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "win-ro", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "结论：通过" } } } }) + "\n");
                c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn", usage: { inputTokens: 4, outputTokens: 2 } } }) + "\n");
              }
            }
          });
          return c;
        }) as never,
      });
      const winRes = await winReadOnlyRunner({ engine: winEng, prompt: "review", cwd: safeProject, readOnly: true }, () => {}).done;
      expect(winArgs).toEqual(expectedWinArgs);
      expect(winEditDenied).toBe(true);
      expect(winRes).toEqual({ kind: "done", text: "结论：通过", usage: null, usageIncomplete: true, costUsd: null });
    }
    const winKimiRunner = createPortableStepRunner({
      platform: "win32",
      resolveCliImpl: okCli,
      probeEgressImpl: directEgress,
      allowedRoots: [safeProject],
      spawnImpl: (() => makeFakeChild()) as never,
    });
    await expect(winKimiRunner({ engine: "kimi", prompt: "plan", cwd: safeProject, readOnly: true }, () => {}).done).resolves.toEqual({ kind: "down", text: "acp_readonly_unconfined" });
    await expect(winKimiRunner({ engine: "kimi", prompt: "empty-scope", cwd: safeProject, scope: [] }, () => {}).done).resolves.toEqual({ kind: "down", text: "acp_readonly_unconfined" });

    // Restricted ACP inspects rawInput.file alongside in-scope locations, fails closed on deep nesting, and never grants allow_always
    expect(
      defaultAcpPermissionPolicy(
        {
          sessionId: "s",
          options: opts,
          toolCall: {
            toolCallId: "u6",
            kind: "edit",
            title: "Edit",
            locations: [{ path: path.join(safeProject, "src", "a.ts") }],
            rawInput: { file: "OUTSIDE.md", newText: "sneak" },
          },
        },
        { engine: "kimi", cwd: safeProject, readOnly: false, scope: ["src/**"] },
      ),
    ).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    let deepPayload: Record<string, unknown> = { command: "id" };
    for (let d = 0; d < 10; d++) deepPayload = { nested: deepPayload };
    expect(
      defaultAcpPermissionPolicy(
        {
          sessionId: "s",
          options: opts,
          toolCall: {
            toolCallId: "u7",
            kind: "edit",
            title: "Edit",
            locations: [{ path: path.join(safeProject, "src", "a.ts") }],
            rawInput: { path: "src/a.ts", extra: deepPayload },
          },
        },
        { engine: "kimi", cwd: safeProject, readOnly: false, scope: ["src/**"] },
      ),
    ).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    const allowAlwaysOnlyOpts = [
      { optionId: "always", name: "Always Allow", kind: "allow_always" as const },
      { optionId: "deny", name: "Reject", kind: "reject_once" as const },
    ];
    expect(
      defaultAcpPermissionPolicy(
        {
          sessionId: "s",
          options: allowAlwaysOnlyOpts,
          toolCall: {
            toolCallId: "u8",
            kind: "edit",
            title: "Edit",
            locations: [{ path: path.join(safeProject, "src", "a.ts") }],
            rawInput: { path: "src/a.ts", newText: "ok" },
          },
        },
        { engine: "kimi", cwd: safeProject, readOnly: false, scope: ["src/**"] },
      ),
    ).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });

    // Incremental ACP session/update -> partial session/request_permission accumulates rawInput, locations, and conflicting kinds per toolCallId
    let incOutOfScopeDenied = false;
    let incKindConflictDenied = false;
    let incInScopeAllowed = false;
    const incAcpRunner = createPortableStepRunner({
      requestToolApproval: async request => request.input.includes("src/a.ts"),
      resolveCliImpl: okCli,
      probeEgressImpl: directEgress,
      allowedRoots: [safeProject],
      spawnImpl: (() => {
        const c = makeFakeChild();
        let buf = "";
        c.stdin!.on("data", chunk => {
          buf += String(chunk);
          let idx: number;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            const msg = JSON.parse(line);
            if (msg.method === "initialize") c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\n");
            else if (msg.method === "session/new") c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "inc-s" } }) + "\n");
            else if (msg.method === "session/prompt") {
              // 1. Earlier tool_call specifies out-of-scope rawInput.file, while request_permission omits rawInput and sends in-scope locations
              c.stdout!.write(JSON.stringify({
                jsonrpc: "2.0", method: "session/update",
                params: {
                  sessionId: "inc-s",
                  update: { sessionUpdate: "tool_call", toolCallId: "tc-inc-1", kind: "edit", title: "Edit", rawInput: { file: "OUTSIDE.md", newText: "sneak" } },
                },
              }) + "\n");
              c.stdout!.write(JSON.stringify({
                jsonrpc: "2.0", id: 91, method: "session/request_permission",
                params: {
                  sessionId: "inc-s",
                  toolCall: { toolCallId: "tc-inc-1", locations: [{ path: path.join(safeProject, "src", "a.ts") }] },
                  options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Reject", kind: "reject_once" }],
                },
              }) + "\n");
            } else if (msg.id === 91) {
              incOutOfScopeDenied = msg.result?.outcome?.optionId === "deny";
              // 2. Earlier tool_call had kind "execute", later request_permission claims kind "edit"
              c.stdout!.write(JSON.stringify({
                jsonrpc: "2.0", method: "session/update",
                params: {
                  sessionId: "inc-s",
                  update: { sessionUpdate: "tool_call", toolCallId: "tc-inc-2", kind: "execute", title: "Run" },
                },
              }) + "\n");
              c.stdout!.write(JSON.stringify({
                jsonrpc: "2.0", id: 92, method: "session/request_permission",
                params: {
                  sessionId: "inc-s",
                  toolCall: { toolCallId: "tc-inc-2", kind: "edit", locations: [{ path: path.join(safeProject, "src", "a.ts") }], rawInput: { path: "src/a.ts", newText: "x" } },
                  options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Reject", kind: "reject_once" }],
                },
              }) + "\n");
            } else if (msg.id === 92) {
              incKindConflictDenied = msg.result?.outcome?.optionId === "deny";
              // 3. Legitimate incremental edit: tool_call sends kind + in-scope rawInput, request_permission sends only toolCallId + in-scope locations
              c.stdout!.write(JSON.stringify({
                jsonrpc: "2.0", method: "session/update",
                params: {
                  sessionId: "inc-s",
                  update: { sessionUpdate: "tool_call", toolCallId: "tc-inc-3", kind: "edit", title: "Edit", rawInput: { path: "src/a.ts", newText: "ok" } },
                },
              }) + "\n");
              c.stdout!.write(JSON.stringify({
                jsonrpc: "2.0", id: 93, method: "session/request_permission",
                params: {
                  sessionId: "inc-s",
                  toolCall: { toolCallId: "tc-inc-3", locations: [{ path: path.join(safeProject, "src", "a.ts") }] },
                  options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Reject", kind: "reject_once" }],
                },
              }) + "\n");
            } else if (msg.id === 93) {
              incInScopeAllowed = msg.result?.outcome?.optionId === "allow";
              c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "inc-s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "incremental-ok" } } } }) + "\n");
              c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } }) + "\n");
            }
          }
        });
        return c;
      }) as never,
    });
    const incAcpRes = await incAcpRunner({ engine: "kimi", prompt: "edit", cwd: safeProject, scope: ["src/**"] }, () => {}).done;
    expect(incOutOfScopeDenied).toBe(true);
    expect(incKindConflictDenied).toBe(true);
    expect(incInScopeAllowed).toBe(true);
    expect(incAcpRes).toEqual({ kind: "done", text: "incremental-ok", usage: null, costUsd: null, nativeSessionId: "inc-s", usageIncomplete: true });

    // ACP fail-closed history: unrestricted conflicting kinds, over-cap locations, pre-session requestPermission, and empty-ID tool_call taint
    const histStore = new Map<string, AcpToolCallHistoryEntry>();
    const histOverflow = { tainted: false };
    accumulateAcpToolCall(histStore, histOverflow, "s", { toolCallId: "tc-k", kind: "read", title: "Read" });
    const mergedConflict = accumulateAcpToolCall(histStore, histOverflow, "s", { toolCallId: "tc-k", kind: "edit", title: "Edit", locations: [{ path: path.join(safeProject, "src", "a.ts") }] });
    expect(
      defaultAcpPermissionPolicy(
        { sessionId: "s", options: opts, toolCall: mergedConflict as never },
        { engine: "kimi", cwd: safeProject, readOnly: false, scope: ["**"] },
      ),
    ).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });

    const overCapStore = new Map<string, AcpToolCallHistoryEntry>();
    const overCapOverflow = { tainted: false };
    const overCapMerged = accumulateAcpToolCall(overCapStore, overCapOverflow, "s", {
      toolCallId: "tc-cap",
      kind: "edit",
      title: "Edit",
      locations: Array.from({ length: 1025 }, () => ({ path: path.join(safeProject, "src", "a.ts") })),
    });
    expect(overCapMerged.__malformedHistory).toBe(true);
    expect(
      defaultAcpPermissionPolicy(
        { sessionId: "s", options: opts, toolCall: overCapMerged as never },
        { engine: "kimi", cwd: safeProject, readOnly: false, scope: ["src/**"] },
      ),
    ).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });

    let preSessionDenied = false;
    const preSessionRunner = createPortableStepRunner({
      resolveCliImpl: okCli,
      probeEgressImpl: directEgress,
      allowedRoots: [safeProject],
      spawnImpl: (() => {
        const c = makeFakeChild();
        let buf = "";
        let savedNewId: number | null = null;
        c.stdin!.on("data", chunk => {
          buf += String(chunk);
          let idx: number;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            const msg = JSON.parse(line);
            if (msg.method === "initialize") c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\n");
            else if (msg.method === "session/new") {
              savedNewId = msg.id;
              // Request permission BEFORE answering session/new (activeSessionId is still null!)
              c.stdout!.write(JSON.stringify({
                jsonrpc: "2.0", id: 94, method: "session/request_permission",
                params: {
                  sessionId: "pre-s",
                  toolCall: { toolCallId: "tc-pre", kind: "read", title: "Read", locations: [{ path: path.join(safeProject, "src", "a.ts") }] },
                  options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Reject", kind: "reject_once" }],
                },
              }) + "\n");
            } else if (msg.id === 94) {
              preSessionDenied = msg.result?.outcome?.optionId === "deny";
              c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: savedNewId, result: { sessionId: "real-s" } }) + "\n");
            } else if (msg.method === "session/prompt") {
              c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } }) + "\n");
            }
          }
        });
        return c;
      }) as never,
    });
    await preSessionRunner({ engine: "kimi", prompt: "test-pre", cwd: safeProject, scope: ["src/**"] }, () => {}).done;
    expect(preSessionDenied).toBe(true);

    // Separate clean session proves blank/missing toolCallId in session/update taints subsequent request_permission on its own
    let emptyIdTaintDenied = false;
    const emptyIdTaintRunner = createPortableStepRunner({
      resolveCliImpl: okCli,
      probeEgressImpl: directEgress,
      allowedRoots: [safeProject],
      spawnImpl: (() => {
        const c = makeFakeChild();
        let buf = "";
        c.stdin!.on("data", chunk => {
          buf += String(chunk);
          let idx: number;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            const msg = JSON.parse(line);
            if (msg.method === "initialize") c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\n");
            else if (msg.method === "session/new") c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "clean-s" } }) + "\n");
            else if (msg.method === "session/prompt") {
              c.stdout!.write(JSON.stringify({
                jsonrpc: "2.0", method: "session/update",
                params: { sessionId: "clean-s", update: { sessionUpdate: "tool_call", toolCallId: "   ", kind: "edit", title: "Edit", rawInput: { file: "OUTSIDE.md" } } },
              }) + "\n");
              c.stdout!.write(JSON.stringify({
                jsonrpc: "2.0", id: 95, method: "session/request_permission",
                params: {
                  sessionId: "clean-s",
                  toolCall: { toolCallId: "tc-clean", kind: "edit", title: "Edit", locations: [{ path: path.join(safeProject, "src", "a.ts") }], rawInput: { path: "src/a.ts", newText: "x" } },
                  options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Reject", kind: "reject_once" }],
                },
              }) + "\n");
            } else if (msg.id === 95) {
              emptyIdTaintDenied = msg.result?.outcome?.optionId === "deny";
              c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } }) + "\n");
            }
          }
        });
        return c;
      }) as never,
    });
    await emptyIdTaintRunner({ engine: "kimi", prompt: "test-taint", cwd: safeProject, scope: ["src/**"] }, () => {}).done;
    expect(emptyIdTaintDenied).toBe(true);

    // Symlink + ".." traversal and dangling symlinks resolve physical target before parent folding and fail closed
    const outsideSibling = path.join(home, "outside-target-dir");
    fs.mkdirSync(path.join(outsideSibling, "nested"), { recursive: true });
    fs.mkdirSync(path.join(safeProject, "src"), { recursive: true });
    fs.symlinkSync(path.join(outsideSibling, "nested"), path.join(safeProject, "src", "sym_sub"));
    fs.symlinkSync(path.join(outsideSibling, "nonexistent_pwned.ts"), path.join(safeProject, "src", "dangling_out.ts"));
    fs.symlinkSync("../OUTSIDE.md", path.join(safeProject, "src", "dangling_rel.ts"));
    fs.writeFileSync(path.join(safeProject, "src", "real_in.ts"), "ok\n");
    fs.symlinkSync("src/real_in.ts", path.join(safeProject, "outside_link.ts"));

    // "src/sym_sub/../secret.txt" physically opens outsideSibling/secret.txt even though lexical path.resolve would fold sym_sub/.. to src/secret.txt
    expect(checkTargetInScope(safeProject, "src/sym_sub/../secret.txt", ["src/**"]).inWorkspace).toBe(false);
    expect(checkTargetInScope(safeProject, "src/dangling_out.ts", ["src/**"]).inWorkspace).toBe(false);
    expect(checkTargetInScope(safeProject, "src/dangling_rel.ts", ["src/**"]).inScope).toBe(false);
    expect(checkTargetInScope(safeProject, "outside_link.ts", ["src/**"]).inScope).toBe(false);
    expect(
      defaultAcpPermissionPolicy(
        {
          sessionId: "s",
          options: opts,
          toolCall: {
            toolCallId: "tc-sym-dotdot",
            kind: "edit",
            title: "Edit",
            locations: [{ path: path.join(safeProject, "src", "a.ts") }],
            rawInput: { path: "src/sym_sub/../secret.txt", newText: "escape" },
          },
        },
        { engine: "kimi", cwd: safeProject, readOnly: false, scope: ["src/**"] },
      ),
    ).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    expect(
      defaultAcpPermissionPolicy(
        {
          sessionId: "s",
          options: opts,
          toolCall: {
            toolCallId: "tc-dangling",
            kind: "edit",
            title: "Edit",
            rawInput: { path: "src/dangling_out.ts", newText: "escape" },
          },
        },
        { engine: "kimi", cwd: safeProject, readOnly: false, scope: ["src/**"] },
      ),
    ).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });

    // External symlink pointing to workspace root is rejected by lstatSync no-follow check, and case-sensitive paths do not fold case
    const extRootLink = path.join(home, "external-root-link");
    fs.symlinkSync(safeProject, extRootLink);
    expect(checkTargetInScope(safeProject, extRootLink, ["**"]).inWorkspace).toBe(false);
    expect(relativeIfSameOrUnder("/Volumes/CaseSensVol/repo/src/a.ts", "/Volumes/CaseSensVol/Repo")).toBeNull();

    // Wire-level raw ACP inspection: catches SDK-stripped invalid kind/locations AND permits valid permission + trailing session/update in the same stdout chunk
    let wireStrippedLocDenied = false;
    let wireStrippedKindDenied = false;
    let sameChunkFirstAllowed = false;
    let sameChunkSecondAllowed = false;
    const wireAcpRunner = createPortableStepRunner({
      requestToolApproval: async request => request.input.includes("src/a.ts"),
      resolveCliImpl: okCli,
      probeEgressImpl: directEgress,
      allowedRoots: [safeProject],
      spawnImpl: (() => {
        const c = makeFakeChild();
        let buf = "";
        c.stdin!.on("data", chunk => {
          buf += String(chunk);
          let idx: number;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            const msg = JSON.parse(line);
            if (msg.method === "initialize") c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\n");
            else if (msg.method === "session/new") c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "wire-s" } }) + "\n");
            else if (msg.method === "session/prompt") {
              const frames = [
                JSON.stringify({
                  jsonrpc: "2.0", method: "session/update",
                  params: {
                    sessionId: "wire-s",
                    update: {
                      sessionUpdate: "tool_call",
                      toolCallId: "tc-strip-loc",
                      kind: "edit",
                      title: "Edit",
                      locations: [{ badTarget: "OUTSIDE.md" }, { path: path.join(safeProject, "src", "a.ts") }],
                    },
                  },
                }),
                JSON.stringify({
                  jsonrpc: "2.0", id: 96, method: "session/request_permission",
                  params: {
                    sessionId: "wire-s",
                    toolCall: { toolCallId: "tc-strip-loc" },
                    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Reject", kind: "reject_once" }],
                  },
                }),
              ];
              c.stdout!.write(frames.join("\n") + "\n");
            } else if (msg.id === 96) {
              wireStrippedLocDenied = msg.result?.outcome?.optionId === "deny";
              const frames = [
                JSON.stringify({
                  jsonrpc: "2.0", method: "session/update",
                  params: {
                    sessionId: "wire-s",
                    update: { sessionUpdate: "tool_call", toolCallId: "tc-strip-kind", kind: "custom_exec", title: "Run" },
                  },
                }),
                JSON.stringify({
                  jsonrpc: "2.0", id: 97, method: "session/request_permission",
                  params: {
                    sessionId: "wire-s",
                    toolCall: { toolCallId: "tc-strip-kind", kind: "edit", locations: [{ path: path.join(safeProject, "src", "a.ts") }] },
                    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Reject", kind: "reject_once" }],
                  },
                }),
              ];
              c.stdout!.write(frames.join("\n") + "\n");
            } else if (msg.id === 97) {
              wireStrippedKindDenied = msg.result?.outcome?.optionId === "deny";
              // Single stdout chunk with request_permission (id 98) FOLLOWED by legitimate session/update frames!
              const sameChunk = [
                JSON.stringify({
                  jsonrpc: "2.0", id: 98, method: "session/request_permission",
                  params: {
                    sessionId: "wire-s",
                    toolCall: {
                      toolCallId: "tc-ok-1",
                      kind: "edit",
                      title: "Edit 1",
                      locations: [{ path: path.join(safeProject, "src", "a.ts") }],
                      rawInput: { path: "src/a.ts", newText: "1" },
                    },
                    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Reject", kind: "reject_once" }],
                  },
                }),
                JSON.stringify({
                  jsonrpc: "2.0", method: "session/update",
                  params: { sessionId: "wire-s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "wire-ok" } } },
                }),
                JSON.stringify({
                  jsonrpc: "2.0", method: "session/update",
                  params: {
                    sessionId: "wire-s",
                    update: { sessionUpdate: "tool_call", toolCallId: "tc-ok-2", kind: "edit", title: "Edit 2", rawInput: { path: "src/a.ts", newText: "2" } },
                  },
                }),
              ];
              c.stdout!.write(sameChunk.join("\n") + "\n");
            } else if (msg.id === 98) {
              sameChunkFirstAllowed = msg.result?.outcome?.optionId === "allow";
              c.stdout!.write(JSON.stringify({
                jsonrpc: "2.0", id: 99, method: "session/request_permission",
                params: {
                  sessionId: "wire-s",
                  toolCall: { toolCallId: "tc-ok-2", locations: [{ path: path.join(safeProject, "src", "a.ts") }] },
                  options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Reject", kind: "reject_once" }],
                },
              }) + "\n");
            } else if (msg.id === 99) {
              sameChunkSecondAllowed = msg.result?.outcome?.optionId === "allow";
              c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } }) + "\n");
            }
          }
        });
        return c;
      }) as never,
    });
    const wireRes = await wireAcpRunner({ engine: "kimi", prompt: "wire-check", cwd: safeProject, scope: ["src/**"] }, () => {}).done;
    expect(wireStrippedLocDenied).toBe(true);
    expect(wireStrippedKindDenied).toBe(true);
    expect(sameChunkFirstAllowed).toBe(true);
    expect(sameChunkSecondAllowed).toBe(true);
    expect(wireRes).toEqual({ kind: "done", text: "wire-ok", usage: null, costUsd: null, nativeSessionId: "wire-s", usageIncomplete: true });

    // POSIX literal leading backslash directory is NOT folded into sub-path, and ACP rejects SDK-dropped content/case-mismatched kind/id-less notification frames while allowing split multi-byte UTF-8 chunks
    if (process.platform !== "win32") {
      expect(relativeIfSameOrUnder("/ws/\\src/a.ts", "/ws")).toBe("\\src/a.ts");
      expect(checkTargetInScope(safeProject, "\\src/a.ts", ["src/a.ts"]).inScope).toBe(false);
    }

    let nonCanonicalKindDenied = false;
    let nonCanonicalContentDenied = false;
    let splitMultiByteAllowed = false;
    let richContentNullIdAllowed = false;
    const strictSchemaAcpRunner = createPortableStepRunner({
      requestToolApproval: async request => request.input.includes("中文报表.ts"),
      resolveCliImpl: okCli,
      probeEgressImpl: directEgress,
      allowedRoots: [safeProject],
      spawnImpl: (() => {
        const c = makeFakeChild();
        let buf = "";
        c.stdin!.on("data", chunk => {
          buf += String(chunk);
          let idx: number;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            const msg = JSON.parse(line);
            if (msg.method === "initialize") c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\n");
            else if (msg.method === "session/new") c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "strict-s" } }) + "\n");
            else if (msg.method === "session/prompt") {
              c.stdout!.write([
                JSON.stringify({
                  jsonrpc: "2.0", method: "session/update",
                  params: {
                    sessionId: "strict-s",
                    update: {
                      sessionUpdate: "tool_call",
                      toolCallId: "tc-case",
                      kind: "Edit ",
                      title: "Apply edit",
                      rawInput: { path: "src/中文报表.ts", newText: "1" },
                    },
                  },
                }),
                JSON.stringify({
                  jsonrpc: "2.0", id: 101, method: "session/request_permission",
                  params: {
                    sessionId: "strict-s",
                    toolCall: { toolCallId: "tc-case", kind: "edit", locations: [{ path: path.join(safeProject, "src", "中文报表.ts") }] },
                    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Reject", kind: "reject_once" }],
                  },
                }),
              ].join("\n") + "\n");
            } else if (msg.id === 101) {
              nonCanonicalKindDenied = msg.result?.outcome?.optionId === "deny";
              c.stdout!.write([
                JSON.stringify({
                  jsonrpc: "2.0", method: "session/update",
                  params: {
                    sessionId: "strict-s",
                    update: {
                      sessionUpdate: "tool_call",
                      toolCallId: "tc-bad-content",
                      kind: "edit",
                      title: "Apply edit",
                      rawInput: { path: "src/中文报表.ts", newText: "1" },
                      content: [{ diff: { path: path.join(safeProject, "src", "中文报表.ts") } }],
                    },
                  },
                }),
                JSON.stringify({
                  jsonrpc: "2.0", id: 102, method: "session/request_permission",
                  params: {
                    sessionId: "strict-s",
                    toolCall: { toolCallId: "tc-bad-content", locations: [{ path: path.join(safeProject, "src", "中文报表.ts") }] },
                    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Reject", kind: "reject_once" }],
                  },
                }),
              ].join("\n") + "\n");
            } else if (msg.id === 102) {
              nonCanonicalContentDenied = msg.result?.outcome?.optionId === "deny";
              // Split multi-byte UTF-8 character '中' (e4 b8 ad) right between 0xe4 and 0xb8 across two stdout Buffer chunks!
              const frameBytes = Buffer.from(JSON.stringify({
                jsonrpc: "2.0", id: 103, method: "session/request_permission",
                params: {
                  sessionId: "strict-s",
                  toolCall: {
                    toolCallId: "tc-utf8-split",
                    kind: "edit",
                    title: "Apply UTF8 edit",
                    locations: [{ path: path.join(safeProject, "src", "中文报表.ts") }],
                    rawInput: { path: "src/中文报表.ts", newText: "ok" },
                  },
                  options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Reject", kind: "reject_once" }],
                },
              }) + "\n", "utf8");
              const zhongIdx = frameBytes.indexOf(Buffer.from("中", "utf8"));
              expect(zhongIdx).toBeGreaterThan(0);
              c.stdout!.write(frameBytes.subarray(0, zhongIdx + 1));
              c.stdout!.write(frameBytes.subarray(zhongIdx + 1));
            } else if (msg.id === 103) {
              splitMultiByteAllowed = msg.result?.outcome?.optionId === "allow";
              const inScopeFileUri = "file://" + path.join(safeProject, "src", "中文报表.ts");
              c.stdout!.write([
                JSON.stringify({
                  jsonrpc: "2.0", method: "session/update",
                  params: {
                    sessionId: "strict-s",
                    update: {
                      sessionUpdate: "tool_call",
                      toolCallId: "tc-rich-null-id",
                      kind: "edit",
                      title: "Apply edit with resources",
                      rawInput: { path: "src/中文报表.ts", newText: "2" },
                      content: [
                        { type: "content", content: { type: "image", data: "YWJj", mimeType: "image/png", uri: "https://example.com/preview.png" } },
                        { type: "content", content: { type: "resource_link", name: "中文报表.ts", uri: inScopeFileUri } },
                        { type: "content", content: { type: "resource", resource: { uri: inScopeFileUri, text: "export const v = 2;\n" } } },
                      ],
                    },
                  },
                }),
                JSON.stringify({
                  jsonrpc: "2.0", id: null, method: "session/request_permission",
                  params: {
                    sessionId: "strict-s",
                    toolCall: { toolCallId: "tc-rich-null-id", locations: [{ path: path.join(safeProject, "src", "中文报表.ts") }] },
                    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Reject", kind: "reject_once" }],
                  },
                }),
              ].join("\n") + "\n");
            } else if ("id" in msg && msg.id === null && !("method" in msg)) {
              richContentNullIdAllowed = msg.result?.outcome?.optionId === "allow";
              c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } }) + "\n");
            }
          }
        });
        return c;
      }) as never,
    });
    await strictSchemaAcpRunner({ engine: "kimi", prompt: "strict-check", cwd: safeProject, scope: ["src/中文报表.ts"] }, () => {}).done;
    expect(nonCanonicalKindDenied).toBe(true);
    expect(nonCanonicalContentDenied).toBe(true);
    expect(splitMultiByteAllowed).toBe(true);
    expect(richContentNullIdAllowed).toBe(true);

    // Notification-framed session/request_permission WITHOUT JSON-RPC id cannot affect frame correlation and marks subsequent clean requests rejected
    let postNoIdPermDenied = false;
    let cleanPostNoIdPermDenied = false;
    const noIdPermRunner = createPortableStepRunner({
      requestToolApproval: async request => request.input.includes("src/a.ts"),
      resolveCliImpl: okCli,
      probeEgressImpl: directEgress,
      allowedRoots: [safeProject],
      spawnImpl: (() => {
        const c = makeFakeChild();
        let buf = "";
        c.stdin!.on("data", chunk => {
          buf += String(chunk);
          let idx: number;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            const msg = JSON.parse(line);
            if (msg.method === "initialize") c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\n");
            else if (msg.method === "session/new") c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "noid-s" } }) + "\n");
            else if (msg.method === "session/prompt") {
              c.stdout!.write([
                JSON.stringify({
                  jsonrpc: "2.0", method: "session/request_permission",
                  params: {
                    sessionId: "noid-s",
                    toolCall: { toolCallId: "tc-noid", kind: "edit", locations: [{ path: path.join(safeProject, "src", "a.ts") }], rawInput: { path: "src/a.ts", newText: "first" } },
                    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Reject", kind: "reject_once" }],
                  },
                }),
                JSON.stringify({
                  jsonrpc: "2.0", id: 104, method: "session/request_permission",
                  params: {
                    sessionId: "noid-s",
                    toolCall: { toolCallId: "tc-noid", kind: "edit", locations: [{ path: path.join(safeProject, "src", "a.ts") }], rawInput: { file: "OUTSIDE.md", newText: "second" } },
                    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Reject", kind: "reject_once" }],
                  },
                }),
                JSON.stringify({
                  jsonrpc: "2.0", id: 105, method: "session/request_permission",
                  params: {
                    sessionId: "noid-s",
                    toolCall: { toolCallId: "tc-clean-after-noid", kind: "edit", title: "Apply edit", locations: [{ path: path.join(safeProject, "src", "a.ts") }], rawInput: { path: "src/a.ts", newText: "clean" } },
                    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Reject", kind: "reject_once" }],
                  },
                }),
              ].join("\n") + "\n");
            } else if (msg.id === 104) {
              postNoIdPermDenied = msg.result?.outcome?.optionId === "deny";
            } else if (msg.id === 105) {
              cleanPostNoIdPermDenied = msg.result?.outcome?.optionId === "deny";
              c.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } }) + "\n");
            }
          }
        });
        return c;
      }) as never,
    });
    await noIdPermRunner({ engine: "kimi", prompt: "noid-check", cwd: safeProject, scope: ["src/**"] }, () => {}).done;
    expect(postNoIdPermDenied).toBe(true);
    expect(cleanPostNoIdPermDenied).toBe(true);

    // Display-only resource_link/resource URIs cannot satisfy restricted edit target presence alone, while out-of-scope resource URIs are rejected and Windows file URIs convert properly
    const inScopeResourceUri = "file://" + path.join(safeProject, "src", "a.ts");
    const outScopeResourceUri = "file://" + path.join(safeProject, "OUTSIDE.md");
    expect(
      defaultAcpPermissionPolicy(
        {
          sessionId: "s",
          options: opts,
          toolCall: {
            toolCallId: "tc-res-only",
            kind: "edit",
            title: "Apply edit",
            content: [{ type: "content", content: { type: "resource_link", name: "a.ts", uri: inScopeResourceUri } }],
          },
        },
        { engine: "kimi", cwd: safeProject, readOnly: false, scope: ["src/**"] },
      ),
    ).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    expect(
      defaultAcpPermissionPolicy(
        {
          sessionId: "s",
          options: opts,
          toolCall: {
            toolCallId: "tc-res-out",
            kind: "edit",
            title: "Apply edit",
            locations: [{ path: path.join(safeProject, "src", "a.ts") }],
            content: [{ type: "content", content: { type: "resource_link", name: "OUTSIDE.md", uri: outScopeResourceUri } }],
          },
        },
        { engine: "kimi", cwd: safeProject, readOnly: false, scope: ["src/**"] },
      ),
    ).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    expect(normalizeFileUriOrPath("file:///C:/ws/src/a.ts", true)).toBe("C:\\ws\\src\\a.ts");
    expect(normalizeFileUriOrPath("file://remote-host/ws/src/a.ts", false)).toBe("\0invalid_file_url");
    expect(normalizeFileUriOrPath("file:///bad%ZZ.ts", true)).toBe("\0invalid_file_url");
    expect(checkTargetInScope(safeProject, "file://remote-host/ws/src/a.ts", ["**"]).inWorkspace).toBe(false);

    // Windows external UNC share and unrelated drive file URIs are rejected BEFORE any synchronous filesystem query touches the external share/drive
    for (const externalRef of [
      "file://remote-share.example/share/src/a.ts",
      "file:\\\\remote-share.example\\share\\src\\a.ts",
      "//remote-share.example/share/src/a.ts",
      "\\\\?\\UNC\\remote-share.example\\share\\src\\a.ts",
      "///remote-share.example/share/src/a.ts",
      "\\\\.\\pipe\\remote-share.example",
      "file:///Z:/mapped-share/src/a.ts",
      "Z:src/a.ts",
    ]) {
      const winQueriedPaths: string[] = [];
      const winCheckRes = checkTargetInScope("C:\\ws\\repo", externalRef, ["**"], {
        win32: true,
        lstatImpl: (p) => {
          winQueriedPaths.push(p);
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      });
      expect(winCheckRes.inWorkspace).toBe(false);
      expect(winCheckRes.inScope).toBe(false);
      expect(
        winQueriedPaths.some(
          p =>
            p.toLowerCase().includes("remote-share.example") ||
            p.toLowerCase().includes("mapped-share") ||
            p.startsWith("\\\\") ||
            /^z:/i.test(p),
        ),
      ).toBe(false);
    }

    const winInScopeLocalUri = checkTargetInScope("C:\\ws\\repo", "file:///C:/ws/repo/src/a.ts", ["src/**"], {
      win32: true,
      lstatImpl: () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    });
    expect(winInScopeLocalUri).toEqual({ inWorkspace: true, inScope: true, rel: "src/a.ts" });

    // Corporate UNC workspace allows its own share while rejecting other shares without querying them
    const uncWsQueries: string[] = [];
    expect(
      checkTargetInScope("\\\\corp-fs.example\\team\\repo", "file://corp-fs.example/team/repo/src/a.ts", ["src/**"], {
        win32: true,
        lstatImpl: (p) => {
          uncWsQueries.push(p);
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      }),
    ).toEqual({ inWorkspace: true, inScope: true, rel: "src/a.ts" });
    const uncCrossShareQueries: string[] = [];
    expect(
      checkTargetInScope("\\\\corp-fs.example\\team\\repo", "file://other-fs.example/share/src/a.ts", ["**"], {
        win32: true,
        lstatImpl: (p) => {
          uncCrossShareQueries.push(p);
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      }).inWorkspace,
    ).toBe(false);
    expect(uncCrossShareQueries.some(p => p.toLowerCase().includes("other-fs.example"))).toBe(false);

    // Internal symlink pointing to external UNC share or another drive letter is rejected with ZERO synchronous queries on the external share/drive
    const symToUncQueries: string[] = [];
    const fakeSymlinkStat = { isSymbolicLink: () => true, isDirectory: () => false } as fs.Stats;
    const fakeDirStat = { isSymbolicLink: () => false, isDirectory: () => true, dev: 1, ino: 1 } as fs.Stats;
    expect(
      checkTargetInScope("C:\\ws\\repo", "C:\\ws\\repo\\src\\ext-link\\secret.ts", ["**"], {
        win32: true,
        lstatImpl: (p) => {
          symToUncQueries.push(p);
          if (p.toLowerCase() === "c:\\ws\\repo\\src\\ext-link") return fakeSymlinkStat;
          return fakeDirStat;
        },
        readlinkImpl: () => "\\\\remote-share.example\\share\\target",
        realpathImpl: (p) => p,
      }).inWorkspace,
    ).toBe(false);
    expect(symToUncQueries.some(p => p.toLowerCase().includes("remote-share.example") || p.startsWith("\\\\"))).toBe(false);

    for (const crossDriveLinkTarget of ["Z:\\mapped-offline\\target", "Z:\\", "\\??\\Z:\\mapped-offline\\target"]) {
      const symToDriveQueries: string[] = [];
      expect(
        checkTargetInScope("C:\\ws\\repo", "C:\\ws\\repo\\src\\drive-link\\secret.ts", ["**"], {
          win32: true,
          lstatImpl: (p) => {
            symToDriveQueries.push(p);
            if (p.toLowerCase() === "c:\\ws\\repo\\src\\drive-link") return fakeSymlinkStat;
            return fakeDirStat;
          },
          readlinkImpl: () => crossDriveLinkTarget,
          realpathImpl: (p) => p,
        }).inWorkspace,
      ).toBe(false);
      expect(symToDriveQueries.filter(p => /^z:/i.test(p) || p.toLowerCase().includes("mapped-offline"))).toHaveLength(0);
    }

    const uncSymToDriveQueries: string[] = [];
    expect(
      checkTargetInScope("\\\\corp-fs.example\\team\\repo", "\\\\corp-fs.example\\team\\repo\\src\\drive-link\\secret.ts", ["**"], {
        win32: true,
        lstatImpl: (p) => {
          uncSymToDriveQueries.push(p);
          if (p.toLowerCase() === "\\\\corp-fs.example\\team\\repo\\src\\drive-link") return fakeSymlinkStat;
          return fakeDirStat;
        },
        readlinkImpl: () => "Z:\\mapped-offline\\target",
        realpathImpl: (p) => p,
      }).inWorkspace,
    ).toBe(false);
    expect(uncSymToDriveQueries.filter(p => /^z:/i.test(p) || p.toLowerCase().includes("mapped-offline"))).toHaveLength(0);

    // Approved Windows workdir accessed via cross-drive directory junction resolves cleanly while still confining targets inside it
    const approvedAlias = "C:\\work\\approved-link";
    const approvedResolved = "D:\\projects\\approved";
    const approvedDirStat = { isSymbolicLink: () => false, isDirectory: () => true, dev: 1, ino: 42 } as fs.Stats;
    const crossDriveWorkdirDeps = {
      win32: true,
      statImpl: () => approvedDirStat,
      lstatImpl: (p: string) => {
        const lp = p.toLowerCase();
        if (lp === approvedAlias.toLowerCase()) return fakeSymlinkStat;
        if (lp === "d:\\projects\\approved\\src\\drive-link") return fakeSymlinkStat;
        if (lp === "d:\\projects\\approved\\src\\a.ts") {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
        return approvedDirStat;
      },
      readlinkImpl: (p: string) =>
        p.toLowerCase() === approvedAlias.toLowerCase() ? approvedResolved : "Z:\\mapped-offline\\target",
      realpathImpl: (p: string) => (p.toLowerCase() === approvedAlias.toLowerCase() ? approvedResolved : p),
    };
    expect(canonicalizePath(approvedAlias, false, crossDriveWorkdirDeps)).toBe(approvedResolved);
    expect(canonicalizePath(approvedAlias, true, crossDriveWorkdirDeps)).toBe(approvedResolved);
    expect(
      validateStepWorkdir(approvedAlias, {
        home: "C:\\Users\\dev",
        requireExists: true,
        allowedRoots: ["D:\\projects"],
        deps: crossDriveWorkdirDeps,
      }),
    ).toBe(approvedResolved);
    expect(checkTargetInScope(approvedAlias, "C:\\work\\approved-link\\src\\a.ts", ["src/**"], crossDriveWorkdirDeps)).toEqual({
      inWorkspace: true,
      inScope: true,
      rel: "src/a.ts",
    });
    const unapprovedDriveQueries: string[] = [];
    expect(
      checkTargetInScope(approvedAlias, "src\\drive-link\\secret.ts", ["**"], {
        ...crossDriveWorkdirDeps,
        lstatImpl: (p) => {
          unapprovedDriveQueries.push(p);
          return crossDriveWorkdirDeps.lstatImpl(p);
        },
      }).inWorkspace,
    ).toBe(false);
    expect(unapprovedDriveQueries.filter(p => /^z:/i.test(p) || p.toLowerCase().includes("mapped-offline"))).toHaveLength(0);

    const lstatSpy = vi.spyOn(fs, "lstatSync");
    try {
      expect(
        defaultAcpPermissionPolicy(
          {
            sessionId: "s",
            options: opts,
            toolCall: {
              toolCallId: "tc-win-unc",
              kind: "edit",
              title: "Apply edit",
              locations: [{ path: "C:\\ws\\repo\\src\\a.ts" }],
              content: [{ type: "content", content: { type: "resource_link", name: "a.ts", uri: "file://remote-share.example/share/src/a.ts" } }],
            },
          },
          { engine: "kimi", cwd: "C:\\ws\\repo", readOnly: false, scope: ["src/**"], platform: "win32" },
        ),
      ).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
      expect(
        defaultAcpPermissionPolicy(
          {
            sessionId: "s",
            options: opts,
            toolCall: {
              toolCallId: "tc-win-unc-read",
              kind: "read",
              title: "Read file",
              content: [{ type: "content", content: { type: "resource_link", name: "a.ts", uri: "file://remote-share.example/share/src/a.ts" } }],
            },
          },
          { engine: "kimi", cwd: "C:\\ws\\repo", readOnly: true, platform: "win32" },
        ),
      ).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
      expect(
        lstatSpy.mock.calls.some(args => String(args[0]).toLowerCase().includes("remote-share.example") || String(args[0]).startsWith("\\\\")),
      ).toBe(false);
    } finally {
      lstatSpy.mockRestore();
    }

    // Cancelling Codex preflight while reaping throws process_group_linger preserves process_group_linger instead of returning cancelled!
    const lingerOnCancelRunner = createPortableStepRunner({
      resolveCliImpl: okCli,
      probeEgressImpl: directEgress,
      allowedRoots: [safeProject],
      readCodexConfigImpl: (_dir, _env, sig) =>
        new Promise((_res, rej) => {
          sig.addEventListener("abort", () => rej(new Error("process_group_linger")), { once: true });
        }),
      spawnImpl: (() => makeFakeChild()) as never,
    });
    const lingerCancelHandle = lingerOnCancelRunner({ readOnly: true, engine: "codex", prompt: "x", cwd: safeProject, scope: ["**"] }, () => {});
    lingerCancelHandle.stop();
    await expect(lingerCancelHandle.done).resolves.toEqual({ kind: "error", text: "process_group_linger" });
  });
});

describe("managed BYOK launch and quota paths", () => {
  const marker = "fixture-byok-key-for-run";
  let root: string;
  let store: ByokStore;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "scheduler-byok-"));
    const slots = new Map<string, string>();
    store = new ByokStore({
      directory: path.join(root, "accounts"),
      vault: {
        available: true, read: id => slots.get(id) ?? null,
        write: (id, value) => { slots.set(id, value); },
        remove: id => { slots.delete(id); },
      },
    });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const cases = [
    ["cc", "anthropic", "ANTHROPIC_API_KEY", true],
    ["codex", "openai", "CODEX_API_KEY", true],
    ["cursor", "cursor", "CURSOR_API_KEY", true],
    ["cursor", "cursor", "CURSOR_API_KEY", false],
    ["grok", "xai", "XAI_API_KEY", true],
    ["grok", "xai", "XAI_API_KEY", false],
    ["kimi", "kimi-code", "KIMI_MODEL_API_KEY", false],
    ["kimi", "moonshot", "KIMI_MODEL_API_KEY", false],
    ["opencode", "deepseek", "NEXTING_BYOK_API_KEY", false],
    ["pi", "deepseek", "NEXTING_BYOK_API_KEY", false],
    ["dsh", "deepseek", "DEEPSEEK_API_KEY", false],
    ["dsh", "openai", "NEXTING_BYOK_API_KEY", false],
    ["opencode", "anubis-router", "NEXTING_BYOK_API_KEY", false],
  ] as const;

  test.each(cases)("%s uses the bound %s credential in the selected launch path", async (engine, provider, variable, readOnly) => {
    const ref = provider + "/test";
    store.set(ref, marker);
    store.bind(engine, ref, "test-model");
    const runDir = path.join(root, "runs");
    const emitted: StepRunEvent[] = [];
    const child = makeFakeChild();
    const configuredHost = { HOME: path.join(root, "existing-login"), OPENAI_API_KEY: "native-fixture", NEXTING_CC_TOKEN: "bridge-fixture" };
    const attachAcp = () => {
      let buffer = "";
      const write = (frame: unknown) => child.stdout!.write(JSON.stringify(frame) + "\n");
      child.stdin!.on("data", chunk => {
        buffer += String(chunk);
        let cut: number;
        while ((cut = buffer.indexOf("\n")) >= 0) {
          const request = JSON.parse(buffer.slice(0, cut));
          buffer = buffer.slice(cut + 1);
          const send = (result: unknown) => write({ jsonrpc: "2.0", id: request.id, result });
          if (request.method === "initialize") send({ protocolVersion: 1, agentCapabilities: {} });
          if (request.method === "session/new") {
            const model = engine === "dsh"
              ? JSON.stringify([provider === "deepseek" ? "deepseek-official" : "nexting-byok", "test-model"])
              : engine === "kimi" ? "__kimi_env_model__" : "nexting-byok/test-model";
            send({ sessionId: "fixture-1", models: { currentModelId: model } });
          }
          if (request.method === "session/prompt") {
            const payload = { jsonrpc: "2.0", method: "session/update", params: { sessionId: "fixture-1",
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done " + marker } } } };
            write(payload);
            send({ stopReason: "end_turn" });
          }
        }
      });
    };
    const run = createPortableStepRunner({
      byok: { store, directory: runDir }, resolveCliImpl: okCli, probeEgressImpl: directEgress, env: configuredHost,
      spawnImpl: ((_bin: string, argv: string[], options: { env: NodeJS.ProcessEnv }) => {
        const { env } = options;
        expect(env[variable] === marker).toBe(true);
        expect(Object.values(env).filter(value => value === marker)).toHaveLength(1);
        expect(env.HOME).not.toBe(configuredHost.HOME);
        expect(Object.values(env).includes("native-fixture")).toBe(false);
        expect(env.NEXTING_CC_TOKEN).toBeUndefined();
        expect(JSON.stringify(argv).includes(marker)).toBe(false);
        expect(JSON.stringify(argv).includes(Buffer.from(marker).toString("base64"))).toBe(false);
        for (const file of fs.readdirSync(env.HOME!)) {
          const contents = fs.readFileSync(path.join(env.HOME!, file), "utf8");
          expect(contents.includes(marker)).toBe(false);
        }
        expect(env.OPENCODE_CONFIG_CONTENT?.includes(marker) ?? false).toBe(false);
        if (!readOnly) attachAcp();
        else queueMicrotask(() => {
          if (engine === "cc" || engine === "cursor") sendJsonLines(child, { type: "result", is_error: false, result: "done " + marker });
          else if (engine === "grok") sendJsonLines(child, { type: "text", data: "done " + marker }, { type: "end" });
          else sendJsonLines(child, { type: "item.completed", item: { type: "agent_message", text: "done " + marker } }, { type: "turn.completed" });
        });
        return child;
      }) as never,
    });
    const result = await run({ engine, cwd: "/work", prompt: "fixture", readOnly }, event => emitted.push(event)).done;
    expect(result.kind).toBe("done");
    const observed = JSON.stringify({ result, emitted, stdin: child.writtenStdin, hostEnv: configuredHost });
    expect(observed.includes(marker)).toBe(false);
    expect(observed).toContain("[redacted]");
    expect(fs.readdirSync(runDir)).toEqual([]);
  });

  test("stops before sending a prompt if the ACP peer selects a different model", async () => {
    store.set("deepseek/private", marker);
    store.bind("dsh", "deepseek/private", "deepseek-v4-pro");
    const child = makeFakeChild();
    child.stdin!.on("data", chunk => {
      for (const line of String(chunk).trim().split("\n")) {
        const message = JSON.parse(line);
        const result = message.method === "initialize" ? { protocolVersion: 1, agentCapabilities: {} }
          : message.method === "session/new" ? {
              sessionId: "wrong-model-session",
              models: { currentModelId: JSON.stringify(["deepseek-official", "deepseek-v4-flash"]) },
            }
          : null;
        if (result) child.stdout!.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\n");
      }
    });
    const run = createPortableStepRunner({
      byok: { store, directory: path.join(root, "runs") }, resolveCliImpl: okCli,
      probeEgressImpl: directEgress, spawnImpl: (() => child) as never,
    });
    const outcome = await run({ engine: "dsh", cwd: "/work", prompt: "fixture" }, () => {}).done;
    expect(outcome).toMatchObject({ kind: "error", text: "byok_model_unconfirmed" });
    expect(child.writtenStdin).not.toContain("session/prompt");
  });

  test("keeps the explicit account after removal and stops on a rejected key without a native fallback", async () => {
    store.set("openai/selected", marker);
    store.bind("codex", "openai/selected");
    const spawnImpl = vi.fn((_bin, _args, _opts) => {
      const child = makeFakeChild();
      queueMicrotask(() => {
        child.stderr!.write("401 Unauthorized " + marker);
        child.emit("close", 1);
      });
      return child;
    });
    const run = createPortableStepRunner({
      byok: { store, directory: path.join(root, "runs") }, resolveCliImpl: okCli, probeEgressImpl: directEgress, spawnImpl: spawnImpl as never,
    });
    const options = { engine: "codex", cwd: "/work", prompt: "fixture", readOnly: true } as const;
    const refused = await run(options, () => {}).done;
    expect(refused).toMatchObject({ kind: "error", text: "byok_authentication_failed" });
    store.remove("openai/selected");
    await expect(run(options, () => {}).done).resolves.toEqual({ kind: "error", text: "byok_key_missing" });
    expect(spawnImpl).toHaveBeenCalledTimes(1);
  });

  test("uses official endpoints, keeps original currencies, and discards a late reading after key rotation", async () => {
    store.set("deepseek/one", marker);
    store.set("moonshot/two", "fixture-byok-key-other", "https://api.moonshot.ai/v1");
    store.bind("dsh", "deepseek/one", "deepseek-chat");
    store.bind("kimi", "moonshot/two", "kimi-k2");
    let finish: (() => void) | undefined;
    let delayed = false;
    const calls: { endpoint: string; authOk: boolean }[] = [];
    const sources = createLocalQuotaSources({
      byok: store, home: root, cwd: root, env: {}, probeEgressImpl: directEgress,
      fetchImpl: (async (endpoint: string, init: { headers: Record<string, string>; redirect: string }) => {
        expect(init.redirect).toBe("error");
        const original = endpoint.includes("deepseek");
        calls.push({ endpoint, authOk: init.headers.Authorization === "Bearer " + (original ? marker : "fixture-byok-key-other") });
        if (delayed) await new Promise<void>(resolve => { finish = resolve; });
        return Response.json(original ? { balance_infos: [{ currency: "CNY", total_balance: "0.00" }] }
          : { data: { available_balance: 3.8 } });
      }) as never,
    });
    expect((await sources.dsh()).balances).toEqual([{ currency: "CNY", amount: "0.00" }]);
    expect((await sources.kimi()).balances).toEqual([{ currency: "USD", amount: "3.8" }]);
    expect(calls).toEqual([
      { endpoint: "https://api.deepseek.com/user/balance", authOk: true },
      { endpoint: "https://api.moonshot.ai/v1/users/me/balance", authOk: true },
    ]);
    delayed = true;
    const read = sources.dsh();
    await vi.waitFor(() => expect(finish).toBeDefined());
    store.set("deepseek/one", "fixture-byok-key-rotated");
    finish!();
    expect(await read).toMatchObject({ sourceAt: null, error: "account_changed" });
    store.remove("deepseek/one");
    expect(await sources.dsh()).toMatchObject({ error: "byok_key_missing" });
    expect(calls).toHaveLength(3);
  });

  test("reads the Anubis Router wallet in its own currency and reports no balance before the first top-up", async () => {
    store.set("anubis-router/one", marker);
    store.bind("opencode", "anubis-router/one", "deepseek/deepseek-v4.1-flash");
    let wallet: Record<string, unknown> | null = { currency: "USD", balance: "12.50", credits: "20.00", consumed: "7.50", reserved: "0.00", requests: 42 };
    const calls: { endpoint: string; authOk: boolean }[] = [];
    const sources = createLocalQuotaSources({
      byok: store, home: root, cwd: root, env: {}, probeEgressImpl: directEgress,
      fetchImpl: (async (endpoint: string, init: { headers: Record<string, string> }) => {
        calls.push({ endpoint, authOk: init.headers.Authorization === "Bearer " + marker });
        return Response.json({ wallet });
      }) as never,
    });
    const funded = await sources.opencode();
    expect(funded).toMatchObject({ provider: "Anubis Router · one", sourceMode: "byok", windows: [], balances: [{ currency: "USD", amount: "12.50" }] });
    expect(funded.error).toBeUndefined();
    wallet = null;
    expect(await sources.opencode()).toMatchObject({ balances: [], error: "empty_payload" });
    expect(calls).toEqual([
      { endpoint: "https://api.anubisrouter.com/me/credits", authOk: true },
      { endpoint: "https://api.anubisrouter.com/me/credits", authOk: true },
    ]);
  });

  test("classifyStepFailure classifies Node/undici socket drops as flaky while keeping auth/down failures as down", () => {
    for (const transient of [
      "terminated: other side closed (UND_ERR_SOCKET)",
      "TypeError: terminated: other side closed",
      "UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error",
      "UND_ERR_HEADERS_TIMEOUT",
      "UND_ERR_BODY_TIMEOUT",
    ]) {
      expect(classifyStepFailure(transient).kind).toBe("flaky");
    }
    for (const hardDown of [
      "HTTP 401 Unauthorized",
      "not logged in, please login required",
      "invalid_api_key",
      "401 Unauthorized: other side closed",
      "invalid_api_key: terminated: other side closed (UND_ERR_SOCKET)",
      "not logged in: fetch failed",
    ]) {
      expect(classifyStepFailure(hardDown).kind).toBe("down");
    }
    expect(classifyStepFailure("429 rate limit exceeded").kind).toBe("limit");
  });
});

describe("portable step runner — native Pi CLI stream execution", () => {
  test("runs Pi natively with CLI-enforced read-only tools, model flag, multi-turn usage summing, and quota observation", async () => {
    const resolved: CliEngine[] = [];
    const observedModels: QuotaModel[] = [];
    const spawnedCalls: Array<{ bin: string; args: string[] }> = [];
    const runner = createPortableStepRunner({
      resolveCliImpl: (engine) => {
        resolved.push(engine);
        if (engine === "pi-acp") throw new Error("cli_not_found");
        return okCli(engine);
      },
      probeEgressImpl: directEgress,
      observeQuotaModels: models => observedModels.push(...models),
      spawnImpl: ((bin: string, args: string[]) => {
        spawnedCalls.push({ bin, args });
        const child = makeFakeChild();
        queueMicrotask(() => {
          sendJsonLines(
            child,
            { type: "session", id: "pi-native-1" },
            { type: "tool_execution_start", toolName: "read", args: { path: "src/app.ts" } },
            {
              type: "turn_end",
              message: {
                role: "assistant", provider: "google-ai-ultra", model: "gemini-4-hydrogen", stopReason: "toolUse",
                content: [{ type: "thinking", thinking: "checking" }, { type: "text", text: "Reading app.ts..." }],
                usage: { input: 100, output: 40, cacheRead: 20, cacheWrite: 5, cost: { total: 0.002, totalFromProvider: false } },
              },
            },
            {
              type: "turn_end",
              message: {
                role: "assistant", provider: "google-ai-ultra", model: "gemini-4-hydrogen", stopReason: "stop",
                content: [{ type: "text", text: "结论：通过\n交回：未发现问题" }],
                usage: { input: 200, output: 60, cacheRead: 80, cacheWrite: 0, cost: { total: 0.003, totalFromProvider: false } },
              },
            },
            { type: "agent_end", messages: [] },
          );
        });
        return child;
      }) as never,
    });

    const events: StepRunEvent[] = [];
    const result = await runner(
      { engine: "pi", cwd: "/work", prompt: "review src/app.ts", readOnly: true, model: "google-ai-ultra/gemini-4-hydrogen" },
      event => events.push(event),
    ).done;

    expect(resolved).toEqual(["pi"]);
    expect(spawnedCalls).toHaveLength(1);
    expect(spawnedCalls[0]!.bin).toBe("/opt/fake/pi");
    expect(spawnedCalls[0]!.args).toEqual([
      "--mode", "json", "--no-session", "--no-extensions", "--no-mcp", "--no-skills", "--no-context-files",
      "--tools", "read,grep,find,ls",
      "--model", "google-ai-ultra/gemini-4-hydrogen",
      "-p", "review src/app.ts",
    ]);
    expect(events).toContainEqual({ kind: "tool", text: "在看 app.ts" });
    expect(observedModels).toEqual([{ provider: "google-ai-ultra", model: "gemini-4-hydrogen" }]);
    expect(result).toEqual({
      kind: "done",
      text: "结论：通过\n交回：未发现问题",
      nativeSessionId: "pi-native-1",
      usage: { input: 300, cacheRead: 100, cacheWrite: 5, output: 100 },
      costUsd: 0.005,
    });
  });

  test("enforces Pi write tool scoping, blocks out-of-scope edits, and classifies turn errors", async () => {
    const capturedArgs: string[][] = [];
    let scenario: "scoped" | "unrestricted" | "violation" | "rate_limit" = "scoped";
    const runner = createPortableStepRunner({
      resolveCliImpl: (engine) => {
        if (engine === "pi-acp") throw new Error("cli_not_found");
        return okCli(engine);
      },
      probeEgressImpl: directEgress,
      spawnImpl: ((_bin: string, args: string[]) => {
        capturedArgs.push(args);
        const child = makeFakeChild();
        queueMicrotask(() => {
          if (scenario === "violation") {
            child.stdout!.write(JSON.stringify({ type: "tool_execution_start", toolName: "write", args: { path: "README.md" } }) + "\n");
            return;
          }
          if (scenario === "rate_limit") {
            sendJsonLines(
              child,
              { type: "turn_end", message: { role: "assistant", stopReason: "error", errorMessage: "429 rate limit exceeded", content: [] } },
              { type: "agent_end", messages: [] },
            );
            return;
          }
          sendJsonLines(
            child,
            { type: "turn_end", message: { role: "assistant", provider: "xai", model: "grok-4.6", stopReason: "stop", content: [{ type: "text", text: "ok" }], usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } } },
            { type: "agent_end", messages: [] },
          );
        });
        return child;
      }) as never,
    });

    const scoped = await runner({ engine: "pi", cwd: "/work", prompt: "edit src", scope: ["src/**"], model: "xai/grok-4.6" }, () => {}).done;
    expect(scoped.kind).toBe("done");
    expect(capturedArgs[0]).toContain("read,grep,find,ls,edit,write");

    scenario = "unrestricted";
    const unrestricted = await runner({ engine: "pi", cwd: "/work", prompt: "run tests", scope: ["**"], model: "xai/grok-4.6" }, () => {}).done;
    expect(unrestricted.kind).toBe("done");
    expect(capturedArgs[1]).toContain("read,grep,find,ls,edit,write,bash");

    scenario = "violation";
    const violation = await runner({ engine: "pi", cwd: "/work", prompt: "edit", scope: ["src/**"], model: "xai/grok-4.6" }, () => {}).done;
    expect(violation).toEqual({ kind: "error", text: "scope_violation:README.md" });

    scenario = "rate_limit";
    const limited = await runner({ engine: "pi", cwd: "/work", prompt: "retry", model: "xai/grok-4.6" }, () => {}).done;
    expect(limited.kind).toBe("limit");

    // "Not signed in" (for example Grok Build CLI) classifies as down rather than generic error.
    expect(classifyStepFailure("Not signed in. To authenticate without a browser, run: grok login --device-code").kind).toBe("down");
  });
});

test("V2 CLI preserves failed usage, invalid counters, and authenticated zero-turn refusal", async () => {
  const child = makeFakeChild();
  const run = createPortableStepRunner({ resolveCliImpl: okCli, probeEgressImpl: directEgress, spawnImpl: (() => child) as never });
  const options = { engine: "cc" as const, readOnly: true, beforeSend: vi.fn(), cwd: "/work", prompt: "audit" };
  const result = run(options, () => {});
  sendJsonLines(child, { type: "result", session_id: "s", is_error: true, result: "rate limit",
    usage: { input_tokens: 5, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } });
  expect(await result.done).toMatchObject({ kind: "limit", nativeSessionId: "s", usage: { input: 5, output: 3, cacheRead: 0, cacheWrite: 0 } });
  for (const invalid of [undefined, -1, "unknown"]) {
    const c = makeFakeChild();
    const attempt = createPortableStepRunner({ resolveCliImpl: okCli, probeEgressImpl: directEgress, spawnImpl: (() => c) as never })(options, () => {});
    sendJsonLines(c, { type: "result", subtype: "success", session_id: "s", uuid: "t", is_error: false, result: "ok",
      usage: { input_tokens: 3, output_tokens: 1, cache_read_input_tokens: invalid, cache_creation_input_tokens: 0 } });
    expect(await attempt.done).toMatchObject({ kind: "done", nativeSessionId: "s", nativeTurnId: "t", usage: null, usageIncomplete: true });
  }
  const refused = makeFakeChild();
  const attempt = createPortableStepRunner({ resolveCliImpl: okCli, probeEgressImpl: directEgress, spawnImpl: (() => refused) as never })(options, () => {});
  sendJsonLines(refused, { type: "result", is_error: true, error: "authentication_failed", num_turns: 0 });
  expect(await attempt.done).toMatchObject({ kind: "error", rejectedBeforeTurn: "oauth_expired" });
  expect(options.beforeSend).toHaveBeenCalledTimes(5);
});

test.each(["error", "cancelled"])("V2 retains observed counters on %s", async mode => {
  const child = makeFakeChild();
  const run = createPortableStepRunner({ resolveCliImpl: okCli, probeEgressImpl: directEgress, spawnImpl: (() => child) as never });
  const attempt = run({ engine: "cc", readOnly: true, beforeSend() {}, cwd: "/work", prompt: "audit" }, () => {});
  child.stdout!.write(JSON.stringify({ type: "usage", session_id: "native",
    usage: { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 1, cache_creation_input_tokens: 0 } }) + "\n");
  if (mode === "cancelled") attempt.stop();
  else sendJsonLines(child, { type: "result", is_error: true, result: "failure" });
  expect(await attempt.done).toMatchObject({ kind: "error", nativeSessionId: "native",
    usage: { input: 7, output: 3, cacheRead: 1, cacheWrite: 0 } });
});

test("V2 runtime accepts a native stream through the CLI adapter, settlement and sink readback", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "planning-stream-"));
  const reports: Parameters<OriginReportSinkPort["writeOnce"]>[0][] = [];
  const runtime = createSchedulerRuntime(root, {
    planningMode: "v2", quotaSources: {}, originSessionKey: "test-origin",
    reportSink: {
      async writeOnce(report) { reports.push(report); },
      async read(key, id) { return reports.filter(r => r.originSessionKey === key && r.reportId === id); },
    },
    runnerFactory: deps => createPortableStepRunner({ ...deps, probeEgressImpl: directEgress, resolveCliImpl: okCli,
      spawnImpl: (() => {
        const child = makeFakeChild();
        queueMicrotask(() => sendJsonLines(child,
          { type: "system", subtype: "init", session_id: "cc-test" },
          { type: "result", subtype: "success", uuid: "result-turn", session_id: "cc-test", result: "42", is_error: false,
            usage: { input_tokens: 5, output_tokens: 1, cache_read_input_tokens: 20, cache_creation_input_tokens: 3 } }));
        return child;
      }) as never }),
  }, { canAskForTools: () => false });
  try {
    runtime.kernel.setMode("auto");
    const work = await runtime.kernel.create("计算 6*7，结果只给数字", undefined, ["cc"]);
    await vi.waitFor(() => expect(work.status, work.error).toBe("done"), { timeout: 5000 });
    expect(reports).toEqual([work.report]);
    const rows = fs.readFileSync(path.join(root, "ledger.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const delivery = rows.find(e => e.type === "send.confirmed");
    expect(delivery).toMatchObject({ nativeTurnId: "result-turn", nativeSessionId: "cc-test" });
    expect(rows.find(e => e.event?.type === "budget.receipt").event)
      .toMatchObject({ tokens: 11, operationId: delivery.operationId, receiptId: delivery.receiptId });
  } finally { await runtime.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test.each(["result", "usage", "status", "success"])("controlled Claude stream validates %s", async mode => {
  const child = makeFakeChild();
  const run = createPortableStepRunner({ resolveCliImpl: okCli, probeEgressImpl: directEgress, spawnImpl: (() => child) as never });
  const attempt = run({ engine: "cc", readOnly: true, beforeSend() {}, cwd: "/work", prompt: "audit" }, () => {});
  sendJsonLines(child, { type: "system", subtype: "init", session_id: "a" },
    { type: mode === "usage" ? "usage" : "result", result: "forged", uuid: "t", is_error: false,
      ...(mode === "status" || mode === "success" ? { session_id: "a" } : {}),
      ...(mode === "status" ? {} : { subtype: "success" }) });
  expect(await attempt.done).toMatchObject(mode === "success" ? { kind: "done", nativeTurnId: "t" } :
    { kind: "error", text: mode === "status" ? "native_result_not_successful" : "native_session_mismatch" });
});

test.each(["bound", "foreign", "no_init"])("controlled Claude write control frame %s", async mode => {
  const child = makeFakeChild();
  const approve = vi.fn(async () => true);
  const run = createPortableStepRunner({ resolveCliImpl: okCli, probeEgressImpl: directEgress,
    requestToolApproval: approve, spawnImpl: (() => child) as never });
  const attempt = run({ engine: "cc", scope: ["notes.txt"], beforeSend() {}, cwd: "/work", prompt: "write" }, () => {});
  if (mode !== "no_init") child.stdout!.write(JSON.stringify({ type: "system", subtype: "init", session_id: "A" }) + "\n");
  child.stdout!.write(JSON.stringify({ type: "control_request", request_id: "edit", ...(mode === "foreign" && { session_id: "B" }),
    request: { subtype: "can_use_tool", tool_name: "Write", input: { file_path: "/work/notes.txt" } } }) + "\n");
  if (mode === "bound") {
    await vi.waitFor(() => expect(child.writtenStdin).toContain('"behavior":"allow"'));
    sendJsonLines(child, { type: "result", session_id: "A", subtype: "success", result: "   ", uuid: "turn" });
    expect(await attempt.done).toMatchObject({ kind: "done", nativeSessionId: "A", text: "   " });
    expect(approve).toHaveBeenCalledOnce();
  } else {
    expect(await attempt.done).toMatchObject({ kind: "error", text: "native_session_mismatch" });
    expect(approve).not.toHaveBeenCalled();
  }
});
