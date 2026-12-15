// End-to-end scheduler control channel over the real relay service and BrowserCodec,
// with deterministic synthetic step runners and zero external network access.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { generateDeviceKeyPair } from "../../packages/bridge/cc-bridge/src/e2e/crypto.js";
import { SessionKeyStore, memorySessionKeyPersistence } from "../../packages/bridge/cc-bridge/src/e2e/key-store.js";
import { SELFHOST_CLEANUP_UNCONFIRMED_EXIT_CODE } from "../../packages/bridge/cc-bridge/src/selfhost-cli.js";
import { configureSelfHostedEnvironment } from "../../packages/bridge/cc-bridge/src/selfhost/config.js";
import { SelfHostedRuntimeOwnership } from "../../packages/bridge/cc-bridge/src/selfhost/runtime-ownership.js";
import { startSchedulerBridge } from "../../packages/bridge/cc-bridge/src/selfhost/scheduler-bridge.js";
import { CHILD_SHUTDOWN_UNCONFIRMED_EXIT_CODE, SelfHostedSupervisor, type GuardianChild } from "../../packages/bridge/desktop-bridge/src/selfhost-supervisor.js";
import {
  SCHEDULER_ENGINES,
  parseSchedulerOutboundPayload,
  type SchedulerInboundPayload,
  type SchedulerOutboundPayload,
} from "../../packages/bridge/cc-bridge/src/selfhost/scheduler-protocol.js";
import { createLocalQuotaSources, type StepRunnerDeps } from "../../packages/bridge/cc-bridge/src/scheduler-runners/index.js";
import type { QuotaSource, StepRunner } from "../../packages/bridge/cc-bridge/src/scheduler/index.js";
import { createAgentControlService } from "../../packages/relay/src/server.js";
import { initializeState } from "../../packages/relay/src/state.js";
import { BrowserCodec, createIdentity, unwrap } from "../../apps/web/src/crypto.js";
import { BrowserSequenceRecovery } from "../../apps/web/src/sequence-recovery.js";

const require = createRequire(new URL("../../packages/relay/package.json", import.meta.url));
const { WebSocket } = require("ws") as typeof import("../../packages/relay/node_modules/@types/ws/index.js");

const CONTROL_SESSION = "__grok_control__";

