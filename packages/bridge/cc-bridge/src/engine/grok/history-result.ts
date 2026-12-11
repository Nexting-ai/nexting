import { isEnvelope } from "../../e2e/crypto.js";
import { grokTextAad, openGrokField, sealGrokField } from "./e2e.js";
import type {
  GrokHistoryMedia,
  GrokHistorySlice,
  GrokHistoryTurn,
  GrokSourceDescriptor,
} from "./history.js";

export const GROK_HISTORY_FORMAT = 2 as const;
export const GROK_LEGACY_UNAVAILABLE_TEXT = "这条内容暂时无法显示";

export const GROK_LEGACY_TURN_KINDS = [
  "user",
  "thought",
  "text",
  "tool_call",
  "plan",
  "error",
] as const;

export type GrokHistoryOutcome = "ready" | "partial" | "empty" | "unavailable";

export type GrokSource = {
  kind: "updates" | "chat_history";
  epoch: string;
  revision: number;
};

export type GrokHistoryFailureCode =
  | "source_missing"
  | "source_unreadable"
  | "source_changed"
  | "unsupported_history"
  | "invalid_response"
  | "read_timeout"
  | "protected_content_unavailable";

export type GrokHistoryFailure = {
  code: GrokHistoryFailureCode;
  retryable: boolean;
};

export type GrokHistoryMediaV2 = {
  ref: string;
  state: "pending" | "ready" | "unavailable";
  filename?: string;
  mimeType?: string;
  retryable?: boolean;
  reason?: "source_missing" | "unsupported" | "transfer_failed" | "decode_failed";
  url?: string;
  thumbUrl?: string;
  mediaId?: string;
  thumbMediaId?: string;
  encrypted?: boolean;
  e2eSessionId?: string;
  sizeBytes?: number;
  width?: number;
  height?: number;
  expiresAt?: string;
};

export type GrokHistoryTurnV2 = {
  id: string;
  kind: "user" | "thought" | "text" | "tool_call" | "plan" | "error" | "unavailable";
  text: string;
  media?: GrokHistoryMediaV2[];
  issue?: { code: "record_unreadable" | "unsupported_record"; retryable: boolean };
  incomplete?: boolean;
};

export type GrokHistoryResult = {
  historyFormat: 2;
  /** Only a successful opt-in self-hosted exact-prefix read sets this proof. */
  sourceValidation?: "exact-prefix-v1";
  capabilities: { historyMedia: boolean; sourceCursor: boolean };
  requestId: string;
  sessionId: string;
  outcome: GrokHistoryOutcome;
  source?: GrokSource;
  turns: GrokHistoryTurnV2[];
  startIndex: number;
  endIndex: number;
  atTail: boolean;
  total: number | null;
  hasOlder: boolean | null;
  bodyComplete: boolean;
  failure?: GrokHistoryFailure;
};

export type GrokHistoryDecodeFailure = {
  ok: false;
  failure: GrokHistoryFailure;
  requestId?: string;
  sessionId?: string;
};

export type GrokHistoryDecodeSuccess = {
  ok: true;
  result: GrokHistoryResult;
};

export type GrokLegacyHistoryTurn = {
  kind: string;
  text: string;
  media?: unknown[];
};

export type GrokLegacyHistoryPage = {
  turns: GrokLegacyHistoryTurn[];
  startIndex: number;
  total: number;
  requestId?: string;
};

