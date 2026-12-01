/**
 * mind_memory server tool tests.
 *
 * Usage:  npx tsx test/mind-memory.test.ts
 * Live:   MIND_E2E_API_KEY=mind_... npx tsx test/mind-memory.test.ts
 *         (adds a real remember → recall round trip; use a test MIND account)
 */

import assert from "node:assert/strict";
import { createMindMemoryTool } from "../src/tools/mind-memory.js";
import { ToolRegistry } from "../src/tools/registry.js";
import { parseServerToolCall } from "../src/core/ai-pipeline.js";

const log = { info() {}, warn() {}, error() {}, debug() {} } as any;
const ctx = { deviceId: "test-device", log };

let passed = 0;
let failed = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err: any) {
    failed++;
    console.log(`  ✗ ${name}\n    ${err.message}`);
  }
}

type Route = [string, number, unknown];
function fakeFetch(routes: Route[]) {
  const calls: { url: string; init: any }[] = [];
  const fn = (async (url: string, init: any = {}) => {
    calls.push({ url, init });
    const u = new URL(url);
    const path = u.pathname + u.search;
    for (const [prefix, status, body] of routes) {
      if (path.startsWith(prefix)) return new Response(JSON.stringify(body), { status });
    }
    return new Response(JSON.stringify({ detail: "Not Found" }), { status: 404 });
  }) as unknown as typeof fetch;
  return { fn, calls };
}

console.log("mind_memory server tool");

await check("registers in the Nexting ToolRegistry and advertises itself in the prompt", async () => {
  const reg = new ToolRegistry(log);
  reg.register(createMindMemoryTool({ apiKey: "mind_k" }));
  assert.ok(reg.get("mind_memory"));
  assert.match(reg.buildPromptBlock(), /mind_memory: .*\(params: action: string, text: string, title: string\?\)/);
});

await check("remember posts a private entry with the user's key", async () => {
  const f = fakeFetch([["/developer/v1/entries", 200, { entry_id: "e1", title: "Dentist Tuesday" }]]);
  const reg = new ToolRegistry(log);
  reg.register(createMindMemoryTool({ apiKey: "mind_k", baseUrl: "https://x.test", fetchImpl: f.fn }));
  const out = await reg.execute("mind_memory", { action: "remember", text: "Dentist moved to Tuesday 3pm", title: "Dentist Tuesday" }, ctx);
  assert.equal(out, 'Saved to MIND: "Dentist Tuesday" (id e1)');
  assert.equal(f.calls[0].url, "https://x.test/developer/v1/entries");
  assert.equal(f.calls[0].init.headers["X-API-Key"], "mind_k");
  assert.deepEqual(JSON.parse(f.calls[0].init.body), {
    title: "Dentist Tuesday",
    content: "Dentist moved to Tuesday 3pm",
    tags: ["nexting", "voice"],
    source: "nexting",
  });
});

await check("recall merges entry hits and knowledge-graph context", async () => {
  const f = fakeFetch([
    ["/developer/v1/entries/search", 200, { entries: [{ entry_id: "e1", title: "Dentist", content: null }] }],
    ["/developer/v1/entries/e1", 200, { content: "Dentist moved to Tuesday 3pm" }],
    ["/developer/v1/query", 200, { response: "graph context" }],
  ]);
  const tool = createMindMemoryTool({ apiKey: "mind_k", baseUrl: "https://x.test", fetchImpl: f.fn });
  const out = await tool.execute({ action: "recall", text: "when is the dentist" }, ctx);
  assert.match(out, /- Dentist: Dentist moved to Tuesday 3pm/);
  assert.match(out, /Knowledge graph context:\ngraph context/);
});

await check("a model's <server_tool> call is parsed and routed to mind_memory", async () => {
  const f = fakeFetch([["/developer/v1/entries", 200, { entry_id: "e7", title: "Parking" }]]);
  const reg = new ToolRegistry(log);
  reg.register(createMindMemoryTool({ apiKey: "mind_k", baseUrl: "https://x.test", fetchImpl: f.fn }));
  const modelOutput =
    `Got it, saving that. <server_tool name="mind_memory" params='{"action":"remember","text":"Parked on level 3, spot B12","title":"Parking"}'/>`;
  const call = parseServerToolCall(modelOutput);
  assert.ok(call);
  const out = await reg.execute(call.toolName, call.params, ctx);
  assert.equal(out, 'Saved to MIND: "Parking" (id e7)');
});

await check("errors come back as text, not exceptions", async () => {
  const f = fakeFetch([["/developer/v1/entries", 401, { detail: "Invalid API key" }]]);
  const tool = createMindMemoryTool({ apiKey: "mind_bad", fetchImpl: f.fn });
  const out = await tool.execute({ action: "remember", text: "x" }, ctx);
  assert.match(out, /failed: MIND API 401: Invalid API key/);
});

await check("validates action and text", async () => {
  const tool = createMindMemoryTool({ apiKey: "mind_k", fetchImpl: fakeFetch([]).fn });
  assert.match(await tool.execute({ action: "recall", text: "  " }, ctx), /'text' is required/);
  assert.match(await tool.execute({ action: "delete", text: "x" }, ctx), /unknown action/);
});

await check("default export is only a tool when MIND_API_KEY is set (opt-in)", async () => {
  const saved = process.env.MIND_API_KEY;
  delete process.env.MIND_API_KEY;
  const off = await import(`../src/tools/mind-memory.js?off=${Date.now()}`);
  assert.equal(off.default, undefined);
  process.env.MIND_API_KEY = "mind_k";
  const on = await import(`../src/tools/mind-memory.js?on=${Date.now()}`);
  assert.equal(on.default?.name, "mind_memory");
  if (saved === undefined) delete process.env.MIND_API_KEY;
  else process.env.MIND_API_KEY = saved;
});

const liveKey = process.env.MIND_E2E_API_KEY;
if (liveKey) {
  await check("LIVE: remember then recall through MIND", async () => {
    const tool = createMindMemoryTool({ apiKey: liveKey, baseUrl: process.env.MIND_E2E_BASE_URL });
    const reg = new ToolRegistry(log);
    reg.register(tool);
    const codeword = `nexting-e2e-${Date.now()}`;
    const call = parseServerToolCall(
      `<server_tool name="mind_memory" params='{"action":"remember","text":"Nexting voice e2e: the codeword is ${codeword}.","title":"Nexting e2e ${codeword}"}'/>`,
    );
    assert.ok(call);
    const saved = await reg.execute(call.toolName, call.params, ctx);
    assert.match(saved, /Saved to MIND/);
    let out = "";
    for (let i = 0; i < 10 && !out.includes(codeword); i++) {
      out = await tool.execute({ action: "recall", text: codeword }, ctx);
      if (!out.includes(codeword)) await new Promise((r) => setTimeout(r, 2000));
    }
    assert.ok(out.includes(codeword), out.slice(0, 300));
  });
} else {
  console.log("  - LIVE round trip skipped (set MIND_E2E_API_KEY)");
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
