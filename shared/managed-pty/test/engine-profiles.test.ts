import assert from "node:assert/strict";
import test from "node:test";
import * as clientEntry from "../src/client.js";
import {
  DEFAULT_NON_INTERACTIVE_CLI_FLAGS,
  DEFAULT_NON_INTERACTIVE_CLI_SUBCOMMANDS,
  getEngineAttachmentStyle,
  isManagedAgentEngine,
  isManagedCliEngine,
  isNonInteractiveCliArgv,
  isPtySyncInboundType,
  isPtySyncOutboundType,
  MANAGED_AGENT_ENGINES,
  MANAGED_CLI_ENGINES,
  MANAGED_ENGINE_PROFILES,
  MANAGED_PTY_CAPABILITIES,
  ManagedPtyError,
  PTY_SYNC_INBOUND_TYPES,
  PTY_SYNC_OUTBOUND_TYPES,
  resolveAgentLaunchSpec,
  resolveDefaultShell,
  resolveManagedCliEngineByBinary,
  validateAgentModel,
  validateCommandOverride,
  validateLaunchCwd,
  validateNativeSessionId,
  type ManagedAgentEngine,
  type ManagedCliEngine,
  type ObservedAgentSession,
} from "../src/index.js";

function assertManagedError(fn: () => unknown, expectedCode: string): void {
  assert.throws(
    fn,
    (err: unknown) => err instanceof ManagedPtyError && err.code === expectedCode,
    `Expected ManagedPtyError(${expectedCode})`,
  );
}

test("engine catalog, type guard, attachment styles, and re-exports", () => {
  assert.deepEqual(MANAGED_AGENT_ENGINES, [
    "claude",
    "codex",
    "pi",
    "kimi",
    "opencode",
    "gemini",
    "shell",
  ]);

  for (const engine of MANAGED_AGENT_ENGINES) {
    assert.equal(isManagedAgentEngine(engine), true);
  }
  for (const bad of ["", "bash", "zsh", "CLAUDE", null, undefined, 42, {}]) {
    assert.equal(isManagedAgentEngine(bad), false);
  }

  assert.equal(getEngineAttachmentStyle("gemini"), "at");
  assert.equal(getEngineAttachmentStyle("Gemini"), "at");
  for (const engine of [
    "claude",
    "codex",
    "pi",
    "kimi",
    "opencode",
    "shell",
    "unknown",
    undefined,
  ]) {
    assert.equal(getEngineAttachmentStyle(engine), "bracketed");
  }

  // Verify client entrypoint re-exports all engine-profiles helpers
  assert.equal(clientEntry.MANAGED_AGENT_ENGINES, MANAGED_AGENT_ENGINES);
  assert.equal(clientEntry.MANAGED_CLI_ENGINES, MANAGED_CLI_ENGINES);
  assert.equal(clientEntry.MANAGED_ENGINE_PROFILES, MANAGED_ENGINE_PROFILES);
  assert.equal(clientEntry.DEFAULT_NON_INTERACTIVE_CLI_FLAGS, DEFAULT_NON_INTERACTIVE_CLI_FLAGS);
  assert.equal(
    clientEntry.DEFAULT_NON_INTERACTIVE_CLI_SUBCOMMANDS,
    DEFAULT_NON_INTERACTIVE_CLI_SUBCOMMANDS,
  );
  assert.equal(clientEntry.isManagedAgentEngine, isManagedAgentEngine);
  assert.equal(clientEntry.isManagedCliEngine, isManagedCliEngine);
  assert.equal(clientEntry.resolveManagedCliEngineByBinary, resolveManagedCliEngineByBinary);
  assert.equal(clientEntry.isNonInteractiveCliArgv, isNonInteractiveCliArgv);
  assert.equal(clientEntry.resolveAgentLaunchSpec, resolveAgentLaunchSpec);
  assert.equal(clientEntry.resolveDefaultShell, resolveDefaultShell);
  assert.equal(clientEntry.getEngineAttachmentStyle, getEngineAttachmentStyle);
  assert.equal(clientEntry.validateAgentModel, validateAgentModel);
  assert.equal(clientEntry.validateNativeSessionId, validateNativeSessionId);
  assert.equal(clientEntry.validateLaunchCwd, validateLaunchCwd);
  assert.equal(clientEntry.validateCommandOverride, validateCommandOverride);

  // Compile-time check that ObservedAgentSession is exported from both index and client entries
  const observedCheck: ObservedAgentSession & clientEntry.ObservedAgentSession = {
    engine: "codex",
    nativeSessionId: "sess-1",
    verified: true,
    observedAt: 1000,
  };
  assert.equal(observedCheck.engine, "codex");

  // Capabilities and cloud frame registries
  assert.ok(MANAGED_PTY_CAPABILITIES.includes("launch_session"));
  assert.ok(MANAGED_PTY_CAPABILITIES.includes("occupancy_probe"));
  assert.ok(MANAGED_PTY_CAPABILITIES.includes("resume_journal"));

  for (const inbound of [
    "pty_sync_launch",
    "pty_sync_probe_occupancy",
    "pty_sync_put_attachment",
    "pty_sync_interrupt",
  ]) {
    assert.equal(PTY_SYNC_INBOUND_TYPES.has(inbound), true);
    assert.equal(isPtySyncInboundType(inbound), true);
    assert.equal(isPtySyncOutboundType(inbound), false);
  }
  for (const outbound of [
    "pty_sync_launch_ack",
    "pty_sync_probe_occupancy_ack",
    "pty_sync_attachment_ack",
    "pty_sync_interrupt_ack",
  ]) {
    assert.equal(PTY_SYNC_OUTBOUND_TYPES.has(outbound), true);
    assert.equal(isPtySyncOutboundType(outbound), true);
    assert.equal(isPtySyncInboundType(outbound), false);
  }
});

