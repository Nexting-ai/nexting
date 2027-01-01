#!/usr/bin/env node
import {
  createMouseSeqGuard,
  isManagedAgentEngine,
  ManagedPtyClientSession,
  ManagedPtyError,
  validateBoardNodeId,
  validateBoardNodeRole,
  validateWorkspaceIsolationRequest,
  type BoardEventKind,
  type BoardPeerDescriptor,
  type InterruptStrategy,
  type LaunchSessionMode,
  type PromptAttachmentInput,
  type WorkspaceIsolationRequest,
} from "@nexting/managed-pty";
import {
  BoardPeerNode,
  parseBoardPeerArg,
  validateBoardPeerPort,
} from "./agent-board/index.js";
import { ManagedPtyDaemon } from "./daemon.js";
import { defaultManagedPtyDir } from "./endpoint.js";
import { ManagedPtyClient } from "./ipc-client.js";

const DETACH_KEY = 0x1d; // Ctrl+]

function parseArgs(argv: string[]): {
  command: string;
  flags: Record<string, string | boolean>;
  positional: string[];
  afterDash: string[];
} {
  const dashIdx = argv.indexOf("--");
  const head = dashIdx >= 0 ? argv.slice(0, dashIdx) : argv;
  const afterDash = dashIdx >= 0 ? argv.slice(dashIdx + 1) : [];

  const command = head[0] ?? "help";
  const flags: Record<string, string | boolean> = {};
  const positional: string[] = [];

  for (let i = 1; i < head.length; i++) {
    const arg = head[i]!;
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = head[i + 1];
      if (next !== undefined && !next.startsWith("--") && [
        "dir",
        "cwd",
        "cols",
        "rows",
        "engine",
        "label",
        "workspace",
        "matter",
        "session",
        "lines",
        "signal",
        "strategy",
        "wait",
        "attach",
        "mode",
        "model",
        "command",
        "account",
        "handle",
        "to",
        "kind",
        "body",
        "since",
        "limit",
        "timeout",
        "refs",
        "idempotency-key",
        "isolation",
        "base-ref",
        "branch",
        "isolation-label",
        "pty",
        "workspace-id",
        "expected-term",
        "node-id",
        "role",
        "host",
        "port",
        "token",
        "peers",
        "to-node",
        "to-handle",
        "reason",
        "scope",
      ].includes(key)) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }

  return { command, flags, positional, afterDash };
}

function usage(): void {
  process.stdout.write(
    [
      "nexting-pty — Nexting Managed PTY Host CLI (managed-pty/v1)",
      "",
      "Commands:",
      "  daemon [--dir <path>]                         Run foreground managed-pty daemon",
      "  status [--dir <path>] [--json]                Show daemon status",
      "  spawn [--dir <path>] [--cwd <dir>] [--isolation inherit|share|branch] [--base-ref REF] [--branch NAME] [--cols N] [--rows N] [--engine NAME] [--label NAME] [--json] -- <cmd> [args...]",
      "  launch [--dir <path>] --engine <claude|codex|pi|kimi|opencode|gemini|shell> [--cwd <dir>] [--isolation inherit|share|branch] [--base-ref REF] [--branch NAME] [--mode new|resume] [--session ID] [--model M] [--bypass] [--json]",
      "  occupancy [--dir <path>] <engine> <sessionId> Check read-only session occupancy",
      "  resumable [--dir <path>] [--json]             List persisted OSC 7577 resumable sessions",
      "  workspaces [--dir <path>] [--all] [--json]    List isolated workspaces",
      "  cleanup-workspace [--dir <path>] [--pty ID | --workspace-id ID] [--force] [--json]  Clean up an isolated workspace",
      "  ls [--dir <path>] [--all] [--json]            List managed PTYs",
      "  attach [--dir <path>] [--takeover] <ptyId>    Interactive attach (Ctrl+] detaches)",
      "  observe [--dir <path>] <ptyId>                Read-only observe without resizing PTY (Ctrl+] detaches)",
      "  send [--dir <path>] [--paste] [--attach <path>] <ptyId> <text>  Send semantic prompt",
      "  interrupt [--dir <path>] [--strategy auto|escape|ctrl_c] [--wait MS] <ptyId>  Interrupt active turn",
      "  read [--dir <path>] [--lines N] <ptyId>       Print current VT screen text",
      "  stop [--dir <path>] [--signal SIG] [--cleanup-workspace] [--force-cleanup-workspace] <ptyId>  Stop a managed PTY",
      "  board-scopes [--dir <path>] [--account K] [--json]   List Agent Board scopes",
      "  board-status [--dir <path>] [--account K] <scopeId> [--json]  Show board scope status",
      "  board-read [--dir <path>] [--account K] [--since N] [--limit N] [--artifacts] <scopeId> [--json]",
      "  board-post [--dir <path>] [--account K] --handle H [--to A,B] [--kind msg] [--body TEXT] <scopeId> <summary>",
      "  board-wait [--dir <path>] [--account K] --handle H [--since N] [--mentions-only] [--timeout MS] <scopeId> [--json]",
      "  board-leader-status [--dir <path>] [--account K] <scopeId> [--json]  Show board leadership state",
      "  board-handover [--dir <path>] [--account K] --to-node ID [--to-handle H] [--expected-term N] [--reason TEXT] <scopeId> [--json]",
      "  board-step-down [--dir <path>] [--account K] [--expected-term N] <scopeId> [--json]",
      "  board-peer-node [--dir <path>] --node-id ID --token SECRET [--role voter|witness|learner] [--host 127.0.0.1] [--port 0] [--peers id:role:url,...] [--scope ID]",
      "  shutdown [--dir <path>] [--force]             Stop daemon",
      "",
    ].join("\n"),
  );
}