const OUTCOMES = new Set<GrokHistoryOutcome>([
  "ready",
  "partial",
  "empty",
  "unavailable",
]);
const TURN_KINDS = new Set<GrokHistoryTurnV2["kind"]>([
  "user",
  "thought",
  "text",
  "tool_call",
  "plan",
  "error",
  "unavailable",
]);
const LEGACY_KIND_SET = new Set<string>(GROK_LEGACY_TURN_KINDS);
const MEDIA_STATES = new Set<GrokHistoryMediaV2["state"]>([
  "pending",
  "ready",
  "unavailable",
]);
const MEDIA_REASONS = new Set<NonNullable<GrokHistoryMediaV2["reason"]>>([
  "source_missing",
  "unsupported",
  "transfer_failed",
  "decode_failed",
]);
const ISSUE_CODES = new Set<NonNullable<GrokHistoryTurnV2["issue"]>["code"]>([
  "record_unreadable",
  "unsupported_record",
]);
const FAILURE_CODES = new Set<GrokHistoryFailureCode>([
  "source_missing",
  "source_unreadable",
  "source_changed",
  "unsupported_history",
  "invalid_response",
  "read_timeout",
  "protected_content_unavailable",
]);
const LEAK_KEYS = new Set([
  "localPath",
  "dataBase64",
  "sourceUrl",
  "stack",
  "path",
  "resolvedPath",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isTurnKind(value: unknown): value is GrokHistoryTurnV2["kind"] {
  return typeof value === "string" && TURN_KINDS.has(value as GrokHistoryTurnV2["kind"]);
}

export function publicGrokSource(
  source: GrokSourceDescriptor | GrokSource | undefined,
): GrokSource | undefined {
  if (!source) return undefined;
  if (source.kind !== "updates" && source.kind !== "chat_history") return undefined;
  if (typeof source.epoch !== "string" || !source.epoch) return undefined;
  if (typeof source.revision !== "number" || !Number.isFinite(source.revision)) {
    return undefined;
  }
  return {
    kind: source.kind,
    epoch: source.epoch,
    revision: source.revision,
  };
}

function publicGrokMedia(
  media: GrokHistoryMedia,
  index: number,
  turnId: string,
): GrokHistoryMediaV2 {
  const ref =
    typeof media.ref === "string" && media.ref ? media.ref : `${turnId}:${index}`;
  const state: GrokHistoryMediaV2["state"] =
    media.state === "ready" ||
    media.state === "unavailable" ||
    media.state === "pending"
      ? media.state
      : media.url || media.thumbUrl
        ? "ready"
        : "pending";
  const out: GrokHistoryMediaV2 = { ref, state };
  if (typeof media.filename === "string") out.filename = media.filename;
  if (typeof media.mimeType === "string") out.mimeType = media.mimeType;
  if (media.reason && MEDIA_REASONS.has(media.reason)) out.reason = media.reason;
  if (typeof media.url === "string") out.url = media.url;
  if (typeof media.thumbUrl === "string") out.thumbUrl = media.thumbUrl;
  if (typeof media.mediaId === "string") out.mediaId = media.mediaId;
  if (typeof media.thumbMediaId === "string") out.thumbMediaId = media.thumbMediaId;
  if (typeof media.encrypted === "boolean") out.encrypted = media.encrypted;
  if (typeof media.e2eSessionId === "string") out.e2eSessionId = media.e2eSessionId;
  if (typeof media.sizeBytes === "number") out.sizeBytes = media.sizeBytes;
  if (typeof media.width === "number") out.width = media.width;
  if (typeof media.height === "number") out.height = media.height;
  if (typeof media.expiresAt === "string") out.expiresAt = media.expiresAt;
  if (state === "unavailable" && out.retryable === undefined) {
    out.retryable = media.reason === "transfer_failed" || media.reason === "decode_failed";
  }
  return out;
}

function turnHasBodyGap(turn: GrokHistoryTurnV2): boolean {
  return (
    turn.kind === "unavailable" ||
    Boolean(turn.issue) ||
    turn.incomplete === true
  );
}

export function toGrokHistoryTurnV2(
  turn: GrokHistoryTurn,
  slot: number,
  epoch?: string,
): GrokHistoryTurnV2 {
  const id =
    typeof turn.id === "string" && turn.id
      ? turn.id
      : epoch
        ? `${epoch}:slot:${slot}`
        : `slot:${slot}`;
  const kind = isTurnKind(turn.kind) ? turn.kind : "unavailable";
  const media = turn.media?.map((item, index) => publicGrokMedia(item, index, id));
  const issue =
    turn.issue && ISSUE_CODES.has(turn.issue.code)
      ? {
          code: turn.issue.code,
          retryable: turn.issue.retryable === true,
        }
      : kind === "unavailable" && !isTurnKind(turn.kind)
        ? { code: "unsupported_record" as const, retryable: false }
        : undefined;
  return {
    id,
    kind,
    text: typeof turn.text === "string" ? turn.text : "",
    ...(media?.length ? { media } : {}),
    ...(issue ? { issue } : {}),
    ...(turn.incomplete ? { incomplete: true } : {}),
  };
}

export function classifyGrokHistoryOutcome(input: {
  failure?: GrokHistoryFailure;
  turns: GrokHistoryTurnV2[];
  startIndex: number;
  total: number | null;
  fromIndex?: number;
}): { outcome: GrokHistoryOutcome; bodyComplete: boolean } {
  if (input.failure) {
    return { outcome: "unavailable", bodyComplete: false };
  }
  const gaps = input.turns.some(turnHasBodyGap);
  const pastEnd =
    typeof input.total === "number" &&
    (typeof input.fromIndex === "number" ? input.fromIndex : input.startIndex) >
      input.total;
  if (pastEnd) return { outcome: "unavailable", bodyComplete: false };
  const bodyComplete = !gaps;
  const ranged =
    typeof input.fromIndex === "number" &&
    input.fromIndex > 0 &&
    input.turns.length === 0;
  const wholeSourceEmpty =
    input.total === 0 &&
    input.startIndex === 0 &&
    input.turns.length === 0 &&
    !gaps &&
    !ranged;
  if (wholeSourceEmpty) return { outcome: "empty", bodyComplete: true };
  if (gaps) return { outcome: "partial", bodyComplete: false };
  return { outcome: "ready", bodyComplete: true };
}

function windowForFailure(failure?: GrokHistoryFailure): boolean {
  if (!failure) return false;
  return (
    failure.code === "source_missing" ||
    failure.code === "source_unreadable" ||
    failure.code === "read_timeout" ||
    failure.code === "unsupported_history" ||
    failure.code === "protected_content_unavailable"
  );
}

export function buildGrokHistoryResult(input: {
  requestId: string;
  sessionId: string;
  slice?: GrokHistorySlice;
  failure?: GrokHistoryFailure;
  historyMedia?: boolean;
  fromIndex?: number;
}): GrokHistoryResult {
  const failure: GrokHistoryFailure | undefined =
    input.failure ??
    (input.slice?.failure
      ? {
          code: input.slice.failure.code,
          retryable: input.slice.failure.retryable,
        }
      : undefined);
  const source = publicGrokSource(input.slice?.source);
  const droppedCursor = failure?.code === "source_changed";
  const startIndex = droppedCursor ? 0 : (input.slice?.startIndex ?? 0);
  const rawTurns = droppedCursor ? [] : (input.slice?.turns ?? []);
  const turns = rawTurns.map((turn, offset) =>
    toGrokHistoryTurnV2(turn, startIndex + offset, source?.epoch),
  );
  const total = windowForFailure(failure)
    ? null
    : typeof input.slice?.total === "number"
      ? input.slice.total
      : null;
  const fromIndex =
    input.fromIndex ?? (droppedCursor ? undefined : input.slice?.startIndex);
  const pastEnd =
    !droppedCursor && typeof total === "number" && startIndex > total;
  const rangeFailure: GrokHistoryFailure | undefined = pastEnd
    ? { code: "invalid_response", retryable: false }
    : undefined;
  const effectiveFailure = failure ?? rangeFailure;
  const { outcome, bodyComplete } = classifyGrokHistoryOutcome({
    failure: effectiveFailure,
    turns,
    startIndex,
    total,
    fromIndex,
  });
  const endIndex = startIndex + turns.length;
  const knownTotal = typeof total === "number";
  const atTail =
    !effectiveFailure &&
    knownTotal &&
    endIndex >= total &&
    startIndex <= total;
  return {
    historyFormat: GROK_HISTORY_FORMAT,
    capabilities: {
      historyMedia: input.historyMedia === true,
      sourceCursor: true,
    },
    requestId: input.requestId,
    sessionId: input.sessionId,
    outcome,
    ...(source ? { source } : {}),
    turns,
    startIndex,
    endIndex,
    atTail,
    total,
    hasOlder: windowForFailure(effectiveFailure)
      ? null
      : knownTotal
        ? startIndex > 0
        : null,
    bodyComplete: effectiveFailure ? false : bodyComplete,
    ...(effectiveFailure
      ? {
          failure: {
            code: effectiveFailure.code,
            retryable: effectiveFailure.retryable,
          },
        }
      : {}),
  };
}

function placeholderTurn(
  index: number,
  code: "record_unreadable" | "unsupported_record",
): GrokHistoryTurnV2 {
  return {
    id: `slot:${index}`,
    kind: "unavailable",
    text: "",
    issue: { code, retryable: code === "record_unreadable" },
  };
}

function decodeMediaItem(
  item: unknown,
  turnId: string,
  index: number,
): GrokHistoryMediaV2 {
  if (!isRecord(item)) {
    return {
      ref: `${turnId}:${index}`,
      state: "unavailable",
      retryable: false,
      reason: "decode_failed",
    };
  }
  const ref =
    typeof item.ref === "string" && item.ref ? item.ref : `${turnId}:${index}`;
  const state: GrokHistoryMediaV2["state"] = MEDIA_STATES.has(
    item.state as GrokHistoryMediaV2["state"],
  )
    ? (item.state as GrokHistoryMediaV2["state"])
    : "unavailable";
  const media: GrokHistoryMediaV2 = { ref, state };
  if (typeof item.filename === "string") media.filename = item.filename;
  if (typeof item.mimeType === "string") media.mimeType = item.mimeType;
  if (typeof item.retryable === "boolean") media.retryable = item.retryable;
  if (
    typeof item.reason === "string" &&
    MEDIA_REASONS.has(item.reason as NonNullable<GrokHistoryMediaV2["reason"]>)
  ) {
    media.reason = item.reason as NonNullable<GrokHistoryMediaV2["reason"]>;
  }
  if (typeof item.url === "string") media.url = item.url;
  if (typeof item.thumbUrl === "string") media.thumbUrl = item.thumbUrl;
  if (typeof item.mediaId === "string") media.mediaId = item.mediaId;
  if (typeof item.thumbMediaId === "string") media.thumbMediaId = item.thumbMediaId;
  if (typeof item.encrypted === "boolean") media.encrypted = item.encrypted;
  if (typeof item.e2eSessionId === "string") media.e2eSessionId = item.e2eSessionId;
  if (typeof item.sizeBytes === "number" && Number.isFinite(item.sizeBytes)) {
    media.sizeBytes = item.sizeBytes;
  }
  if (!MEDIA_STATES.has(item.state as GrokHistoryMediaV2["state"])) {
    media.reason = media.reason ?? "decode_failed";
    media.retryable = false;
  }
  return media;
}

function decodeTurn(item: unknown, index: number): GrokHistoryTurnV2 {
  if (!isRecord(item)) return placeholderTurn(index, "record_unreadable");
  const id = typeof item.id === "string" && item.id ? item.id : `slot:${index}`;
  const kind: GrokHistoryTurnV2["kind"] = isTurnKind(item.kind)
    ? item.kind
    : "unavailable";
  const text = typeof item.text === "string" ? item.text : "";
  let issue: GrokHistoryTurnV2["issue"];
  if (isRecord(item.issue) && ISSUE_CODES.has(item.issue.code as never)) {
    issue = {
      code: item.issue.code as NonNullable<GrokHistoryTurnV2["issue"]>["code"],
      retryable: item.issue.retryable === true,
    };
  } else if (kind === "unavailable" || typeof item.text !== "string") {
    issue = {
      code: isTurnKind(item.kind) ? "record_unreadable" : "unsupported_record",
      retryable: isTurnKind(item.kind),
    };
  }
  const media = Array.isArray(item.media)
    ? item.media.map((entry, mediaIndex) => decodeMediaItem(entry, id, mediaIndex))
    : undefined;
  return {
    id,
    kind,
    text,
    ...(media?.length ? { media } : {}),
    ...(issue ? { issue } : {}),
    ...(item.incomplete === true ? { incomplete: true } : {}),
  };
}

function decodeFailure(value: unknown): GrokHistoryFailure | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.code !== "string" || !FAILURE_CODES.has(value.code as GrokHistoryFailureCode)) {
    return undefined;
  }
  return {
    code: value.code as GrokHistoryFailureCode,
    retryable: value.retryable === true,
  };
}

