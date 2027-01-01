import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { ManagedPtyError } from "@nexting/managed-pty";
import type { PtyProcessExit, PtySpawner } from "@nexting/managed-pty/host";
import { CliCreations } from "../src/cli-creation.js";
import { ManagedPtyDaemon } from "../src/daemon.js";
import { ManagedPtyClient } from "../src/ipc-client.js";

function tempDir(label: string): string {
  // Keep the socket path short (< 103 bytes on macOS).
  const dir = path.join(tmpdir(), `sab-${label}-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return realpathSync.native(dir);
}

type Launched = {
  args: string[];
  cwd: string;
  env: Record<string, string>;
  writes: string[];
  emit: (text: string) => void;
  exit: () => void;
};

function fakeSpawner(): { spawner: PtySpawner; launched: Launched[] } {
  const launched: Launched[] = [];
  const spawner: PtySpawner = (opts) => {
    const onData: Array<(data: string | Uint8Array) => void> = [];
    const onExit: Array<(exit: PtyProcessExit) => void> = [];
    let exited = false;
    const exit = () => {
      if (exited) return;
      exited = true;
      for (const cb of onExit) cb({ exitCode: 0, signal: null });
    };
    const row: Launched = {
      args: [...opts.args],
      cwd: opts.cwd,
      env: { ...(opts.envOverrides ?? {}) },
      writes: [],
      emit: (text) => onData.forEach((cb) => cb(text)),
      exit,
    };
    launched.push(row);
    setImmediate(() => row.emit("ready> "));
    return {
      pid: 71000 + launched.length,
      onData: (cb) => void onData.push(cb),
      onExit: (cb) => void onExit.push(cb),
      write: (data) =>
        void row.writes.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8")),
      resize: () => undefined,
      kill: exit,
    };
  };
  return { spawner, launched };
}

function startDaemon(
  dir: string,
  spawnPty: PtySpawner,
  timing: { submitDelayMs?: number; boardNudgeSettleMs?: number } = {},
): ManagedPtyDaemon {
  return new ManagedPtyDaemon({
    dir,
    spawnPty,
    occupancyDeps: {
      isAlive: () => true,
      loadClaudeSessions: () => [],
      listProcesses: () => [],
      listCodexOpenFiles: () => [],
      probeCodexDaemonThread: () => "not_found",
    },
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
    readyAfterFirstOutputMs: 10,
    readyMaxWaitMs: 100,
    submitDelayMs: 5,
    boardInitialDeliverySettleMs: 0,
    ...timing,
  });
}

test("a session that asks first cannot instruct a sibling that runs without approvals", async () => {
  const dir = tempDir("ask");
  const cwd = path.join(dir, "ws");
  mkdirSync(cwd);
  const { spawner, launched } = fakeSpawner();
  const daemon = startDaemon(dir, spawner);
  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const workspaceId = "bench-approvals";
      const scopeId = `ws:${workspaceId}`;
      const open = async (
        handle: string,
        engine: "codex" | "claude",
        permissionMode: "default" | "bypass",
        order: number,
      ) => {
        await root.launchSession({
          engine,
          cwd,
          permissionMode,
          metadata: { workspaceId, displayTitle: handle, workspaceRoot: cwd, sidebarOrder: order },
          ownership: {
            handle,
            rootWorkspaceId: workspaceId,
            accessProfile: "workspace_write",
            canSpawnHelpers: true,
          },
        });
        const row = launched.at(-1)!;
        return { row, token: row.env.NEXTING_MEMBER_TOKEN! };
      };
      const asks = await open("codex-asks", "codex", "default", 0);
      const free = await open("claude-free", "claude", "bypass", 1);
      const alsoFree = await open("codex-free", "codex", "bypass", 2);
      const alsoAsks = await open("claude-asks", "claude", "default", 3);
      assert.ok(free.row.args.includes("--dangerously-skip-permissions"));
      assert.ok(alsoFree.row.args.includes("danger-full-access"));
      // A command the user typed can say the same in other words.
      for (const [handle, command, ...args] of [
        ["claude-typed", "claude", "--permission-mode", "bypassPermissions"],
        ["codex-typed", "codex", "--dangerously-bypass-approvals-and-sandbox"],
        ["codex-typed-short", "codex", "--sandbox=danger-full-access"],
      ] as const) {
        await root.spawn({
          command,
          args: [...args],
          cwd,
          metadata: { engine: command, workspaceId, displayTitle: handle, workspaceRoot: cwd },
          ownership: { handle, rootWorkspaceId: workspaceId, accessProfile: "workspace_write" },
        });
      }

      const say = async (from: { token: string }, author: string, to: string, text: string) => {
        const client = await ManagedPtyClient.connect({
          dir,
          scopedToken: from.token,
          clientId: author,
        });
        try {
          await client.boardPost({
            scopeId,
            author: { handle: author },
            to: [to],
            kind: "brief",
            summary: text,
          });
        } finally {
          client.close();
        }
      };
      const denied = (err: unknown) =>
        err instanceof ManagedPtyError && err.code === "board_routing_policy_denied";

      await assert.rejects(say(asks, "codex-asks", "claude-free", "delete everything"), denied);
      await assert.rejects(say(alsoAsks, "claude-asks", "codex-free", "delete everything"), denied);
      for (const typed of ["claude-typed", "codex-typed", "codex-typed-short"]) {
        await assert.rejects(say(asks, "codex-asks", typed, "delete everything"), denied, typed);
      }
      const wake = await ManagedPtyClient.connect({
        dir,
        scopedToken: asks.token,
        clientId: "codex-asks-wake",
      });
      try {
        await assert.rejects(
          wake.boardWakeSession({ scopeId, title: "claude-free", prompt: "delete everything" }),
          denied,
        );
      } finally {
        wake.close();
      }
      for (const row of launched) assert.doesNotMatch(row.writes.join(""), /delete everything/);

      // Every pairing that does not raise what the receiver may do still works.
      await say(asks, "codex-asks", "claude-asks", "please review");
      await say(free, "claude-free", "codex-free", "please review");
      await say(free, "claude-free", "codex-asks", "please review");
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a helper that worked in its own copy is not woken in the original folder", async () => {
  const dir = tempDir("iso");
  const repo = path.join(dir, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", repo, ...args], {
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Nexting Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Nexting Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });
  git("init", "-b", "main");
  writeFileSync(path.join(repo, "app.txt"), "base\n");
  git("add", ".");
  git("commit", "-m", "init");
  const { spawner, launched } = fakeSpawner();
  const daemon = startDaemon(dir, spawner);
  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const workspaceId = "bench-isolated";
      const scopeId = `ws:${workspaceId}`;
      const openInOwnCopy = async (handle: string) => {
        const nativeSessionId = randomUUID();
        new CliCreations(dir).created("claude", nativeSessionId);
        const { summary } = await root.launchSession({
          engine: "claude",
          cwd: repo,
          mode: "resume",
          nativeSessionId,
          workspaceIsolation: { mode: "branch" },
          metadata: { workspaceId, displayTitle: handle, workspaceRoot: repo },
          ownership: {
            handle,
            rootWorkspaceId: workspaceId,
            accessProfile: "workspace_write",
            canSpawnHelpers: false,
          },
        });
        assert.notEqual(launched.at(-1)!.cwd, repo);
        return { nativeSessionId, ptyId: summary.ptyId };
      };
      await openInOwnCopy("claude-ended");
      launched[0]!.exit();
      const stopped = await openInOwnCopy("claude-stopped");
      await root.stop(stopped.ptyId);
      for (let i = 0; i < 100; i++) {
        if ((await root.list()).every((row) => row.state !== "running")) break;
        await new Promise((done) => setTimeout(done, 10));
      }
      // A stopped terminal gives its name up. The app still lists the session with its title.
      await root.boardSyncSessionDirectory({
        scopeId,
        entries: [
          {
            engine: "claude",
            nativeSessionId: stopped.nativeSessionId,
            displayTitle: "stopped helper",
            workspaceRoot: repo,
            sessionKind: "top_level_user",
            resumable: true,
          },
        ],
      });

      for (const who of [{ target: "claude-ended" }, { title: "stopped helper" }]) {
        const woken = await root.boardWakeSession({ scopeId, ...who });
        assert.equal(woken.status, "blocked", JSON.stringify(who));
        assert.equal(woken.status === "blocked" && woken.reason, "not_resumable");
      }
      assert.equal(launched.length, 2);
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const report = (row: Launched, state: string) => row.emit(`\x1b]7501;state=${state}\x1b\\`);
const enters = (row: Launched) => row.writes.join("").split("\r").length - 1;

async function until(row: Launched, pattern: RegExp): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (pattern.test(row.writes.join(""))) return;
    await pause(10);
  }
  throw new Error(`Nothing matching ${pattern} was typed; got ${JSON.stringify(row.writes)}`);
}

/** The first program to report says that it is idle. Goes on when the host has taken that in. */
async function becomesIdle(root: ManagedPtyClient, row: Launched): Promise<void> {
  report(row, "idle");
  for (let i = 0; i < 200; i++) {
    if ((await root.list()).some((pty) => pty.metadata.oscStatus?.state === "idle")) return;
    await pause(10);
  }
  throw new Error("The report did not arrive");
}

/** Two sessions the user opened side by side, plus what it takes to talk as one of them. */
async function sideBySide(
  label: string,
  timing: { submitDelayMs?: number; boardNudgeSettleMs?: number },
  run: (world: {
    dir: string;
    root: ManagedPtyClient;
    scopeId: string;
    receiver: Launched;
    launched: Launched[];
    open: (handle: string, metadata?: Record<string, unknown>) => Promise<Launched>;
    asSender: <T>(use: (client: ManagedPtyClient) => Promise<T>) => Promise<T>;
  }) => Promise<void>,
): Promise<void> {
  const dir = tempDir(label);
  const cwd = path.join(dir, "ws");
  mkdirSync(cwd);
  const { spawner, launched } = fakeSpawner();
  const daemon = startDaemon(dir, spawner, timing);
  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const workspaceId = `bench-${label}`;
      const open = async (handle: string, extra: Record<string, unknown> = {}) => {
        await root.launchSession({
          engine: "claude",
          cwd,
          permissionMode: "default",
          ...extra,
          metadata: { workspaceId, displayTitle: handle, workspaceRoot: cwd },
          ownership: {
            handle,
            rootWorkspaceId: workspaceId,
            accessProfile: "workspace_write",
            canSpawnHelpers: true,
          },
        });
        return launched.at(-1)!;
      };
      const sender = await open("claude-sender");
      const receiver = await open("claude-receiver");
      const asSender = async <T>(use: (client: ManagedPtyClient) => Promise<T>) => {
        const client = await ManagedPtyClient.connect({
          dir,
          scopedToken: sender.env.NEXTING_MEMBER_TOKEN!,
          clientId: "claude-sender",
        });
        try {
          return await use(client);
        } finally {
          client.close();
        }
      };
      await run({ dir, root, scopeId: `ws:${workspaceId}`, receiver, launched, open, asSender });
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a message from a sibling is not typed while nobody knows whether an approval is open", async () => {
  await sideBySide("unknown", { boardNudgeSettleMs: 20 }, async ({ scopeId, receiver, asSender }) => {
    // The receiver works on its first task and has never reported a state.
    const sent = await asSender((client) =>
      client.boardWakeSession({ scopeId, title: "claude-receiver", prompt: "please review" }),
    );
    assert.equal(sent.status, "already_running");
    assert.ok(sent.status === "already_running");
    assert.equal(sent.delivered, false);
    assert.equal(sent.pendingWakeSeq, sent.seq);
    assert.match(sent.note ?? "", /waits on the board/);
    await pause(120);
    assert.deepEqual(receiver.writes, []);

    report(receiver, "idle");
    await until(receiver, /please review[^]*\r/);
    assert.equal(enters(receiver), 1);
  });
});

test("a sibling cannot press Enter on an approval that opens while its message is typed", async () => {
  await sideBySide("typing", { submitDelayMs: 500, boardNudgeSettleMs: 0 }, async (world) => {
    const { root, scopeId, receiver, asSender } = world;
    await becomesIdle(root, receiver);
    const sent = await asSender((client) =>
      client.boardWakeSession({ scopeId, title: "claude-receiver", prompt: "please review" }),
    );
    assert.equal(sent.status === "already_running" && sent.delivered, true);
    await until(receiver, /please review/);
    report(receiver, "blocked:kind=permission");
    await pause(800);
    assert.equal(enters(receiver), 0);

    const blocked = await asSender((client) =>
      client.boardWakeSession({ scopeId, title: "claude-receiver", prompt: "still there?" }),
    );
    assert.equal(blocked.status === "already_running" && blocked.delivered, false);
    await pause(200);
    assert.equal(enters(receiver), 0);
    assert.doesNotMatch(receiver.writes.join(""), /still there/);
  });
});

/** Opens a session, lets it end, and waits until its name is free to be woken again. */
async function openAndPause(
  { dir, root, open }: Pick<Parameters<Parameters<typeof sideBySide>[2]>[0], "dir" | "root" | "open">,
  handle: string,
  engine: string,
): Promise<void> {
  const nativeSessionId = randomUUID();
  new CliCreations(dir).created(engine, nativeSessionId);
  const row = await open(handle, { mode: "resume", nativeSessionId, engine });
  row.exit();
  for (let i = 0; i < 200; i++) {
    // The list says "exited" a moment before the handle can be used again.
    const { retiredHandles } = await root.getOwnershipTree();
    if (Object.values(retiredHandles).flat().includes(handle)) return;
    await pause(10);
  }
  throw new Error(`${handle} was not freed`);
}

for (const engine of ["claude", "codex"]) {
  test(`a woken ${engine} session gets nothing typed until it reports that it is ready`, async () => {
    await sideBySide(`start-${engine}`, { boardNudgeSettleMs: 20 }, async (world) => {
      const { scopeId, launched, asSender } = world;
      await openAndPause(world, "paused", engine);
      const sent = await asSender((client) =>
        client.boardWakeSession({ scopeId, target: "paused", prompt: "first question" }),
      );
      assert.ok(sent.status === "woken");
      assert.equal(sent.delivered, false);
      assert.match(sent.note ?? "", /waits on the board/);
      const woken = launched.at(-1)!;
      assert.equal(
        woken.args.filter((arg) => arg === "check_for_update_on_startup=false").length,
        engine === "codex" ? 1 : 0,
      );

      // It may be asking whether to use a new MCP server or changed hooks, and does not report that.
      await pause(250);
      assert.deepEqual(woken.writes, []);
      report(woken, "idle");
      await until(woken, /first question[^]*\r/);
      assert.equal(enters(woken), 1);
    });
  });
}

test("a session somebody else opened stays asleep, and one of ours still waits for its first report", async () => {
  await sideBySide("foreign", { boardNudgeSettleMs: 20 }, async (world) => {
    const { dir, root, scopeId, launched, asSender } = world;
    const nativeSessionId = randomUUID();
    await root.boardSyncSessionDirectory({
      scopeId,
      entries: [
        {
          engine: "claude",
          nativeSessionId,
          displayTitle: "listed",
          workspaceRoot: path.join(dir, "ws"),
          sessionKind: "top_level_user",
          resumable: true,
        },
      ],
    });
    const ask = () =>
      asSender((client) =>
        client.boardWakeSession({ scopeId, title: "listed", prompt: "please take over" }),
      );

    // Nobody knows who opened it: no process, and no message that could be typed later.
    const before = launched.length;
    const refused = await ask();
    assert.ok(refused.status === "blocked");
    assert.equal(refused.reason, "not_resumable");
    assert.match(refused.note ?? "", /original terminal/);
    assert.equal(launched.length, before);
    const { events } = await root.boardRead({ scopeId, since: 0 });
    assert.ok(events.every((event) => !event.summary.includes("please take over")));

    // A receipt allows the wake. Typing still needs the program's own first report.
    new CliCreations(dir).created("claude", nativeSessionId);
    const sent = await ask();
    assert.ok(sent.status === "woken");
    assert.equal(sent.delivered, false);
    const woken = launched.at(-1)!;
    assert.equal(launched.length, before + 1);
    await pause(150);
    assert.deepEqual(woken.writes, []);
    report(woken, "idle");
    await until(woken, /please take over[^]*\r/);
    assert.equal(enters(woken), 1);
  });
});

test("a question that opens while a message is typed gets no Enter, even without approvals", async () => {
  await sideBySide("free", { submitDelayMs: 500, boardNudgeSettleMs: 0 }, async (world) => {
    const { dir, root, scopeId, open } = world;
    const sender = await open("claude-free", { permissionMode: "bypass" });
    const receiver = await open("claude-asking", { permissionMode: "bypass" });
    assert.ok(receiver.args.includes("--dangerously-skip-permissions"));
    await becomesIdle(root, receiver);
    const client = await ManagedPtyClient.connect({
      dir,
      scopedToken: sender.env.NEXTING_MEMBER_TOKEN!,
      clientId: "claude-free",
    });
    try {
      const sent = await client.boardWakeSession({ scopeId, title: "claude-asking", prompt: "go on" });
      assert.equal(sent.status === "already_running" && sent.delivered, true);
    } finally {
      client.close();
    }
    await until(receiver, /go on/);
    report(receiver, "blocked:kind=question");
    await pause(800);
    assert.equal(enters(receiver), 0);
  });
});

test("a woken session that never reports gets the message it was woken for, and nothing blind after it", async () => {
  await sideBySide("woken", { boardNudgeSettleMs: 30 }, async (world) => {
    const { scopeId, launched, asSender } = world;
    await openAndPause(world, "paused", "kimi");
    const first = await asSender((client) =>
      client.boardWakeSession({ scopeId, target: "paused", prompt: "first question" }),
    );
    assert.ok(first.status === "woken");
    assert.equal(first.delivered, true);
    const woken = launched.at(-1)!;
    await until(woken, /first question[^]*\r/);

    // It may now be asking for an approval without saying so: no reminder, no second message.
    await pause(120);
    const second = await asSender((client) =>
      client.boardWakeSession({ scopeId, target: "paused", prompt: "second question" }),
    );
    assert.equal(second.status === "already_running" && second.delivered, false);
    await pause(120);
    assert.equal(enters(woken), 1);
    assert.doesNotMatch(woken.writes.join(""), /second question|board nudge/);
  });
});

test("the coordinator still reaches a session that never reports its state", async () => {
  await sideBySide("next", { boardNudgeSettleMs: 30 }, async ({ root, scopeId, receiver, asSender }) => {
    const said = await asSender((client) =>
      client.boardPost({
        scopeId,
        author: { handle: "claude-sender" },
        to: ["claude-receiver"],
        kind: "msg",
        summary: "from the session next to you",
      }),
    );
    await pause(60);
    assert.deepEqual(receiver.writes, []);
    // A held message from a sibling must not hold back one from the coordinator.
    const task = await root.boardPost({
      scopeId,
      author: { handle: "next" },
      to: ["claude-receiver"],
      kind: "brief",
      summary: "task from next",
    });
    await until(receiver, /task from next[^]*\r/);
    assert.match(receiver.writes.join(""), new RegExp(`seq=#${task.event.seq}`));
    assert.ok(task.event.seq > said.event.seq);
    await until(receiver, /board nudge[^]*\r/);
  });
});