test("resolveDefaultShell handles win32 and POSIX environments", () => {
  assert.deepEqual(resolveDefaultShell("win32", { COMSPEC: "C:\\Windows\\System32\\cmd.exe" }), {
    command: "C:\\Windows\\System32\\cmd.exe",
    args: [],
  });
  assert.deepEqual(resolveDefaultShell("win32", { COMSPEC: "   " }), {
    command: "powershell.exe",
    args: [],
  });
  assert.deepEqual(resolveDefaultShell("win32", {}), {
    command: "powershell.exe",
    args: [],
  });

  assert.deepEqual(resolveDefaultShell("darwin", { SHELL: "/opt/homebrew/bin/fish" }), {
    command: "/opt/homebrew/bin/fish",
    args: ["-l"],
  });
  assert.deepEqual(resolveDefaultShell("linux", { SHELL: "  " }), {
    command: "/bin/zsh",
    args: ["-l"],
  });
  assert.deepEqual(resolveDefaultShell("linux", {}), {
    command: "/bin/zsh",
    args: ["-l"],
  });
});

test("validators accept valid values and reject injection/control-char payloads", () => {
  // Model
  assert.equal(validateAgentModel("claude-sonnet-4-6"), "claude-sonnet-4-6");
  assert.equal(
    validateAgentModel("anthropic/claude-opus-4-6:2026"),
    "anthropic/claude-opus-4-6:2026",
  );
  assert.equal(validateAgentModel("gpt-5.4_preview"), "gpt-5.4_preview");
  assert.equal(validateAgentModel("a".repeat(128)), "a".repeat(128));

  assertManagedError(() => validateAgentModel(""), "invalid_model");
  assertManagedError(() => validateAgentModel("   "), "invalid_model");
  assertManagedError(() => validateAgentModel("-danger"), "invalid_model");
  assertManagedError(() => validateAgentModel("--model"), "invalid_model");
  assertManagedError(() => validateAgentModel(".hidden"), "invalid_model");
  assertManagedError(() => validateAgentModel("claude sonnet"), "invalid_model");
  assertManagedError(() => validateAgentModel("claude;rm -rf /"), "invalid_model");
  assertManagedError(() => validateAgentModel("claude\n--bypass"), "invalid_model");
  assertManagedError(() => validateAgentModel("claude\0"), "invalid_model");
  assertManagedError(() => validateAgentModel("a".repeat(129)), "invalid_model");

  // Native session ID (allows POSIX and Windows paths for pi session files)
  assert.equal(validateNativeSessionId("  sess_01-abc  "), "sess_01-abc");
  assert.equal(
    validateNativeSessionId("/Users/dev/.pi/sessions/2026-12-23_uuid.jsonl"),
    "/Users/dev/.pi/sessions/2026-12-23_uuid.jsonl",
  );
  assert.equal(
    validateNativeSessionId("C:\\Users\\dev\\.pi\\sessions\\abc.jsonl"),
    "C:\\Users\\dev\\.pi\\sessions\\abc.jsonl",
  );
  assert.equal(validateNativeSessionId("s".repeat(256)), "s".repeat(256));

  assertManagedError(() => validateNativeSessionId(""), "invalid_session_id");
  assertManagedError(() => validateNativeSessionId("   "), "invalid_session_id");
  assertManagedError(() => validateNativeSessionId("-r"), "invalid_session_id");
  assertManagedError(
    () => validateNativeSessionId("--dangerously-skip-permissions"),
    "invalid_session_id",
  );
  assertManagedError(() => validateNativeSessionId("  -flag"), "invalid_session_id");
  assertManagedError(() => validateNativeSessionId("sess\0id"), "invalid_session_id");
  assertManagedError(() => validateNativeSessionId("sess\nid"), "invalid_session_id");
  assertManagedError(() => validateNativeSessionId("sess\rid"), "invalid_session_id");
  assertManagedError(() => validateNativeSessionId("sess\tid"), "invalid_session_id");
  assertManagedError(() => validateNativeSessionId("sess\x1bid"), "invalid_session_id");
  assertManagedError(() => validateNativeSessionId("sess\x7fid"), "invalid_session_id");
  assertManagedError(() => validateNativeSessionId("sess\x85id"), "invalid_session_id");
  assertManagedError(() => validateNativeSessionId("sess\x9bid"), "invalid_session_id");
  assertManagedError(() => validateNativeSessionId("s".repeat(257)), "invalid_session_id");

  // CWD
  assert.equal(validateLaunchCwd("  /workspace/My Project  "), "/workspace/My Project");
  assert.equal(validateLaunchCwd("c".repeat(2048)), "c".repeat(2048));
  assertManagedError(() => validateLaunchCwd(""), "invalid_cwd");
  assertManagedError(() => validateLaunchCwd("   "), "invalid_cwd");
  assertManagedError(() => validateLaunchCwd("/workspace\0/app"), "invalid_cwd");
  assertManagedError(() => validateLaunchCwd("/workspace\n/app"), "invalid_cwd");
  assertManagedError(() => validateLaunchCwd("/workspace\r/app"), "invalid_cwd");
  assertManagedError(() => validateLaunchCwd("c".repeat(2049)), "invalid_cwd");

  // Command override
  assert.equal(validateCommandOverride("  /usr/local/bin/claude  "), "/usr/local/bin/claude");
  assert.equal(validateCommandOverride("k".repeat(512)), "k".repeat(512));
  assertManagedError(() => validateCommandOverride(""), "invalid_command");
  assertManagedError(() => validateCommandOverride("   "), "invalid_command");
  assertManagedError(() => validateCommandOverride("claude\0"), "invalid_command");
  assertManagedError(() => validateCommandOverride("claude\n"), "invalid_command");
  assertManagedError(() => validateCommandOverride("claude\r"), "invalid_command");
  assertManagedError(() => validateCommandOverride("k".repeat(513)), "invalid_command");
});