function decodeV2(
  payload: Record<string, unknown>,
  meta: { requestId: string; sessionId: string },
): GrokHistoryDecodeSuccess | GrokHistoryDecodeFailure {
  const requestId =
    typeof payload.requestId === "string" && payload.requestId
      ? payload.requestId
      : meta.requestId;
  const sessionId =
    typeof payload.sessionId === "string" && payload.sessionId
      ? payload.sessionId
      : meta.sessionId;
  if (payload.historyFormat !== GROK_HISTORY_FORMAT) {
    return {
      ok: false,
      failure: { code: "invalid_response", retryable: true },
      requestId,
      sessionId,
    };
  }
  if (!Array.isArray(payload.turns)) {
    return {
      ok: false,
      failure: { code: "invalid_response", retryable: true },
      requestId,
      sessionId,
    };
  }
  if (
    typeof payload.outcome !== "string" ||
    !OUTCOMES.has(payload.outcome as GrokHistoryOutcome)
  ) {
    return {
      ok: false,
      failure: { code: "invalid_response", retryable: true },
      requestId,
      sessionId,
    };
  }
  if (
    typeof payload.startIndex !== "number" ||
    !Number.isFinite(payload.startIndex) ||
    typeof payload.endIndex !== "number" ||
    !Number.isFinite(payload.endIndex) ||
    typeof payload.atTail !== "boolean" ||
    typeof payload.bodyComplete !== "boolean"
  ) {
    return {
      ok: false,
      failure: { code: "invalid_response", retryable: true },
      requestId,
      sessionId,
    };
  }
  if (
    payload.total !== null &&
    (typeof payload.total !== "number" || !Number.isFinite(payload.total))
  ) {
    return {
      ok: false,
      failure: { code: "invalid_response", retryable: true },
      requestId,
      sessionId,
    };
  }
  if (
    payload.hasOlder !== null &&
    typeof payload.hasOlder !== "boolean"
  ) {
    return {
      ok: false,
      failure: { code: "invalid_response", retryable: true },
      requestId,
      sessionId,
    };
  }
  const capabilities = isRecord(payload.capabilities)
    ? {
        historyMedia: payload.capabilities.historyMedia === true,
        sourceCursor: payload.capabilities.sourceCursor === true,
      }
    : undefined;
  if (!capabilities) {
    return {
      ok: false,
      failure: { code: "invalid_response", retryable: true },
      requestId,
      sessionId,
    };
  }
  const turns = payload.turns.map((item, index) => decodeTurn(item, index));
  const failure = decodeFailure(payload.failure);
  const source = publicGrokSource(payload.source as GrokSource | undefined);
  const gaps = turns.some(turnHasBodyGap);
  let outcome = payload.outcome as GrokHistoryOutcome;
  if (gaps && outcome === "ready") outcome = "partial";
  if (gaps && outcome === "empty") outcome = "partial";
  const result: GrokHistoryResult = {
    historyFormat: GROK_HISTORY_FORMAT,
    capabilities,
    requestId,
    sessionId,
    outcome,
    ...(source ? { source } : {}),
    turns,
    startIndex: payload.startIndex,
    endIndex: payload.endIndex,
    atTail: payload.atTail,
    total: payload.total as number | null,
    hasOlder: payload.hasOlder as boolean | null,
    bodyComplete: gaps ? false : payload.bodyComplete,
    ...(failure ? { failure } : {}),
  };
  return { ok: true, result };
}