test("selfhost scheduler bridge synchronizes encrypted snapshots, gates external steps, and completes non-owner review", { timeout: 20_000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-control-scheduler-"));
  const workdir = path.join(root, "project");
  await mkdir(workdir, { recursive: true });
  const savedEnv = { ...process.env };

  const owner = await initializeState(path.join(root, "service"), "http://127.0.0.1:0", ["cc", "codex", "cursor", "grok", "scheduler"]);
  const service = await createAgentControlService({ dataDirectory: path.join(root, "service"), publicUrl: owner.serverUrl });
  const origin = await service.listen(0);

  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    assert.equal(url.origin, origin, "scheduler fixture attempted external HTTP");
    return originalFetch(input, { ...init, redirect: "error" });
  });

  let handle: ReturnType<typeof startSchedulerBridge> | undefined;
  const sockets: InstanceType<typeof WebSocket>[] = [];
  t.after(async () => {
    await handle?.stop();
    for (const socket of sockets) socket.terminate();
    await service.close();
    for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
    Object.assign(process.env, savedEnv);
    t.mock.restoreAll();
    await rm(root, { recursive: true, force: true });
  });

  const profile = path.join(root, "profile");
  await mkdir(profile, { mode: 0o700 });
  const connection = { ...owner.bridges.scheduler, engine: "scheduler" as const, serverUrl: origin, accountScope: owner.accountScope };
  configureSelfHostedEnvironment(connection, profile, process.env);

  const phoneIdentity = await createIdentity();
  const keyRegistration = await fetch(`${origin}/api/v1/scheduler/device-keys`, {
    method: "POST",
    headers: { authorization: `Bearer ${owner.web.token}`, "content-type": "application/json" },
    body: JSON.stringify({ deviceId: owner.web.deviceId, deviceKind: "phone", publicKey: phoneIdentity.publicKey }),
  });
  assert.equal(keyRegistration.status, 200);

  const nowMs = Date.now();
  const dshHome = path.join(root, "fixture-dsh");
  await mkdir(dshHome);
  await writeFile(path.join(dshHome, "settings.yaml"), "agent-default-model:\n  provider: deepseek-official\n");
  const dshCredentials = path.join(dshHome, ".credentials.yaml");
  const useDshKey = (key: string) => writeFile(dshCredentials, "refs:\n  DEEPSEEK_API_KEY: " + key + "\n", { mode: 0o600 });
  await useDshKey("fixture-dsh-a");
  let dshReadFails = false;
  const localQuota = createLocalQuotaSources({
    home: root, cwd: workdir, env: { DSH_HOME: dshHome }, now: () => nowMs,
    fetchImpl: (async (url: unknown) => {
      assert.equal(url, "https://api.deepseek.com/user/balance");
      return dshReadFails ? new Response("", { status: 503 })
        : Response.json({ balance_infos: [{ currency: "CNY", total_balance: "9.25" }] });
    }) as never,
  });
  let holdPlanResult: Promise<void> | undefined;
  let holdQuotaRefresh: Promise<void> | null = null;
  let notifyQuotaEntered: (() => void) | null = null;
  const quotaSources: Partial<Record<(typeof SCHEDULER_ENGINES)[number], QuotaSource>> = {
    dsh: localQuota.dsh,
    cc: async () => {
      notifyQuotaEntered?.();
      if (holdQuotaRefresh) await holdQuotaRefresh;
      return {
        engine: "cc",
        plan: "Max",
        sourceMode: "subscription",
        observedAt: nowMs,
        sourceAt: nowMs,
        windows: [
          { id: "five_hour", label: "5 小时", usedPercent: 20, resetsAt: nowMs + 3600_000, lengthMinutes: 300 },
          { id: "seven_day", label: "本周", usedPercent: 15, resetsAt: nowMs + 86_400_000, lengthMinutes: 10080 },
        ],
      };
    },
    codex: async () => ({
      engine: "codex",
      plan: "Plus",
      sourceMode: "subscription",
      observedAt: nowMs,
      sourceAt: nowMs,
      windows: [
        { id: "five_hour", label: "5 小时", usedPercent: 25, resetsAt: nowMs + 3600_000, lengthMinutes: 300 },
        { id: "seven_day", label: "本周", usedPercent: 10, resetsAt: nowMs + 86_400_000, lengthMinutes: 10080 },
      ],
    }),
  };

  const dispatchedEngines: { prompt: string; engine: string }[] = [];
  const syntheticRunner = (deps: StepRunnerDeps): StepRunner => (runOpts, onEvent) => {
    const lifetime = new AbortController();
    dispatchedEngines.push({ prompt: runOpts.prompt, engine: runOpts.engine });
    const done = (async () => {
      if (runOpts.prompt.startsWith("你是规划员。")) {
        if (runOpts.prompt.includes("测试未排完先点开始")) await holdPlanResult;
        return {
          kind: "done" as const,
          text: JSON.stringify({
            title: "生成合成交付说明",
            order: {
              goal: "写入合成说明文件并完成外部发布前确认",
              deliverable: "notes.txt 包含 synthetic scheduler deliverable",
              done: ["notes.txt 已写入指定内容"],
              scope: ["notes.txt"],
              askWhen: ["外部动作前先问用户"],
            },
            steps: [
              {
                act: "写出 notes.txt",
                kind: "code",
                size: "S",
                brief: "在工作目录写入 notes.txt",
                inputs: [],
                acceptance: "notes.txt 存在且内容正确",
              },
              {
                act: "同步外部通知",
                kind: "external",
                size: "S",
                brief: "执行受控外部通知动作",
                inputs: [0],
                acceptance: "确认回执已生成",
              },
            ],
          }),
          usage: { input: 120, cacheRead: 0, cacheWrite: 0, output: 80 },
          costUsd: null,
        };
      }
      if (runOpts.prompt.includes("动手之前先立一个承诺")) {
        return {
          kind: "done" as const,
          text: JSON.stringify({
            make: "写出 notes.txt 并附回执",
            minutes: 15,
            touch: ["notes.txt"],
            given: [],
          }),
          usage: { input: 60, cacheRead: 0, cacheWrite: 0, output: 40 },
          costUsd: null,
        };
      }
      if (runOpts.prompt.startsWith("你是检查员，独立审查交付物")) {
        return {
          kind: "done" as const,
          text: "结论：通过\n交回：已独立核对 notes.txt 与外部动作回执一致。",
          usage: { input: 90, cacheRead: 0, cacheWrite: 0, output: 50 },
          costUsd: null,
        };
      }
      onEvent({ kind: "text", text: "正在执行受控步骤" });
      if (runOpts.prompt.includes("这一步：写出 notes.txt")) {
        const content = "synthetic scheduler deliverable\n";
        const denied = await deps.requestToolApproval?.({
          engine: runOpts.engine, cwd: runOpts.cwd, tool: "Write", input: JSON.stringify({ path: "declined.txt", content }),
        }, lifetime.signal);
        if (denied) await writeFile(path.join(runOpts.cwd, "declined.txt"), content, "utf8");
        const allowed = await deps.requestToolApproval?.({
          engine: runOpts.engine, cwd: runOpts.cwd, tool: "Write", input: JSON.stringify({ path: "notes.txt", content }),
        }, lifetime.signal);
        if (!allowed) return { kind: "error" as const, text: "write denied" };
        await writeFile(path.join(runOpts.cwd, "notes.txt"), content, "utf8");
        return {
          kind: "done" as const,
          text: "交回：已写入 notes.txt（synthetic scheduler deliverable）。",
          usage: { input: 150, cacheRead: 0, cacheWrite: 0, output: 90 },
          costUsd: null,
        };
      }
      return {
        kind: "done" as const,
        text: "交回：已完成用户批准后的受控外部通知。",
        usage: { input: 80, cacheRead: 0, cacheWrite: 0, output: 40 },
        costUsd: null,
      };
    })();
    return { done, stop() { lifetime.abort(); } };
  };

  const bridgeIdentity = generateDeviceKeyPair();
  const bridgePersistence = memorySessionKeyPersistence();
  const bridgeStore = new SessionKeyStore(
    { load: () => bridgeIdentity, save() {} },
    { accountScope: null, engine: "scheduler", persistence: bridgePersistence },
  );
  handle = startSchedulerBridge(connection, profile, bridgeStore, {
    runnerFactory: syntheticRunner,
    quotaSources,
    allowedRoots: [workdir],
    debounceMs: 10,
  });

  const web = new WebSocket(origin.replace("http:", "ws:") + "/selfhost/connect", { origin });
  sockets.push(web);
  const rawFrames: Record<string, any>[] = [];
  const decodedEvents: SchedulerOutboundPayload[] = [];

  let outboundSequence = 0;
  let latestKeyRevision = 0;
  const browser = new BrowserCodec(async (sessionId, keyRevision) => {
    const response = await fetch(`${origin}/api/v1/scheduler/session-keys?sessionId=${encodeURIComponent(sessionId)}&keyRevision=${keyRevision}`, {
      headers: { authorization: `Bearer ${owner.web.token}` },
    });
    assert.equal(response.status, 200);
    const body = await response.json() as { wrappedCek: string; keyRevision: number };
    latestKeyRevision = Math.max(latestKeyRevision, body.keyRevision);
    return unwrap(body.wrappedCek, phoneIdentity, sessionId);
  }, owner.web.deviceId, async () => ++outboundSequence);

  let decodeChain = Promise.resolve();
  let receiving = true;
  web.on("message", raw => {
    const frame = JSON.parse(raw.toString()) as Record<string, any>;
    rawFrames.push(frame);
    if (receiving && frame.type === "selfhost_grok_event") {
      decodeChain = decodeChain.then(async () => {
        const hello = [...rawFrames].reverse().find(item => item.type === "gb_hello");
        const opened = await browser.decrypt(frame, connection.bridgeId, hello ? String(hello.e2eBridgeEpoch) : undefined);
        decodedEvents.push(parseSchedulerOutboundPayload(opened.payload));
      });
    }
  });

  await new Promise<void>((resolve, reject) => {
    web.once("open", resolve);
    web.once("error", reject);
  });
  web.send(JSON.stringify({ type: "selfhost_auth", token: owner.web.token, engine: "scheduler", bridgeId: connection.bridgeId }));

  const waitFor = async <T>(label: string, check: () => T | undefined | false, timeoutMs = 8000): Promise<T> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      await decodeChain;
      const found = check();
      if (found) return found;
      if (Date.now() >= deadline) assert.fail(`Timed out waiting for ${label}`);
      await new Promise(resolve => setTimeout(resolve, 15));
    }
  };

  await waitFor("scheduler bridge ready", () =>
    rawFrames.some(frame => (frame.type === "selfhost_ready" && frame.status === "ready") || (frame.type === "selfhost_status" && frame.status === "ready")),
  );
  const initialSnapshotEvent = await waitFor("initial encrypted scheduler_snapshot", () =>
    decodedEvents.find(event => event.type === "scheduler_snapshot"),
  );
  assert.equal(initialSnapshotEvent.type, "scheduler_snapshot");
  assert.equal(initialSnapshotEvent.snapshot.version, 1);

  const readyFrame = rawFrames.find(frame => frame.type === "selfhost_ready")!;
  const currentHello = () => [...rawFrames].reverse().find(frame => frame.type === "gb_hello")!;

  const sendCommand = async (payload: SchedulerInboundPayload) => {
    const peerDirectory = await (await fetch(`${origin}/api/v1/scheduler/peer-keys?exclude=${owner.web.deviceId}`, {
      headers: { authorization: `Bearer ${owner.web.token}` },
    })).json() as { revision: number };
    const encrypted = await browser.encrypt(
      { type: "selfhost_grok_request", sessionId: CONTROL_SESSION, requestId: payload.requestId, payload },
      String(currentHello().e2eBridgeEpoch),
      peerDirectory.revision,
      latestKeyRevision,
    );
    web.send(JSON.stringify({ type: "selfhost_send", epoch: readyFrame.epoch, operationId: randomUUID(), frame: encrypted }));
    return waitFor(`command_receipt ${payload.type}`, () =>
      decodedEvents.find(event => event.type === "scheduler_event" && event.kind === "command_receipt" && event.requestId === payload.requestId),
    );
  };

  // 1. User-created pledge round-trip (including given revision) + forbidden workdir rejection (/etc, /var, scratch, sibling scratch)
  const otherWorkScratch = path.join(profile, "scheduler", "scratch", "w_other");
  await mkdir(otherWorkScratch, { recursive: true, mode: 0o700 });
  for (const [badCwd, expectedErr] of [
    ["/etc", "workdir_system_forbidden"],
    ["/var", "workdir_system_forbidden"],
    [path.join(profile, "scheduler", "scratch"), "workdir_scratch_forbidden"],
    [otherWorkScratch, "workdir_scratch_forbidden"],
  ] as const) {
    const forbiddenCreate = await sendCommand({
      type: "scheduler_work_create",
      requestId: randomUUID(),
      text: "测试越界目录",
      cwd: badCwd,
    });
    assert.equal(forbiddenCreate.type === "scheduler_event" && forbiddenCreate.ok, false);
    assert.equal(forbiddenCreate.type === "scheduler_event" && forbiddenCreate.error, expectedErr);
  }

  const makePledgeReceipt = await sendCommand({
    type: "scheduler_pledge_make",
    requestId: randomUUID(),
    who: "operator",
    make: "保持测试目录稳定",
    minutes: 30,
    cwd: workdir,
  });
  assert.equal(makePledgeReceipt.type === "scheduler_event" && makePledgeReceipt.ok, true);
  const userPledgeId = makePledgeReceipt.type === "scheduler_event" ? makePledgeReceipt.snapshot?.pledges[0]?.id : undefined;
  assert.ok(userPledgeId);
  const revisePledgeReceipt = await sendCommand({
    type: "scheduler_pledge_revise",
    requestId: randomUUID(),
    pledgeId: userPledgeId,
    why: "补充前提依赖",
    given: ["p99"],
  });
  assert.equal(revisePledgeReceipt.type === "scheduler_event" && revisePledgeReceipt.ok, true);
  assert.deepEqual(
    revisePledgeReceipt.type === "scheduler_event" && revisePledgeReceipt.snapshot?.pledges.find(p => p.id === userPledgeId)?.given,
    ["p99"],
  );
  const keepPledgeReceipt = await sendCommand({
    type: "scheduler_pledge_keep",
    requestId: randomUUID(),
    pledgeId: userPledgeId,
  });
  assert.equal(keepPledgeReceipt.type === "scheduler_event" && keepPledgeReceipt.ok, true);

  // 2. Create work order -> wait for planned + owner pledge
  const createReceipt = await sendCommand({
    type: "scheduler_work_create",
    requestId: randomUUID(),
    text: "写出合成交付说明并同步外部通知",
    cwd: workdir,
    prefer: ["cc", "codex"],
  });
  assert.equal(createReceipt.type === "scheduler_event" && createReceipt.ok, true);
  const workId = createReceipt.type === "scheduler_event" ? createReceipt.workId! : "";
  assert.ok(workId);

  // Verify relay ciphertext hygiene: work prompt and directory never appear in raw wire frames
  assert.equal(JSON.stringify(rawFrames).includes("写出合成交付说明"), false);
  assert.equal(JSON.stringify(rawFrames).includes(workdir), false);

  const latestSnapshotWithRev = () => {
    for (let i = decodedEvents.length - 1; i >= 0; i--) {
      const ev = decodedEvents[i]!;
      if (ev.type === "scheduler_snapshot") return { revision: ev.revision, snapshot: ev.snapshot };
      if (ev.snapshot) return { revision: ev.revision, snapshot: ev.snapshot };
    }
    return undefined;
  };
  const latestSnapshot = () => latestSnapshotWithRev()?.snapshot;

  const plannedWork = await waitFor("planned work with owner pledge", () => {
    const work = latestSnapshot()?.works.find(item => item.id === workId);
    return work?.status === "planned" && work.pledge ? work : false;
  });
  assert.equal(plannedWork.owner, "cc");
  assert.equal(plannedWork.pledge?.status, "live");

  // 3. Start execution -> advances through code step and pauses at external confirmation gate; duplicate go reports work_already_started
  const goReceipt = await sendCommand({ type: "scheduler_work_go", requestId: randomUUID(), workId });
  assert.equal(goReceipt.type === "scheduler_event" && goReceipt.ok, true);
  const dupGoReceipt = await sendCommand({ type: "scheduler_work_go", requestId: randomUUID(), workId });
  assert.equal(dupGoReceipt.type === "scheduler_event" && dupGoReceipt.ok, false);
  assert.equal(dupGoReceipt.type === "scheduler_event" && dupGoReceipt.error, "work_already_started");

  const waitForWrite = (file: string) => waitFor("paired approval for " + file, () => {
    const frame = latestSnapshotWithRev();
    const work = frame?.snapshot.works.find(item => item.id === workId);
    const gate = work?.steps.find(step => step.id.startsWith("tool-") && step.status === "you" && JSON.parse(step.brief).arguments.path === file);
    return frame && work && gate ? { revision: frame.revision, work, gate } : false;
  });
  const first = await waitForWrite("declined.txt");
  const decline = await sendCommand({
    type: "scheduler_work_approve", workId, stepId: first.gate.id, requestId: randomUUID(),
    expectedRevision: first.revision, expectedScope: first.work.order?.scope,
    expectedAcceptanceDigest: first.gate.acceptanceDigest, expectedToolBrief: first.gate.brief, decision: "deny",
  });
  assert.equal(decline.type === "scheduler_event" && decline.ok, true);
  const toolFrame = await waitForWrite("notes.txt");
  await assert.rejects(readFile(path.join(workdir, "declined.txt")), { code: "ENOENT" });
  const detail = JSON.parse(toolFrame.gate.brief);
  assert.deepEqual(detail.arguments, { path: "notes.txt", content: "synthetic scheduler deliverable\n" });
  assert.equal(detail.cwd, await realpath(workdir));
  assert.equal(detail.tool, "Write");
  assert.equal(detail.engine, "cc");
  assert.ok(toolFrame.work.steps.some(step => step.id === detail.step && step.status === "run"));
  const approveWrite = {
    type: "scheduler_work_approve" as const, decision: "allow" as const, workId, stepId: toolFrame.gate.id,
    expectedRevision: toolFrame.revision, expectedAcceptanceDigest: toolFrame.gate.acceptanceDigest, expectedToolBrief: toolFrame.gate.brief, expectedScope: toolFrame.work.order?.scope,
  };
  for (const override of [{ workId: "wrong-work" }, { expectedRevision: toolFrame.revision + 999 }, { expectedToolBrief: undefined }, { expectedToolBrief: first.gate.brief }]) {
    const denied = await sendCommand({ ...approveWrite, ...override, requestId: randomUUID() });
    assert.equal(denied.type === "scheduler_event" && denied.ok, false);
    await assert.rejects(readFile(path.join(workdir, "notes.txt")), { code: "ENOENT" });
  }
  const approved = await sendCommand({ ...approveWrite, requestId: randomUUID() });
  assert.equal(approved.type === "scheduler_event" && approved.ok, true);
  const replay = await sendCommand({ ...approveWrite, requestId: randomUUID() });
  assert.equal(replay.type === "scheduler_event" && replay.ok, false);

  const gatedFrame = await waitFor("external gate waiting_you", () => {
    const cur = latestSnapshotWithRev();
    const work = cur?.snapshot.works.find(item => item.id === workId);
    return cur && work?.status === "waiting_you" && work.steps.some(s => s.status === "you" && !s.id.startsWith("tool-")) ? { revision: cur.revision, work } : false;
  });
  assert.equal(await readFile(path.join(workdir, "notes.txt"), "utf8"), "synthetic scheduler deliverable\n");
  const gatedWork = gatedFrame.work;
  const gateStep = gatedWork.steps.find(step => step.status === "you");
  assert.ok(gateStep, "expected human confirmation gate step");

  // 4. Stale / mismatched snapshot approval is rejected; exact client-observed snapshot approval succeeds -> codex review -> done!
  const wrongRevApprove = await sendCommand({
    type: "scheduler_work_approve", decision: "allow",
    requestId: randomUUID(),
    workId,
    stepId: gateStep.id,
    expectedRevision: gatedFrame.revision + 999,
    expectedAcceptanceDigest: gateStep.acceptanceDigest,
    ...(gateStep.reason ? { expectedReason: gateStep.reason } : {}),
    ...(gateStep.outside ? { expectedOutside: gateStep.outside } : {}),
    ...(gatedWork.order?.scope ? { expectedScope: gatedWork.order.scope } : {}),
  });
  assert.equal(wrongRevApprove.type === "scheduler_event" && wrongRevApprove.ok, false);
  assert.equal(wrongRevApprove.type === "scheduler_event" && wrongRevApprove.error, "approval_snapshot_stale_or_truncated");

  const approveReceipt = await sendCommand({
    type: "scheduler_work_approve", decision: "allow",
    requestId: randomUUID(),
    workId,
    stepId: gateStep.id,
    expectedRevision: gatedFrame.revision,
    expectedAcceptanceDigest: gateStep.acceptanceDigest,
    ...(gateStep.reason ? { expectedReason: gateStep.reason } : {}),
    ...(gateStep.outside ? { expectedOutside: gateStep.outside } : {}),
    ...(gatedWork.order?.scope ? { expectedScope: gatedWork.order.scope } : {}),
  });
  assert.equal(approveReceipt.type === "scheduler_event" && approveReceipt.ok, true);

  const doneWork = await waitFor("work done after independent review", () => {
    const work = latestSnapshot()?.works.find(item => item.id === workId);
    return work?.status === "done" ? work : false;
  });
  const reviewStep = doneWork.steps.find(step => step.kind === "review");
  assert.ok(reviewStep);
  assert.equal(reviewStep.engine, "codex", "reviewer must be distinct from work owner cc");
  assert.equal(reviewStep.check?.pass, true);
  assert.equal(doneWork.pledge?.status, "kept");

  // 5. Record final user verdict
  const verdictReceipt = await sendCommand({
    type: "scheduler_work_verdict",
    requestId: randomUUID(),
    workId,
    verdict: "good",
  });
  assert.equal(verdictReceipt.type === "scheduler_event" && verdictReceipt.ok, true);
  assert.equal(
    verdictReceipt.type === "scheduler_event" && verdictReceipt.snapshot?.works.find(item => item.id === workId)?.verdict,
    "good",
  );

  // 6. Restart scheduler bridge on the same state directory -> Ledger replays durable mode, prefs, pledges, and completed work
  const setModeReceipt = await sendCommand({ type: "scheduler_set_mode", requestId: randomUUID(), mode: "auto" });
  assert.equal(setModeReceipt.type === "scheduler_event" && setModeReceipt.ok, true);
  const setPrefsReceipt = await sendCommand({
    type: "scheduler_set_prefs",
    requestId: randomUUID(),
    order: ["codex", "cc"],
    off: ["grok"],
  });
  assert.equal(setPrefsReceipt.type === "scheduler_event" && setPrefsReceipt.ok, true);

  await handle.stop();
  const decodedBeforeRestart = decodedEvents.length;
  const rawBeforeRestart = rawFrames.length;
  const restartedStore = new SessionKeyStore(
    { load: () => bridgeIdentity, save() {} },
    { accountScope: null, engine: "scheduler", persistence: bridgePersistence },
  );
  handle = startSchedulerBridge(connection, profile, restartedStore, {
    runnerFactory: syntheticRunner,
    quotaSources,
    allowedRoots: [workdir],
    debounceMs: 10,
  });

  await waitFor("bridge ready again after restart", () =>
    rawFrames.slice(rawBeforeRestart).some(frame => frame.type === "selfhost_status" && frame.status === "ready"),
  );
  const replayedSnapshot = await waitFor("replayed snapshot after bridge restart", () => {
    for (let i = decodedEvents.length - 1; i >= decodedBeforeRestart; i--) {
      const ev = decodedEvents[i]!;
      if (ev.type === "scheduler_snapshot") return ev.snapshot;
    }
    return false;
  });
  assert.equal(replayedSnapshot.mode, "auto");
  assert.equal(replayedSnapshot.prefs.order[0], "codex");
  assert.deepEqual(replayedSnapshot.prefs.off, ["grok"]);
  const replayedWork = replayedSnapshot.works.find(item => item.id === workId);
  assert.ok(replayedWork);
  assert.equal(replayedWork.status, "done");
  assert.equal(replayedWork.verdict, "good");

  // 7. Full Relay sequence recovery + post-restart command execution (partial prefs update preserves order)
  const peerDirAfter = await (await fetch(`${origin}/api/v1/scheduler/peer-keys?exclude=${owner.web.deviceId}`, {
    headers: { authorization: `Bearer ${owner.web.token}` },
  })).json() as { revision: number; peers: { deviceId: string; publicKey: string }[] };
  const bridgePubKey = peerDirAfter.peers.find(p => p.deviceId === connection.bridgeId)!.publicKey;
  const seqRequestId = randomUUID();
  let recoveredFloor = 0;
  const seqExchange = new BrowserSequenceRecovery(
    {
      accountScope: owner.accountScope,
      engine: "scheduler",
      bridgeId: connection.bridgeId,
      sourceDeviceId: connection.accountDeviceId,
      senderDeviceId: owner.web.deviceId,
      bridgeEpoch: String(currentHello().e2eBridgeEpoch),
      peerRevision: peerDirAfter.revision,
      requestId: seqRequestId,
    },
    phoneIdentity,
    bridgePubKey,
    () => true,
    async floor => { recoveredFloor = floor; },
  );
  web.send(JSON.stringify({ type: "selfhost_sequence", epoch: readyFrame.epoch, frame: await seqExchange.begin() }));
  const seqChallenge = await waitFor("sequence challenge", () =>
    rawFrames.find(f => f.type === "selfhost_sequence_challenge" && f.requestId === seqRequestId),
  );
  web.send(JSON.stringify({ type: "selfhost_sequence", epoch: readyFrame.epoch, frame: await seqExchange.receive(seqChallenge) }));
  const seqFloorFrame = await waitFor("sequence floor", () =>
    rawFrames.find(f => f.type === "selfhost_sequence_floor" && f.requestId === seqRequestId),
  );
  await seqExchange.receive(seqFloorFrame);
  assert.equal(seqExchange.complete, true);
  assert.ok(recoveredFloor >= 1);
  outboundSequence = recoveredFloor - 1;

  const partialPrefsReceipt = await sendCommand({
    type: "scheduler_set_prefs",
    requestId: randomUUID(),
    off: ["cursor"],
  });
  assert.equal(partialPrefsReceipt.type === "scheduler_event" && partialPrefsReceipt.ok, true);
  assert.equal(partialPrefsReceipt.type === "scheduler_event" && partialPrefsReceipt.snapshot?.prefs.order[0], "codex");
  assert.deepEqual(partialPrefsReceipt.type === "scheduler_event" && partialPrefsReceipt.snapshot?.prefs.off, ["cursor"]);

  // 8. Explicit get_snapshot forces fresh scheduler_snapshot + stale approve rejected + peer revocation drops queued command
  const snapsBeforeGet = decodedEvents.filter(e => e.type === "scheduler_snapshot").length;
  const getSnapReceipt = await sendCommand({ type: "scheduler_get_snapshot", requestId: randomUUID() });
  assert.equal(getSnapReceipt.type === "scheduler_event" && getSnapReceipt.ok, true);
  await waitFor("forced scheduler_snapshot on get_snapshot", () =>
    decodedEvents.filter(e => e.type === "scheduler_snapshot").length > snapsBeforeGet,
  );

  const refreshDsh = async () => {
    const response = await sendCommand({ type: "scheduler_tide_refresh", requestId: randomUUID(), engines: ["dsh"] });
    assert.ok(response.type === "scheduler_event" && response.ok);
    const row = response.snapshot?.tide.find(engine => engine.engine === "dsh");
    assert.ok(row);
    assert.equal("accountScope" in row, false);
    return row;
  };
  const dsh = await refreshDsh();
  assert.equal(dsh.freshness, "fresh");
  assert.deepEqual(dsh.balances, [{ currency: "CNY", amount: "9.25" }]);
  dshReadFails = true;
  const staleDsh = await refreshDsh();
  assert.equal(staleDsh.freshness, "stale");
  assert.equal(staleDsh.error, "http_503");
  assert.deepEqual(staleDsh.balances, dsh.balances);
  await useDshKey("fixture-dsh-b");
  const changedDsh = await refreshDsh();
  assert.equal(changedDsh.freshness, "unknown");
  assert.equal(changedDsh.balances, undefined);
  assert.equal(JSON.stringify(decodedEvents).includes("fixture-dsh-a"), false);

  const staleApproveReceipt = await sendCommand({
    type: "scheduler_work_approve", decision: "allow",
    requestId: randomUUID(),
    workId,
    stepId: gateStep.id,
    expectedRevision: gatedFrame.revision,
  });
  assert.equal(staleApproveReceipt.type === "scheduler_event" && staleApproveReceipt.ok, false);
  assert.equal(staleApproveReceipt.type === "scheduler_event" && staleApproveReceipt.error, "step_not_waiting_approval");

  let releasePlanHold!: () => void;
  let releaseBackgroundQuota!: () => void;
  holdPlanResult = new Promise<void>(resolve => { releasePlanHold = resolve; });
  holdQuotaRefresh = new Promise<void>(resolve => { releaseBackgroundQuota = resolve; });
  const backgroundQuota = handle.tide.refresh("cc", true);
  const setConfirmReceipt = await sendCommand({ type: "scheduler_set_mode", requestId: randomUUID(), mode: "confirm" });
  assert.equal(setConfirmReceipt.type === "scheduler_event" && setConfirmReceipt.ok, true);
  const planningCreateReceipt = await sendCommand({ type: "scheduler_work_create", requestId: randomUUID(), text: "测试未排完先点开始" });
  const planningWorkId = planningCreateReceipt.type === "scheduler_event" ? planningCreateReceipt.workId! : "";
  const earlyGoReceipt = await sendCommand({ type: "scheduler_work_go", requestId: randomUUID(), workId: planningWorkId });
  assert.equal(earlyGoReceipt.type === "scheduler_event" && earlyGoReceipt.ok, false);
  assert.equal(earlyGoReceipt.type === "scheduler_event" && earlyGoReceipt.error, "work_not_planned:planning");
  const cancelPlanningReceipt = await sendCommand({ type: "scheduler_work_cancel", requestId: randomUUID(), workId: planningWorkId });
  assert.equal(cancelPlanningReceipt.type === "scheduler_event" && cancelPlanningReceipt.ok, true);
  const restoreAutoReceipt = await sendCommand({ type: "scheduler_set_mode", requestId: randomUUID(), mode: "auto" });
  assert.equal(restoreAutoReceipt.type === "scheduler_event" && restoreAutoReceipt.ok, true);
  holdQuotaRefresh = null;
  releasePlanHold();
  releaseBackgroundQuota();
  await backgroundQuota;

  let releaseRefresh!: () => void;
  holdQuotaRefresh = new Promise<void>(r => { releaseRefresh = r; });
  const enteredRefresh = new Promise<void>(r => { notifyQuotaEntered = r; });
  const peerBeforeRotate = await (await fetch(`${origin}/api/v1/scheduler/peer-keys?exclude=${owner.web.deviceId}`, {
    headers: { authorization: `Bearer ${owner.web.token}` },
  })).json() as { revision: number };
  const cmdHold: SchedulerInboundPayload = { type: "scheduler_tide_refresh", requestId: randomUUID(), engines: ["cc"] };
  const cmdQueued: SchedulerInboundPayload = { type: "scheduler_set_mode", requestId: randomUUID(), mode: "dryrun" };
  for (const payload of [cmdHold, cmdQueued]) {
    const enc = await browser.encrypt(
      { type: "selfhost_grok_request", sessionId: CONTROL_SESSION, requestId: payload.requestId, payload },
      String(currentHello().e2eBridgeEpoch),
      peerBeforeRotate.revision,
      latestKeyRevision,
    );
    web.send(JSON.stringify({ type: "selfhost_send", epoch: readyFrame.epoch, operationId: randomUUID(), frame: enc }));
  }
  await enteredRefresh;
  // Drain key fetches while the grant is still valid. Keep the socket open
  // and the command queued so revocation must still invalidate it.
  receiving = false;
  await decodeChain;
  const revokeRes = await fetch(`${origin}/selfhost/devices/${owner.web.deviceId}`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${owner.adminToken}` },
  });
  assert.equal(revokeRes.status, 200);
  const revokedKeys = await fetch(`${origin}/api/v1/scheduler/session-keys?sessionId=${encodeURIComponent(CONTROL_SESSION)}&keyRevision=${latestKeyRevision}`, {
    headers: { authorization: `Bearer ${owner.web.token}` },
  });
  assert.equal(revokedKeys.status, 401, "revoked device must lose key access");
  await new Promise(r => setTimeout(r, 50));
  holdQuotaRefresh = null;
  notifyQuotaEntered = null;
  releaseRefresh();
  await new Promise(r => setTimeout(r, 80));
  assert.equal(handle.kernel.mode, "auto", "queued command from revoked peer must not execute");

  // 9. Bridge stop() propagates process_group_linger failure when a runner cannot reap its process group
  const lingerProfile = path.join(root, "profile-linger");
  await mkdir(lingerProfile, { mode: 0o700 });
  const lingerStore = new SessionKeyStore(
    { load: () => generateDeviceKeyPair(), save() {} },
    { accountScope: null, engine: "scheduler", persistence: memorySessionKeyPersistence() },
  );
  const lingerBridge = startSchedulerBridge(connection, lingerProfile, lingerStore, {
    quotaSources,
    stepRunner: () => ({ done: Promise.resolve({ kind: "error", text: "process_group_linger" }), stop() {} }),
  });
  const lingerWork = await lingerBridge.kernel.create("linger check");
  await waitFor("lingering runner outcome", () => lingerBridge.kernel.works.get(lingerWork.id)?.status === "failed");
  const childOwnership = new SelfHostedRuntimeOwnership(async () => {});
  childOwnership.markRuntimeStarting();
  assert.equal(SELFHOST_CLEANUP_UNCONFIRMED_EXIT_CODE, CHILD_SHUTDOWN_UNCONFIRMED_EXIT_CODE);
  let childExitCode = 0;
  await childOwnership.stop(lingerBridge.stop).then(
    () => { childExitCode = 0; },
    () => { childExitCode = SELFHOST_CLEANUP_UNCONFIRMED_EXIT_CODE; },
  );
  assert.equal(childExitCode, 75);

  let guardianReleasedLock = false;
  const fakeChild = Object.assign(new EventEmitter(), {
    pid: 54321,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill() {
      queueMicrotask(() => {
        fakeChild.exitCode = childExitCode;
        fakeChild.emit("exit", childExitCode, null);
      });
      return true;
    },
  });
  const guardian = new SelfHostedSupervisor({
    engines: ["scheduler"],
    spawnChild: () => fakeChild as unknown as GuardianChild,
    releaseLock: async () => { guardianReleasedLock = true; },
  });
  guardian.start();
  fakeChild.emit("spawn");
  await assert.rejects(() => guardian.stop(), /selfhost_child_shutdown_unconfirmed/);
  assert.equal(guardianReleasedLock, false);
});

test("V2 scheduler bridge confirms a scoped delivery once, cancels a second and replays its ledger", { timeout: 20000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "scheduler-v2-"));
  const savedEnv = { ...process.env };
  const owner = await initializeState(path.join(root, "relay"), "http://127.0.0.1:0", ["scheduler"]);
  const service = await createAgentControlService({ dataDirectory: path.join(root, "relay"), publicUrl: owner.serverUrl });
  const origin = await service.listen(0);
  const connection = { ...owner.bridges.scheduler, engine: "scheduler" as const, serverUrl: origin, accountScope: owner.accountScope };
  const profile = path.join(root, "profile");
  await mkdir(profile, { mode: 0o700 });
  configureSelfHostedEnvironment(connection, profile, process.env);
  const identity = generateDeviceKeyPair();
  const persistence = memorySessionKeyPersistence();
  const sent: string[] = [];
  const messages = new Map<string, { originSessionKey: string; reportId: string; matterId: string; matterRevision: number; text: string }>();
  const originSessionKey = randomUUID();
  let bridge: ReturnType<typeof startSchedulerBridge> | undefined;
  t.after(async () => {
    await bridge?.stop();
    await service.close();
    for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
    Object.assign(process.env, savedEnv);
    await rm(root, { recursive: true, force: true });
  });
  const start = () => startSchedulerBridge(connection, profile, new SessionKeyStore(
    { load: () => identity, save() {} }, { accountScope: null, engine: "scheduler", persistence }), {
    planningMode: "v2", quotaSources: {}, originSessionKey,
    reportSink: {
      async writeOnce(report) {
        assert.equal(report.originSessionKey, originSessionKey);
        assert.equal(messages.has(report.reportId), false);
        messages.set(report.reportId, report);
      },
      async read(key, id) { return [...messages.values()].filter(m => m.originSessionKey === key && m.reportId === id); },
    },
    stepRunner: run => ({
      stop() {},
      done: Promise.resolve().then(async () => {
        run.beforeSend!();
        sent.push(run.admissionPrecondition!.step.operationId);
        await writeFile(path.join(run.cwd, "notes.txt"), "42");
        return { kind: "done" as const, nativeSessionId: "test-session", nativeTurnId: "test-turn", text: "交回：notes.txt",
          usage: { input: 4, cacheRead: 100, cacheWrite: 2, output: 1 }, costUsd: null };
      }),
    }),
  });
  bridge = start();
  const cmd = { type: "scheduler_work_create" as const, text: "确认后写入 notes.txt", requestId: randomUUID() };
  const created = await bridge.runtime.executeCommand(cmd, () => false);
  const work = bridge.kernel.works.get(created.workId!)!;
  assert.equal(work.status, "waiting_you");
  assert.equal(sent.length, 0);
  const step = work.executionPlan!.steps[0];
  const approved = await bridge.runtime.executeInteractiveCommand({ type: "scheduler_work_approve", requestId: randomUUID(),
    workId: work.id, stepId: step.stepId, expectedRevision: 1, decision: "allow" }, (_, gate) => gate.scope?.join() === "notes.txt");
  assert.equal(approved.ok, true);
  for (let i = 0; i < 250 && !work.report; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(work.report);
  assert.deepEqual(sent, [step.operationId]);
  assert.equal(await readFile(path.join(work.workdir, "notes.txt"), "utf8"), "42");
  const other = await bridge.kernel.create("确认后写入 second.txt");
  bridge.kernel.cancel(other.id);
  await bridge.stop();
  bridge = start();
  assert.deepEqual(await bridge.runtime.executeCommand(cmd, () => false), created);
  assert.equal(bridge.kernel.works.get(work.id)?.report?.reportId, work.report.reportId);
  assert.equal(bridge.kernel.works.get(other.id)?.status, "cancelled");
  const events = (await readFile(path.join(profile, "scheduler", "ledger.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual([...messages.values()], [work.report]);
  assert.equal(events.filter(e => e.type === "report.confirmed").length, 1);
  assert.deepEqual(events.filter(e => e.type === "local.budget" && e.event.type === "budget.receipt").map(e => e.event.tokens), [17]);
  assert.equal(sent.length, 1);
  await bridge.stop();
  const inboxProfile = path.join(root, "scheduler-inbox");
  bridge = startSchedulerBridge(connection, inboxProfile, new SessionKeyStore(
    { load: () => identity, save() {} }, { accountScope: null, engine: "scheduler", persistence }), {
    planningMode: "v2", quotaSources: {},
    stepRunner: run => {
      run.beforeSend!();
      return { stop() {}, done: Promise.resolve({ kind: "done" as const, text: "42", nativeSessionId: "s", nativeTurnId: run.dispatchId,
        usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 }, costUsd: null }) };
    },
  });
  bridge.kernel.setMode("auto");
  const receive = async (originSessionKey: string) => {
    const work = await bridge.kernel.create("6*7", undefined, [], { originSessionKey });
    for (let i = 0; i < 250 && work.error !== "report_pending"; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(work.error, "report_pending");
    assert.equal(work.report, undefined);
    assert.equal(await bridge.kernel.recheckReport(work.id), false);
    return work;
  };
  const arithmetic = await receive("first");
  const second = await receive("second");
  assert.notEqual(arithmetic.id, second.id);
  const inbox = (await readFile(path.join(inboxProfile, "scheduler", "ledger.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(inbox.filter(e => e.type === "report.pending").map(e => e.originSessionKey), ["first", "second"]);
  assert.equal(inbox.filter(e => e.type === "report.confirmed").length, 0);
  assert.equal(inbox.filter(e => e.type === "work.done").length, 0);
});
