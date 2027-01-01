import type { SessionOwnership } from "../session-ownership.js";
import { bridgeStateDir, hostTerminalAutomationEnabled } from "../bridge-profile.js";
import { resolveCliForLaunch } from "../cli-paths.js";
// Nexting-owned Cursor TUI: Ghostty tab nexting-cu-<short>, same idea as
// nexting-cc-<short> for Claude Code. AppleScript success is not proof.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { runGhosttyCtl } from "../ghostty-ctl.js";
import { shQuote } from "../platform/mac-daemon.js";
import {
  EGRESS_PROXY_KEYS,
  ENGINE_EGRESS_MARKER,
  probeEngineEgress,
  hasProxy,
  type EngineEgressPolicy,
  type EngineEgressResolver,
  type ResolvedEngineEgress,
} from "../engine-egress.js";
import {
  applescriptString,
  officialTuiShowsText,
  type TuiInjectMiss,
  liveTuiMissMessage,
} from "../host-terminal-inject.js";
import {
  cursorGhosttyStableCwd,
  cursorGhosttyTabName,
} from "./cursor-send-policy.js";

export type CursorTuiInjectResult =
  | { ok: true; proof: "transcript" | "screen" }
  | { ok: false; reason: TuiInjectMiss | "engine_egress_unknown"; typed: boolean; message?: string };


/** One-shot launcher for a Nexting-owned cursor-agent tab. Egress values live
 * only in this 0700 file (never in `open` / Ghostty / agent argv, so proxy
 * credentials stay out of the process list); it deletes itself on start,
 * unsets every proxy key the egress does not carry (a launchd-session proxy
 * cannot leak in), marks the child as Nexting-started and execs the agent. */
export function cursorTuiLaunchScript(input: {
  agent: string;
  threadId: string;
  model?: string;
  egress: ResolvedEngineEgress;
}): string {
  const lines = ["#!/bin/sh", 'rm -f "$0"'];
  const unset = EGRESS_PROXY_KEYS.filter((key) => !(key in input.egress.env));
  if (unset.length) lines.push(`unset ${unset.join(" ")}`);
  for (const [key, value] of Object.entries(input.egress.env)) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) lines.push(`export ${key}=${shQuote(value)}`);
  }
  // Same as applyEngineEgress: Cursor's Node CLI only routes all traffic through
  // the proxy with NODE_USE_ENV_PROXY=1 (Cursor proxy docs).
  if (hasProxy(input.egress.env)) lines.push("export NODE_USE_ENV_PROXY=1");
  lines.push(`export ${ENGINE_EGRESS_MARKER}=${input.egress.category}`);
  const argv = [input.agent, "--resume", input.threadId, "--trust", ...(input.model ? ["--model", input.model] : [])];
  lines.push(`exec ${argv.map(shQuote).join(" ")}`, "");
  return lines.join("\n");
}

/** `open` + Ghostty argv: only the cwd and the one-shot launcher path. */
export function cursorTuiOpenArgs(input: { cwd: string; launcher: string }): string[] {
  return ["-na", "Ghostty.app", "--args", `--working-directory=${input.cwd}`, "-e", input.launcher];
}

const LAUNCHER_PREFIX = "cursor-tui-";

/** Write the launcher under ~/.nexting/run (0700 dir, 0700 file) and sweep
 * launchers a failed tab never ran. */
export function writeCursorTuiLauncher(script: string, home: string = process.env.HOME ?? homedir()): string {
  const dir = path.join(bridgeStateDir(home), "run");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const now = Date.now();
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(LAUNCHER_PREFIX)) continue;
    const file = path.join(dir, name);
    try {
      if (now - statSync(file).mtimeMs > 10 * 60_000) unlinkSync(file);
    } catch {
      /* already gone */
    }
  }
  const file = path.join(dir, `${LAUNCHER_PREFIX}${randomBytes(8).toString("hex")}.sh`);
  writeFileSync(file, script, { mode: 0o700, flag: "wx" });
  return file;
}

export function cursorGhosttyPickBlock(nativeThreadId: string): string {
  const tab = applescriptString(cursorGhosttyTabName(nativeThreadId));
  const cwd = applescriptString(cursorGhosttyStableCwd(nativeThreadId));
  return `set target to missing value
  repeat with t in terminals
    try
      if (name of t) is ${tab} then
        set target to t
        exit repeat
      end if
    end try
  end repeat
  if target is missing value then
    repeat with t in terminals
      try
        if (working directory of t) is ${cwd} then
          set target to t
          exit repeat
        end if
      end try
    end repeat
  end if
  if target is missing value then error "tab-not-found"`;
}

export function cursorGhosttySubmitScript(
  text: string,
  nativeThreadId: string,
): string {
  const body = applescriptString(text);
  return `tell application "Ghostty"
  ${cursorGhosttyPickBlock(nativeThreadId)}
  input text ${body} to target
  delay 0.2
  send key "enter" to target
end tell`;
}