export function interpretLegacyHistoryPage(
  payload: unknown,
  meta: { requestId: string; sessionId: string },
): GrokHistoryDecodeSuccess | GrokHistoryDecodeFailure {
  if (!isRecord(payload) || !Array.isArray(payload.turns)) {
    return {
      ok: false,
      failure: { code: "invalid_response", retryable: true },
      requestId:
        isRecord(payload) && typeof payload.requestId === "string"
          ? payload.requestId
          : meta.requestId,
      sessionId: meta.sessionId,
    };
  }
  const requestId =
    typeof payload.requestId === "string" && payload.requestId
      ? payload.requestId
      : meta.requestId;
  const startIndex =
    typeof payload.startIndex === "number" && Number.isFinite(payload.startIndex)
      ? payload.startIndex
      : 0;
  const turns: GrokHistoryTurnV2[] = payload.turns.map((item, index) => {
    if (!isRecord(item)) return placeholderTurn(index, "record_unreadable");
    const kind = isTurnKind(item.kind) ? item.kind : "unavailable";
    const text = typeof item.text === "string" ? item.text : "";
    return {
      id: typeof item.id === "string" && item.id ? item.id : `slot:${startIndex + index}`,
      kind,
      text,
      ...(kind === "unavailable"
        ? { issue: { code: "unsupported_record" as const, retryable: false } }
        : {}),
    };
  });
  if (turns.length === 0) {
    return {
      ok: true,
      result: {
        historyFormat: GROK_HISTORY_FORMAT,
        capabilities: { historyMedia: false, sourceCursor: false },
        requestId,
        sessionId: meta.sessionId,
        outcome: "unavailable",
        turns: [],
        startIndex: 0,
        endIndex: 0,
        atTail: false,
        total: null,
        hasOlder: null,
        bodyComplete: false,
        failure: { code: "invalid_response", retryable: true },
      },
    };
  }
  return {
    ok: true,
    result: {
      historyFormat: GROK_HISTORY_FORMAT,
      capabilities: { historyMedia: false, sourceCursor: false },
      requestId,
      sessionId: meta.sessionId,
      outcome: "partial",
      turns,
      startIndex,
      endIndex: startIndex + turns.length,
      atTail: false,
      total:
        typeof payload.total === "number" && Number.isFinite(payload.total)
          ? payload.total
          : null,
      hasOlder: startIndex > 0 ? true : false,
      bodyComplete: false,
    },
  };
}

