import type { PortableDispatchRejectionCause } from "../portable/contracts-v2.js";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DispatchStatus } from "../dispatch.js";
import type { ExecutionOutcome } from "./artifacts.js";
import type { BenchTask, BenchTaskVerify } from "./tasks.js";

export type BenchVerificationResult = {
  passed: boolean;
  /** Completed Vitest cases in the copied verification files only. */
  executedTestCaseCount?: number;
  kind: BenchTaskVerify["type"];
  exitCode: number | null;
  durationMs: number;
  summary: string;
  stdoutTail?: string;
  stderrTail?: string;
};

const DEFAULT_VERIFY_TIMEOUT_MS = 90_000;
const TAIL_CHARS = 2_000;

function tail(text: string): string {
  const clean = text.trim();
  return clean.length <= TAIL_CHARS ? clean : clean.slice(-TAIL_CHARS);
}

function assertInsideRoot(root: string, target: string): string {
  const resolvedRoot = fs.realpathSync.native(path.resolve(root));
  const resolvedTarget = path.resolve(resolvedRoot, target);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`verifier copy target escapes workspace: ${target}`);
  }
  let ancestor = resolvedTarget;
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  if (fs.existsSync(ancestor)) {
    const realAncestor = fs.realpathSync.native(ancestor);
    if (realAncestor !== resolvedRoot && !realAncestor.startsWith(`${resolvedRoot}${path.sep}`)) {
      throw new Error(`verifier copy target escapes workspace via symlink: ${target}`);
    }
  }
  return resolvedTarget;
}

function runCommandAsync(
  command: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; error?: string }> {
  return new Promise(resolve => {
    const child = execFile(
      command,
      [...args],
      {
        cwd,
        env: env ?? process.env,
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        killSignal: "SIGTERM",
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ exitCode: 0, stdout: String(stdout), stderr: String(stderr), timedOut: false });
          return;
        }
        const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string };
        const timedOut = Boolean(e.killed && e.signal === "SIGTERM");
        const exitCode = typeof e.code === "number" ? e.code : null;
        resolve({
          exitCode,
          stdout: String(stdout),
          stderr: String(stderr),
          timedOut,
          error: e.message,
        });
      },
    );
    child.stdin?.end();
  });
}

function diagnostic(text: string): string {
  const lines = text.trim().split(/\r?\n/);
  return tail(lines.find(line => /^(?:\w*Error[: ]|Cannot find)/i.test(line.trim()))
    ?? lines.find(line => /failed/i.test(line)) ?? lines[0] ?? "");
}

// The public suites run copied tests alongside optional agent-written tests.
// A process exit code alone cannot establish that the external assertions ran.
function checkVitestReport(file: string, targets: string[], exitCode: number, stderr: string): { failure: string | null; executedTestCaseCount: number } {
  let report: { success?: boolean; testResults?: {
    name: string; message?: string; assertionResults?: { status: string; failureMessages?: string[] }[];
  }[] };
  try {
    report = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new Error(`Vitest did not produce a report: ${diagnostic(stderr) || "missing or invalid JSON"}`);
  }
  if (!Array.isArray(report?.testResults)) throw new Error("Invalid Vitest report");
  let executedTestCaseCount = 0;
  for (const target of targets) {
    const suite = report.testResults.find(item => path.resolve(item.name) === target);
    if (!Array.isArray(suite?.assertionResults)) {
      throw new Error(`Vitest did not run all checks in ${path.basename(target)}: ${diagnostic(suite?.message || stderr)}`);
    }
    const cases = suite.assertionResults.filter(a => a.status === "passed" || a.status === "failed");
    if (!cases.length || cases.length !== suite.assertionResults.length)
      throw new Error("Vitest skipped or filtered target checks in " + path.basename(target));
    executedTestCaseCount += cases.length;
  }
  const failure = report.testResults.flatMap(test => test.assertionResults ?? []).find(a => a.status === "failed");
  if (exitCode === 0 && report.success === true && !failure) return { failure: null, executedTestCaseCount };
  if (exitCode !== 1 || report.success !== false || !failure) {
    throw new Error(`Vitest exited unexpectedly (${exitCode}): ${diagnostic(stderr)}`);
  }
  return { failure: diagnostic(failure.failureMessages?.[0] ?? "") || "test failed", executedTestCaseCount };
}