export function cursorDumpTuiScreenScript(nativeThreadId: string): string {
  return `set oldClip to ""
try
  set oldClip to the clipboard as text
end try
tell application "Ghostty"
  ${cursorGhosttyPickBlock(nativeThreadId)}
  perform action "write_screen_file:copy" on target
end tell
delay 0.15
set dumped to the clipboard as text
try
  set the clipboard to oldClip
end try
return dumped`;
}

export function cursorJsonlHasUserText(filePath: string, marker: string): boolean {
  if (!existsSync(filePath)) return false;
  const needle = marker.replace(/\s+/g, "");
  if (!needle) return false;
  for (const line of readFileSync(filePath, "utf8").split("\n")) {
    if (!line.includes(marker.slice(0, Math.min(32, marker.length)))) continue;
    try {
      const rec = JSON.parse(line) as { role?: string };
      if (rec.role !== "user") continue;
      if (JSON.stringify(rec).replace(/\s+/g, "").includes(needle)) return true;
    } catch {
      /* skip */
    }
  }
  return false;
}

export function waitForCursorUserText(
  filePath: string,
  marker: string,
  timeoutMs = 2_000,
  now: () => number = Date.now,
  sleep: (ms: number) => void = (ms) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  },
): boolean {
  const deadline = now() + timeoutMs;
  while (now() <= deadline) {
    if (cursorJsonlHasUserText(filePath, marker)) return true;
    if (now() >= deadline) break;
    sleep(200);
  }
  return false;
}

export function proveCursorTuiDelivery(input: {
  threadId: string;
  text: string;
  transcriptPath?: string;
  dumpScreen?: (threadId: string) => string;
}): CursorTuiInjectResult {
  if (input.transcriptPath && waitForCursorUserText(input.transcriptPath, input.text)) {
    return { ok: true, proof: "transcript" };
  }
  try {
    const dump =
      input.dumpScreen ??
      ((threadId: string) =>
        runGhosttyCtl("osascript", cursorDumpTuiScreenScript(threadId)));
    const screen = dump(input.threadId);
    if (officialTuiShowsText(screen, input.text)) {
      return { ok: true, proof: "screen" };
    }
  } catch {
    /* no stable tab to dump */
  }
  return { ok: false, reason: "unproven", typed: true };
}

export function ensureCursorTuiCwd(nativeThreadId: string): string {
  const cwd = cursorGhosttyStableCwd(nativeThreadId);
  mkdirSync(cwd, { recursive: true });
  return cwd;
}

export async function defaultInjectCursorTui(input: {
  threadId: string;
  text: string;
  workspace?: string;
  model?: string;
  transcriptPath?: string;
  spawn?: boolean;
  ownership?: Pick<SessionOwnership, "owns">;
  egress?: { policy?: EngineEgressPolicy; resolve?: EngineEgressResolver };
  runScript?: (script: string) => void;
  prove?: (input: {
    threadId: string;
    text: string;
    transcriptPath?: string;
  }) => CursorTuiInjectResult;
}): Promise<CursorTuiInjectResult> {
  if (!hostTerminalAutomationEnabled()) return {
    ok: false, reason: "host-automation-disabled", typed: false,
    message: liveTuiMissMessage("host-automation-disabled"),
  };
  if (input.spawn !== false && !input.ownership?.owns(input.threadId))
    return { ok: false, reason: "no-live-tui", typed: false };
  const cwd = ensureCursorTuiCwd(input.threadId);
  const agent = resolveCliForLaunch("cursor");
  if (input.spawn !== false) {
    const egress = (input.egress?.resolve ?? probeEngineEgress)(
      "cursor",
      input.egress?.policy ?? {},
    );
    if (!egress.ok) {
      return {
        ok: false,
        reason: "engine_egress_unknown",
        typed: false,
        message: egress.message,
      };
    }
    try {
      const launcher = writeCursorTuiLauncher(
        cursorTuiLaunchScript({ agent, threadId: input.threadId, model: input.model, egress }),
      );
      execFileSync("open", cursorTuiOpenArgs({ cwd, launcher }), { timeout: 8_000 });
    } catch {
      // Tab may already exist.
    }
  }
  try {
    const run =
      input.runScript ??
      ((script: string) => {
        runGhosttyCtl("osascript", script, { timeout: 12_000 });
      });
    run(cursorGhosttySubmitScript(input.text, input.threadId));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const reason: TuiInjectMiss = message.includes("tab-not-found")
      ? "tab-not-found"
      : "applescript-failed";
    return { ok: false, reason, typed: false };
  }
  return (input.prove ?? proveCursorTuiDelivery)({
    threadId: input.threadId,
    text: input.text,
    transcriptPath: input.transcriptPath,
  });
}