export function decodeGrokHistoryResponse(
  payload: unknown,
  meta: { requestId: string; sessionId: string },
): GrokHistoryDecodeSuccess | GrokHistoryDecodeFailure {
  if (!isRecord(payload)) {
    return {
      ok: false,
      failure: { code: "invalid_response", retryable: true },
      requestId: meta.requestId,
      sessionId: meta.sessionId,
    };
  }
  if (payload.historyFormat === GROK_HISTORY_FORMAT) {
    return decodeV2(payload, meta);
  }
  if (Array.isArray(payload.turns)) {
    return interpretLegacyHistoryPage(payload, meta);
  }
  return {
    ok: false,
    failure: { code: "invalid_response", retryable: true },
    requestId:
      typeof payload.requestId === "string" ? payload.requestId : meta.requestId,
    sessionId: meta.sessionId,
  };
}

export function projectGrokHistoryLegacy(
  result: GrokHistoryResult,
):
  | { ok: true; page: GrokLegacyHistoryPage }
  | { ok: false; failure: GrokHistoryFailure } {
  if (result.outcome === "unavailable" || result.failure) {
    return {
      ok: false,
      failure:
        result.failure ?? { code: "invalid_response", retryable: true },
    };
  }
  const turns: GrokLegacyHistoryTurn[] = [];
  for (const turn of result.turns) {
    const sourceText: string = turn.text;
    if (isEnvelope(turn.text)) {
      return {
        ok: false,
        failure: { code: "protected_content_unavailable", retryable: true },
      };
    }
    const known = LEGACY_KIND_SET.has(turn.kind);
    const kind = known ? turn.kind : "error";
    const projectedText =
      !known || turn.kind === "unavailable"
        ? sourceText || GROK_LEGACY_UNAVAILABLE_TEXT
        : sourceText;
    const media = turn.media
      ?.filter((item) => item.state === "ready" && (item.url || item.thumbUrl))
      .map((item) => ({
        url: item.url,
        thumbUrl: item.thumbUrl,
        mediaId: item.mediaId,
        thumbMediaId: item.thumbMediaId,
        filename: item.filename,
        mimeType: item.mimeType,
        encrypted: item.encrypted,
        e2eSessionId: item.e2eSessionId,
        sizeBytes: item.sizeBytes,
      }));
    const text =
      !media?.length && !(projectedText && projectedText.trim())
        ? GROK_LEGACY_UNAVAILABLE_TEXT
        : projectedText;
    turns.push({
      kind,
      text,
      ...(media?.length ? { media } : {}),
    });
  }
  if (result.turns.length > 0 && turns.length === 0) {
    return {
      ok: false,
      failure: { code: "invalid_response", retryable: false },
    };
  }
  return {
    ok: true,
    page: {
      turns,
      startIndex: result.startIndex,
      total: result.total ?? 0,
      requestId: result.requestId,
    },
  };
}

