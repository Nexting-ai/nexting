import { execFile as nodeExecFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { sanitizeBridgeLog } from "../diagnostics.js";

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const GIT_PREFIX = [
  "--literal-pathspecs",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "diff.external=",
  "-c",
  "color.ui=false",
] as const;

export type CursorScmExec = (
  file: "git" | "gh",
  args: readonly string[],
  options?: { cwd?: string },
) => Promise<{ stdout: string; stderr: string }>;

export type ScmSummary = {
  branch?: string;
  headSha?: string;
  changed: number;
  untracked: number;
  conflicts: number;
};

export type ScmDiff = {
  path?: string;
  text: string;
  truncated: boolean;
};

export type PullRequestSummary = {
  number: number;
  title: string;
  url: string;
  state: string;
  headRefOid: string;
  baseRefName: string;
  headRefName: string;
};

export type MergeResult = {
  merged: true;
  number: number;
  output: string;
};

export type MergePullRequestInput = {
  workspace: string;
  number: number;
  expectedHeadSha: string;
  strategy: "squash";
  confirmationToken: string;
};

export type CursorScm = {
  status(workspace: string): Promise<ScmSummary>;
  diff(workspace: string, relativePath?: string): Promise<ScmDiff>;
  pullRequest(workspace: string): Promise<PullRequestSummary | null>;
  mergePullRequest(input: MergePullRequestInput): Promise<MergeResult>;
};

export type CursorScmOptions = {
  allowedWorkspaceRoots: string[];
  exec?: CursorScmExec;
  consumeConfirmation(input: {
    token: string;
    action: "cursor_pr_squash_merge";
    workspace: string;
    number: number;
    expectedHeadSha: string;
  }): Promise<boolean>;
};

function defaultExec(
  file: "git" | "gh",
  args: readonly string[],
  options: { cwd?: string } = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    nodeExecFile(
      file,
      [...args],
      {
        cwd: options.cwd,
        encoding: "utf8",
        maxBuffer: MAX_OUTPUT_BYTES * 2,
        timeout: 30_000,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GH_PROMPT_DISABLED: "1",
          GIT_PAGER: "cat",
          GH_PAGER: "cat",
          PAGER: "cat",
        },
      },
      (error, stdout, stderr) => {
        if (error) reject(error);
        else resolve({ stdout, stderr });
      },
    );
  });
}

function isWithinOrEqual(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function boundedText(text: string): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text);
  const truncated = bytes.byteLength > MAX_OUTPUT_BYTES;
  const bounded = truncated ? bytes.subarray(0, MAX_OUTPUT_BYTES).toString("utf8") : text;
  return { text: sanitizeBridgeLog(bounded), truncated };
}

function boundedString(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max ? trimmed : undefined;
}

/** The workspace is not inside a git repository. */
export const CURSOR_SCM_NOT_REPOSITORY = "cursor_scm_not_repository";

