import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { basename, dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const binary = resolve(process.argv[2]);
const interactiveAuth = process.argv.includes("--native-auth");
const identity = {
  version: 1, accountId: "terminal-loopback",
  sessionId: "12345678-0000-4000-8000-0123456789ab", generation: "loopback",
};
const signal = {
  hostId: "fixture-host", transportId: identity.sessionId, managerEpoch: "fixture-manager",
  policyVersion: "1", stopGeneration: "0",
};
const context = { ...signal, accountId: identity.accountId, controllerId: "fixture-controller", scope: "terminal" };
const ticket = "LOCAL-FIXTURE-TICKET";
const control = "terminal-control-v1";
const output = "terminal-output-v1";

function frame(type, fields = {}, payload = Buffer.alloc(0)) {
  const header = Buffer.from(JSON.stringify({ v: 1, type, requestId: "fixture", ...signal, ...fields }));
  const envelope = Buffer.alloc(8);
  envelope.writeUInt32BE(4 + header.length + payload.length);
  envelope.writeUInt32BE(header.length, 4);
  return Buffer.concat([envelope, header, payload]).toString("hex");
}

function worker() {
  const headlessEnv = {
    ...process.env,
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent-nexting-test-bus",
    XDG_RUNTIME_DIR: "/nonexistent-nexting-runtime",
  };
  delete headlessEnv.DISPLAY;
  delete headlessEnv.WAYLAND_DISPLAY;
  const child = spawn(binary, ["--serve"], {
    env: interactiveAuth ? process.env : headlessEnv,
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = once(child, "exit");
  const events = [];
  const relays = new Set();
  let failure, sequence = 0;
  const lines = createInterface({ input: child.stdout });
  child.stdin.on("error", (error) => { failure ??= error; });
  lines.on("line", (line) => {
    try {
      const event = JSON.parse(line);
      for (const [key, value] of Object.entries(identity)) assert.equal(event[key], value);
      if (event.type === "peer.candidate") {
        for (const relay of relays) relay(event);
      } else {
        events.push(event);
      }
    } catch (error) {
      failure ??= error;
    }
  });
  function send(type, fields = {}) {
    const requestId = "t" + ++sequence;
    child.stdin.write(JSON.stringify({ ...fields, ...identity, type, requestId }) + "\n");
    return requestId;
  }
  async function wait(expect, predicate = () => true, timeout = 10000) {
    const deadline = Date.now() + timeout;
    for (;;) {
      if (failure) throw failure;
      const index = events.findIndex((e) => e.type === expect && predicate(e));
      if (index >= 0) return events.splice(index, 1)[0];
      const error = events.find((e) => e.type === "peer.error");
      if (error) throw Error(error.code);
      assert.equal(child.exitCode, null, "worker exited");
      assert.ok(Date.now() < deadline, "timed out awaiting " + expect);
      await delay(5);
    }
  }
  const request = (command, expected, fields) => {
    const requestId = send(command, fields);
    return wait(expected, (event) => event.requestId === requestId);
  };
  return { child, events, exited, relays, send, wait, request };
}

async function connect(host, controller) {
  for (const [source, target] of [[host, controller], [controller, host]]) {
    source.relays.add(({ candidate, sdpMid, sdpMLineIndex }) => {
      target.send("peer.addCandidate", { candidate, sdpMid, sdpMLineIndex });
    });
  }
  const create = { purpose: "terminal", iceServers: [], hostId: signal.hostId };
  await Promise.all([[host, "host"], [controller, "controller"]].map(async ([peer, role]) => {
    const receipt = await peer.request("peer.create", "peer.created", { ...create, role });
    assert.equal(receipt.transportReady, false);
    assert.equal(receipt.purpose, "terminal");
    assert.equal(receipt.capture, undefined);
  }));
  const offer = await host.request("peer.offer", "peer.description");
  assert.equal(offer.descriptionType, "offer");
  assert.equal((offer.sdp.match(/^m=.+$/gm) ?? []).length, 1);
  assert.match(offer.sdp, /^m=application /m);
  await controller.request("peer.setDescription", "peer.descriptionApplied", { sdp: offer.sdp, descriptionType: "offer" });
  const answer = await controller.request("peer.answer", "peer.description");
  assert.equal(answer.descriptionType, "answer");
  await host.request("peer.setDescription", "peer.descriptionApplied", { sdp: answer.sdp, descriptionType: "answer" });
  await Promise.all([host, controller].map(peer => peer.wait("peer.terminalChannels", e => e.ready === true)));
}

function rawHeader(hex) {
  const bytes = Buffer.from(hex, "hex");
  return JSON.parse(bytes.subarray(8, 8 + bytes.readUInt32BE(4)).toString("utf8"));
}

async function admit(host, controller, approved = context) {
  await controller.request("peer.terminalAdmission", "peer.terminalAccepted", { ticket, context });
  const pending = await host.wait("peer.terminalAdmission");
  assert.equal(pending.ticket, ticket);
  assert.equal(pending.hostId, signal.hostId);
  assert.equal(pending.transportId, signal.transportId);
  return {
    pending,
    fields: { context: approved, admissionRequestId: pending.admissionRequestId },
  };
}

async function denial(attempt) {
  const host = worker(), controller = worker();
  try {
    await connect(host, controller);
    const target = await attempt(host, controller);
    assert.equal((await target.wait("peer.error")).code, "terminal_protocol");
    assert.equal((await target.exited)[0], 1);
    const other = target === host ? controller : host;
    assert.ok(other.events.every(event => event.type !== "peer.terminalFrame"));
  } finally {
    host.child.kill();
    controller.child.kill();
  }
}

async function verifyNativePassword(host, controller) {
  // Give the fresh, private logind observer time to sample the current session.
  await delay(700);
  const challengeId = "fixture-native-password";
  const challenge = frame("authChallenge", {
    challengeId, lockEpoch: "1", expiresAt: String(Date.now() + 75000), purpose: "access",
  });
  await host.request("peer.terminalFrame", "peer.terminalAccepted", { channel: control, hex: challenge });
  assert.equal((await controller.wait("peer.terminalFrame")).hex, challenge);
  await controller.request("peer.terminalChallenge", "peer.terminalAccepted", { challengeId });
  console.log("Native terminal password prompt launched. Enter only into the concealed system dialog.");
  const result = await host.wait("peer.terminalAuthResult", (e) => e.challengeId === challengeId, 75000);
  assert.equal(result.outcome, "success");
  assert.ok(host.events.every((e) => e.type !== "peer.terminalFrame"));
  process.stdout.write(JSON.stringify({ nativeChallenge: true, passwordResult: result.outcome }) + "\n");
}

async function run() {
  const caps = JSON.parse(execFileSync(binary, ["--terminal-capabilities"], { encoding: "utf8" }));
  assert.deepEqual(Object.keys(caps).sort(), ["controller", "host", "nativePassword", "schema"]);
  assert.equal(caps.schema, 1);
  assert.equal(typeof caps.host, "boolean");
  assert.equal(typeof caps.controller, "boolean");
  assert.equal(caps.nativePassword, caps.host || caps.controller);
  if (interactiveAuth) {
    assert.deepEqual(caps, { schema: 1, host: true, controller: true, nativePassword: true });
  } else if (basename(dirname(binary)) !== "binaries") {
    assert.equal(caps.host, false, "unpackaged binary must fail-closed for terminal host");
  }
  const host = worker(), controller = worker();
  try {
    await connect(host, controller);
    const { pending, fields } = await admit(host, controller);
    await host.request("peer.terminalAdmit", "peer.terminalAccepted", fields);
    assert.deepEqual((await controller.wait("peer.terminalAdmitted")).context, context);
    const hello = await controller.wait("peer.terminalFrame");
    assert.equal(hello.channel, control);
    assert.equal(rawHeader(hello.hex).requestId, pending.admissionRequestId);
    assert.equal(rawHeader(hello.hex).type, "hello");

    const list = frame("list");
    await controller.request("peer.terminalFrame", "peer.terminalAccepted", { channel: control, hex: list });
    assert.equal((await host.wait("peer.terminalFrame")).hex, list);

    const chunk = frame("output", {
      ptyId: "fixture-pty", attachEpoch: "1", offset: "0",
    }, Buffer.from([0, 3, 255, 10]));
    await host.request("peer.terminalFrame", "peer.terminalAccepted", { channel: output, hex: chunk });
    assert.equal((await controller.wait("peer.terminalFrame")).hex, chunk);
    assert.ok([host, controller].every(p => p.events.every(e =>
      !["peer.media", "peer.audio", "peer.clipboard", "peer.inputConfigured", "peer.fileChannel"].includes(e.type))));

    if (interactiveAuth) {
      await verifyNativePassword(host, controller);
    } else {
      // Fast authChallenge before observer is ready must not crash the host peer, and a
      // headless prompt failure on the controller must cancel cleanly instead of crashing.
      const fastId = "fixture-fast-challenge-no-observer";
      const fastChallenge = frame("authChallenge", {
        challengeId: fastId, lockEpoch: "1", expiresAt: String(Date.now() + 60000), purpose: "access",
      });
      await host.request("peer.terminalFrame", "peer.terminalAccepted", { channel: control, hex: fastChallenge });
      assert.equal((await controller.wait("peer.terminalFrame")).hex, fastChallenge);
      await controller.request("peer.terminalChallenge", "peer.terminalAccepted", { challengeId: fastId });
      const cancelled = await host.wait("peer.terminalFrame");
      assert.equal(cancelled.channel, control);
      assert.equal(rawHeader(cancelled.hex).type, "authCancel");
      assert.equal(rawHeader(cancelled.hex).challengeId, fastId);
    }

    await Promise.all([host, controller].map(async (peer) => {
      await peer.request("peer.close", "peer.closed");
      assert.equal((await peer.exited)[0], 0);
    }));
  } finally {
    host.child.kill();
    controller.child.kill();
  }

  const invalid = worker();
  try {
    invalid.send("peer.create", { role: "host", purpose: "terminal", hostId: signal.hostId, iceServers: [],
      capture: { fps: 15 } });
    assert.equal((await invalid.wait("peer.error")).fatal, true);
    assert.equal((await invalid.exited)[0], 1);
    assert.ok(invalid.events.every(e => e.type !== "peer.created"));
  } finally {
    invalid.child.kill();
  }
  await denial(async (_host, controller) => {
    controller.send("peer.terminalFrame", { channel: control, hex: frame("list") });
    return controller;
  });
  await denial(async (host, controller) => {
    const { fields } = await admit(host, controller, { ...context, accountId: "foreign-fixture-account" });
    host.send("peer.terminalAdmit", fields);
    return host;
  });
  await denial(async (host, controller) => {
    const { fields } = await admit(host, controller);
    await host.request("peer.terminalAdmit", "peer.terminalAccepted", fields);
    await controller.wait("peer.terminalAdmitted");
    controller.send("peer.terminalFrame", { channel: control, hex: frame(
      "nativeAuthSubmit", { challengeId: "fixture-challenge", lockEpoch: "2" }, Buffer.from("SYNTHETIC-SECRET"),
    ) });
    return controller;
  });
  console.log("Linux terminal transport: media-free DTLS/SCTP, bound admission, control/output, early/context/native-only rejection and explicit close passed");
}

await run();