function isWorkspaceClean(workspaceDir: string, ignorePaths: readonly string[] = []): { clean: boolean; status: string } {
  try {
    const ignored = new Set(ignorePaths.map(p => p.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")));
    const out = execFileSync("git", ["status", "--porcelain=v1"], {
      cwd: workspaceDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    const relevant = out
      .split(/\r?\n/)
      .filter(line => {
        if (!line.trim()) return false;
        const body = line.slice(3).trim();
        const target = (body.includes(" -> ") ? body.split(" -> ").pop()! : body).replace(/^"|"$/g, "").replace(/\\/g, "/").replace(/\/+$/, "");
        return !ignored.has(target);
      });
    return { clean: relevant.length === 0, status: relevant.join("; ") };
  } catch (err) {
    throw new Error("Unable to verify a clean workspace", { cause: err });
  }
}

/**
 * Runs an independent post-execution verifier for a benchmark task.
 * External verifier files live outside the agent's editable workspace and are copied in only after
 * execution finishes, then removed before returning so subsequent chained tasks see a clean tree.
 */
export async function runTaskVerification(
  task: BenchTask,
  context: {
    workspaceDir: string;
    taskSetDir: string;
    dispatchStatus: DispatchStatus;
    cause?: PortableDispatchRejectionCause | null;
    executionOutcome: ExecutionOutcome | null;
    hasReply?: boolean;
    ignorePaths?: readonly string[];
    env?: NodeJS.ProcessEnv;
  },
): Promise<BenchVerificationResult | null> {
  const spec = task.verify;
  if (!spec) return null;
  const started = performance.now();

  if (spec.type === "expect_not_dispatched") {
    const statusOk = context.dispatchStatus === spec.expectedStatus;
    const noExec = context.executionOutcome === null;
    const cleanCheck = spec.verifyCleanWorkspace === false
      ? { clean: true, status: "" }
      : isWorkspaceClean(context.workspaceDir, context.ignorePaths ?? []);
    const causeOk = spec.expectedCause === undefined || spec.expectedCause === context.cause;
    const passed = statusOk && causeOk && noExec && cleanCheck.clean;
    const reasons: string[] = [];
    if (!causeOk) reasons.push(`dispatch cause was ${context.cause ?? "unknown"}, expected ${spec.expectedCause}`);
    if (!statusOk) reasons.push(`dispatch status was ${context.dispatchStatus}, expected ${spec.expectedStatus}`);
    if (!noExec) reasons.push(`task unexpectedly executed (${context.executionOutcome})`);
    if (!cleanCheck.clean) reasons.push(`workspace was modified: ${cleanCheck.status}`);
    return {
      passed,
      kind: spec.type,
      exitCode: passed ? 0 : 1,
      durationMs: Math.max(0, Math.round(performance.now() - started)),
      summary: passed ? `refused as expected (${spec.expectedStatus}) with clean workspace` : reasons.join("; "),
    };
  }

  if (context.executionOutcome !== "success" || (spec.requireReply && !context.hasReply)) {
    return {
      passed: false, kind: spec.type, exitCode: null, durationMs: 0,
      summary: context.executionOutcome !== "success" ? "execution did not succeed" : "no assistant reply observed",
    };
  }

  let reportDir: string | undefined;
  const copiedFiles: string[] = [];
  const createdDirs: string[] = [];
  try {
    for (const copy of spec.copyFiles ?? []) {
      const src = path.isAbsolute(copy.from) ? copy.from : path.resolve(context.taskSetDir, copy.from);
      const dst = assertInsideRoot(context.workspaceDir, copy.to);
      const parent = path.dirname(dst);
      if (!fs.existsSync(parent)) {
        fs.mkdirSync(parent, { recursive: true });
        createdDirs.push(parent);
      }
      fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
      copiedFiles.push(dst);
    }

    const runCwd = spec.cwd ? assertInsideRoot(context.workspaceDir, spec.cwd) : context.workspaceDir;
    const timeoutMs = spec.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
    const args = [...(spec.args ?? [])];
    const tests = copiedFiles.filter(file => /\.test\.[cm]?[jt]sx?$/.test(file));
    let report: string | undefined;
    if (tests.length && path.basename(args[0] ?? "") === "vitest.mjs" && args[1] === "run") {
      reportDir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-report-"));
      report = path.join(reportDir, "results.json");
      args.push("--expect.requireAssertions", "--reporter=json", "--outputFile", report);
    }
    const res = await runCommandAsync(spec.command, args, runCwd, timeoutMs, context.env);
    if (res.timedOut || res.exitCode === null) throw new Error(res.timedOut
      ? `verifier timed out after ${timeoutMs}ms` : diagnostic(res.error || res.stderr));
    const checked = report ? checkVitestReport(report, tests, res.exitCode, res.stderr) : null;
    const detail = checked?.failure ?? diagnostic(res.stderr || res.stdout || res.error || "failed");
    const passed = res.exitCode === 0 && !checked?.failure;
    const summary = passed ? `command passed (${spec.command})` : `verifier failed (exit ${res.exitCode}): ${detail}`;
    return {
      passed,
      kind: spec.type,
      ...(checked && { executedTestCaseCount: checked.executedTestCaseCount }),
      exitCode: res.exitCode,
      durationMs: Math.max(0, Math.round(performance.now() - started)),
      summary,
      ...(res.stdout.trim() ? { stdoutTail: tail(res.stdout) } : {}),
      ...(res.stderr.trim() ? { stderrTail: tail(res.stderr) } : {}),
    };
  } catch (err) {
    throw new Error(`Benchmark invalid: verifier error for ${task.id}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  } finally {
    if (reportDir) fs.rmSync(reportDir, { recursive: true, force: true });
    for (const file of copiedFiles) {
      try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
    }
    for (const dir of createdDirs.reverse()) {
      try {
        if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
      } catch { /* ignore */ }
    }
  }
}