test("resolveAgentLaunchSpec builds exact args for claude", () => {
  assert.deepEqual(resolveAgentLaunchSpec({ engine: "claude", cwd: "/repo" }), {
    engine: "claude",
    command: "claude",
    args: [],
    cwd: "/repo",
    attachmentStyle: "bracketed",
    metadata: { engine: "claude" },
  });

  assert.deepEqual(
    resolveAgentLaunchSpec({
      engine: "claude",
      cwd: "/repo",
      mode: "new",
      nativeSessionId: "uuid-1",
      model: "claude-opus-4-6",
      permissionMode: "default",
      commandOverride: "/opt/bin/claude",
      metadata: { label: "Claude", workspaceId: "ws-1", matterId: "m-2" },
    }),
    {
      engine: "claude",
      command: "/opt/bin/claude",
      args: [
        "--session-id",
        "uuid-1",
        "--model",
        "claude-opus-4-6",
        "--permission-mode",
        "default",
      ],
      cwd: "/repo",
      attachmentStyle: "bracketed",
      metadata: {
        engine: "claude",
        nativeSessionId: "uuid-1",
        label: "Claude",
        workspaceId: "ws-1",
        matterId: "m-2",
      },
    },
  );

  assert.deepEqual(
    resolveAgentLaunchSpec({
      engine: "claude",
      cwd: "/repo",
      mode: "resume",
      nativeSessionId: "uuid-1",
      model: "claude-sonnet-4-6",
      permissionMode: "bypass",
    }),
    {
      engine: "claude",
      command: "claude",
      args: [
        "--resume",
        "uuid-1",
        "--model",
        "claude-sonnet-4-6",
        "--dangerously-skip-permissions",
      ],
      cwd: "/repo",
      attachmentStyle: "bracketed",
      metadata: {
        engine: "claude",
        nativeSessionId: "uuid-1",
      },
    },
  );
});

