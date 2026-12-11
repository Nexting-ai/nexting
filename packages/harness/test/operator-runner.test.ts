import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, test } from "vitest";
import {
  buildDarwinSeatbeltProfile, isReservedGatewayHost, Ledger, OperatorModelClient,
  resolveOperatorModelConfig, resolveWorkspaceRoot, runHarnessCli, runOperatorTask,
  SessionSnapshotStore, TaskBudgetController, writeRegularFileConfined,
} from "../src/index.js";

const execFileAsync = promisify(execFile);
const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const tempDirs: string[] = [], servers: http.Server[] = [];

afterEach(async () => {
  while (servers.length > 0) await new Promise<void>(r => servers.pop()!.close(() => r()));
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const makeTempDir = (prefix: string): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tempDirs.push(d); return d; };

async function startMockModelServer(): Promise<{ baseUrl: string; requests: Record<string, unknown>[]; authHeaders: string[] }> {
  const requests: Record<string, unknown>[] = [], authHeaders: string[] = [];
  const server = http.createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") { res.writeHead(404).end("not found"); return; }
    authHeaders.push(String(req.headers.authorization ?? ""));
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    requests.push(body);
    const messages = (body.messages ?? []) as Array<Record<string, unknown>>;
    const userPrompt = String(messages.find(m => m.role === "user")?.content ?? "");
    const toolReplies = messages.filter(m => m.role === "tool");

    if (userPrompt === "TOP_ERROR_200") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: "upstream fault" } }));
      return;
    }
    if (userPrompt === "EMPTY_CHOICES_200") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "   " } }] }));
      return;
    }
    if (userPrompt === "OVERSIZED_200") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write('{"choices":[{"message":{"role":"assistant","content":"' + "x".repeat(8_192) + '"}}]}');
      res.end();
      return;
    }
    if (userPrompt === "BAD_USAGE_200") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "ok" } }],
        usage: { prompt_tokens: -10, completion_tokens: 5 },
      }));
      return;
    }
    if (userPrompt === "PARTIAL_PROMPT_USAGE") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "partial usage ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 5_000 },
      }));
      return;
    }
    if (userPrompt === "NO_USAGE_200" || userPrompt === "-h") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        choices: [{ message: { role: "assistant", content: `Handled prompt: ${userPrompt}` }, finish_reason: "stop" }],
      }));
      return;
    }

    let assistantMessage: Record<string, unknown>;
    if (userPrompt.includes("ESCAPE_PROBE")) {
      assistantMessage = toolReplies.length === 0 ? {
        role: "assistant", content: null,
        tool_calls: [
          { id: "c_trav", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "../secret.txt" }) } },
          { id: "c_abs", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "/etc/hosts" }) } },
          { id: "c_sym", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "out-link/nested/escape.txt", content: "x" }) } },
          { id: "c_dang", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "dangling-link", content: "x" }) } },
          { id: "c_fifo_r", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "pipe.fifo" }) } },
          { id: "c_fifo_w", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "pipe.fifo", content: "x" }) } },
          { id: "c_sh", type: "function", function: { name: "run_command", arguments: JSON.stringify({ command: "echo hi" }) } },
        ],
      } : { role: "assistant", content: "All unsafe paths were blocked." };
    } else if (userPrompt.startsWith("SHELL_SANDBOX:")) {
      const outsideTarget = userPrompt.slice("SHELL_SANDBOX:".length);
      assistantMessage = toolReplies.length === 0 ? {
        role: "assistant", content: null,
        tool_calls: [{
          id: "c_cmd", type: "function",
          function: { name: "run_command", arguments: JSON.stringify({ command: `printf 'in-ok' > shell-out.txt && printf 'bs-ok' > 'a\\b.txt' && printf 'tmp-ok' > "$TMPDIR/scratch.txt" && ! (printf 'bad' > ${JSON.stringify(outsideTarget)} 2>/dev/null)` }) },
        }],
      } : { role: "assistant", content: "Shell sandbox verified." };
    } else if (userPrompt === "LARGE_ARTIFACT") {
      assistantMessage = toolReplies.length === 0 ? {
        role: "assistant", content: null,
        tool_calls: [{ id: "c_big", type: "function", function: { name: "run_command", arguments: JSON.stringify({ command: "dd if=/dev/zero of=big.bin bs=1048576 count=3 status=none 2>/dev/null || head -c 3145728 /dev/zero > big.bin" }) } }],
      } : { role: "assistant", content: "Large artifact generated." };
    } else if (toolReplies.length === 0) {
      assistantMessage = {
        role: "assistant", content: null,
        tool_calls: [
          { id: "call_list", type: "function", function: { name: "list_dir", arguments: JSON.stringify({ path: "data" }) } },
          { id: "call_read", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "data/input.json" }) } },
        ],
      };
    } else if (toolReplies.length === 2) {
      const readRes = JSON.parse(String(toolReplies[1]!.content)) as { content: string };
      const parsedInput = JSON.parse(readRes.content) as { project: string; score: number };
      const html = `<!doctype html><html><body><h1>${parsedInput.project}</h1><p>Score: ${parsedInput.score}</p></body></html>\n`;
      assistantMessage = {
        role: "assistant", content: null,
        tool_calls: [{ id: "call_write", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "output/report.html", content: html }) } }],
      };
    } else {
      assistantMessage = { role: "assistant", content: "Generated output/report.html from data/input.json." };
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      id: `chatcmpl_${requests.length}`, model: body.model,
      choices: [{ index: 0, message: assistantMessage, finish_reason: assistantMessage.tool_calls ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 200, prompt_tokens_details: { cached_tokens: 100 }, completion_tokens: 50, total_tokens: 250 },
    }));
  });
  servers.push(server);
  await new Promise<void>(r => server.listen(0, "127.0.0.1", () => r()));
  return { baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, requests, authHeaders };
}

