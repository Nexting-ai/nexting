import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type {
  AgentOscState,
  Osc7501BlockedKind,
  OscProgramStatus,
} from "./protocol.js";

// ── Shared Text & Base64 Safety Helpers ─────────────────────────────────────

const MAX_TITLE_LEN = 256;
const MAX_LEGACY_DETAIL_LEN = 256;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;
const CONTROL_CHAR_GLOBAL_RE = /[\x00-\x1f\x7f-\x9f]/g;
const BIDI_OVERRIDE_GLOBAL_RE = /[\u202A-\u202E\u2066-\u2069]/g;
const STANDARD_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });

export function sanitizeTerminalTitle(raw: string): string {
  // Strip C0/C1 control characters and bidi overrides, then bound length.
  return raw
    .replace(CONTROL_CHAR_GLOBAL_RE, "")
    .replace(BIDI_OVERRIDE_GLOBAL_RE, "")
    .trim()
    .slice(0, MAX_TITLE_LEN);
}

function decodeStrictBase64Utf8(
  encoded: string,
  options: { allowUnpadded: boolean; maxDecodedBytes?: number },
): string | null {
  if (encoded === "") return "";
  if (!STANDARD_B64_RE.test(encoded)) return null;

  const eqIdx = encoded.indexOf("=");
  let padded = encoded;

  if (eqIdx !== -1) {
    if (encoded.length % 4 !== 0) return null;
    if (encoded.length - eqIdx > 2) return null;
  } else {
    const rem = encoded.length % 4;
    if (rem === 1) return null;
    if (rem !== 0) {
      if (!options.allowUnpadded) return null;
      padded = encoded + "=".repeat(4 - rem);
    }
  }

  const bytes = Buffer.from(padded, "base64");
  // Reject non-canonical trailing pad bits (e.g. non-zero unused bits before '=' / '==').
  if (bytes.toString("base64") !== padded) {
    return null;
  }

  if (options.maxDecodedBytes !== undefined && bytes.length > options.maxDecodedBytes) {
    return null;
  }

  try {
    return utf8FatalDecoder.decode(bytes);
  } catch {
    return null;
  }
}

// ── OSC 7501 (Program Status Protocol, rev 0.4) ─────────────────────────────

export const OSC7501_CAPABILITY_REPLY =
  "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\";

export const OSC7501_MAX_SEQUENCE_BYTES = 4096;

const OSC7501_STATUS_STATES = new Set<AgentOscState>([
  "idle",
  "working",
  "blocked",
  "done",
  "error",
]);

const OSC7501_BLOCKED_KINDS = new Set<Osc7501BlockedKind>([
  "permission",
  "question",
  "auth",
]);

const OSC7501_TOKEN_SEGMENT_RE = /^[A-Za-z0-9_.+-]{1,32}$/;
const OSC7501_PROGRESS_RE = /^(?:0|[1-9][0-9]?|100)$/;
const OSC7501_MAX_ID_BYTES = 128;
const OSC7501_MAX_ID_SEGMENTS = 8;
const OSC7501_MAX_TITLE_BYTES = 192;
const OSC7501_MAX_MSG_BYTES = 2048;
const OSC7501_MAX_RECORDS = 64;

export type Osc7501Report =
  | {
      action: "status";
      status: OscProgramStatus;
    }
  | {
      action: "clear";
      id?: string;
      raw: string;
      updatedAt: number;
    };

function isValidOsc7501Id(value: string): boolean {
  if (!value || Buffer.byteLength(value, "utf8") > OSC7501_MAX_ID_BYTES) {
    return false;
  }
  const segments = value.split("/");
  if (segments.length === 0 || segments.length > OSC7501_MAX_ID_SEGMENTS) {
    return false;
  }
  for (const seg of segments) {
    if (!OSC7501_TOKEN_SEGMENT_RE.test(seg)) return false;
  }
  return true;
}