export function createCursorScm(options: CursorScmOptions): CursorScm {
  const exec = options.exec ?? defaultExec;

  async function run(
    file: "git" | "gh",
    args: readonly string[],
    cwd?: string,
  ): Promise<{ stdout: string; stderr: string }> {
    try {
      return await exec(file, args, cwd ? { cwd } : undefined);
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown error";
      throw new Error(`${file} operation failed: ${sanitizeBridgeLog(message).slice(0, 1_024)}`);
    }
  }

  async function allowedRoots(): Promise<string[]> {
    return Promise.all(options.allowedWorkspaceRoots.map(async (root) => {
      const canonical = await fs.promises.realpath(root);
      const stat = await fs.promises.stat(canonical);
      if (!stat.isDirectory()) throw new Error("Cursor SCM workspace root is invalid");
      return canonical;
    }));
  }

  async function verifiedWorkspace(workspace: string): Promise<string> {
    if (!path.isAbsolute(workspace) || options.allowedWorkspaceRoots.length === 0) {
      throw new Error("Cursor SCM workspace is outside the approved roots");
    }
    let canonical: string;
    try {
      canonical = await fs.promises.realpath(workspace);
      const stat = await fs.promises.stat(canonical);
      if (!stat.isDirectory()) throw new Error("not a directory");
    } catch {
      throw new Error("Cursor SCM workspace is invalid");
    }
    const roots = await allowedRoots();
    if (!roots.some((root) => isWithinOrEqual(root, canonical))) {
      throw new Error("Cursor SCM workspace is outside the approved roots");
    }
    const result = await run(
      "git",
      [...GIT_PREFIX, "-C", canonical, "rev-parse", "--show-toplevel"],
    ).catch((error: unknown) => {
      // A folder outside any repository has no changes to show; the phone
      // explains that instead of git's message (which names local paths).
      if (error instanceof Error && /not a git repository/i.test(error.message)) {
        throw new Error(CURSOR_SCM_NOT_REPOSITORY);
      }
      throw error;
    });
    const reported = boundedString(result.stdout, 8_192);
    if (!reported || !path.isAbsolute(reported)) throw new Error("Cursor SCM git root is invalid");
    const gitRoot = await fs.promises.realpath(reported).catch(() => "");
    if (!gitRoot || !roots.some((root) => isWithinOrEqual(root, gitRoot))) {
      throw new Error("Cursor SCM git root escaped the approved roots");
    }
    return gitRoot;
  }

  async function verifiedPath(workspace: string, relativePath: string): Promise<string> {
    if (
      !relativePath ||
      relativePath.length > 8_192 ||
      path.isAbsolute(relativePath) ||
      relativePath.includes("\0")
    ) {
      throw new Error("Cursor SCM path is invalid");
    }
    const candidate = path.resolve(workspace, relativePath);
    if (!isWithinOrEqual(workspace, candidate) || candidate === workspace) {
      throw new Error("Cursor SCM path escaped the workspace");
    }
    let probe = candidate;
    while (!(await fs.promises.lstat(probe).then(() => true, () => false))) {
      const parent = path.dirname(probe);
      if (parent === probe) throw new Error("Cursor SCM path is invalid");
      probe = parent;
    }
    const canonicalProbe = await fs.promises.realpath(probe).catch(() => "");
    if (!canonicalProbe || !isWithinOrEqual(workspace, canonicalProbe)) {
      throw new Error("Cursor SCM path escaped the workspace");
    }
    return path.relative(workspace, candidate);
  }

  async function pullRequest(workspace: string): Promise<PullRequestSummary | null> {
    const root = await verifiedWorkspace(workspace);
    let result: { stdout: string; stderr: string };
    try {
      result = await run(
        "gh",
        [
          "pr",
          "view",
          "--json",
          "number,title,url,state,headRefOid,baseRefName,headRefName",
        ],
        root,
      );
    } catch (error) {
      if (error instanceof Error && /no pull requests found/i.test(error.message)) return null;
      throw error;
    }
    if (Buffer.byteLength(result.stdout) > 256 * 1024) {
      throw new Error("Cursor SCM pull request response exceeded its size limit");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      throw new Error("Cursor SCM received an invalid pull request response");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("Cursor SCM received an invalid pull request response");
    }
    const value = parsed as Record<string, unknown>;
    const number = value.number;
    const title = boundedString(value.title, 1_024);
    const url = boundedString(value.url, 8_192);
    const state = boundedString(value.state, 64);
    const headRefOid = boundedString(value.headRefOid, 128);
    const baseRefName = boundedString(value.baseRefName, 512);
    const headRefName = boundedString(value.headRefName, 512);
    if (
      !Number.isSafeInteger(number) ||
      (number as number) <= 0 ||
      !title ||
      !url ||
      !/^https:\/\//i.test(url) ||
      !state ||
      !headRefOid ||
      !/^[a-f0-9]{40,64}$/i.test(headRefOid) ||
      !baseRefName ||
      !headRefName
    ) {
      throw new Error("Cursor SCM received an invalid pull request response");
    }
    return {
      number: number as number,
      title,
      url,
      state,
      headRefOid,
      baseRefName,
      headRefName,
    };
  }

  return {
    async status(workspace) {
      const root = await verifiedWorkspace(workspace);
      const result = await run(
        "git",
        [...GIT_PREFIX, "-C", root, "status", "--porcelain=v2", "--branch", "-z"],
      );
      if (Buffer.byteLength(result.stdout) > MAX_OUTPUT_BYTES) {
        throw new Error("Cursor SCM status exceeded its size limit");
      }
      let branch: string | undefined;
      let headSha: string | undefined;
      let changed = 0;
      let untracked = 0;
      let conflicts = 0;
      for (const entry of result.stdout.split("\0")) {
        if (entry.startsWith("# branch.head ")) branch = boundedString(entry.slice(14), 512);
        else if (entry.startsWith("# branch.oid ")) headSha = boundedString(entry.slice(13), 128);
        else if (entry.startsWith("? ")) untracked += 1;
        else if (entry.startsWith("u ")) conflicts += 1;
        else if (entry.startsWith("1 ") || entry.startsWith("2 ")) changed += 1;
      }
      return { ...(branch ? { branch } : {}), ...(headSha ? { headSha } : {}), changed, untracked, conflicts };
    },
    async diff(workspace, relativePath) {
      if (
        relativePath !== undefined &&
        (
          !relativePath ||
          relativePath.length > 8_192 ||
          path.isAbsolute(relativePath) ||
          relativePath.includes("\0") ||
          path.normalize(relativePath).split(path.sep).includes("..")
        )
      ) {
        throw new Error("Cursor SCM path is invalid");
      }
      const root = await verifiedWorkspace(workspace);
      const safePath = relativePath === undefined
        ? undefined
        : await verifiedPath(root, relativePath);
      const result = await run(
        "git",
        [
          ...GIT_PREFIX,
          "-C",
          root,
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--unified=3",
          "HEAD",
          ...(safePath ? ["--", safePath] : []),
        ],
      );
      const bounded = boundedText(result.stdout);
      return { ...(safePath ? { path: safePath } : {}), ...bounded };
    },
    pullRequest,
    async mergePullRequest(input) {
      if (
        !Number.isSafeInteger(input.number) ||
        input.number <= 0 ||
        input.strategy !== "squash" ||
        !/^[a-f0-9]{40,64}$/i.test(input.expectedHeadSha) ||
        !input.confirmationToken.trim() ||
        input.confirmationToken.length > 4_096
      ) {
        throw new Error("Cursor SCM merge input is invalid");
      }
      const root = await verifiedWorkspace(input.workspace);
      const pull = await pullRequest(root);
      if (!pull || pull.number !== input.number || pull.state.toUpperCase() !== "OPEN") {
        throw new Error("Cursor SCM pull request is not open");
      }
      if (pull.headRefOid.toLowerCase() !== input.expectedHeadSha.toLowerCase()) {
        throw new Error("Cursor SCM pull request head changed; refresh before merging");
      }
      const confirmed = await options.consumeConfirmation({
        token: input.confirmationToken,
        action: "cursor_pr_squash_merge",
        workspace: root,
        number: input.number,
        expectedHeadSha: input.expectedHeadSha,
      });
      if (!confirmed) throw new Error("Cursor SCM merge confirmation is invalid or expired");
      const result = await run(
        "gh",
        [
          "pr",
          "merge",
          String(input.number),
          "--squash",
          "--match-head-commit",
          input.expectedHeadSha,
        ],
        root,
      );
      return { merged: true, number: input.number, output: boundedText(result.stdout).text };
    },
  };
}