async function runInteractiveViewer(opts: {
  dir: string;
  ptyId: string;
  mode: "control" | "observe";
  takeover: boolean;
}): Promise<void> {
  const client = await ManagedPtyClient.connect({
    dir: opts.dir,
    clientId: `cli-${opts.mode}-${process.pid}`,
    clientKind: "cli",
  });

  const cols = process.stdout.columns || 120;
  const rows = process.stdout.rows || 36;

  let doneResolve!: () => void;
  const done = new Promise<void>((resolve) => {
    doneResolve = resolve;
  });

  const session = new ManagedPtyClientSession({
    onPaint(bytes) {
      process.stdout.write(bytes);
    },
    onData(bytes) {
      process.stdout.write(bytes);
    },
    onModeChanged(meta) {
      if (meta.reason === "downgraded") {
        process.stderr.write("\r\n[nexting-pty] Control taken by another client; now observing.\r\n");
      }
    },
    onExited(meta) {
      process.stderr.write(
        `\r\n[nexting-pty] PTY exited (code=${meta.exitCode ?? "null"}, signal=${meta.signal ?? "null"}).\r\n`,
      );
      doneResolve();
    },
    onSendCredit(ackOffset) {
      if (session.currentPtyId && session.currentAttachEpoch) {
        client.credit(session.currentPtyId, session.currentAttachEpoch, ackOffset);
      }
    },
    onRequestResync() {
      if (session.currentPtyId && session.currentAttachEpoch) {
        client.resync(session.currentPtyId, session.currentAttachEpoch);
      }
    },
  });

  const unsub = client.onMessage((msg) => session.handleMessage(msg));

  const attached = await client.attach({
    ptyId: opts.ptyId,
    mode: opts.mode,
    takeover: opts.takeover,
    ...(opts.mode === "control" ? { cols, rows } : {}),
  });
  session.handleMessage(attached);

  const mouseGuard = createMouseSeqGuard((chunk) => {
    if (!session.canWriteInput || !session.currentPtyId || !session.currentAttachEpoch) return;
    try {
      const seq = session.nextInputSeq();
      client.sendInput({
        ptyId: session.currentPtyId,
        attachEpoch: session.currentAttachEpoch,
        seq,
        data: chunk,
      });
    } catch {
      // Ignore if gate closed concurrently
    }
  });

  const wasRaw = process.stdin.isTTY ? process.stdin.isRaw : false;
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.resume();

  const onStdin = (buf: Buffer) => {
    if (buf.includes(DETACH_KEY)) {
      doneResolve();
      return;
    }
    if (opts.mode === "control") {
      mouseGuard.push(buf.toString("utf8"));
    }
  };

  const onResize = () => {
    if (
      opts.mode !== "control" ||
      session.currentMode !== "control" ||
      !session.currentPtyId ||
      !session.currentAttachEpoch
    ) {
      return;
    }
    client.resize({
      ptyId: session.currentPtyId,
      attachEpoch: session.currentAttachEpoch,
      cols: process.stdout.columns || cols,
      rows: process.stdout.rows || rows,
    });
  };

  process.stdin.on("data", onStdin);
  process.stdout.on("resize", onResize);

  try {
    await done;
  } finally {
    mouseGuard.flush();
    process.stdin.off("data", onStdin);
    process.stdout.off("resize", onResize);
    if (process.stdin.isTTY) process.stdin.setRawMode(wasRaw);
    process.stdin.pause();
    // Restore safe terminal modes on detach
    process.stdout.write("\x1b[0m\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?1049l");
    unsub();
    if (session.currentPtyId && session.currentAttachEpoch) {
      await client.detach(session.currentPtyId, session.currentAttachEpoch).catch(() => undefined);
    }
    client.close();
  }
}