/**
 * Parse an OSC 7501 Program Status Protocol rev 0.4 payload into either a
 * status update (`action: "status"`) or a record clear (`action: "clear"`).
 *
 * Returns `null` for capability probes (`?`), unknown/missing `state`,
 * oversized sequences (> 4096 bytes), invalid/empty `id`, malformed base64/UTF-8
 * in `title`/`msg`, or C0/C1 control characters.
 */
export function parseOsc7501Report(
  rawPayload: string,
  now = Date.now(),
): Osc7501Report | null {
  if (!rawPayload || rawPayload === "?") return null;
  if (Buffer.byteLength(rawPayload, "utf8") > OSC7501_MAX_SEQUENCE_BYTES) {
    return null;
  }
  if (CONTROL_CHAR_RE.test(rawPayload)) {
    return null;
  }

  // Rev 0.4 uses `:` between key=value pairs; retain `;` compatibility for legacy callers.
  const delimiter = rawPayload.includes(";") ? ";" : ":";
  const pairs = rawPayload.split(delimiter);
  const fields = new Map<string, string>();
  let sawId = false;
  let idValid = true;

  for (const part of pairs) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq);
    const val = part.slice(eq + 1);
    if (!key) continue;
    if (key === "id") {
      sawId = true;
      if (!isValidOsc7501Id(val)) {
        idValid = false;
      }
    }
    fields.set(key, val);
  }

  if (sawId && !idValid) {
    return null;
  }

  const rawState = fields.get("state");
  if (!rawState) return null;

  const id = fields.get("id");
  if (rawState === "clear") {
    return {
      action: "clear",
      ...(id ? { id } : {}),
      raw: rawPayload,
      updatedAt: now,
    };
  }

  if (!OSC7501_STATUS_STATES.has(rawState as AgentOscState)) {
    return null;
  }
  const state = rawState as AgentOscState;

  // `kind` is valid only with `blocked`; ignore unknown values.
  let kind: Osc7501BlockedKind | undefined;
  const rawKind = fields.get("kind");
  if (
    state === "blocked" &&
    rawKind &&
    OSC7501_BLOCKED_KINDS.has(rawKind as Osc7501BlockedKind)
  ) {
    kind = rawKind as Osc7501BlockedKind;
  }

  // `progress` is valid only with `working` or `blocked`: integer 0..100.
  let progress: number | undefined;
  const rawProgress = fields.get("progress");
  if (
    (state === "working" || state === "blocked") &&
    rawProgress !== undefined &&
    OSC7501_PROGRESS_RE.test(rawProgress)
  ) {
    progress = Number(rawProgress);
  }

  // `app`: 1..32 chars of [A-Za-z0-9_.+-].
  let app: string | undefined;
  const rawApp = fields.get("app");
  if (rawApp && OSC7501_TOKEN_SEGMENT_RE.test(rawApp)) {
    app = rawApp;
  }

  // `title`: optional standard base64 of UTF-8 (padding optional), <= 192 decoded bytes,
  // no C0/C1 control characters; strip bidi override characters for safe display.
  let title: string | undefined;
  if (fields.has("title")) {
    const decoded = decodeStrictBase64Utf8(fields.get("title")!, {
      allowUnpadded: true,
      maxDecodedBytes: OSC7501_MAX_TITLE_BYTES,
    });
    if (decoded === null || CONTROL_CHAR_RE.test(decoded)) {
      return null;
    }
    const safeTitle = decoded.replace(BIDI_OVERRIDE_GLOBAL_RE, "");
    if (safeTitle.length > 0) {
      title = safeTitle;
    }
  }

  // `msg`: optional standard base64 of UTF-8 (padding optional), <= 2048 decoded bytes,
  // no C0/C1 control characters; strip bidi override characters for safe display.
  let msg: string | undefined;
  if (fields.has("msg")) {
    const decoded = decodeStrictBase64Utf8(fields.get("msg")!, {
      allowUnpadded: true,
      maxDecodedBytes: OSC7501_MAX_MSG_BYTES,
    });
    if (decoded === null || CONTROL_CHAR_RE.test(decoded)) {
      return null;
    }
    const safeMsg = decoded.replace(BIDI_OVERRIDE_GLOBAL_RE, "");
    if (safeMsg.length > 0) {
      msg = safeMsg;
    }
  }

  // Backward compatibility with legacy plaintext `detail` field; fallback to decoded `msg`.
  let detail: string | undefined;
  const rawDetail = fields.get("detail");
  if (rawDetail) {
    const safeDetail = rawDetail
      .replace(BIDI_OVERRIDE_GLOBAL_RE, "")
      .trim()
      .slice(0, MAX_LEGACY_DETAIL_LEN);
    if (safeDetail.length > 0) {
      detail = safeDetail;
    }
  } else if (msg !== undefined) {
    detail = msg;
  }

  return {
    action: "status",
    status: {
      state,
      ...(kind !== undefined ? { kind } : {}),
      ...(progress !== undefined ? { progress } : {}),
      ...(id !== undefined ? { id } : {}),
      ...(app !== undefined ? { app } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(msg !== undefined ? { msg } : {}),
      ...(detail !== undefined ? { detail } : {}),
      raw: rawPayload,
      updatedAt: now,
    },
  };
}