function redactTurnText(turn: GrokHistoryTurnV2): GrokHistoryTurnV2 {
  return {
    ...turn,
    kind: "unavailable",
    text: "",
    issue: { code: "record_unreadable", retryable: true },
  };
}

export function sealGrokHistoryResult(
  result: GrokHistoryResult,
  cek: Buffer | null,
  enabled: boolean,
): GrokHistoryResult {
  if (!enabled) return result;
  const turns = result.turns.map((turn) => {
    if (!turn.text) return turn;
    try {
      return {
        ...turn,
        text: sealGrokField(turn.text, cek, grokTextAad(result.sessionId), true),
      };
    } catch {
      return redactTurnText(turn);
    }
  });
  const gaps = turns.some(turnHasBodyGap);
  return {
    ...result,
    turns,
    bodyComplete: result.bodyComplete && !gaps,
    outcome:
      result.outcome === "unavailable"
        ? result.outcome
        : gaps
          ? "partial"
          : result.outcome,
  };
}

export function openGrokHistoryResult(
  result: GrokHistoryResult,
  cek: Buffer | null,
  required: boolean,
): GrokHistoryResult {
  const turns = result.turns.map((turn) => {
    if (!turn.text) return turn;
    const sealed = isEnvelope(turn.text);
    if (!sealed && !required) return turn;
    try {
      return {
        ...turn,
        text: openGrokField(
          turn.text,
          cek,
          grokTextAad(result.sessionId),
          required || sealed,
        ),
      };
    } catch {
      return redactTurnText(turn);
    }
  });
  const gaps = turns.some(turnHasBodyGap);
  return {
    ...result,
    turns,
    bodyComplete: result.bodyComplete && !gaps,
    outcome:
      result.outcome === "unavailable"
        ? result.outcome
        : gaps
          ? "partial"
          : result.outcome,
  };
}

export function applyGrokHistoryMediaInterfaceError(
  result: GrokHistoryResult,
  httpStatus: number,
): GrokHistoryResult {
  if (httpStatus !== 404 && httpStatus !== 405) return result;
  return {
    ...result,
    capabilities: { ...result.capabilities, historyMedia: false },
    turns: result.turns.map((turn) => ({
      ...turn,
      media: turn.media?.map((item) =>
        item.state === "pending"
          ? {
              ...item,
              state: "unavailable" as const,
              retryable: false,
              reason: item.reason ?? "unsupported",
            }
          : item,
      ),
    })),
  };
}

export function stripGrokHistoryLeaks<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripGrokHistoryLeaks(item)) as T;
  }
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (LEAK_KEYS.has(key)) continue;
    out[key] = stripGrokHistoryLeaks(entry);
  }
  return out as T;
}