test("operator model validates responses/streams/partial usage, rejects reserved gateways, caps max_tokens, and produces openable artifacts", async () => {
  for (const host of [`api.${"nexting"}.ai`, `${"nexting"}.ai`, `api.${"pin" + "claw"}.ai`, `${"openai" + "-next"}.com`]) {
    expect(isReservedGatewayHost(host)).toBe(true);
    expect(() => resolveOperatorModelConfig({ baseUrl: `https://${host}/v1`, model: "qwen-coder" })).toThrow("reserved_gateway_host_forbidden");
  }
  expect(isReservedGatewayHost("api.openai.com")).toBe(false);

  const mock = await startMockModelServer();
  const smallClient = new OperatorModelClient({ baseUrl: mock.baseUrl, model: "m", maxResponseBytes: 1_024 });
  await expect(smallClient.complete({ messages: [{ role: "user", content: "TOP_ERROR_200" }] })).rejects.toThrow("invalid_model_response");
  await expect(smallClient.complete({ messages: [{ role: "user", content: "EMPTY_CHOICES_200" }] })).rejects.toThrow("invalid_model_response");
  await expect(smallClient.complete({ messages: [{ role: "user", content: "OVERSIZED_200" }] })).rejects.toThrow("response_too_large");
  await expect(smallClient.complete({ messages: [{ role: "user", content: "BAD_USAGE_200" }] })).rejects.toThrow("invalid_model_usage");

  // Partial usage preserves reported prompt_tokens=5000 verbatim while estimating only the missing completion_tokens.
  const partialRes = await smallClient.complete({ messages: [{ role: "user", content: "PARTIAL_PROMPT_USAGE" }] });
  expect([partialRes.usage.input, partialRes.usage.output > 0, partialRes.usageEstimated]).toEqual([5_000, true, true]);

  const ws = makeTempDir("harness-e2e-ws-");
  fs.mkdirSync(path.join(ws, "data"), { recursive: true });
  fs.writeFileSync(path.join(ws, "data/input.json"), JSON.stringify({ project: "Standalone Harness", score: 99 }), "utf8");

  const ledgerFile = path.join(makeTempDir("harness-e2e-ledger-"), "ledger.jsonl");
  const budget = new TaskBudgetController({ defaultMaxTokens: 2_000, ledger: new Ledger(ledgerFile) });
  const snapshots = new SessionSnapshotStore();

  const noUsageRes = await runOperatorTask({
    taskId: "shared_task", workspaceDir: ws, prompt: "NO_USAGE_200",
    model: { baseUrl: mock.baseUrl, model: "local-est" }, budget, snapshots,
  });
  expect(noUsageRes.taskLedger.totalTokens).toBeGreaterThan(0);

  const res = await runOperatorTask({
    taskId: "shared_task", sessionId: "s_report", workspaceDir: ws,
    prompt: "Read data/input.json and write an HTML report to output/report.html.",
    model: new OperatorModelClient({ baseUrl: mock.baseUrl, apiKey: "sk-operator-local", model: "local-coder-7b" }),
    budget, snapshots,
  });
  expect([res.status, res.artifactsComplete, res.artifacts.map(a => a.path), res.toolCalls.map(c => [c.name, c.ok])]).toEqual([
    "completed", true, ["output/report.html"], [["list_dir", true], ["read_file", true], ["write_file", true]],
  ]);
  const lastReq = mock.requests.at(-1)!;
  expect(typeof lastReq.max_tokens === "number" && (lastReq.max_tokens as number) < 2_000).toBe(true);
  expect(res.taskLedger.receiptCount).toBe(4);
  const reportContent = fs.readFileSync(res.artifacts[0]!.absolutePath, "utf8");
  expect(reportContent).toContain("<h1>Standalone Harness</h1><p>Score: 99</p>");
  expect(res.artifacts[0]!.sha256).toBe(createHash("sha256").update(reportContent, "utf8").digest("hex"));
});