test("resolveAgentLaunchSpec builds exact args for codex", () => {
  assert.deepEqual(
    resolveAgentLaunchSpec({
      engine: "codex",
      cwd: "/repo",
      model: "gpt-5.4",
      permissionMode: "default",
    }),
    {
      engine: "codex",
      command: "codex",
      args: [
        "--model",
        "gpt-5.4",
        "--ask-for-approval",
        "on-request",
        "--sandbox",
        "workspace-write",
      ],
      cwd: "/repo",
      attachmentStyle: "bracketed",
      metadata: { engine: "codex" },
    },
  );

  assert.deepEqual(
    resolveAgentLaunchSpec({
      engine: "codex",
      cwd: "/repo",
      mode: "resume",
      nativeSessionId: "thread-42",
      model: "o3",
      permissionMode: "bypass",
    }),
    {
      engine: "codex",
      command: "codex",
      args: [
        "resume",
        "thread-42",
        "--model",
        "o3",
        "--ask-for-approval",
        "never",
        "--sandbox",
        "danger-full-access",
      ],
      cwd: "/repo",
      attachmentStyle: "bracketed",
      metadata: { engine: "codex", nativeSessionId: "thread-42" },
    },
  );
});

test("empty event terminals honor explicit bypass without a prompt or changing other launches", () => {
  const args = (engine: ManagedAgentEngine) =>
    resolveAgentLaunchSpec({
      engine,
      cwd: "/repo",
      mode: "new",
      permissionMode: "bypass",
    }).args;
  assert.deepEqual(args("claude"), ["--dangerously-skip-permissions"]);
  assert.deepEqual(args("codex"), [
    "--ask-for-approval",
    "never",
    "--sandbox",
    "danger-full-access",
  ]);
  assert.deepEqual(args("opencode"), ["--auto"]);
  assert.deepEqual(args("pi"), []);
  assert.deepEqual(args("kimi"), ["--auto"]);
  assert.deepEqual(
    resolveAgentLaunchSpec({ engine: "kimi", cwd: "/repo", mode: "new" }).args,
    [],
  );
  assert.deepEqual(
    resolveAgentLaunchSpec({
      engine: "kimi",
      cwd: "/repo",
      mode: "resume",
      nativeSessionId: "existing",
      permissionMode: "bypass",
    }).args,
    ["--session", "existing"],
  );
});

