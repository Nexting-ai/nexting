import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import type { BoardSessionView } from "@nexting/managed-pty";
import { sessionDirectoryScope } from "../src/session-directory-client.js";
import {
  extractQuotedSessionTitles, resolveNamedSessionTarget as resolve, type NamedSessionRequest,
} from "../src/session-title-resolver.js";

const root = path.resolve("example");
const member = { engine: "cc", alias: "Plan", id: "one" };
const target: BoardSessionView = {
  engine: "claude", workspaceRoot: root, displayTitle: "Plan", nativeSessionId: member.id,
  state: "idle_alive", sessionKind: "top_level_user", resumable: true, isSelf: false, handle: null,
};
function request(client: NamedSessionRequest["client"] = null): NamedSessionRequest {
  return {
    client, owner: { accountId: "example", deviceId: "device" }, userText: "询问「plan」",
    grants: { authorizedEngines: ["claude-code"], workspace: { root, members: [member] } },
  };
}

test("quoted requests ignore code, blockquotes and duplicate references", async () => {
  assert.deepEqual(extractQuotedSessionTitles(
    "Ask 「Plan」 “plan” 'Build' `'ignored'`\n> \"quoted\"\n```\n“code”\n```\n\"Test\""),
    ["Plan", "Build", "Test"]);
  const req = request({ boardResolve: async () => assert.fail("unexpected lookup") });
  assert.equal((await resolve({ ...req, userText: "「A」或「B」" })).status, "ambiguous");
  assert.equal((await resolve({ ...req, title: "" })).status, "not_found");
  assert.equal((await resolve({ ...req, title: "a".repeat(4000) })).status, "not_found");
});

test("resolve queries the owner's scope with the canonical engine and requested filters", async () => {
  const req = request({ boardResolve: async (input) => {
    assert.deepEqual(input, { title: "plan", engine: "claude", state: "active", includeHistory: false,
      scopeId: sessionDirectoryScope("example", "device") });
    return { status: "resolved", target };
  } });
  assert.deepEqual(await resolve({ ...req, engine: "cc", state: "active", includeHistory: false }),
    { status: "resolved", source: "board", target });
});

test("missing grants, read-only, archived, wrong engine or workspace fail before lookup", async () => {
  const req = request({ boardResolve: async () => assert.fail("unexpected lookup") });
  for (const grants of [{ authorizedEngines: [] }, { readOnly: true }, { archived: true }]) {
    assert.equal((await resolve({ ...req, grants: { ...req.grants, ...grants } })).status, "unauthorized");
  }
  assert.equal((await resolve({ ...req, engine: "codex" })).status, "unauthorized");
  assert.equal((await resolve({ ...req, workspaceRoot: path.resolve("other") })).status, "unauthorized");
});

test("returning a different member, root or engine, or revocation during lookup, fails closed", async () => {
  for (const changed of [{ nativeSessionId: "other" }, { workspaceRoot: path.resolve("elsewhere") },
                         { engine: "codex" }]) {
    const req = request({ boardResolve: async () => ({ status: "resolved", target: { ...target, ...changed } }) });
    assert.equal((await resolve(req)).status, "unauthorized");
  }
  const req = request({ boardResolve: async () => {
    req.grants.authorizedEngines = [];
    return { status: "resolved", target };
  } });
  assert.equal((await resolve(req)).status, "unauthorized");
});

test("no implicit fallback after a miss or error, no promotion of a fuzzy or ambiguous candidate", async () => {
  const miss = request({ boardResolve: async () => ({ status: "not_found" }) });
  assert.equal((await resolve(miss)).status, "not_found");
  const failure = request({ boardResolve: async () => { throw new Error("access denied"); } });
  await assert.rejects(resolve(failure), /access denied/);
  for (const reason of ["fuzzy_only", "multiple_matches"] as const) {
    const req = request({ boardResolve: async () => ({ status: "ambiguous", reason,
      candidates: [target, { ...target, nativeSessionId: "another" }] }) });
    assert.deepEqual(await resolve(req), { status: "ambiguous", reason, candidates: [target] });
  }
});

test("offline aliases must be exact, unique and scoped to an authorized workspace", async () => {
  const req = request();
  const result = await resolve(req);
  assert.equal(result.status, "resolved");
  if (result.status === "resolved") assert.equal(result.source, "workspace_member_fallback");
  assert.equal((await resolve({ ...req, state: "active" })).status, "unavailable");
  assert.equal((await resolve({ ...req, title: "Pl" })).status, "unavailable");
  req.grants.workspace = { root, members: [member, { ...member, id: "two" }] };
  assert.equal((await resolve(req)).status, "ambiguous");
});