/**
 * Backward-compatible helper that parses an OSC 7501 status report and returns
 * `OscProgramStatus` (or `null` for `state=clear`, probes, or invalid payloads).
 */
export function parseOsc7501Status(
  rawPayload: string,
  now = Date.now(),
): OscProgramStatus | null {
  const report = parseOsc7501Report(rawPayload, now);
  return report?.action === "status" ? report.status : null;
}

/** Re-encode an OSC 7501 status sequence for inclusion in initial paint metadata. */
export function encodeOsc7501Sequence(status: OscProgramStatus): string {
  const raw = status.raw.replace(CONTROL_CHAR_GLOBAL_RE, "").trim();
  if (!raw || raw === "?") return "";
  return `\x1b]7501;${raw}\x1b\\`;
}

const OSC7501_STATE_PRIORITY: Record<AgentOscState, number> = {
  blocked: 5,
  error: 4,
  working: 3,
  done: 2,
  idle: 1,
  unknown: 0,
};

export function sameOscProgramStatus(
  a: OscProgramStatus | undefined,
  b: OscProgramStatus | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.state === b.state &&
    a.kind === b.kind &&
    a.progress === b.progress &&
    a.id === b.id &&
    a.app === b.app &&
    a.title === b.title &&
    a.msg === b.msg &&
    a.detail === b.detail &&
    a.raw === b.raw &&
    a.updatedAt === b.updatedAt
  );
}

/**
 * Tracks root (`""`) + hierarchical child (`id`) OSC 7501 records for a single PTY,
 * applying rev 0.4 rollup precedence (`blocked` > `error` > `working` > `done` > `idle`),
 * subtree clearing (`state=clear`), and PTY-exit transient state pruning.
 */
export class Osc7501StateTracker {
  private readonly store = new Map<string, OscProgramStatus>();

  get records(): ReadonlyMap<string, OscProgramStatus> {
    return this.store;
  }

  get size(): number {
    return this.store.size;
  }

  apply(report: Osc7501Report): OscProgramStatus | undefined {
    if (report.action === "clear") {
      if (!report.id) {
        this.store.clear();
      } else {
        const prefix = `${report.id}/`;
        for (const key of this.store.keys()) {
          if (key === report.id || key.startsWith(prefix)) {
            this.store.delete(key);
          }
        }
      }
      return this.resolveActive();
    }

    const key = report.status.id ?? "";
    if (!this.store.has(key) && this.store.size >= OSC7501_MAX_RECORDS) {
      // Evict the oldest non-root record to keep memory strictly bounded.
      let oldestKey: string | undefined;
      let oldestAt = Infinity;
      for (const [k, rec] of this.store.entries()) {
        if (k === "") continue;
        if (rec.updatedAt < oldestAt) {
          oldestAt = rec.updatedAt;
          oldestKey = k;
        }
      }
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }

    this.store.set(key, report.status);
    return this.resolveActive();
  }

  clearAll(): boolean {
    if (this.store.size === 0) return false;
    this.store.clear();
    return true;
  }