test("resolveAgentLaunchSpec builds exact args for pi, kimi, opencode, gemini, and shell", () => {
  // pi: new with nativeSessionId vs resume with session path
  assert.deepEqual(
    resolveAgentLaunchSpec({
      engine: "pi",
      cwd: "/repo",
      mode: "new",
      nativeSessionId: "pi-new-1",
      model: "anthropic/claude-sonnet-4-6",
    }),
    {
      engine: "pi",
      command: "pi",
      args: ["--session-id", "pi-new-1", "--model", "anthropic/claude-sonnet-4-6"],
      cwd: "/repo",
      attachmentStyle: "bracketed",
      metadata: { engine: "pi", nativeSessionId: "pi-new-1" },
    },
  );
  assert.deepEqual(
    resolveAgentLaunchSpec({
      engine: "pi",
      cwd: "/repo",
      mode: "resume",
      nativeSessionId: "/Users/dev/.pi/sessions/session.jsonl",
    }),
    {
      engine: "pi",
      command: "pi",
      args: ["--session", "/Users/dev/.pi/sessions/session.jsonl"],
      cwd: "/repo",
      attachmentStyle: "bracketed",
      metadata: { engine: "pi", nativeSessionId: "/Users/dev/.pi/sessions/session.jsonl" },
    },
  );

  // kimi: new + resume + model
  assert.deepEqual(
    resolveAgentLaunchSpec({
      engine: "kimi",
      cwd: "/repo",
      mode: "new",
      model: "kimi-k2.5",
    }),
    {
      engine: "kimi",
      command: "kimi",
      args: ["--model", "kimi-k2.5"],
      cwd: "/repo",
      attachmentStyle: "bracketed",
      metadata: { engine: "kimi" },
    },
  );
  assert.deepEqual(
    resolveAgentLaunchSpec({
      engine: "kimi",
      cwd: "/repo",
      mode: "resume",
      nativeSessionId: "kimi-77",
      model: "kimi-k2.5",
    }),
    {
      engine: "kimi",
      command: "kimi",
      args: ["--session", "kimi-77", "--model", "kimi-k2.5"],
      cwd: "/repo",
      attachmentStyle: "bracketed",
      metadata: { engine: "kimi", nativeSessionId: "kimi-77" },
    },
  );

  // opencode: new default vs resume bypass
  assert.deepEqual(
    resolveAgentLaunchSpec({
      engine: "opencode",
      cwd: "/repo",
      mode: "new",
      permissionMode: "default",
    }),
    {
      engine: "opencode",
      command: "opencode",
      args: [],
      cwd: "/repo",
      attachmentStyle: "bracketed",
      metadata: { engine: "opencode" },
    },
  );
  assert.deepEqual(
    resolveAgentLaunchSpec({
      engine: "opencode",
      cwd: "/repo",
      mode: "resume",
      nativeSessionId: "oc-1",
      permissionMode: "bypass",
    }),
    {
      engine: "opencode",
      command: "opencode",
      args: ["--session", "oc-1", "--auto"],
      cwd: "/repo",
      attachmentStyle: "bracketed",
      metadata: { engine: "opencode", nativeSessionId: "oc-1" },
    },
  );

  // gemini: uses "at" attachmentStyle and --approval-mode default/yolo
  assert.deepEqual(
    resolveAgentLaunchSpec({
      engine: "gemini",
      cwd: "/repo",
      mode: "new",
      model: "gemini-2.5-pro",
      permissionMode: "default",
    }),
    {
      engine: "gemini",
      command: "gemini",
      args: ["--model", "gemini-2.5-pro", "--approval-mode", "default"],
      cwd: "/repo",
      attachmentStyle: "at",
      metadata: { engine: "gemini" },
    },
  );
  assert.deepEqual(
    resolveAgentLaunchSpec({
      engine: "gemini",
      cwd: "/repo",
      mode: "resume",
      nativeSessionId: "gem-99",
      model: "gemini-2.5-flash",
      permissionMode: "bypass",
    }),
    {
      engine: "gemini",
      command: "gemini",
      args: ["--resume", "gem-99", "--model", "gemini-2.5-flash", "--approval-mode", "yolo"],
      cwd: "/repo",
      attachmentStyle: "at",
      metadata: { engine: "gemini", nativeSessionId: "gem-99" },
    },
  );

  // shell: default shell and commandOverride
  assert.deepEqual(
    resolveAgentLaunchSpec({
      engine: "shell",
      cwd: "/repo",
      platform: "darwin",
      env: { SHELL: "/bin/bash" },
    }),
    {
      engine: "shell",
      command: "/bin/bash",
      args: ["-l"],
      cwd: "/repo",
      attachmentStyle: "bracketed",
      metadata: { engine: "shell" },
    },
  );
  assert.deepEqual(
    resolveAgentLaunchSpec({
      engine: "shell",
      cwd: "C:\\repo",
      platform: "win32",
      env: {},
    }),
    {
      engine: "shell",
      command: "powershell.exe",
      args: [],
      cwd: "C:\\repo",
      attachmentStyle: "bracketed",
      metadata: { engine: "shell" },
    },
  );
  assert.deepEqual(
    resolveAgentLaunchSpec({
      engine: "shell",
      cwd: "/repo",
      commandOverride: "/usr/bin/fish",
      platform: "darwin",
      env: { SHELL: "/bin/zsh" },
    }),
    {
      engine: "shell",
      command: "/usr/bin/fish",
      args: [],
      cwd: "/repo",
      attachmentStyle: "bracketed",
      metadata: { engine: "shell" },
    },
  );
});

test("resolveAgentLaunchSpec rejects invalid launch parameters and injection attempts", () => {
  // Shell resume unsupported (with or without nativeSessionId)
  assertManagedError(
    () => resolveAgentLaunchSpec({ engine: "shell", cwd: "/repo", mode: "resume" }),
    "resume_unsupported",
  );
  assertManagedError(
    () =>
      resolveAgentLaunchSpec({
        engine: "shell",
        cwd: "/repo",
        mode: "resume",
        nativeSessionId: "sess-1",
      }),
    "resume_unsupported",
  );

  // Missing nativeSessionId on resume for all non-shell engines
  const resumableEngines: ManagedAgentEngine[] = [
    "claude",
    "codex",
    "pi",
    "kimi",
    "opencode",
    "gemini",
  ];
  for (const engine of resumableEngines) {
    assertManagedError(
      () => resolveAgentLaunchSpec({ engine, cwd: "/repo", mode: "resume" }),
      "invalid_session_id",
    );
  }

  // Flag injection via leading dash in nativeSessionId
  assertManagedError(
    () =>
      resolveAgentLaunchSpec({
        engine: "claude",
        cwd: "/repo",
        mode: "resume",
        nativeSessionId: "--dangerously-skip-permissions",
      }),
    "invalid_session_id",
  );
  assertManagedError(
    () =>
      resolveAgentLaunchSpec({
        engine: "claude",
        cwd: "/repo",
        mode: "new",
        nativeSessionId: "-p",
      }),
    "invalid_session_id",
  );

  // Invalid model / cwd / commandOverride / engine
  assertManagedError(
    () => resolveAgentLaunchSpec({ engine: "codex", cwd: "/repo", model: "--evil" }),
    "invalid_model",
  );
  assertManagedError(
    () => resolveAgentLaunchSpec({ engine: "codex", cwd: "/repo\n/etc" }),
    "invalid_cwd",
  );
  assertManagedError(
    () => resolveAgentLaunchSpec({ engine: "codex", cwd: "/repo", commandOverride: "codex\r" }),
    "invalid_command",
  );
  assertManagedError(
    () =>
      resolveAgentLaunchSpec({
        engine: "invalid-engine" as ManagedAgentEngine,
        cwd: "/repo",
      }),
    "invalid_engine",
  );
});