function parseWorkspaceIsolationFlags(
  flags: Record<string, string | boolean>,
): WorkspaceIsolationRequest | undefined {
  if (
    flags.isolation === undefined &&
    flags["base-ref"] === undefined &&
    flags.branch === undefined &&
    flags["isolation-label"] === undefined
  ) {
    return undefined;
  }
  if (flags.isolation === true) {
    throw new ManagedPtyError(
      "invalid_workspace_isolation",
      "--isolation requires a value: inherit, share, or branch",
    );
  }
  if (flags["base-ref"] === true) {
    throw new ManagedPtyError("invalid_workspace_ref", "--base-ref requires a value");
  }
  if (flags.branch === true) {
    throw new ManagedPtyError("invalid_workspace_branch", "--branch requires a value");
  }
  if (flags["isolation-label"] === true) {
    throw new ManagedPtyError("invalid_workspace_isolation", "--isolation-label requires a value");
  }
  const mode = typeof flags.isolation === "string" ? flags.isolation : "inherit";
  if (mode === "inherit" && (flags.branch !== undefined || flags["base-ref"] !== undefined)) {
    throw new ManagedPtyError(
      "invalid_workspace_isolation",
      "--branch and --base-ref require --isolation share or --isolation branch",
    );
  }
  return validateWorkspaceIsolationRequest({
    mode,
    ...(typeof flags["base-ref"] === "string" ? { baseRef: flags["base-ref"] } : {}),
    ...(typeof flags.branch === "string" ? { branchName: flags.branch } : {}),
    ...(typeof flags["isolation-label"] === "string"
      ? { label: flags["isolation-label"] }
      : {}),
  });
}