  /**
   * Per OSC 7501 rev 0.4: on PTY exit, drop active in-flight records (`working`,
   * `blocked`) while preserving terminal completion records (`done`, `error`).
   */
  pruneTransientOnExit(): {
    changed: boolean;
    active: OscProgramStatus | undefined;
    cleared: boolean;
  } {
    const prevActive = this.resolveActive();
    let removedAny = false;
    for (const [key, rec] of this.store.entries()) {
      if (rec.state === "working" || rec.state === "blocked") {
        this.store.delete(key);
        removedAny = true;
      }
    }
    const nextActive = this.resolveActive();
    const changed = removedAny && !sameOscProgramStatus(prevActive, nextActive);
    return {
      changed,
      active: nextActive,
      cleared: prevActive !== undefined && nextActive === undefined,
    };
  }

  resolveActive(): OscProgramStatus | undefined {
    if (this.store.size === 0) return undefined;

    let bestKey = "";
    let best: OscProgramStatus | undefined;
    let bestRank = -1;

    for (const [key, rec] of this.store.entries()) {
      const rank = OSC7501_STATE_PRIORITY[rec.state] ?? 0;
      if (best === undefined || rank > bestRank) {
        best = rec;
        bestKey = key;
        bestRank = rank;
        continue;
      }
      if (rank === bestRank) {
        // Tie-breaker: prefer root record over child at equal urgency; among children, prefer newest.
        if (key === "" && bestKey !== "") {
          best = rec;
          bestKey = key;
        } else if (key !== "" && bestKey !== "" && rec.updatedAt >= best.updatedAt) {
          best = rec;
          bestKey = key;
        }
      }
    }

    if (!best) return undefined;
    if (best.app || !best.id) {
      return best;
    }

    // Inherit `app` from nearest ancestor record when child omits `app`.
    const inheritedApp = this.findAncestorApp(best.id);
    return inheritedApp ? { ...best, app: inheritedApp } : best;
  }

  private findAncestorApp(id: string): string | undefined {
    let cursor = id;
    while (cursor.includes("/")) {
      cursor = cursor.slice(0, cursor.lastIndexOf("/"));
      const ancestor = this.store.get(cursor);
      if (ancestor?.app) return ancestor.app;
    }
    return this.store.get("")?.app;
  }
}

// ── OSC 7577 (Program Resume Protocol) ──────────────────────────────────────

export const OSC7577_MAX_BODY_BYTES = 16384;
export const OSC7577_REPLAY_WINDOW_SEC = 60;

export const OSC7577_SUPPORTED_KEYS: ReadonlySet<string> = new Set([
  "pid",
  "time",
  "mac",
  "argv",
  "cwd",
  "clear",
  "need",
]);

const OSC7577_MAC_SUFFIX_RE = /:mac=([0-9a-f]{64})$/;
const OSC7577_KEY_RE = /^[a-z]+$/;
const OSC7577_VALUE_RE = /^[A-Za-z0-9_.,+/=-]*$/;
const OSC7577_POS_INT_RE = /^[1-9][0-9]*$/;
const SLASH_WIN_DRIVE_RE = /^\/[A-Za-z]:(?:[\\/]|$)/;
const WIN_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const WIN_UNC_ABS_RE = /^\\\\[^\\/]+[\\/][^\\/]+(?:[\\/].*)?$/;

export interface ParseOsc7577Options {
  token: string;
  nowSec?: number;
  lastTimeByPid?: ReadonlyMap<number, number> | Record<number, number>;
}

export type Osc7577ParseResult =
  | {
      verdict: "accept";
      pid: number;
      time: number;
      argv: string[];
      cwd?: string;
    }
  | {
      verdict: "clear";
      pid: number;
      time: number;
    }
  | {
      verdict: "reject";
      pid: number;
    }
  | {
      verdict: "ignore";
    };

/**
 * Generate a fresh per-PTY 32-byte random base64url token (43 chars of `[A-Za-z0-9_-]`,
 * within the OSC 7577 22..64 character requirement).
 */
