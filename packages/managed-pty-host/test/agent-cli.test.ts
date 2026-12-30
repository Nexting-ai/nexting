import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import {
  encodeLengthPrefixed,
  LengthPrefixedDecoder,
  MANAGED_PTY_PROTOCOL_VERSION,
  ManagedPtyError,
} from "@nexting/managed-pty";
import {
  AgentRpcClient,
  MCP_TOOLS,
  parseAgentCliArgs,
  resolveAgentEnvConfig,
  resolveDaemonAuth,
  resolveDefaultHandle,
  resolveDefaultScope,
  runAgentCli,
  serveMcpStdio,
} from "../src/agent-cli/index.js";
import { ManagedPtyDaemon } from "../src/daemon.js";
import { writeDescriptorAtomic } from "../src/endpoint.js";

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BUILT_AGENT_CLI = path.resolve(THIS_DIR, "../dist/agent-cli/bin.js");

function makeIsolatedDir(label: string): string {
  const dir = path.join(tmpdir(), `agent-cli-${label}-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

test("parseAgentCliArgs handles subcommands, flags, inline values, optional booleans, and rejects unknown flags", () => {
  const parsed = parseAgentCliArgs([
    "--dir",
    "/tmp/d",
    "--json",
    "spawn",
    "--engine=codex",
    "--cwd",
    "/tmp/repo",
    "--handle",
    "worker-1",
    "--isolation",
    "share",
    "--base-ref",
    "origin/main",
    "--branch",
    "feat/x",
    "--access",
    "workspace_write",
    "--can-spawn-helpers",
    "--brief",
    "Do work",
  ]);
  assert.equal(parsed.command, "spawn");
  assert.equal(parsed.flags.dir, "/tmp/d");
  assert.equal(parsed.flags.json, true);
  assert.equal(parsed.flags.engine, "codex");
  assert.equal(parsed.flags.isolation, "share");
  assert.equal(parsed.flags["base-ref"], "origin/main");
  assert.equal(parsed.flags.branch, "feat/x");
  assert.equal(parsed.flags.access, "workspace_write");
  assert.equal(parsed.flags["can-spawn-helpers"], true);
  assert.equal(parsed.flags.brief, "Do work");

  const waitExplicitFalse = parseAgentCliArgs([
    "wait",
    "--since",
    "4",
    "--mentions-only",
    "false",
    "--timeout",
    "1500",
  ]);
  assert.equal(waitExplicitFalse.flags["mentions-only"], false);
  assert.equal(waitExplicitFalse.flags.since, "4");
  assert.equal(waitExplicitFalse.flags.timeout, "1500");

  const waitBareBool = parseAgentCliArgs(["wait", "--since", "2", "--mentions-only", "--json"]);
  assert.equal(waitBareBool.flags["mentions-only"], true);
  assert.equal(waitBareBool.flags.json, true);

  assert.throws(
    () => parseAgentCliArgs(["status", "--nonexistent"]),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_args",
  );
  assert.throws(
    () => parseAgentCliArgs(["post", "--summary"]),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_args",
  );
});

test("env auth resolution: NEXTING_MEMBER_TOKEN strictly uses scoped member auth and NEVER loads or falls back to root token", async () => {
  const dir = makeIsolatedDir("scoped-auth");
  const rootToken = randomBytes(32).toString("hex");
  const memberToken = randomBytes(32).toString("hex");
  const socketPath = path.join(dir, "pty.sock");

  // Write a real daemon.json containing a root token in the same directory
  writeDescriptorAtomic(path.join(dir, "daemon.json"), {
    protocolVersion: MANAGED_PTY_PROTOCOL_VERSION,
    daemonId: "daemon_mock_auth",
    pid: process.pid,
    startedAt: Date.now(),
    socketPath,
    token: rootToken,
  });

  // 1. Scoped member config
  const memberEnv: NodeJS.ProcessEnv = {
    NEXTING_MEMBER_TOKEN: memberToken,
    NEXTING_MANAGED_PTY_ID: "pty_worker99",
    NEXTING_WORKSPACE_ID: "bench-sec",
    NEXTING_MEMBER_HANDLE: "worker-sec",
    NEXTING_ACCESS_PROFILE: "read_only",
    NEXTING_MANAGED_PTY_DIR: dir,
  };
  const memberCfg = resolveAgentEnvConfig(memberEnv);
  assert.equal(memberCfg.authMode, "scoped_member");
  assert.equal(resolveDefaultScope(memberCfg), "ws:bench-sec");
  assert.equal(resolveDefaultHandle(memberCfg), "worker-sec");

  const memberAuth = resolveDaemonAuth(memberCfg);
  assert.equal(memberAuth.authMode, "scoped_member");
  assert.equal(memberAuth.scopedToken, memberToken);
  assert.equal(memberAuth.rootToken, undefined);

  // 2. Root fallback config (when NEXTING_MEMBER_TOKEN is absent)
  const rootCfg = resolveAgentEnvConfig({ NEXTING_MANAGED_PTY_DIR: dir });
  assert.equal(rootCfg.authMode, "root");
  assert.equal(resolveDefaultScope(rootCfg), "global-main");
  assert.equal(resolveDefaultHandle(rootCfg), "coordinator");

  const rootAuth = resolveDaemonAuth(rootCfg);
  assert.equal(rootAuth.authMode, "root");
  assert.equal(rootAuth.rootToken, rootToken);
  assert.equal(rootAuth.scopedToken, undefined);

  // 3. Wire-level verification: mock IPC server verifies hello carries ONLY scopedToken
  //    and exercises pty.get_ownership_tree + pty.cleanup_workspace + pty.stop with cleanup
  const seenFrames: Array<Record<string, unknown>> = [];
  const server = net.createServer((socket) => {
    const decoder = new LengthPrefixedDecoder();
    socket.on("data", (chunk) => {
      for (const raw of decoder.push(chunk)) {
        const msg = raw as Record<string, unknown>;
        seenFrames.push(msg);
        if (msg.type === "hello") {
          socket.write(
            encodeLengthPrefixed({
              type: "hello_ack",
              protocolVersion: MANAGED_PTY_PROTOCOL_VERSION,
              daemonId: "daemon_mock_auth",
              pid: process.pid,
              startedAt: Date.now(),
              principalRole: "member",
              actorPtyId: "pty_worker99",
              actorHandle: "worker-sec",
            }),
          );
        } else if (msg.type === "pty.get_ownership_tree") {
          socket.write(
            encodeLengthPrefixed({
              type: "ok",
              requestId: msg.requestId,
              data: {
                nodes: [
                  {
                    ptyId: "pty_worker99",
                    handle: "worker-sec",
                    rootWorkspaceId: "bench-sec",
                    accessProfile: "read_only",
                    canSpawnHelpers: false,
                    state: "running",
                    helperPtyIds: [],
                  },
                ],
                retiredHandles: {},
              },
            }),
          );
        } else if (msg.type === "pty.cleanup_workspace") {
          socket.write(
            encodeLengthPrefixed({
              type: "ok",
              requestId: msg.requestId,
              data: {
                ok: true,
                workspaceIsolationId: "wsi_abc",
                mode: "share",
                cleaned: true,
                status: "cleaned",
              },
            }),
          );
        }
      }
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve());
    });

    // Connect as scoped member and verify hello never transmits rootToken
    const client = await AgentRpcClient.connect(memberCfg);
    try {
      const tree = await client.getOwnershipTree("bench-sec");
      assert.equal(tree.nodes.length, 1);
      assert.equal(tree.nodes[0]!.handle, "worker-sec");
      const cleaned = await client.cleanupWorkspace({ workspaceIsolationId: "wsi_abc" });
      assert.equal(cleaned.cleaned, true);
    } finally {
      client.close();
    }

    const helloFrame = seenFrames.find((f) => f.type === "hello");
    assert.ok(helloFrame, "Expected hello frame on wire");
    assert.equal(helloFrame.scopedToken, memberToken);
    assert.equal(helloFrame.token, undefined);
    assert.notEqual(helloFrame.scopedToken, rootToken);

    // Also verify scoped member auth rejection never retries with root token
    const rejectServer = net.createServer((socket) => {
      const decoder = new LengthPrefixedDecoder();
      socket.on("data", (chunk) => {
        for (const raw of decoder.push(chunk)) {
          const msg = raw as Record<string, unknown>;
          if (msg.type === "hello") {
            socket.write(
              encodeLengthPrefixed({
                type: "error",
                code: "scoped_token_revoked",
                message: "Member token revoked",
              }),
            );
            socket.destroy();
          }
        }
      });
    });
    const rejectSock = path.join(dir, "reject.sock");
    await new Promise<void>((resolve, reject) => {
      rejectServer.once("error", reject);
      rejectServer.listen(rejectSock, () => resolve());
    });
    try {
      const rejectedCfg = resolveAgentEnvConfig(memberEnv, { socketPath: rejectSock });
      await assert.rejects(
        () => AgentRpcClient.connect(rejectedCfg),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "scoped_token_revoked",
      );
    } finally {
      await new Promise<void>((resolve) => rejectServer.close(() => resolve()));
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("live daemon round-trips for post, read, wait, status, scopes, spawn/stop, and skill subcommands", async () => {
  const dir = makeIsolatedDir("live-cli");
  const skillRoot = makeIsolatedDir("cli-skill-root");
  const bodyFilePath = path.join(dir, "large-body.md");
  const largeBody = "X".repeat(4800);
  writeFileSync(bodyFilePath, largeBody, "utf8");

  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  const invoke = async (argv: string[], extraEnv: NodeJS.ProcessEnv = {}) => {
    let out = "";
    let err = "";
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    stdout.on("data", (c) => {
      out += c.toString("utf8");
    });
    stderr.on("data", (c) => {
      err += c.toString("utf8");
    });
    const exitCode = await runAgentCli(argv, {
      env: { ...process.env, NEXTING_MANAGED_PTY_DIR: dir, ...extraEnv },
      stdout,
      stderr,
    });
    return { exitCode, stdout: out, stderr: err };
  };

  try {
    await daemon.start();

    // 1. post with --body-file (>4KB externalizes to artifact)
    const postRes = await invoke(
      [
        "post",
        "--to",
        "worker-a,worker-b",
        "--kind",
        "brief",
        "--summary",
        "Investigate latency spike",
        "--body-file",
        bodyFilePath,
        "--refs",
        "#0",
        "--idempotency-key",
        "brief-001",
        "--json",
      ],
      { NEXTING_WORKSPACE_ID: "bench-live" },
    );
    assert.equal(postRes.exitCode, 0, postRes.stderr);
    const posted = JSON.parse(postRes.stdout) as {
      event: { seq: number; payloadRef?: string; scopeId: string };
      deduplicated: boolean;
    };
    assert.equal(posted.event.seq, 1);
    assert.equal(posted.event.scopeId, "ws:bench-live");
    assert.equal(posted.event.payloadRef, "artifacts/1.md");
    assert.equal(posted.deduplicated, false);

    // 2. read compact vs --include-artifacts and --seqs #1
    const readCompact = await invoke(
      ["read", "--since", "0", "--json"],
      { NEXTING_WORKSPACE_ID: "bench-live" },
    );
    assert.equal(readCompact.exitCode, 0, readCompact.stderr);
    const compactData = JSON.parse(readCompact.stdout) as {
      events: Array<{ seq: number; body?: string }>;
    };
    assert.equal(compactData.events.length, 1);
    assert.equal(compactData.events[0]!.body, undefined);

    const readHydrated = await invoke(
      ["read", "--seqs", "#1", "--include-artifacts", "--json"],
      { NEXTING_WORKSPACE_ID: "bench-live" },
    );
    assert.equal(readHydrated.exitCode, 0, readHydrated.stderr);
    const hydratedData = JSON.parse(readHydrated.stdout) as {
      events: Array<{ seq: number; body?: string }>;
    };
    assert.equal(hydratedData.events[0]!.body, largeBody);

    // 3. concurrent wait woken by a follow-up post
    const waitPromise = invoke(
      [
        "wait",
        "--since",
        "1",
        "--handle",
        "worker-a",
        "--mentions-only",
        "true",
        "--timeout",
        "4000",
        "--json",
      ],
      { NEXTING_WORKSPACE_ID: "bench-live" },
    );
    await wait(30);

    const followUp = await invoke(
      [
        "post",
        "--to",
        "worker-a",
        "--kind",
        "msg",
        "--summary",
        "Ping worker-a",
        "--refs",
        "#1",
        "--json",
      ],
      { NEXTING_WORKSPACE_ID: "bench-live" },
    );
    assert.equal(followUp.exitCode, 0, followUp.stderr);

    const waitRes = await waitPromise;
    assert.equal(waitRes.exitCode, 0, waitRes.stderr);
    const waited = JSON.parse(waitRes.stdout) as {
      woke: boolean;
      events: Array<{ seq: number; summary: string }>;
    };
    assert.equal(waited.woke, true);
    assert.equal(waited.events.length, 1);
    assert.equal(waited.events[0]!.seq, 2);
    assert.equal(waited.events[0]!.summary, "Ping worker-a");

    // 4. status + scopes
    const statusRes = await invoke(["status", "--scope", "ws:bench-live", "--json"]);
    assert.equal(statusRes.exitCode, 0, statusRes.stderr);
    const st = JSON.parse(statusRes.stdout) as { scope: { headSeq: number } };
    assert.equal(st.scope.headSeq, 2);

    const scopesRes = await invoke(["scopes", "--json"]);
    assert.equal(scopesRes.exitCode, 0, scopesRes.stderr);
    const scopes = JSON.parse(scopesRes.stdout) as {
      index: { scopes: Array<{ scopeId: string }> };
    };
    assert.equal(scopes.index.scopes.some((s) => s.scopeId === "ws:bench-live"), true);

    // 5. spawn shell with --brief + stop by handle
    const spawnRes = await invoke(
      [
        "spawn",
        "--engine",
        "shell",
        "--cwd",
        dir,
        "--handle",
        "helper-sh",
        "--brief",
        "Stand by for checks",
        "--scope",
        "ws:bench-live",
        "--json",
      ],
      { NEXTING_WORKSPACE_ID: "bench-live" },
    );
    assert.equal(spawnRes.exitCode, 0, spawnRes.stderr);
    const spawned = JSON.parse(spawnRes.stdout) as {
      pty: { ptyId: string };
      briefEvent?: { seq: number; to: string[] };
    };
    assert.ok(spawned.pty.ptyId.startsWith("pty_"));
    assert.equal(spawned.briefEvent?.seq, 3);
    assert.deepEqual(spawned.briefEvent?.to, ["helper-sh"]);

    const stopRes = await invoke(["stop", "helper-sh", "--scope", "ws:bench-live", "--json"]);
    assert.equal(stopRes.exitCode, 0, stopRes.stderr);
    const stopped = JSON.parse(stopRes.stdout) as { ptyId: string; state: string };
    assert.equal(stopped.ptyId, spawned.pty.ptyId);

    // 6. skill subcommand (status -> install -> uninstall) via CLI
    const skStatus0 = await invoke([
      "skill",
      "status",
      "--target",
      "codex",
      "--root",
      skillRoot,
      "--json",
    ]);
    assert.equal(skStatus0.exitCode, 0, skStatus0.stderr);
    assert.equal((JSON.parse(skStatus0.stdout) as { installed: boolean }).installed, false);

    const skInstall = await invoke([
      "skill",
      "install",
      "--target",
      "codex",
      "--root",
      skillRoot,
      "--json",
    ]);
    assert.equal(skInstall.exitCode, 0, skInstall.stderr);
    assert.equal((JSON.parse(skInstall.stdout) as { wrote: boolean }).wrote, true);

    const skUninstall = await invoke([
      "skill",
      "uninstall",
      "--target",
      "codex",
      "--root",
      skillRoot,
      "--json",
    ]);
    assert.equal(skUninstall.exitCode, 0, skUninstall.stderr);
    assert.equal((JSON.parse(skUninstall.stdout) as { dirRemoved: boolean }).dirRemoved, true);

    // 7. Built bin.js smoke check via real child process
    if (existsSync(BUILT_AGENT_CLI)) {
      const { stdout } = await execFileAsync(
        process.execPath,
        [BUILT_AGENT_CLI, "scopes", "--dir", dir, "--json"],
        { encoding: "utf8", timeout: 5_000 },
      );
      const parsedBin = JSON.parse(stdout) as { index: { scopes: unknown[] } };
      assert.ok(parsedBin.index.scopes.length >= 1);
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
    rmSync(skillRoot, { recursive: true, force: true });
  }
});

test("live stdio MCP server: initialize, tools/list (11 tools), and tools/call (nexting_post -> nexting_read -> nexting_wait)", async () => {
  const dir = makeIsolatedDir("live-mcp");
  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    await daemon.start();

    const envConfig = resolveAgentEnvConfig({
      NEXTING_MANAGED_PTY_DIR: dir,
      NEXTING_WORKSPACE_ID: "bench-mcp",
    });

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const responses: Array<Record<string, unknown>> = [];
    let lineBuf = "";

    stdout.on("data", (chunk) => {
      lineBuf += chunk.toString("utf8");
      let idx: number;
      while ((idx = lineBuf.indexOf("\n")) >= 0) {
        const line = lineBuf.slice(0, idx).trim();
        lineBuf = lineBuf.slice(idx + 1);
        if (line) responses.push(JSON.parse(line) as Record<string, unknown>);
      }
    });

    const waitForResponse = async (id: number, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = responses.find((r) => r.id === id);
        if (found) return found;
        await wait(15);
      }
      throw new Error(`Timed out waiting for MCP response id=${id}`);
    };

    const serverDone = serveMcpStdio({ envConfig, input: stdin, output: stdout });

    // 1. initialize + notifications/initialized
    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", clientInfo: { name: "test", version: "1.0" } },
      })}\n`,
    );
    const initResp = await waitForResponse(1);
    const initResult = initResp.result as {
      protocolVersion: string;
      serverInfo: { name: string };
      capabilities: { tools: Record<string, unknown> };
    };
    assert.equal(initResult.protocolVersion, "2024-11-05");
    assert.equal(initResult.serverInfo.name, "nexting-agent");
    assert.ok(initResult.capabilities.tools);

    // Notification produces no response
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

    // 2. tools/list returns all 11 thin agent tools with standard MCP annotations
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
    const listResp = await waitForResponse(2);
    const tools = (
      listResp.result as {
        tools: Array<{
          name: string;
          annotations?: {
            title?: string;
            readOnlyHint?: boolean;
            destructiveHint?: boolean;
            idempotentHint?: boolean;
            openWorldHint?: boolean;
          };
        }>;
      }
    ).tools;
    assert.equal(tools.length, 11);
    assert.deepEqual(
      tools.map((t) => t.name),
      MCP_TOOLS.map((t) => t.name),
    );
    const byName = new Map(tools.map((t) => [t.name, t.annotations]));
    for (const tool of tools) {
      assert.ok(tool.annotations, `Expected MCP annotations on ${tool.name}`);
      assert.equal(typeof tool.annotations.title, "string");
      assert.equal(tool.annotations.openWorldHint, false, `${tool.name} must be closed-world`);
    }
    for (const roTool of [
      "nexting_read",
      "nexting_resolve",
      "nexting_wait",
      "nexting_status",
      "nexting_tree",
    ]) {
      assert.deepEqual(byName.get(roTool), {
        title: byName.get(roTool)?.title,
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }
    for (const additiveTool of ["nexting_post", "nexting_spawn", "nexting_wake", "nexting_send"]) {
      assert.deepEqual(byName.get(additiveTool), {
        title: byName.get(additiveTool)?.title,
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      });
    }
    for (const destructiveTool of ["nexting_stop", "nexting_cleanup"]) {
      assert.deepEqual(byName.get(destructiveTool), {
        title: byName.get(destructiveTool)?.title,
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      });
    }

    // 3. tools/call nexting_post
    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "nexting_post",
          arguments: {
            to: ["worker-mcp"],
            kind: "brief",
            summary: "Check MCP flow",
            body: "Detailed MCP instructions",
            refs: ["#0"],
          },
        },
      })}\n`,
    );
    const postResp = await waitForResponse(3);
    const postResult = postResp.result as {
      isError: boolean;
      content: Array<{ text: string }>;
    };
    assert.equal(postResult.isError, false);
    const postedPayload = JSON.parse(postResult.content[0]!.text) as {
      event: { seq: number; summary: string };
    };
    assert.equal(postedPayload.event.seq, 1);
    assert.equal(postedPayload.event.summary, "Check MCP flow");

    // 4. tools/call nexting_read
    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "nexting_read",
          arguments: { since: 0 },
        },
      })}\n`,
    );
    const readResp = await waitForResponse(4);
    const readResult = readResp.result as {
      isError: boolean;
      content: Array<{ text: string }>;
    };
    assert.equal(readResult.isError, false);
    const readPayload = JSON.parse(readResult.content[0]!.text) as {
      headSeq: number;
      events: Array<{ seq: number; body?: string }>;
    };
    assert.equal(readPayload.headSeq, 1);
    assert.equal(readPayload.events[0]!.body, "Detailed MCP instructions");

    // 5. Concurrent tools/call nexting_wait woken by tools/call nexting_post
    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "nexting_wait",
          arguments: {
            since: 1,
            handle: "worker-mcp",
            mentionsOnly: true,
            timeoutMs: 4000,
          },
        },
      })}\n`,
    );
    await wait(30);

    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "nexting_post",
          arguments: {
            to: ["worker-mcp"],
            kind: "msg",
            summary: "Wake up via MCP",
          },
        },
      })}\n`,
    );

    const waitResp = await waitForResponse(5);
    const waitResult = waitResp.result as {
      isError: boolean;
      content: Array<{ text: string }>;
    };
    assert.equal(waitResult.isError, false);
    const waitPayload = JSON.parse(waitResult.content[0]!.text) as {
      woke: boolean;
      events: Array<{ seq: number; summary: string }>;
    };
    assert.equal(waitPayload.woke, true);
    assert.equal(waitPayload.events[0]!.seq, 2);
    assert.equal(waitPayload.events[0]!.summary, "Wake up via MCP");

    // Also test spawned process stdio MCP with Content-Length framing if built
    stdin.end();
    await serverDone;

    if (existsSync(BUILT_AGENT_CLI)) {
      const child = spawn(process.execPath, [BUILT_AGENT_CLI, "mcp", "--dir", dir], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      let outBuf = "";
      child.stdout.on("data", (c: Buffer) => {
        outBuf += c.toString("utf8");
      });
      const reqJson = JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list" });
      child.stdin.write(`Content-Length: ${Buffer.byteLength(reqJson, "utf8")}\r\n\r\n${reqJson}`);
      child.stdin.end();
      const exitCode = await new Promise<number | null>((resolve) => {
        child.once("close", (code) => resolve(code));
      });
      assert.equal(exitCode, 0);
      assert.match(outBuf, /^Content-Length:\s*\d+\r\n\r\n/);
      const bodyStr = outBuf.split("\r\n\r\n")[1]!;
      const bodyObj = JSON.parse(bodyStr) as { id: number; result: { tools: unknown[] } };
      assert.equal(bodyObj.id, 99);
      assert.equal(bodyObj.result.tools.length, 11);
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wire contract: spawn (isolation+ownership+read_only), stop (--cleanup-workspace --force), cleanup (ptyId+isolationId), and MCP error responses", async () => {
  const dir = makeIsolatedDir("wire-contract");
  const memberToken = randomBytes(32).toString("hex");
  const socketPath = path.join(dir, "pty.sock");
  const captured: Array<Record<string, unknown>> = [];

  const server = net.createServer((socket) => {
    const decoder = new LengthPrefixedDecoder();
    socket.on("data", (chunk) => {
      for (const raw of decoder.push(chunk)) {
        const msg = raw as Record<string, unknown>;
        captured.push(msg);
        if (msg.type === "hello") {
          socket.write(
            encodeLengthPrefixed({
              type: "hello_ack",
              protocolVersion: MANAGED_PTY_PROTOCOL_VERSION,
              daemonId: "daemon_wire",
              pid: process.pid,
              startedAt: Date.now(),
              principalRole: "member",
              actorPtyId: "pty_parent1",
              actorHandle: "lead-1",
            }),
          );
        } else if (msg.type === "pty.launch_session") {
          socket.write(
            encodeLengthPrefixed({
              type: "ok",
              requestId: msg.requestId,
              data: {
                created: true,
                reused: false,
                attachmentStyle: "at",
                workspaceIsolation: {
                  workspaceIsolationId: "wsi_rev1",
                  mode: "share",
                  requestedCwd: msg.cwd,
                  resolvedCwd: msg.cwd,
                  provisionedAt: Date.now(),
                  status: "active",
                  ownerPtyId: "pty_rev1",
                },
                summary: {
                  ptyId: "pty_rev1",
                  command: "codex",
                  args: [],
                  cwd: msg.cwd,
                  cols: 120,
                  rows: 36,
                  state: "running",
                  createdAt: Date.now(),
                  exitCode: null,
                  signal: null,
                  offset: "0",
                  controlEpoch: "0",
                  controllerId: null,
                  viewerCount: 0,
                  observerCount: 0,
                  metadata: {
                    engine: "codex",
                    label: "reviewer-1",
                    workspaceId: "ws-wire",
                    ownership: {
                      handle: "reviewer-1",
                      accessProfile: "read_only",
                      canSpawnHelpers: false,
                      createdAt: Date.now(),
                    },
                  },
                },
              },
            }),
          );
        } else if (msg.type === "pty.list") {
          socket.write(
            encodeLengthPrefixed({
              type: "ok",
              requestId: msg.requestId,
              data: {
                sessions: [
                  {
                    ptyId: "pty_rev1",
                    command: "codex",
                    args: [],
                    cwd: dir,
                    cols: 120,
                    rows: 36,
                    state: "running",
                    createdAt: Date.now(),
                    exitCode: null,
                    signal: null,
                    offset: "0",
                    controlEpoch: "0",
                    controllerId: null,
                    viewerCount: 0,
                    observerCount: 0,
                    metadata: {
                      ownership: {
                        handle: "reviewer-1",
                        accessProfile: "read_only",
                        canSpawnHelpers: false,
                        createdAt: Date.now(),
                      },
                    },
                  },
                ],
              },
            }),
          );
        } else if (msg.type === "pty.stop") {
          socket.write(
            encodeLengthPrefixed({
              type: "ok",
              requestId: msg.requestId,
              data: {
                ptyId: msg.ptyId,
                command: "codex",
                args: [],
                cwd: dir,
                cols: 120,
                rows: 36,
                state: "exited",
                createdAt: Date.now(),
                exitCode: 0,
                signal: null,
                offset: "0",
                controlEpoch: "0",
                controllerId: null,
                viewerCount: 0,
                observerCount: 0,
                metadata: {},
                orphanedHelperPtyIds: ["pty_orphan1"],
                workspaceCleanup: {
                  ok: true,
                  workspaceIsolationId: "wsi_rev1",
                  mode: "share",
                  cleaned: true,
                  status: "cleaned",
                },
              },
            }),
          );
        } else if (msg.type === "pty.cleanup_workspace") {
          socket.write(
            encodeLengthPrefixed({
              type: "ok",
              requestId: msg.requestId,
              data: {
                ok: true,
                workspaceIsolationId: msg.workspaceIsolationId ?? "wsi_from_pty",
                mode: "branch",
                cleaned: true,
                status: "cleaned",
              },
            }),
          );
        }
      }
    });
  });

  const env: NodeJS.ProcessEnv = {
    NEXTING_MEMBER_TOKEN: memberToken,
    NEXTING_MANAGED_PTY_ID: "pty_parent1",
    NEXTING_WORKSPACE_ID: "ws-wire",
    NEXTING_MEMBER_HANDLE: "lead-1",
    NEXTING_MANAGED_PTY_DIR: dir,
  };

  const runCli = async (argv: string[]) => {
    let out = "";
    let err = "";
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    stdout.on("data", (c) => {
      out += c.toString("utf8");
    });
    stderr.on("data", (c) => {
      err += c.toString("utf8");
    });
    const code = await runAgentCli(argv, { env, stdout, stderr });
    return { code, stdout: out, stderr: err };
  };

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => resolve());
    });

    // 1. spawn with isolation + ownership + read_only (readable output)
    const spawned = await runCli([
      "spawn",
      "--engine",
      "codex",
      "--cwd",
      dir,
      "--handle",
      "reviewer-1",
      "--isolation",
      "share",
      "--base-ref",
      "origin/main",
      "--branch",
      "feat/audit",
      "--access",
      "read_only",
      "--can-spawn-helpers",
    ]);
    assert.equal(spawned.code, 0, spawned.stderr);
    assert.match(spawned.stdout, /Spawned pty_rev1/);
    assert.match(spawned.stdout, /isolation=share id=wsi_rev1/);

    const launchMsg = captured.find((m) => m.type === "pty.launch_session");
    assert.ok(launchMsg);
    assert.equal(launchMsg.permissionMode, "read-only");
    assert.deepEqual(launchMsg.workspaceIsolation, {
      mode: "share",
      baseRef: "origin/main",
      branchName: "feat/audit",
      label: "reviewer-1",
    });
    assert.deepEqual(launchMsg.ownership, {
      handle: "reviewer-1",
      rootWorkspaceId: "ws-wire",
      accessProfile: "read_only",
      canSpawnHelpers: true,
    });

    // 2. stop by handle with --cleanup-workspace --force reports orphanedHelperPtyIds
    const stopped = await runCli(["stop", "reviewer-1", "--cleanup-workspace", "--force"]);
    assert.equal(stopped.code, 0, stopped.stderr);
    assert.match(stopped.stdout, /orphanedHelperPtyIds=\[pty_orphan1\]/);
    const stopMsg = captured.find((m) => m.type === "pty.stop");
    assert.ok(stopMsg);
    assert.equal(stopMsg.ptyId, "pty_rev1");
    assert.equal(stopMsg.cleanupWorkspace, true);
    assert.equal(stopMsg.forceCleanupWorkspace, true);

    // 3. cleanup by ptyId and by workspaceIsolationId
    const cleanByPty = await runCli(["cleanup", "pty_rev1", "--force", "--json"]);
    assert.equal(cleanByPty.code, 0, cleanByPty.stderr);
    const cleanById = await runCli(["cleanup", "wsi_custom", "--json"]);
    assert.equal(cleanById.code, 0, cleanById.stderr);

    const cleanupMsgs = captured.filter((m) => m.type === "pty.cleanup_workspace");
    assert.equal(cleanupMsgs.length, 2);
    assert.equal(cleanupMsgs[0]!.ptyId, "pty_rev1");
    assert.equal(cleanupMsgs[0]!.force, true);
    assert.equal(cleanupMsgs[1]!.workspaceIsolationId, "wsi_custom");

    // 4. MCP protocol error responses (unknown method, unknown tool, invalid tool params)
    const envConfig = resolveAgentEnvConfig(env);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const mcpLines: Array<Record<string, unknown>> = [];
    let buf = "";
    stdout.on("data", (c) => {
      buf += c.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) mcpLines.push(JSON.parse(line) as Record<string, unknown>);
      }
    });
    const done = serveMcpStdio({ envConfig, input: stdin, output: stdout });
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 10, method: "does/not/exist" })}\n`);
    stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "no_such_tool", arguments: {} } })}\n`,
    );
    stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "nexting_wait", arguments: {} } })}\n`,
    );
    stdin.end();
    await done;

    assert.equal((mcpLines.find((m) => m.id === 10)?.error as { code: number }).code, -32601);
    assert.equal((mcpLines.find((m) => m.id === 11)?.error as { code: number }).code, -32602);
    const errCall = mcpLines.find((m) => m.id === 12)?.result as {
      isError: boolean;
      content: Array<{ text: string }>;
    };
    assert.equal(errCall.isError, true);
    assert.match(errCall.content[0]!.text, /missing_args/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R1 #5 P1 & P2 regressions: spawn --workspace-id --brief scope alignment, unnamed member hello_ack actorHandle post/wait, handshake EOF rejection, and MCP header order/cap + args schema", async () => {
  const dir = makeIsolatedDir("r1-cli");
  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  const invoke = async (argv: string[], extraEnv: NodeJS.ProcessEnv = {}) => {
    let out = "";
    let err = "";
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    stdout.on("data", (c) => {
      out += c.toString("utf8");
    });
    stderr.on("data", (c) => {
      err += c.toString("utf8");
    });
    const exitCode = await runAgentCli(argv, {
      env: { ...process.env, NEXTING_MANAGED_PTY_DIR: dir, ...extraEnv },
      stdout,
      stderr,
    });
    return { exitCode, stdout: out, stderr: err };
  };

  try {
    await daemon.start();

    // A scoped worker cannot read global-main or an unrelated workspace.
    // Reject an undeliverable brief before starting a process.
    for (const flags of [[], ["--workspace-id", "bench-a", "--scope", "ws:bench-b"]]) {
      const mismatch = await invoke(
        ["spawn", "--engine", "shell", "--cwd", dir, "--handle", "bad-scope",
          "--brief", "Do not send", ...flags, "--json"],
        { NEXTING_WORKSPACE_ID: "" },
      );
      assert.notEqual(mismatch.exitCode, 0);
      assert.equal(daemon.manager.list({ includeExited: true }).length, 0);
    }

    // 1. Root runs `spawn --workspace-id bench-ws-align --brief "..."` WITHOUT NEXTING_WORKSPACE_ID:
    //    brief MUST be routed to "ws:bench-ws-align", NEVER "global-main"!
    const spawnBrief = await invoke(
      [
        "spawn",
        "--engine",
        "shell",
        "--cwd",
        dir,
        "--workspace-id",
        "bench-ws-align",
        "--handle",
        "worker-ws",
        "--brief",
        "Work strictly inside ws:bench-ws-align",
        "--json",
      ],
      { NEXTING_WORKSPACE_ID: "", NEXTING_MEMBER_HANDLE: "" },
    );
    assert.equal(spawnBrief.exitCode, 0, spawnBrief.stderr);
    const spawnedData = JSON.parse(spawnBrief.stdout) as {
      pty: { ptyId: string };
      scopeId?: string;
      briefEvent?: { seq: number; scopeId: string; to: string[] };
    };
    assert.equal(spawnedData.scopeId, "ws:bench-ws-align");
    assert.equal(spawnedData.briefEvent?.scopeId, "ws:bench-ws-align");
    assert.deepEqual(spawnedData.briefEvent?.to, ["worker-ws"]);

    // Verify global-main has 0 events
    const globalRead = await invoke(["read", "--scope", "global-main", "--since", "0", "--json"]);
    assert.equal(globalRead.exitCode, 0, globalRead.stderr);
    assert.equal((JSON.parse(globalRead.stdout) as { events: unknown[] }).events.length, 0);

    await invoke(["stop", spawnedData.pty.ptyId, "--json"]);

    // 2. Unnamed member (no explicit ownership.handle) connects with scopedToken:
    //    hello_ack returns authoritative derived actorHandle ("shell-<suffix>"),
    //    and `post` / `wait` WITHOUT --handle or NEXTING_MEMBER_HANDLE succeed cleanly!
    const rootCfg = resolveAgentEnvConfig({ NEXTING_MANAGED_PTY_DIR: dir });
    const rootClient = await AgentRpcClient.connect(rootCfg);
    let unnamedPtyId: string;
    try {
      // Spawn unnamed shell via daemon with workspaceId but NO ownership.handle
      const res = await rootClient.spawnPty({
        command: process.platform === "win32" ? "cmd.exe" : "/bin/sh",
        args: process.platform === "win32" ? ["/c", "ping -n 5 127.0.0.1"] : ["-c", "sleep 30"],
        cwd: dir,
        ownership: { rootWorkspaceId: "bench-unnamed", accessProfile: "workspace_write" },
        metadata: { engine: "shell", workspaceId: "bench-unnamed" },
      });
      unnamedPtyId = res.ptyId;
    } finally {
      rootClient.close();
    }

    // Grab the issued member token via daemon's internal ownershipAuth or spawn a custom daemon with mock spawner.
    // Let's verify using a mock spawner daemon to capture NEXTING_MEMBER_TOKEN cleanly!
    const dir2 = makeIsolatedDir("r1-member");
    let capturedMemberToken = "";
    const daemon2 = new ManagedPtyDaemon({
      dir: dir2,
      reconcileIntervalMs: 0,
      foregroundSweepIntervalMs: 0,
      boardStallCheckIntervalMs: 0,
      spawnPty: (opts) => {
        capturedMemberToken = opts.envOverrides?.NEXTING_MEMBER_TOKEN ?? "";
        let exitCb: ((e: { exitCode: number | null; signal: string | null }) => void) | undefined;
        return {
          pid: 55101,
          onData() {},
          onExit(cb) {
            exitCb = cb;
          },
          write() {},
          resize() {},
          kill() {
            exitCb?.({ exitCode: 0, signal: null });
          },
        };
      },
    });
    try {
      await daemon2.start();
      const rc2 = await AgentRpcClient.connect(resolveAgentEnvConfig({ NEXTING_MANAGED_PTY_DIR: dir2 }));
      let memberPtyId = "";
      try {
        const spawnedUnnamed = await rc2.spawnPty({
          command: "/bin/sh",
          cwd: dir2,
          ownership: { rootWorkspaceId: "bench-unnamed2", accessProfile: "workspace_write" },
          metadata: { engine: "codex", workspaceId: "bench-unnamed2" },
        });
        memberPtyId = spawnedUnnamed.ptyId;
      } finally {
        rc2.close();
      }

      assert.ok(capturedMemberToken.length > 0, "expected member token injected into child env");
      const expectedDerived = `codex-${memberPtyId.replace(/^pty_/, "").slice(0, 16)}`;

      // Member connects WITHOUT NEXTING_MEMBER_HANDLE -> hello_ack MUST provide authoritative actorHandle!
      const memberEnv: NodeJS.ProcessEnv = {
        NEXTING_MANAGED_PTY_DIR: dir2,
        NEXTING_MEMBER_TOKEN: capturedMemberToken,
        NEXTING_MANAGED_PTY_ID: memberPtyId,
        NEXTING_WORKSPACE_ID: "bench-unnamed2",
      };
      const memberClient = await AgentRpcClient.connect(resolveAgentEnvConfig(memberEnv));
      try {
        assert.equal(memberClient.helloAck?.actorHandle, expectedDerived);
      } finally {
        memberClient.close();
      }

      // CLI `post` & `wait` as unnamed member WITHOUT --handle succeed with authoritative handle!
      let postOut = "";
      let postErr = "";
      const pOut = new PassThrough();
      const pErr = new PassThrough();
      pOut.on("data", (c) => (postOut += c.toString("utf8")));
      pErr.on("data", (c) => (postErr += c.toString("utf8")));
      const postCode = await runAgentCli(
        ["post", "--to", "next", "--kind", "done", "--summary", "Unnamed member update", "--json"],
        { env: memberEnv, stdout: pOut, stderr: pErr },
      );
      assert.equal(postCode, 0, postErr);
      const postedObj = JSON.parse(postOut) as { event: { author: { handle: string }; seq: number } };
      assert.equal(postedObj.event.author.handle, expectedDerived);

      let waitOut = "";
      let waitErr = "";
      const wOut = new PassThrough();
      const wErr = new PassThrough();
      wOut.on("data", (c) => (waitOut += c.toString("utf8")));
      wErr.on("data", (c) => (waitErr += c.toString("utf8")));
      const waitCode = await runAgentCli(
        ["wait", "--since", String(postedObj.event.seq), "--timeout", "50", "--json"],
        { env: memberEnv, stdout: wOut, stderr: wErr },
      );
      assert.equal(waitCode, 0, waitErr);
      assert.equal((JSON.parse(waitOut) as { timedOut: boolean }).timedOut, true);
    } finally {
      await daemon2.stop();
      rmSync(dir2, { recursive: true, force: true });
    }
    await invoke(["stop", unnamedPtyId, "--json"]);

    // 3. Handshake EOF before hello_ack MUST immediately reject with connection_closed (never hang!)
    const eofSock = path.join(dir, "eof-handshake.sock");
    const eofServer = net.createServer((socket) => {
      socket.once("data", () => {
        // Close cleanly before sending hello_ack
        socket.end();
      });
    });
    await new Promise<void>((resolve, reject) => {
      eofServer.once("error", reject);
      eofServer.listen(eofSock, () => resolve());
    });
    try {
      const eofCfg = resolveAgentEnvConfig(
        { NEXTING_MANAGED_PTY_DIR: dir, NEXTING_MEMBER_TOKEN: "dummy-tok" },
        { socketPath: eofSock },
      );
      const started = Date.now();
      await assert.rejects(
        () => AgentRpcClient.connect(eofCfg, { connectTimeoutMs: 4_000 }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "connection_closed",
      );
      assert.ok(Date.now() - started < 2_000, "EOF rejection must settle immediately without waiting for timeout");
    } finally {
      await new Promise<void>((resolve) => eofServer.close(() => resolve()));
    }

    // 4. MCP P2: Content-Type before Content-Length, oversized header (>16 KiB) rejection, and nexting_spawn `args` schema
    const spawnTool = MCP_TOOLS.find((t) => t.name === "nexting_spawn");
    const spawnProps = (spawnTool?.inputSchema as { properties?: Record<string, unknown> })?.properties;
    assert.ok(spawnProps && "args" in spawnProps, "nexting_spawn inputSchema must include args");

    const envConfig = resolveAgentEnvConfig({ NEXTING_MANAGED_PTY_DIR: dir });
    const mcpIn = new PassThrough();
    const mcpOut = new PassThrough();
    let rawMcpOut = "";
    mcpOut.on("data", (c) => (rawMcpOut += c.toString("utf8")));
    const mcpDone = serveMcpStdio({ envConfig, input: mcpIn, output: mcpOut });

    // Content-Type header BEFORE Content-Length header
    const pingPayload = JSON.stringify({ jsonrpc: "2.0", id: 77, method: "ping" });
    mcpIn.write(
      `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(pingPayload, "utf8")}\r\n\r\n${pingPayload}`,
    );
    await wait(30);
    assert.match(rawMcpOut, /"id":77/);

    // Oversized unterminated header (>16 KiB) produces -32700 parse error cleanly
    mcpIn.write(`Content-Type: ${"x".repeat(17 * 1024)}`);
    await wait(30);
    assert.match(rawMcpOut, /"code":-32700/);
    assert.match(rawMcpOut, /header exceeds maximum byte limit/i);

    mcpIn.end();
    await mcpDone;
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bug #5 fail-closed auth: member env markers without valid NEXTING_MEMBER_TOKEN reject with missing_member_token and NEVER fall back to daemon.json root token", () => {
  const dir = makeIsolatedDir("failclosed-member-auth");
  const rootToken = randomBytes(32).toString("hex");
  const socketPath = path.join(dir, "pty.sock");

  writeDescriptorAtomic(path.join(dir, "daemon.json"), {
    protocolVersion: MANAGED_PTY_PROTOCOL_VERSION,
    daemonId: "daemon_root_only",
    pid: process.pid,
    startedAt: Date.now(),
    socketPath,
    token: rootToken,
  });

  try {
    const memberEnvCases: Array<{ label: string; env: NodeJS.ProcessEnv }> = [
      {
        label: "NEXTING_MANAGED_PTY_ID without token",
        env: { NEXTING_MANAGED_PTY_DIR: dir, NEXTING_MANAGED_PTY_ID: "pty_worker1" },
      },
      {
        label: "NEXTING_MEMBER_HANDLE without token",
        env: { NEXTING_MANAGED_PTY_DIR: dir, NEXTING_MEMBER_HANDLE: "worker-1" },
      },
      {
        label: "NEXTING_ACCESS_PROFILE without token",
        env: { NEXTING_MANAGED_PTY_DIR: dir, NEXTING_ACCESS_PROFILE: "read_only" },
      },
      {
        label: "unrecognized NEXTING_ACCESS_PROFILE without token",
        env: { NEXTING_MANAGED_PTY_DIR: dir, NEXTING_ACCESS_PROFILE: "custom_profile" },
      },
      {
        label: "empty NEXTING_MEMBER_TOKEN",
        env: { NEXTING_MANAGED_PTY_DIR: dir, NEXTING_MEMBER_TOKEN: "" },
      },
      {
        label: "whitespace-only NEXTING_MEMBER_TOKEN",
        env: { NEXTING_MANAGED_PTY_DIR: dir, NEXTING_MEMBER_TOKEN: "   \t " },
      },
      {
        label: "all member identity markers with empty token",
        env: {
          NEXTING_MANAGED_PTY_DIR: dir,
          NEXTING_WORKSPACE_ID: "ws-e2e",
          NEXTING_MANAGED_PTY_ID: "pty_worker2",
          NEXTING_MEMBER_HANDLE: "worker-2",
          NEXTING_ACCESS_PROFILE: "workspace_write",
          NEXTING_MEMBER_TOKEN: "",
        },
      },
    ];

    for (const tc of memberEnvCases) {
      const cfg = resolveAgentEnvConfig(tc.env);
      assert.equal(cfg.authMode, "scoped_member", `${tc.label} must resolve authMode=scoped_member`);
      assert.equal(cfg.scopedToken, undefined, `${tc.label} must have no scopedToken`);
      assert.throws(
        () => resolveDaemonAuth(cfg),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "missing_member_token",
        `${tc.label} must fail closed with missing_member_token instead of falling back to root`,
      );
    }

    // Pure host root callers with ONLY NEXTING_MANAGED_PTY_DIR and/or NEXTING_WORKSPACE_ID still authenticate as root
    const pureRootWithWs = resolveAgentEnvConfig({
      NEXTING_MANAGED_PTY_DIR: dir,
      NEXTING_WORKSPACE_ID: "e2e-lab-01",
    });
    assert.equal(pureRootWithWs.authMode, "root");
    const rootAuth = resolveDaemonAuth(pureRootWithWs);
    assert.equal(rootAuth.authMode, "root");
    assert.equal(rootAuth.rootToken, rootToken);
    assert.equal(rootAuth.scopedToken, undefined);

    // Explicit undefined NEXTING_MEMBER_TOKEN without other member markers does not break root callers
    const undefinedTokenRoot = resolveAgentEnvConfig({
      NEXTING_MANAGED_PTY_DIR: dir,
      NEXTING_WORKSPACE_ID: "e2e-lab-01",
      NEXTING_MEMBER_TOKEN: undefined,
    });
    assert.equal(undefinedTokenRoot.authMode, "root");
    assert.equal(resolveDaemonAuth(undefinedTokenRoot).rootToken, rootToken);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