test("verifies post-open (dev,ino), preserves .harness-tmp & backslash filenames, enforces estInput+1 budget, Seatbelt, and CLI -h", async () => {
  expect(buildDarwinSeatbeltProfile('/work/a"b\\c', "/work/tmp")).toContain('"/work/a\\"b\\\\c"');
  expect(() => buildDarwinSeatbeltProfile("/work/bad\npath", "/work/tmp")).toThrow("invalid_sandbox_path");

  const mock = await startMockModelServer(), outside = makeTempDir("harness-outside-"), ws = makeTempDir("harness-sec-ws-");
  fs.writeFileSync(path.join(outside, "secret.txt"), "top-secret", "utf8");
  fs.symlinkSync(outside, path.join(ws, "out-link"));
  fs.symlinkSync(path.join(outside, "missing-target.txt"), path.join(ws, "dangling-link"));
  if (process.platform !== "win32") execFileSync("mkfifo", [path.join(ws, "pipe.fifo")]);

  // Mid-open parent directory (dev, ino) swap aborts BEFORE ftruncateSync, preserving original file bytes intact!
  const swapWs = resolveWorkspaceRoot(makeTempDir("harness-swap-ws-"));
  fs.mkdirSync(path.join(swapWs, "sub"), { recursive: true });
  const originalFile = path.join(swapWs, "sub/keep.txt");
  fs.writeFileSync(originalFile, "INTACT_ORIGINAL_BYTES", "utf8");
  const movedSub = path.join(outside, "moved-sub");
  expect(() =>
    writeRegularFileConfined(swapWs, "sub/keep.txt", "OVERWRITTEN", 1024, () => {
      fs.renameSync(path.join(swapWs, "sub"), movedSub);
      fs.symlinkSync(outside, path.join(swapWs, "sub"));
    }),
  ).toThrow("workspace_symlink_escape_forbidden");
  expect(fs.readFileSync(path.join(movedSub, "keep.txt"), "utf8")).toBe("INTACT_ORIGINAL_BYTES");

  // Symlink/FIFO entries inside workspace mark artifactsComplete=false while blocking all unsafe tool calls.
  const escapeRes = await runOperatorTask({ workspaceDir: ws, prompt: "ESCAPE_PROBE", model: { baseUrl: mock.baseUrl, model: "local-sec" } });
  expect([escapeRes.status, escapeRes.artifactsComplete, escapeRes.toolCalls.every(c => !c.ok), fs.existsSync(path.join(outside, "nested"))]).toEqual([
    "completed", false, true, false,
  ]);

  // Pre-existing .harness-tmp directory is preserved untouched both when shell fails and when shell succeeds!
  const linuxWs = makeTempDir("harness-linux-ws-");
  fs.mkdirSync(path.join(linuxWs, ".harness-tmp"), { recursive: true });
  fs.writeFileSync(path.join(linuxWs, ".harness-tmp/user.txt"), "preserve-me", "utf8");
  const blockedShell = await runOperatorTask({
    workspaceDir: linuxWs, prompt: `SHELL_SANDBOX:${path.join(outside, "nope.txt")}`,
    allowShell: true, platform: "linux", model: { baseUrl: mock.baseUrl, model: "local-sh" },
  });
  expect([blockedShell.toolCalls[0]?.summary, fs.readFileSync(path.join(linuxWs, ".harness-tmp/user.txt"), "utf8")]).toEqual([
    "shell_sandbox_unavailable", "preserve-me",
  ]);

  if (process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec")) {
    const sbWs = makeTempDir("harness-sb-ws-"), outsideProbe = path.join(outside, "sb-escape.txt");
    fs.mkdirSync(path.join(sbWs, ".harness-tmp"), { recursive: true });
    fs.writeFileSync(path.join(sbWs, ".harness-tmp/keep.txt"), "still-here", "utf8");
    const sbRes = await runOperatorTask({
      workspaceDir: sbWs, prompt: `SHELL_SANDBOX:${outsideProbe}`, allowShell: true,
      model: { baseUrl: mock.baseUrl, apiKey: "sk-secret", model: "local-sb" },
    });
    expect([
      sbRes.status, sbRes.artifactsComplete, sbRes.toolCalls[0]?.ok, fs.existsSync(outsideProbe),
      fs.readFileSync(path.join(sbWs, ".harness-tmp/keep.txt"), "utf8"),
      sbRes.artifacts.map(a => a.path),
    ]).toEqual(["completed", true, true, false, "still-here", ["a\\b.txt", "shell-out.txt"]]);

    const bigRes = await runOperatorTask({
      workspaceDir: sbWs, prompt: "LARGE_ARTIFACT", allowShell: true,
      model: { baseUrl: mock.baseUrl, model: "local-big" },
    });
    const bigArtifact = bigRes.artifacts.find(a => a.path === "big.bin")!;
    expect([bigRes.status, bigRes.artifactsComplete, bigArtifact.bytes]).toEqual(["completed", true, 3_145_728]);
    expect(bigArtifact.sha256).toBe(createHash("sha256").update(Buffer.alloc(3_145_728, 0)).digest("hex"));

    const cappedScan = await runOperatorTask({
      workspaceDir: sbWs, prompt: "NO_USAGE_200", maxScanFiles: 2,
      model: { baseUrl: mock.baseUrl, model: "local-scan" },
    });
    expect(cappedScan.artifactsComplete).toBe(false);
  }

  // Exact estInput ceiling (remainingTokens === estInput, 0 tokens left for output) halts BEFORE calling the model!
  const exactTools = [
    { type: "function", function: { name: "list_dir", description: "List files and directories at a workspace-relative path.", parameters: { type: "object", properties: { path: { type: "string" } }, additionalProperties: false } } },
    { type: "function", function: { name: "read_file", description: "Read a UTF-8 text file at a workspace-relative path.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false } } },
  ];
  const exactMessages = [{ role: "system", content: "s" }, { role: "user", content: "p" }];
  const exactEstInput = Math.ceil(Buffer.byteLength(JSON.stringify({ messages: exactMessages, tools: exactTools }), "utf8") / 4);
  const reqCountBefore = mock.requests.length;
  const preHalted = await runOperatorTask({
    workspaceDir: linuxWs, systemPrompt: "s", prompt: "p", readOnly: true, maxTokens: exactEstInput,
    model: { baseUrl: mock.baseUrl, model: "local-cap" },
  });
  expect([preHalted.status, mock.requests.length]).toEqual(["budget_exceeded", reqCountBefore]);

  const helpOut: string[] = [], dashHOut: string[] = [];
  expect(await runHarnessCli(["run", "--help"], {}, l => helpOut.push(l), () => {})).toBe(0);
  expect(helpOut.join("\n")).toContain("nexting-harness run");
  expect(await runHarnessCli(["run", "--workspace", linuxWs, "--prompt", "-h", "--base-url", mock.baseUrl, "--model", "m"], {}, l => dashHOut.push(l), () => {})).toBe(0);
  expect(JSON.parse(dashHOut.join("\n")).finalText).toBe("Handled prompt: -h");

  const cliCallerDir = makeTempDir("harness-cli-cwd-"), cliWs = makeTempDir("harness-cli-ws-");
  fs.mkdirSync(path.join(cliWs, "data"), { recursive: true });
  fs.writeFileSync(path.join(cliWs, "data/input.json"), JSON.stringify({ project: "CLI Deliverable", score: 100 }), "utf8");
  const cliEntry = path.join(packageRoot, "dist", "cli.js");
  await expect(execFileAsync(process.execPath, [cliEntry, "run", "--workspace", cliWs, "--prompt", "Generate HTML", "--base-url", mock.baseUrl, "--model", "m", "--max-tokens", "20"], { cwd: cliCallerDir })).rejects.toMatchObject({ code: 1 });

  const { stdout } = await execFileAsync(
    process.execPath,
    [cliEntry, "run", "--workspace", cliWs, "--prompt", "Generate HTML report", "--base-url", mock.baseUrl, "--model", "cli-model", "--api-key", "sk-cli"],
    { cwd: cliCallerDir, env: { PATH: process.env.PATH ?? "", HOME: cliCallerDir, TMPDIR: os.tmpdir() } },
  );
  const parsedCli = JSON.parse(stdout) as { status: string; artifacts: Array<{ path: string; absolutePath: string }> };
  expect([parsedCli.status, parsedCli.artifacts.map(a => a.path)]).toEqual(["completed", ["output/report.html"]]);
  expect(fs.readFileSync(parsedCli.artifacts[0]!.absolutePath, "utf8")).toContain("CLI Deliverable");
});