export function generateOsc7577Token(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * Compute the OSC 7577 lowercase 64-hex SHA-256 MAC over `bodyBeforeMac + ":" + token`.
 */
export function computeOsc7577Mac(bodyBeforeMac: string, token: string): string {
  return createHash("sha256")
    .update(`${bodyBeforeMac}:${token}`, "utf8")
    .digest("hex");
}

function isAbsoluteResumePath(candidate: string): boolean {
  if (!candidate) return false;
  // Reject MSYS / URL-style Windows drive paths like `/C:/...`.
  if (SLASH_WIN_DRIVE_RE.test(candidate)) return false;
  // POSIX absolute path
  if (candidate.startsWith("/")) return true;
  // Windows drive-letter absolute path (`C:\...` or `C:/...`)
  if (WIN_DRIVE_ABS_RE.test(candidate)) return true;
  // Windows UNC path (`\\server\share` or `\\server\share\...`)
  if (WIN_UNC_ABS_RE.test(candidate)) return true;
  return false;
}

function isBareCommandName(candidate: string): boolean {
  if (!candidate || candidate === "." || candidate === "..") return false;
  if (candidate.startsWith("-")) return false;
  if (
    candidate.includes("/") ||
    candidate.includes("\\") ||
    candidate.includes(":")
  ) {
    return false;
  }
  return true;
}

function lookupPriorTime(
  lastTimeByPid: ParseOsc7577Options["lastTimeByPid"],
  pid: number,
): number | undefined {
  if (!lastTimeByPid) return undefined;
  if (lastTimeByPid instanceof Map) {
    return lastTimeByPid.get(pid);
  }
  return (lastTimeByPid as Record<number, number>)[pid];
}

/**
 * Strictly verify and parse an OSC 7577 Program Resume Protocol body.
 *
 * Verdicts:
 * - `"ignore"`: probe (`?`), oversized body, missing/invalid MAC, missing/invalid
 *   `pid`/`time`, outside the 60s replay window, or non-monotonic `time`.
 * - `"reject"`: MAC and freshness verified, but body failed strict syntax/semantic
 *   checks (`pid` returned so the terminal removes existing records for that owner).
 * - `"clear"`: authenticated `clear=1` request for `pid`.
 * - `"accept"`: authenticated valid resume specification (`argv` + optional `cwd`).
 */
export function parseOsc7577Report(
  rawBody: string,
  options: ParseOsc7577Options,
): Osc7577ParseResult {
  if (!rawBody || rawBody === "?") {
    return { verdict: "ignore" };
  }
  if (!options.token) {
    return { verdict: "ignore" };
  }
  if (Buffer.byteLength(rawBody, "utf8") > OSC7577_MAX_BODY_BYTES) {
    return { verdict: "ignore" };
  }

  // `mac` MUST be the last key in `body := pair (":" pair)* ":mac=" hex`.
  const macMatch = OSC7577_MAC_SUFFIX_RE.exec(rawBody);
  if (!macMatch) {
    return { verdict: "ignore" };
  }
  const macHex = macMatch[1]!;
  const bodyBeforeMac = rawBody.slice(0, macMatch.index);
  if (!bodyBeforeMac) {
    return { verdict: "ignore" };
  }

  // Constant-time MAC verification BEFORE decoding any other keys.
  const expectedHex = computeOsc7577Mac(bodyBeforeMac, options.token);
  const expectedBuf = Buffer.from(expectedHex, "ascii");
  const providedBuf = Buffer.from(macHex, "ascii");
  if (
    expectedBuf.length !== providedBuf.length ||
    !timingSafeEqual(expectedBuf, providedBuf)
  ) {
    return { verdict: "ignore" };
  }

  // Parse `pair (":" pair)*` strictly.
  const rawPairs = bodyBeforeMac.split(":");
  const fields = new Map<string, string>();
  let malformedOrDuplicate = false;
  let pidCount = 0;
  let timeCount = 0;

  for (const pair of rawPairs) {
    const eq = pair.indexOf("=");
    if (eq <= 0) {
      malformedOrDuplicate = true;
      continue;
    }
    const key = pair.slice(0, eq);
    const val = pair.slice(eq + 1);
    if (!OSC7577_KEY_RE.test(key) || !OSC7577_VALUE_RE.test(val)) {
      malformedOrDuplicate = true;
      continue;
    }
    if (key === "pid") pidCount += 1;
    if (key === "time") timeCount += 1;
    if (key === "mac" || fields.has(key)) {
      malformedOrDuplicate = true;
      continue;
    }
    fields.set(key, val);
  }

  // Required `pid` and `time` + 60s replay window + per-PID monotonicity.
  const rawPid = fields.get("pid");
  if (pidCount !== 1 || !rawPid || !OSC7577_POS_INT_RE.test(rawPid)) {
    return { verdict: "ignore" };
  }
  const pid = Number(rawPid);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return { verdict: "ignore" };
  }

  const rawTime = fields.get("time");
  if (timeCount !== 1 || !rawTime || !OSC7577_POS_INT_RE.test(rawTime)) {
    return { verdict: "ignore" };
  }
  const time = Number(rawTime);
  if (!Number.isSafeInteger(time) || time <= 0) {
    return { verdict: "ignore" };
  }

  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - time) > OSC7577_REPLAY_WINDOW_SEC) {
    return { verdict: "ignore" };
  }
  const priorTime = lookupPriorTime(options.lastTimeByPid, pid);
  if (priorTime !== undefined && time < priorTime) {
    return { verdict: "ignore" };
  }

  // Authenticated & fresh: any strict validation failure returns `{ verdict: "reject", pid }`.
  if (malformedOrDuplicate) {
    return { verdict: "reject", pid };
  }

  // Critical extension check (`need`).
  if (fields.has("need")) {
    const rawNeed = fields.get("need")!;
    if (!rawNeed) {
      return { verdict: "reject", pid };
    }
    for (const neededKey of rawNeed.split(",")) {
      if (
        !neededKey ||
        !OSC7577_KEY_RE.test(neededKey) ||
        !OSC7577_SUPPORTED_KEYS.has(neededKey)
      ) {
        return { verdict: "reject", pid };
      }
    }
  }

  const hasArgv = fields.has("argv");
  const hasClear = fields.has("clear");
  if (hasArgv === hasClear) {
    return { verdict: "reject", pid };
  }

  if (hasClear) {
    if (fields.get("clear") !== "1") {
      return { verdict: "reject", pid };
    }
    return { verdict: "clear", pid, time };
  }

  // Parse `argv`: comma-separated strictly padded base64 UTF-8 elements, at least 1.
  const rawArgv = fields.get("argv")!;
  if (!rawArgv) {
    return { verdict: "reject", pid };
  }
  const encodedArgs = rawArgv.split(",");
  if (encodedArgs.length === 0) {
    return { verdict: "reject", pid };
  }

  const argv: string[] = [];
  for (const elem of encodedArgs) {
    const decoded = decodeStrictBase64Utf8(elem, { allowUnpadded: false });
    if (decoded === null || CONTROL_CHAR_RE.test(decoded)) {
      return { verdict: "reject", pid };
    }
    argv.push(decoded);
  }

  const cmd = argv[0];
  if (!cmd || (!isAbsoluteResumePath(cmd) && !isBareCommandName(cmd))) {
    return { verdict: "reject", pid };
  }

  // Optional `cwd`: strictly padded base64 UTF-8, no control chars, MUST be absolute path.
  let cwd: string | undefined;
  if (fields.has("cwd")) {
    const decodedCwd = decodeStrictBase64Utf8(fields.get("cwd")!, {
      allowUnpadded: false,
    });
    if (
      decodedCwd === null ||
      CONTROL_CHAR_RE.test(decodedCwd) ||
      !isAbsoluteResumePath(decodedCwd)
    ) {
      return { verdict: "reject", pid };
    }
    cwd = decodedCwd;
  }

  return {
    verdict: "accept",
    pid,
    time,
    argv,
    ...(cwd !== undefined ? { cwd } : {}),
  };
}
