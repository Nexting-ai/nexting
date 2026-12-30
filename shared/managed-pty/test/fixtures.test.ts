import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildSemanticPromptSteps,
  encodeLengthPrefixed,
  isPtySyncInboundType,
  isPtySyncOutboundType,
  LengthPrefixedDecoder,
  MANAGED_PTY_CAPABILITIES,
  MANAGED_PTY_PROTOCOL_VERSION,
  OSC7501_CAPABILITY_REPLY,
  parseOsc7501Report,
  parseOsc7501Status,
  parseOsc7577Report,
  resolveAgentLaunchSpec,
  TerminalQueryStripper,
  type AgentLaunchSpec,
  type InterruptPtyRequest,
  type PromptAttachmentInput,
  type PromptWriteStep,
  type ResolveAgentLaunchSpecOptions,
} from "../src/index.js";

const fixturesPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures/wire-v1.json",
);
const fixtures = JSON.parse(readFileSync(fixturesPath, "utf8")) as {
  protocolVersion: number;
  osc7501CapabilityReply: string;
  osc7501Cases: Array<{
    raw: string;
    expected: {
      state: string;
      kind?: string;
      progress?: number;
      id?: string;
      app?: string;
      title?: string;
      msg?: string;
      detail?: string;
    };
  }>;
  osc7501ClearCases: Array<{
    raw: string;
    expected: { action: "clear"; id?: string };
  }>;
  osc7501InvalidCases: string[];
  osc7577Fixture: {
    token: string;
    nowSec: number;
    cases: Array<{
      name: string;
      raw: string;
      expected: Record<string, unknown>;
    }>;
  };
  queryStripCases: Array<{
    name: string;
    chunks: string[];
    expectedOutput: string;
  }>;
  cloudWireFrames: Record<string, Record<string, unknown>>;
  bracketedPasteCases: Array<{
    name: string;
    input: {
      text: string;
      attachments?: PromptAttachmentInput[];
      bracketedPaste: boolean;
      submit: boolean;
    };
    expectedSteps: PromptWriteStep[];
  }>;
  interruptRequest: InterruptPtyRequest;
  engineLaunchSpecs: Array<{
    name: string;
    input: ResolveAgentLaunchSpecOptions;
    expected: AgentLaunchSpec;
  }>;
};