test("Codex sandbox and effort are explicit and validated", () => {
  const opts = { engine: "codex", cwd: process.cwd(), permissionMode: "read-only" } as const;
  for (const reasoningEffort of ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const) {
    assert.deepEqual(resolveAgentLaunchSpec({ ...opts, reasoningEffort }).args, [
      "-c",
      `model_reasoning_effort="${reasoningEffort}"`,
      "--sandbox",
      "read-only",
    ]);
  }
  assert.deepEqual(
    resolveAgentLaunchSpec({
      engine: "codex",
      cwd: process.cwd(),
      model: "gpt-5.4",
      reasoningEffort: "high",
      serviceTier: "priority",
      permissionMode: "bypass",
    }).args,
    [
      "--model",
      "gpt-5.4",
      "-c",
      'model_reasoning_effort="high"',
      "-c",
      'service_tier="priority"',
      "--ask-for-approval",
      "never",
      "--sandbox",
      "danger-full-access",
    ],
  );
  assert.deepEqual(
    resolveAgentLaunchSpec({
      engine: "codex",
      cwd: process.cwd(),
      serviceTier: "default",
    }).args,
    ["-c", 'service_tier="default"'],
  );
  assert.throws(
    () => resolveAgentLaunchSpec({ engine: "codex", cwd: process.cwd(), serviceTier: 'bad"inject' }),
    { code: "invalid_service_tier" },
  );
  for (const engine of MANAGED_AGENT_ENGINES.filter((e) => e !== "codex"))
    assert.throws(() => resolveAgentLaunchSpec({ ...opts, engine }), {
      code: "unsupported_permission",
    });
  // @ts-expect-error untrusted IPC payload
  assert.throws(() => resolveAgentLaunchSpec({ ...opts, reasoningEffort: "bad" }), {
    code: "invalid_reasoning_effort",
  });
});

test("MANAGED_CLI_ENGINES, isManagedCliEngine, and MANAGED_ENGINE_PROFILES stay in lockstep with resolveAgentLaunchSpec", () => {
  assert.deepEqual(
    MANAGED_CLI_ENGINES,
    MANAGED_AGENT_ENGINES.filter((engine) => engine !== "shell"),
  );
  assert.deepEqual(Object.keys(MANAGED_ENGINE_PROFILES).sort(), [...MANAGED_CLI_ENGINES].sort());

  for (const engine of MANAGED_CLI_ENGINES) {
    assert.equal(isManagedCliEngine(engine), true);
  }
  for (const nonCli of ["shell", "", "bash", "CLAUDE", "cursor", null, undefined, 123, {}]) {
    assert.equal(isManagedCliEngine(nonCli), false);
  }

  const sampleUuid = "01a2c091-fa9d-7cc1-b34b-476b461abb55";
  for (const engine of MANAGED_CLI_ENGINES) {
    const profile = MANAGED_ENGINE_PROFILES[engine as ManagedCliEngine];
    assert.ok(profile.binaryAliases.includes(profile.command));

    const sessionId = engine === "codex" ? sampleUuid : `${engine}-sess-42`;
    const spec = resolveAgentLaunchSpec({
      engine,
      cwd: "/repo",
      mode: "resume",
      nativeSessionId: sessionId,
    });

    assert.equal(spec.command, profile.command);
    if (profile.resume.kind === "subcommand") {
      assert.deepEqual(spec.args.slice(0, 2), [profile.resume.keyword, sessionId]);
      if (profile.resume.idPattern) {
        assert.equal(profile.resume.idPattern.test(sessionId), true);
      }
    } else {
      assert.ok(profile.resume.acceptedFlags.includes(profile.resume.flag));
      assert.deepEqual(spec.args.slice(0, 2), [profile.resume.flag, sessionId]);
    }
  }
});