async function main(): Promise<void> {
  const { command, flags, positional, afterDash } = parseArgs(process.argv.slice(2));
  const dir = typeof flags.dir === "string" ? flags.dir : defaultManagedPtyDir();
  const asJson = flags.json === true;

  switch (command) {
    case "help":
    case "--help":
    case "-h":
      usage();
      return;

    case "daemon": {
      const daemon = new ManagedPtyDaemon({ dir });
      const info = await daemon.start();
      process.stdout.write(`${JSON.stringify({ event: "managed_pty.daemon.ready", ...info })}\n`);
      // Ignore terminal hangup so closing a spawning shell never kills the detached daemon.
      process.on("SIGHUP", () => {});
      const shutdown = () => {
        void daemon.stop().finally(() => process.exit(0));
      };
      process.once("SIGTERM", shutdown);
      process.once("SIGINT", shutdown);
      return;
    }

    case "status": {
      const client = await ManagedPtyClient.connect({ dir, clientKind: "cli" });
      try {
        const status = await client.status();
        process.stdout.write(`${JSON.stringify(status, null, asJson ? 0 : 2)}\n`);
      } finally {
        client.close();
      }
      return;
    }

    case "spawn": {
      const cmdParts = afterDash.length > 0 ? afterDash : positional;
      const cmd = cmdParts[0];
      if (!cmd) throw new ManagedPtyError("missing_command", "Usage: nexting-pty spawn -- <cmd> [args...]");
      const workspaceIsolation = parseWorkspaceIsolationFlags(flags);
      const client = await ManagedPtyClient.connect({
        dir,
        clientKind: "cli",
        autoStartDaemon: true,
      });
      try {
        const summary = await client.spawn({
          command: cmd,
          args: cmdParts.slice(1),
          cwd: typeof flags.cwd === "string" ? flags.cwd : process.cwd(),
          cols: typeof flags.cols === "string" ? Number(flags.cols) : process.stdout.columns || 120,
          rows: typeof flags.rows === "string" ? Number(flags.rows) : process.stdout.rows || 36,
          ...(workspaceIsolation ? { workspaceIsolation } : {}),
          metadata: {
            ...(typeof flags.engine === "string" ? { engine: flags.engine } : {}),
            ...(typeof flags.label === "string" ? { label: flags.label } : {}),
            ...(typeof flags.workspace === "string" ? { workspaceId: flags.workspace } : {}),
            ...(typeof flags.matter === "string" ? { matterId: flags.matter } : {}),
            ...(typeof flags.session === "string" ? { nativeSessionId: flags.session } : {}),
          },
        });
        process.stdout.write(`${JSON.stringify(summary, null, asJson ? 0 : 2)}\n`);
      } finally {
        client.close();
      }
      return;
    }

    case "launch": {
      const rawEngine = typeof flags.engine === "string" ? flags.engine : positional[0];
      if (!isManagedAgentEngine(rawEngine)) {
        throw new ManagedPtyError(
          "invalid_engine",
          "Usage: nexting-pty launch --engine <claude|codex|pi|kimi|opencode|gemini|shell> [--mode new|resume] [--session ID]",
        );
      }
      const mode: LaunchSessionMode = flags.mode === "resume" ? "resume" : "new";
      const workspaceIsolation = parseWorkspaceIsolationFlags(flags);
      const client = await ManagedPtyClient.connect({
        dir,
        clientKind: "cli",
        autoStartDaemon: true,
      });
      try {
        const res = await client.launchSession({
          engine: rawEngine,
          cwd: typeof flags.cwd === "string" ? flags.cwd : process.cwd(),
          mode,
          ...(typeof flags.session === "string" ? { nativeSessionId: flags.session } : {}),
          ...(typeof flags.model === "string" ? { model: flags.model } : {}),
          ...(flags.bypass === true ? { permissionMode: "bypass" as const } : {}),
          ...(typeof flags.command === "string" ? { commandOverride: flags.command } : {}),
          ...(workspaceIsolation ? { workspaceIsolation } : {}),
          cols: typeof flags.cols === "string" ? Number(flags.cols) : process.stdout.columns || 120,
          rows: typeof flags.rows === "string" ? Number(flags.rows) : process.stdout.rows || 36,
          metadata: {
            ...(typeof flags.label === "string" ? { label: flags.label } : {}),
            ...(typeof flags.workspace === "string" ? { workspaceId: flags.workspace } : {}),
            ...(typeof flags.matter === "string" ? { matterId: flags.matter } : {}),
          },
        });
        process.stdout.write(`${JSON.stringify(res, null, asJson ? 0 : 2)}\n`);
      } finally {
        client.close();
      }
      return;
    }

    case "occupancy": {
      const engine = positional[0];
      const sessionId = positional[1];
      if (!engine || !sessionId) {
        throw new ManagedPtyError("missing_args", "Usage: nexting-pty occupancy <engine> <sessionId>");
      }
      const client = await ManagedPtyClient.connect({ dir, clientKind: "cli" });
      try {
        const report = await client.probeOccupancy(engine, sessionId);
        process.stdout.write(`${JSON.stringify(report, null, asJson ? 0 : 2)}\n`);
      } finally {
        client.close();
      }
      return;
    }

    case "resumable": {
      const client = await ManagedPtyClient.connect({ dir, clientKind: "cli" });
      try {
        const entries = await client.listResumable();
        process.stdout.write(`${JSON.stringify({ entries }, null, asJson ? 0 : 2)}\n`);
      } finally {
        client.close();
      }
      return;
    }

    case "workspaces": {
      const client = await ManagedPtyClient.connect({ dir, clientKind: "cli" });
      try {
        const workspaces = await client.listWorkspaces(flags.all === true);
        if (asJson) {
          process.stdout.write(`${JSON.stringify({ workspaces })}\n`);
        } else if (workspaces.length === 0) {
          process.stdout.write("(no isolated workspaces)\n");
        } else {
          for (const ws of workspaces) {
            process.stdout.write(
              `${ws.workspaceIsolationId}  ${ws.mode.padEnd(7)} ${ws.status.padEnd(8)} pty=${ws.ownerPtyId ?? "-"}  branch=${ws.branchName ?? "-"}  (${ws.resolvedCwd})\n`,
            );
          }
        }
      } finally {
        client.close();
      }
      return;
    }

    case "cleanup-workspace": {
      const ptyId = typeof flags.pty === "string" ? flags.pty : undefined;
      const workspaceIsolationId =
        typeof flags["workspace-id"] === "string"
          ? flags["workspace-id"]
          : !ptyId
            ? positional[0]
            : undefined;
      if (!ptyId && !workspaceIsolationId) {
        throw new ManagedPtyError(
          "missing_args",
          "Usage: nexting-pty cleanup-workspace [--pty <ptyId> | --workspace-id <id>] [--force]",
        );
      }
      const client = await ManagedPtyClient.connect({ dir, clientKind: "cli" });
      try {
        const result = await client.cleanupWorkspace({
          ...(ptyId ? { ptyId } : {}),
          ...(workspaceIsolationId ? { workspaceIsolationId } : {}),
          force: flags.force === true,
        });
        process.stdout.write(`${JSON.stringify(result, null, asJson ? 0 : 2)}\n`);
      } finally {
        client.close();
      }
      return;
    }

    case "ls": {
      const client = await ManagedPtyClient.connect({ dir, clientKind: "cli" });
      try {
        const sessions = await client.list(flags.all === true);
        if (asJson) {
          process.stdout.write(`${JSON.stringify({ sessions })}\n`);
        } else if (sessions.length === 0) {
          process.stdout.write("(no managed PTYs)\n");
        } else {
          for (const s of sessions) {
            const label = s.metadata.label ?? s.metadata.engine ?? s.command;
            const osc = s.metadata.oscStatus?.state ?? "-";
            process.stdout.write(
              `${s.ptyId}  ${s.state.padEnd(7)} ${String(s.cols).padStart(3)}x${String(s.rows).padEnd(3)} viewers=${s.viewerCount} osc=${osc}  ${label}  (${s.cwd})\n`,
            );
          }
        }
      } finally {
        client.close();
      }
      return;
    }

    case "attach": {
      const ptyId = positional[0];
      if (!ptyId) throw new ManagedPtyError("missing_pty_id", "Usage: nexting-pty attach <ptyId>");
      await runInteractiveViewer({
        dir,
        ptyId,
        mode: "control",
        takeover: flags.takeover === true,
      });
      return;
    }

    case "observe": {
      const ptyId = positional[0];
      if (!ptyId) throw new ManagedPtyError("missing_pty_id", "Usage: nexting-pty observe <ptyId>");
      await runInteractiveViewer({
        dir,
        ptyId,
        mode: "observe",
        takeover: false,
      });
      return;
    }

    case "send": {
      const ptyId = positional[0];
      const text = positional.slice(1).join(" ");
      const attachPath = typeof flags.attach === "string" ? flags.attach : undefined;
      if (!ptyId || (!text && !attachPath)) {
        throw new ManagedPtyError("missing_args", "Usage: nexting-pty send [--paste] [--attach <path>] <ptyId> <text>");
      }
      const attachments: PromptAttachmentInput[] | undefined = attachPath
        ? [{ path: attachPath }]
        : undefined;
      const client = await ManagedPtyClient.connect({ dir, clientKind: "cli" });
      try {
        const ack = await client.sendPrompt(ptyId, text, {
          submit: true,
          ...(flags.paste === true ? { bracketedPaste: true } : {}),
          ...(attachments ? { attachments } : {}),
        });
        process.stdout.write(`${JSON.stringify(ack)}\n`);
      } finally {
        client.close();
      }
      return;
    }

    case "interrupt": {
      const ptyId = positional[0];
      if (!ptyId) {
        throw new ManagedPtyError("missing_pty_id", "Usage: nexting-pty interrupt [--strategy auto|escape|ctrl_c] [--wait MS] <ptyId>");
      }
      const strategy =
        typeof flags.strategy === "string" &&
        (flags.strategy === "auto" || flags.strategy === "escape" || flags.strategy === "ctrl_c")
          ? (flags.strategy as InterruptStrategy)
          : undefined;
      const waitForIdleMs = typeof flags.wait === "string" ? Number(flags.wait) : undefined;
      const client = await ManagedPtyClient.connect({ dir, clientKind: "cli" });
      try {
        const res = await client.interrupt({ ptyId, strategy, waitForIdleMs });
        process.stdout.write(`${JSON.stringify(res)}\n`);
      } finally {
        client.close();
      }
      return;
    }

    case "read": {
      const ptyId = positional[0];
      if (!ptyId) throw new ManagedPtyError("missing_pty_id", "Usage: nexting-pty read <ptyId>");
      const lines = typeof flags.lines === "string" ? Number(flags.lines) : 200;
      const client = await ManagedPtyClient.connect({ dir, clientKind: "cli" });
      try {
        const out = await client.readScreen(ptyId, lines);
        process.stdout.write(`${out.join("\n")}\n`);
      } finally {
        client.close();
      }
      return;
    }

    case "stop": {
      const ptyId = positional[0];
      if (!ptyId) throw new ManagedPtyError("missing_pty_id", "Usage: nexting-pty stop <ptyId>");
      const client = await ManagedPtyClient.connect({ dir, clientKind: "cli" });
      try {
        const summary = await client.stop(ptyId, {
          ...(typeof flags.signal === "string" ? { signal: flags.signal } : {}),
          ...(flags["cleanup-workspace"] === true ? { cleanupWorkspace: true } : {}),
          ...(flags["force-cleanup-workspace"] === true
            ? { forceCleanupWorkspace: true }
            : {}),
        });
        process.stdout.write(`${JSON.stringify(summary)}\n`);
      } finally {
        client.close();
      }
      return;
    }

    case "board-scopes": {
      const client = await ManagedPtyClient.connect({ dir, clientKind: "cli" });
      try {
        const res = await client.boardListScopes({
          ...(typeof flags.account === "string" ? { accountKey: flags.account } : {}),
        });
        process.stdout.write(`${JSON.stringify(res, null, asJson ? 0 : 2)}\n`);
      } finally {
        client.close();
      }
      return;
    }

    case "board-status": {
      const scopeId = positional[0];
      if (!scopeId) {
        throw new ManagedPtyError("missing_scope_id", "Usage: nexting-pty board-status <scopeId>");
      }
      const client = await ManagedPtyClient.connect({ dir, clientKind: "cli" });
      try {
        const res = await client.boardStatus({
          scopeId,
          ...(typeof flags.account === "string" ? { accountKey: flags.account } : {}),
        });
        process.stdout.write(`${JSON.stringify(res, null, asJson ? 0 : 2)}\n`);
      } finally {
        client.close();
      }
      return;
    }

    case "board-read": {
      const scopeId = positional[0];
      if (!scopeId) {
        throw new ManagedPtyError("missing_scope_id", "Usage: nexting-pty board-read <scopeId>");
      }
      const client = await ManagedPtyClient.connect({ dir, clientKind: "cli" });
      try {
        const res = await client.boardRead({
          scopeId,
          ...(typeof flags.account === "string" ? { accountKey: flags.account } : {}),
          ...(typeof flags.since === "string" ? { since: Number(flags.since) } : {}),
          ...(typeof flags.limit === "string" ? { limit: Number(flags.limit) } : {}),
          ...(flags.artifacts === true ? { includeArtifacts: true } : {}),
        });
        process.stdout.write(`${JSON.stringify(res, null, asJson ? 0 : 2)}\n`);
      } finally {
        client.close();
      }
      return;
    }

    case "board-post": {
      const scopeId = positional[0];
      const summary = positional.slice(1).join(" ").trim();
      const handle = typeof flags.handle === "string" ? flags.handle : "";
      if (!scopeId || !summary || !handle) {
        throw new ManagedPtyError(
          "missing_args",
          "Usage: nexting-pty board-post --handle <h> [--to a,b] [--kind msg] <scopeId> <summary>",
        );
      }
      const to =
        typeof flags.to === "string" && flags.to.trim()
          ? flags.to
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
      const refs =
        typeof flags.refs === "string" && flags.refs.trim()
          ? flags.refs
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
      const kind = (typeof flags.kind === "string" ? flags.kind : "msg") as BoardEventKind;
      const client = await ManagedPtyClient.connect({ dir, clientKind: "cli" });
      try {
        const res = await client.boardPost({
          scopeId,
          ...(typeof flags.account === "string" ? { accountKey: flags.account } : {}),
          author: { handle },
          to,
          kind,
          summary,
          ...(typeof flags.body === "string" ? { body: flags.body } : {}),
          ...(refs ? { refs } : {}),
          ...(typeof flags["idempotency-key"] === "string"
            ? { idempotencyKey: flags["idempotency-key"] }
            : {}),
          ...(typeof flags["expected-term"] === "string"
            ? { expectedTerm: Number(flags["expected-term"]) }
            : {}),
        });
        process.stdout.write(`${JSON.stringify(res, null, asJson ? 0 : 2)}\n`);
      } finally {
        client.close();
      }
      return;
    }

    case "board-leader-status": {
      const scopeId = positional[0];
      if (!scopeId) {
        throw new ManagedPtyError(
          "missing_scope_id",
          "Usage: nexting-pty board-leader-status <scopeId>",
        );
      }
      const client = await ManagedPtyClient.connect({ dir, clientKind: "cli" });
      try {
        const res = await client.boardLeaderStatus({
          scopeId,
          ...(typeof flags.account === "string" ? { accountKey: flags.account } : {}),
        });
        process.stdout.write(`${JSON.stringify(res, null, asJson ? 0 : 2)}\n`);
      } finally {
        client.close();
      }
      return;
    }

    case "board-handover": {
      const scopeId = positional[0];
      const toNodeId = typeof flags["to-node"] === "string" ? flags["to-node"] : "";
      if (!scopeId || !toNodeId) {
        throw new ManagedPtyError(
          "missing_args",
          "Usage: nexting-pty board-handover --to-node <nodeId> [--to-handle H] [--expected-term N] <scopeId>",
        );
      }
      const client = await ManagedPtyClient.connect({ dir, clientKind: "cli" });
      try {
        const res = await client.boardLeaderHandover({
          scopeId,
          ...(typeof flags.account === "string" ? { accountKey: flags.account } : {}),
          toNodeId,
          ...(typeof flags["to-handle"] === "string" ? { toHandle: flags["to-handle"] } : {}),
          ...(typeof flags.reason === "string" ? { reason: flags.reason } : {}),
          ...(typeof flags["expected-term"] === "string"
            ? { expectedTerm: Number(flags["expected-term"]) }
            : {}),
          ...(typeof flags.timeout === "string" ? { timeoutMs: Number(flags.timeout) } : {}),
        });
        process.stdout.write(`${JSON.stringify(res, null, asJson ? 0 : 2)}\n`);
      } finally {
        client.close();
      }
      return;
    }

    case "board-step-down": {
      const scopeId = positional[0];
      if (!scopeId) {
        throw new ManagedPtyError(
          "missing_scope_id",
          "Usage: nexting-pty board-step-down [--expected-term N] <scopeId>",
        );
      }
      const client = await ManagedPtyClient.connect({ dir, clientKind: "cli" });
      try {
        const res = await client.boardLeaderStepDown({
          scopeId,
          ...(typeof flags.account === "string" ? { accountKey: flags.account } : {}),
          ...(typeof flags["expected-term"] === "string"
            ? { expectedTerm: Number(flags["expected-term"]) }
            : {}),
          ...(typeof flags.reason === "string" ? { reason: flags.reason } : {}),
        });
        process.stdout.write(`${JSON.stringify(res, null, asJson ? 0 : 2)}\n`);
      } finally {
        client.close();
      }
      return;
    }

    case "board-peer-node": {
      const nodeId = validateBoardNodeId(
        typeof flags["node-id"] === "string" ? flags["node-id"] : "",
        "node-id",
      );
      const authToken =
        typeof flags.token === "string"
          ? flags.token
          : (process.env.NEXTING_BOARD_PEER_TOKEN ?? "");
      if (!authToken.trim()) {
        throw new ManagedPtyError(
          "invalid_peer_auth",
          "Usage: nexting-pty board-peer-node --node-id <id> --token <secret> [--role voter|witness|learner] [--host 127.0.0.1] [--port 0] [--peers id:role:url,...]",
        );
      }
      const role = validateBoardNodeRole(
        flags.role === undefined ? "voter" : flags.role,
        "--role",
      );
      const host = typeof flags.host === "string" ? flags.host : "127.0.0.1";
      const port =
        flags.port !== undefined
          ? validateBoardPeerPort(flags.port, "--port")
          : 0;
      const peers: BoardPeerDescriptor[] = [];
      if (typeof flags.peers === "string" && flags.peers.trim()) {
        for (const item of flags.peers.split(",").map((s) => s.trim()).filter(Boolean)) {
          peers.push(parseBoardPeerArg(item));
        }
      }

      const peerNode = new BoardPeerNode({
        stateDir: dir,
        nodeId,
        nodeRole: role,
        authToken,
        host,
        port,
        peers,
      });
      const info = await peerNode.start();
      if (typeof flags.scope === "string" && flags.scope.trim()) {
        peerNode.coordinator.watchScope(flags.scope.trim());
      }
      process.stdout.write(
        `${JSON.stringify({ event: "agent_board.peer_node.ready", nodeId, role, ...info })}\n`,
      );
      process.on("SIGHUP", () => {});
      const shutdown = () => {
        void peerNode.stop().finally(() => process.exit(0));
      };
      process.once("SIGTERM", shutdown);
      process.once("SIGINT", shutdown);
      return;
    }

    case "board-wait": {
      const scopeId = positional[0];
      const handle = typeof flags.handle === "string" ? flags.handle : "";
      if (!scopeId || !handle) {
        throw new ManagedPtyError(
          "missing_args",
          "Usage: nexting-pty board-wait --handle <h> [--since N] [--mentions-only] [--timeout MS] <scopeId>",
        );
      }
      const since = typeof flags.since === "string" ? Number(flags.since) : 0;
      const timeoutMs = typeof flags.timeout === "string" ? Number(flags.timeout) : undefined;
      const client = await ManagedPtyClient.connect({ dir, clientKind: "cli" });
      try {
        const res = await client.boardWait({
          scopeId,
          ...(typeof flags.account === "string" ? { accountKey: flags.account } : {}),
          since,
          handle,
          mentionsOnly: flags["mentions-only"] === true,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
        process.stdout.write(`${JSON.stringify(res, null, asJson ? 0 : 2)}\n`);
      } finally {
        client.close();
      }
      return;
    }

    case "shutdown": {
      const client = await ManagedPtyClient.connect({ dir, clientKind: "cli" });
      try {
        const res = await client.shutdown(flags.force === true);
        process.stdout.write(`${JSON.stringify(res)}\n`);
      } finally {
        client.close();
      }
      return;
    }

    default:
      usage();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[nexting-pty] error: ${msg}\n`);
  process.exit(1);
});