test("Golden wire-v1.json fixtures match protocol version, OSC 7501/7577 parsers, query stripper, and framing", () => {
  assert.equal(fixtures.protocolVersion, MANAGED_PTY_PROTOCOL_VERSION);
  assert.equal(fixtures.osc7501CapabilityReply, OSC7501_CAPABILITY_REPLY);

  for (const tc of fixtures.osc7501Cases) {
    const parsed = parseOsc7501Status(tc.raw, 1000);
    assert.ok(parsed, `Failed to parse OSC 7501: ${tc.raw}`);
    assert.equal(parsed.state, tc.expected.state);
    if (tc.expected.kind !== undefined) assert.equal(parsed.kind, tc.expected.kind);
    if (tc.expected.progress !== undefined) assert.equal(parsed.progress, tc.expected.progress);
    if (tc.expected.id !== undefined) assert.equal(parsed.id, tc.expected.id);
    if (tc.expected.app !== undefined) assert.equal(parsed.app, tc.expected.app);
    if (tc.expected.title !== undefined) assert.equal(parsed.title, tc.expected.title);
    if (tc.expected.msg !== undefined) assert.equal(parsed.msg, tc.expected.msg);
    if (tc.expected.detail !== undefined) assert.equal(parsed.detail, tc.expected.detail);
  }

  for (const tc of fixtures.osc7501ClearCases) {
    const report = parseOsc7501Report(tc.raw, 1000);
    assert.ok(report && report.action === "clear", `Expected clear report for ${tc.raw}`);
    assert.equal(report.id, tc.expected.id);
    assert.equal(parseOsc7501Status(tc.raw, 1000), null);
  }

  for (const raw of fixtures.osc7501InvalidCases) {
    assert.equal(parseOsc7501Report(raw, 1000), null, `Expected null for invalid OSC 7501: ${raw}`);
  }

  for (const tc of fixtures.osc7577Fixture.cases) {
    const parsed = parseOsc7577Report(tc.raw, {
      token: fixtures.osc7577Fixture.token,
      nowSec: fixtures.osc7577Fixture.nowSec,
    });
    assert.deepEqual(parsed, tc.expected, `OSC 7577 mismatch for ${tc.name}`);
  }

  for (const tc of fixtures.queryStripCases) {
    const stripper = new TerminalQueryStripper();
    let out = "";
    for (const chunk of tc.chunks) out += stripper.push(chunk);
    out += stripper.flush();
    assert.equal(out, tc.expectedOutput, `Query strip mismatch for ${tc.name}`);
  }

  // Round-trip every cloud wire frame through length-prefixed framing and type guards
  const decoder = new LengthPrefixedDecoder();
  for (const [name, frame] of Object.entries(fixtures.cloudWireFrames)) {
    const encoded = encodeLengthPrefixed(frame);
    const decoded = decoder.push(encoded);
    assert.deepEqual(decoded, [frame], `Frame round-trip mismatch for ${name}`);
    const type = frame.type;
    assert.ok(
      isPtySyncOutboundType(type) || isPtySyncInboundType(type),
      `Unrecognized pty_sync frame type in fixture ${name}: ${String(type)}`,
    );
  }

  for (const tc of fixtures.bracketedPasteCases) {
    const steps = buildSemanticPromptSteps(tc.input);
    assert.deepEqual(steps, tc.expectedSteps, `Bracketed paste mismatch for ${tc.name}`);
  }

  const encodedInterrupt = encodeLengthPrefixed(fixtures.interruptRequest);
  const decodedInterrupt = decoder.push(encodedInterrupt);
  assert.deepEqual(decodedInterrupt, [fixtures.interruptRequest]);
  assert.equal(fixtures.interruptRequest.type, "pty.interrupt");
  assert.ok(MANAGED_PTY_CAPABILITIES.includes("bracketed_paste"));
  assert.ok(MANAGED_PTY_CAPABILITIES.includes("interrupt"));
  assert.ok(MANAGED_PTY_CAPABILITIES.includes("attachments"));
  assert.ok(MANAGED_PTY_CAPABILITIES.includes("retire_idle"));
  assert.ok(MANAGED_PTY_CAPABILITIES.includes("launch_session"));
  assert.ok(MANAGED_PTY_CAPABILITIES.includes("codex_launch_options"));
  assert.ok(MANAGED_PTY_CAPABILITIES.includes("occupancy_probe"));
  assert.ok(MANAGED_PTY_CAPABILITIES.includes("resume_journal"));

  assert.ok(isPtySyncInboundType(fixtures.cloudWireFrames.launchRequest?.type));
  assert.ok(isPtySyncInboundType(fixtures.cloudWireFrames.interruptRequest?.type));
  assert.ok(isPtySyncInboundType(fixtures.cloudWireFrames.probeOccupancyRequest?.type));
  assert.ok(isPtySyncInboundType(fixtures.cloudWireFrames.putAttachmentRequest?.type));
  assert.ok(isPtySyncOutboundType(fixtures.cloudWireFrames.launchAck?.type));
  assert.ok(isPtySyncOutboundType(fixtures.cloudWireFrames.interruptAck?.type));
  assert.ok(isPtySyncOutboundType(fixtures.cloudWireFrames.probeOccupancyAck?.type));
  assert.ok(isPtySyncOutboundType(fixtures.cloudWireFrames.attachmentAck?.type));

  for (const tc of fixtures.engineLaunchSpecs) {
    const spec = resolveAgentLaunchSpec(tc.input);
    assert.deepEqual(spec, tc.expected, `Engine launch spec mismatch for ${tc.name}`);
  }
});