test("resolveManagedCliEngineByBinary resolves all 6 engines, aliases, paths, suffixes, quotes, and rejects unknown/shell", () => {
  // Canonical binaries for all 6 managed CLI engines
  assert.equal(resolveManagedCliEngineByBinary("claude"), "claude");
  assert.equal(resolveManagedCliEngineByBinary("codex"), "codex");
  assert.equal(resolveManagedCliEngineByBinary("pi"), "pi");
  assert.equal(resolveManagedCliEngineByBinary("kimi"), "kimi");
  assert.equal(resolveManagedCliEngineByBinary("opencode"), "opencode");
  assert.equal(resolveManagedCliEngineByBinary("gemini"), "gemini");

  // Binary aliases
  assert.equal(resolveManagedCliEngineByBinary("claude-code"), "claude");
  assert.equal(resolveManagedCliEngineByBinary("gemini-cli"), "gemini");
  assert.equal(resolveManagedCliEngineByBinary("kimi-cli"), "kimi");
  assert.equal(resolveManagedCliEngineByBinary("pi-coding-agent"), "pi");

  // POSIX and Windows paths, case-insensitivity, and executable extensions
  assert.equal(resolveManagedCliEngineByBinary("/usr/local/bin/claude"), "claude");
  assert.equal(resolveManagedCliEngineByBinary("/opt/homebrew/bin/gemini-cli"), "gemini");
  assert.equal(resolveManagedCliEngineByBinary("/Users/dev/.npm-global/bin/pi-coding-agent"), "pi");
  assert.equal(
    resolveManagedCliEngineByBinary("C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd"),
    "codex",
  );
  assert.equal(
    resolveManagedCliEngineByBinary("C:\\Program Files\\Claude\\CLAUDE.EXE"),
    "claude",
  );
  assert.equal(resolveManagedCliEngineByBinary("D:\\tools\\kimi-cli.BAT"), "kimi");
  assert.equal(resolveManagedCliEngineByBinary("opencode.exe"), "opencode");

  // Optional @version suffixes (with and without executable suffix)
  assert.equal(resolveManagedCliEngineByBinary("claude@2.1.0"), "claude");
  assert.equal(resolveManagedCliEngineByBinary("claude-code@1.2.3-beta.1"), "claude");
  assert.equal(resolveManagedCliEngineByBinary("/opt/shims/codex@0.180.0"), "codex");
  assert.equal(resolveManagedCliEngineByBinary("C:\\bin\\codex@0.180.0.exe"), "codex");
  assert.equal(resolveManagedCliEngineByBinary("gemini-cli@latest"), "gemini");
  assert.equal(resolveManagedCliEngineByBinary("pi@v0.50.0.cmd"), "pi");

  // Quoted tokens (single and double quotes, whitespace padding)
  assert.equal(resolveManagedCliEngineByBinary('"claude"'), "claude");
  assert.equal(resolveManagedCliEngineByBinary("'/usr/local/bin/codex'"), "codex");
  assert.equal(
    resolveManagedCliEngineByBinary('"C:\\Program Files\\Codex\\codex.exe"'),
    "codex",
  );
  assert.equal(resolveManagedCliEngineByBinary('  "kimi-cli"  '), "kimi");

  // Empty, unknown, malformed, and shell binaries always return null
  for (const unknown of [
    "",
    "   ",
    '""',
    "''",
    "/",
    "\\",
    "shell",
    "/bin/zsh",
    "/bin/bash",
    "powershell.exe",
    "cmd.exe",
    "node",
    "python3",
    "vim",
    "@claude",
    "claude@",
    "claude --resume id",
  ]) {
    assert.equal(
      resolveManagedCliEngineByBinary(unknown),
      null,
      `Expected null for ${JSON.stringify(unknown)}`,
    );
  }
});

test("isNonInteractiveCliArgv distinguishes one-shot/non-interactive invocations from interactive CLI sessions", () => {
  // Positive non-interactive cases
  const nonInteractiveCases: Array<[ManagedCliEngine, readonly string[]]> = [
    ["claude", ["claude", "-p", "hi"]],
    ["claude", ["claude", "--print", "hi"]],
    ["claude", ["claude", "--print=json", "hi"]],
    ["claude", ["claude", "--help=all"]],
    ["claude", ["claude", "-h"]],
    ["claude", ["claude", "-v"]],
    ["claude", ["claude", "--non-interactive"]],
    ["claude", ["claude", "--headless"]],
    ["claude", ["claude", "auth", "status"]],
    ["claude", ["claude", "mcp", "list"]],
    ["claude", ["claude", "doctor"]],
    ["claude", ["claude", "update"]],
    ["claude", ["claude", "upgrade"]],
    ["claude", ["claude", "config", "list"]],
    ["claude", ["claude", "help"]],
    ["claude", ["claude", "version"]],
    ["claude", ["claude", "status"]],
    ["claude", ["claude", "-c", "-p", "hi"]],
    ["claude", ["claude", "--model", "sonnet", "--print", "hi"]],
    ["claude", ["claude", "--resume", "sess-1", "-p", "hi"]],
    ["codex", ["codex", "exec", "ls"]],
    ["codex", ["codex", "--profile", "work", "exec", "ls"]],
    ["codex", ["codex", "-p", "work", "exec", "ls"]],
    ["codex", ["codex", "--config", "x=1", "exec", "ls"]],
    ["pi", ["pi", "-p", "hi"]],
    ["kimi", ["kimi", "-p", "hi"]],
    ["codex", ["codex", "--model", "gpt-5.4", "exec", "ls"]],
    ["codex", ["codex", "-C", "/repo", "-c", 'model_reasoning_effort="high"', "exec", "ls"]],
    ["codex", ["codex", "--cwd", "/repo", "--sandbox", "read-only", "exec", "ls"]],
    ["codex", ["codex", "--ask-for-approval", "never", "exec", "ls"]],
    ["codex", ["codex", "--version"]],
    ["codex", ["codex", "mcp", "list"]],
    ["codex", ["codex", "login"]],
    ["codex", ["codex", "logout"]],
    ["codex", ["codex", "completion", "zsh"]],
    ["codex", ["codex", "resume", "01a2c091-fa9d-7cc1-b34b-476b461abb55", "--help"]],
    ["gemini", ["gemini", "-p", "hi"]],
    ["gemini", ["gemini", "--prompt", "hi"]],
    ["gemini", ["gemini", "--prompt=hi"]],
    ["kimi", ["kimi", "--help"]],
    ["pi", ["pi", "--help"]],
    ["opencode", ["opencode", "--version"]],
    ["opencode", ["opencode", "run", "fix tests"]],
  ];

  for (const [engine, argv] of nonInteractiveCases) {
    assert.equal(
      isNonInteractiveCliArgv(engine, argv),
      true,
      `Expected non-interactive for ${engine}: ${JSON.stringify(argv)}`,
    );
  }

  // Interactive cases (must return false)
  const interactiveCases: Array<[ManagedCliEngine, readonly string[]]> = [
    ["codex", ["codex"]],
    ["codex", ["codex", "resume", "01a2c091-fa9d-7cc1-b34b-476b461abb55"]],
    [
      "codex",
      [
        "codex",
        "-C",
        "/repo",
        "--model",
        "o3",
        "-c",
        'model_reasoning_effort="high"',
        "--sandbox",
        "read-only",
        "resume",
        "01a2c091-fa9d-7cc1-b34b-476b461abb55",
      ],
    ],
    ["codex", ["codex", "resume", "status"]],
    ["codex", ["codex", "-p", "work"]],
    ["codex", ["codex", "--profile", "status"]],
    ["codex", ["codex", "-p", "work", "resume", "01a2c091-fa9d-7cc1-b34b-476b461abb55"]],
    ["claude", ["claude"]],
    ["claude", ["claude", "--resume", "sess-123"]],
    ["claude", ["claude", "--model", "sonnet"]],
    ["claude", ["claude", "-m", "opus", "--permission-mode", "default"]],
    ["claude", ["claude", "-c"]],
    ["claude", ["claude", "--session-id", "status"]],
    ["claude", ["claude", "--", "-p"]],
    ["claude", ["claude", "--", "exec"]],
    ["kimi", ["kimi"]],
    ["kimi", ["kimi", "--session", "kimi-42"]],
    ["kimi", ["kimi", "--session", "doctor"]],
    ["pi", ["pi"]],
    ["pi", ["pi", "--session", "/Users/dev/.pi/sessions/abc.jsonl"]],
    ["pi", ["pi", "--session-id", "pi-1"]],
    ["opencode", ["opencode"]],
    ["opencode", ["opencode", "--session", "oc-1"]],
    ["opencode", ["opencode", "-s", "help"]],
    ["gemini", ["gemini"]],
    ["gemini", ["gemini", "--resume", "gem-1"]],
    ["gemini", ["gemini", "--approval-mode", "yolo"]],
    ["gemini", ["gemini", "--prompt-interactive", "hello"]],
    ["codex", []],
  ];

  for (const [engine, argv] of interactiveCases) {
    assert.equal(
      isNonInteractiveCliArgv(engine, argv),
      false,
      `Expected interactive for ${engine}: ${JSON.stringify(argv)}`,
    );
  }
});
