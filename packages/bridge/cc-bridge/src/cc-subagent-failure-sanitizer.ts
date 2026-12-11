import type {
  CCSubagentFailureCode,
  CCSubagentFailureEvidence,
  CCSubagentNextAction,
} from "./cc-subagent-types.js";

const MAX_FAILURE_INPUT_BYTES = 4 * 1024;
const MAX_FAILURE_INPUT_CODE_UNITS = 4 * 1024;
const MAX_FAILURE_GRAPHEMES = 160;
const JSON_REASON_KEYS = new Set(["error", "message", "reason", "detail"]);
const XML_REASON_TAGS = new Set(["error", "message", "reason", "detail"]);
const CREDENTIAL_LABEL_SUFFIXES = [
  "token",
  "secret",
  "key",
  "cookie",
  "password",
  "credential",
] as const;
const PATH_BOUNDARY_CHARACTERS = new Set([
  "(",
  ")",
  "[",
  "]",
  "{",
  "}",
  "|",
  ";",
  ":",
  "=",
  ",",
  "'",
  '"',
  "`",
]);
const MAX_JSON_DEPTH = 6;
const MAX_JSON_NODES = 128;

const GENERIC_FAILURE_SUMMARY: Record<CCSubagentFailureCode, string> = {
  agent_failed: "Subagent failed.",
  agent_killed: "Subagent was killed.",
  agent_cancelled: "Subagent was cancelled.",
  subagent_identity_conflict: "Subagent identity could not be verified.",
  subagent_clone_ambiguous: "Multiple subagent copies were found.",
  workspace_removed: "The subagent workspace was removed.",
  detail_unavailable: "Subagent details are unavailable.",
};

export type BoundedCCSubagentFailureInput = {
  text: string;
  wasTruncated: boolean;
};

export function boundCCSubagentFailureInput(
  input: string,
): BoundedCCSubagentFailureInput {
  const prefix = input.slice(0, MAX_FAILURE_INPUT_CODE_UNITS);
  const bytes = Buffer.from(prefix, "utf8");
  if (bytes.length <= MAX_FAILURE_INPUT_BYTES) {
    return {
      text: prefix,
      wasTruncated: prefix.length < input.length,
    };
  }

  let validEnd = MAX_FAILURE_INPUT_BYTES;
  while (validEnd > 0 && (bytes[validEnd] ?? 0) >> 6 === 0b10) {
    validEnd -= 1;
  }
  return {
    text: new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(0, validEnd),
    ),
    wasTruncated: true,
  };
}

function isCsiFinal(code: number): boolean {
  return code >= 0x40 && code <= 0x7e;
}

function skipCsi(input: string, start: number): number {
  for (let index = start; index < input.length; index += 1) {
    if (isCsiFinal(input.charCodeAt(index))) return index + 1;
  }
  return input.length;
}

function skipControlString(
  input: string,
  start: number,
  allowBellTerminator: boolean,
): number {
  for (let index = start; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    if ((allowBellTerminator && code === 0x07) || code === 0x9c) {
      return index + 1;
    }
    if (code === 0x1b && input[index + 1] === "\\") return index + 2;
  }
  return input.length;
}

function skipEscapeSequence(input: string, start: number): number {
  let index = start;
  while (index < input.length) {
    const code = input.charCodeAt(index);
    if (code >= 0x20 && code <= 0x2f) {
      index += 1;
      continue;
    }
    return code >= 0x30 && code <= 0x7e ? index + 1 : start;
  }
  return input.length;
}

function isBidiControl(codePoint: number): boolean {
  return (
    codePoint === 0x061c ||
    codePoint === 0x200e ||
    codePoint === 0x200f ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2066 && codePoint <= 0x2069)
  );
}

function stripTerminalControls(input: string): string {
  let result = "";
  for (let index = 0; index < input.length; ) {
    const code = input.charCodeAt(index);
    if (code === 0x1b && input[index + 1] === "]") {
      index = skipControlString(input, index + 2, true);
      continue;
    }
    if (code === 0x9d) {
      index = skipControlString(input, index + 1, true);
      continue;
    }
    if (
      code === 0x1b &&
      (input[index + 1] === "P" ||
        input[index + 1] === "X" ||
        input[index + 1] === "^" ||
        input[index + 1] === "_")
    ) {
      index = skipControlString(input, index + 2, false);
      continue;
    }
    if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
      index = skipControlString(input, index + 1, false);
      continue;
    }
    if (code === 0x1b && input[index + 1] === "[") {
      index = skipCsi(input, index + 2);
      continue;
    }
    if (code === 0x9b) {
      index = skipCsi(input, index + 1);
      continue;
    }
    if (code === 0x1b) {
      index = skipEscapeSequence(input, index + 1);
      continue;
    }

    const codePoint = input.codePointAt(index) ?? code;
    const width = codePoint > 0xffff ? 2 : 1;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      if (code === 0x09) result += " ";
      if (code === 0x0a || code === 0x0d) result += input[index];
      index += 1;
      continue;
    }
    if (!isBidiControl(codePoint)) result += input.slice(index, index + width);
    index += width;
  }
  return result;
}

function parseJson(input: string): unknown | undefined {
  try {
    return JSON.parse(input) as unknown;
  } catch {
    return undefined;
  }
}

type JsonReasonCollection = {
  reasons: string[];
  withinBudget: boolean;
};

function collectJsonReasons(value: unknown): JsonReasonCollection {
  const reasons: string[] = [];
  let nodes = 0;
  let withinBudget = true;

  function visit(candidate: unknown, depth: number): void {
    if (!withinBudget) return;
    if (depth > MAX_JSON_DEPTH || nodes >= MAX_JSON_NODES) {
      withinBudget = false;
      return;
    }
    nodes += 1;
    if (Array.isArray(candidate)) {
      for (const item of candidate) {
        visit(item, depth + 1);
        if (!withinBudget) break;
      }
      return;
    }
    if (typeof candidate !== "object" || candidate === null) return;
    for (const [key, item] of Object.entries(candidate)) {
      if (JSON_REASON_KEYS.has(key) && typeof item === "string") {
        reasons.push(item);
      }
      if (typeof item === "object" && item !== null) visit(item, depth + 1);
      if (!withinBudget) break;
    }
  }

  visit(value, 0);
  return { reasons, withinBudget };
}

function isXmlNameStart(character: string | undefined): boolean {
  return character !== undefined && /[\p{L}_:]/u.test(character);
}

function isXmlNameCharacter(character: string | undefined): boolean {
  return character !== undefined && /[\p{L}\p{N}\p{M}_.:-]/u.test(character);
}

function readXmlName(
  input: string,
  start: number,
): { name: string; end: number } | undefined {
  if (!isXmlNameStart(input[start])) return undefined;
  let end = start + 1;
  while (isXmlNameCharacter(input[end])) end += 1;
  return { name: input.slice(start, end), end };
}

function findQuotedMarkupEnd(input: string, start: number): number | undefined {
  let quote: '"' | "'" | undefined;
  for (let index = start; index < input.length; index += 1) {
    const character = input[index];
    if (quote) {
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
    } else if (character === ">") {
      return index;
    }
  }
  return undefined;
}

function findDoctypeEnd(input: string, start: number): number | undefined {
  let quote: '"' | "'" | undefined;
  let subsetDepth = 0;
  for (let index = start; index < input.length; index += 1) {
    const character = input[index];
    if (quote) {
      if (character === quote) quote = undefined;
      continue;
    }
    if (input.startsWith("<!--", index)) {
      const commentEnd = input.indexOf("-->", index + 4);
      if (commentEnd < 0) return undefined;
      index = commentEnd + 2;
      continue;
    }
    if (input.startsWith("<?", index)) {
      const instructionEnd = input.indexOf("?>", index + 2);
      if (instructionEnd < 0) return undefined;
      index = instructionEnd + 1;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
    } else if (character === "[") {
      subsetDepth += 1;
    } else if (character === "]" && subsetDepth > 0) {
      subsetDepth -= 1;
    } else if (character === ">" && subsetDepth === 0) {
      return index;
    }
  }
  return undefined;
}

type XmlScanResult = {
  structured: boolean;
  reasons: string[];
};

type XmlElement = {
  name: string;
  approved: boolean;
  approvedInChain: boolean;
  blockedByUnknownDescendant: boolean;
};

function scanStructuredXml(input: string): XmlScanResult {
  const reasons: string[] = [];
  const stack: XmlElement[] = [];
  let rootCount = 0;
  let rootClosed = false;
  let sawDoctype = false;
  let valid = true;
  let index = 0;

  function capturesText(): boolean {
    const current = stack.at(-1);
    return current?.approved === true && !current.blockedByUnknownDescendant;
  }

  while (index < input.length && valid) {
    if (input.startsWith("<!--", index)) {
      const end = input.indexOf("-->", index + 4);
      if (end < 0) return { structured: false, reasons: [] };
      index = end + 3;
      continue;
    }
    if (input.startsWith("<?", index)) {
      const end = input.indexOf("?>", index + 2);
      if (end < 0) return { structured: false, reasons: [] };
      index = end + 2;
      continue;
    }
    if (input.startsWith("<!DOCTYPE", index)) {
      if (rootCount > 0 || sawDoctype) return { structured: false, reasons: [] };
      const end = findDoctypeEnd(input, index + "<!DOCTYPE".length);
      if (end === undefined) return { structured: false, reasons: [] };
      sawDoctype = true;
      index = end + 1;
      continue;
    }
    if (input.startsWith("<![CDATA[", index)) {
      if (stack.length === 0) return { structured: false, reasons: [] };
      const end = input.indexOf("]]>", index + 9);
      if (end < 0) return { structured: false, reasons: [] };
      if (capturesText()) reasons.push(input.slice(index + 9, end));
      index = end + 3;
      continue;
    }
    if (input[index] !== "<") {
      const nextTag = input.indexOf("<", index);
      const end = nextTag < 0 ? input.length : nextTag;
      const text = input.slice(index, end);
      if (stack.length === 0 && text.trim()) valid = false;
      else if (capturesText() && text) reasons.push(text);
      index = end;
      continue;
    }
    if (input.startsWith("</", index)) {
      const parsedName = readXmlName(input, index + 2);
      if (!parsedName) return { structured: false, reasons: [] };
      let cursor = parsedName.end;
      while (/\s/u.test(input[cursor] ?? "")) cursor += 1;
      if (input[cursor] !== ">") return { structured: false, reasons: [] };
      const opened = stack.pop();
      if (!opened || opened.name !== parsedName.name) {
        return { structured: false, reasons: [] };
      }
      index = cursor + 1;
      if (stack.length === 0) rootClosed = true;
      continue;
    }

    const parsedName = readXmlName(input, index + 1);
    if (!parsedName || rootClosed) return { structured: false, reasons: [] };
    const end = findQuotedMarkupEnd(input, parsedName.end);
    if (end === undefined) return { structured: false, reasons: [] };
    const beforeEnd = input.slice(parsedName.end, end).trimEnd();
    const selfClosing = beforeEnd.endsWith("/");
    if (stack.length === 0) rootCount += 1;
    const localName = parsedName.name.slice(parsedName.name.lastIndexOf(":") + 1);
    if (!selfClosing) {
      const parent = stack.at(-1);
      const approved = XML_REASON_TAGS.has(localName);
      const parentApprovedInChain = parent?.approvedInChain === true;
      stack.push({
        name: parsedName.name,
        approved,
        approvedInChain: parentApprovedInChain || approved,
        blockedByUnknownDescendant:
          parent?.blockedByUnknownDescendant === true ||
          (parentApprovedInChain && !approved),
      });
    } else if (stack.length === 0) {
      rootClosed = true;
    }
    index = end + 1;
  }

  return {
    structured: valid && rootCount === 1 && rootClosed && stack.length === 0,
    reasons,
  };
}

function looksLikeStructuredXmlPrefix(input: string): boolean {
  const trimmed = input.trimStart();
  if (!trimmed.startsWith("<")) return false;
  const next = trimmed[1];
  return next === "?" || next === "!" || next === "/" || isXmlNameStart(next);
}

function extractReasonText(input: string, wasTruncated: boolean): string {
  const trimmed = input.trim();
  if (
    wasTruncated &&
    (trimmed.startsWith("{") ||
      trimmed.startsWith("[") ||
      looksLikeStructuredXmlPrefix(trimmed))
  ) {
    return "";
  }

  const xml = scanStructuredXml(trimmed);
  if (xml.structured) return xml.reasons.join(" ");

  const parsed = parseJson(trimmed);
  if (parsed !== undefined) {
    const collected = collectJsonReasons(parsed);
    return collected.withinBudget ? collected.reasons.join(" ") : "";
  }
  return input;
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | undefined {
  if (!/^[A-Za-z0-9_-]{2,2048}$/u.test(segment)) return undefined;
  try {
    const decoded: unknown = JSON.parse(
      Buffer.from(segment.replaceAll("-", "+").replaceAll("_", "/"), "base64").toString(
        "utf8",
      ),
    );
    return typeof decoded === "object" && decoded !== null && !Array.isArray(decoded)
      ? (decoded as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function isCompactJwt(candidate: string): boolean {
  const parts = candidate.split(".");
  if (parts.length !== 3) return false;
  const [encodedHeader, encodedPayload, signature] = parts;
  if (!encodedHeader || !encodedPayload || signature === undefined) return false;
  const header = decodeBase64UrlJson(encodedHeader);
  if (!header || !decodeBase64UrlJson(encodedPayload)) return false;
  if (signature.length === 0) return header.alg === "none";
  return /^[A-Za-z0-9_-]{8,2048}$/u.test(signature);
}

function redactCompactJwts(input: string): string {
  return input.replace(
    /(^|[^\p{L}\p{N}_-])([A-Za-z0-9_-]{2,2048}\.[A-Za-z0-9_-]{2,2048}\.[A-Za-z0-9_-]{0,2048})(?=$|[^\p{L}\p{N}_-])/gu,
    (match, prefix: string, candidate: string) =>
      isCompactJwt(candidate) ? `${prefix}[secret]` : match,
  );
}

function isCredentialLabel(label: string): boolean {
  const lower = label.toLowerCase();
  return CREDENTIAL_LABEL_SUFFIXES.some((suffix) => {
    if (lower === suffix) return true;
    if (lower.endsWith(`_${suffix}`) || lower.endsWith(`-${suffix}`)) return true;
    const camelSuffix = `${suffix[0]?.toUpperCase()}${suffix.slice(1)}`;
    return label.length > camelSuffix.length && label.endsWith(camelSuffix);
  });
}

function redactCredentialAssignments(input: string): string {
  return input.replace(
    /\b([A-Za-z][A-Za-z0-9_-]{0,127})\s*[:=]\s*(?:"[^"\n\r]*"|'[^'\n\r]*'|[^\n\r,;|}\])<>]+)/gu,
    (match, label: string) => (isCredentialLabel(label) ? "[secret]" : match),
  );
}

function redactSecrets(input: string): string {
  const headersRedacted = input
    .replace(/\b(?:Set-Cookie|Cookie)\s*[:=]\s*[^\n\r|]*/giu, "[secret]")
    .replace(/\bAuthorization\s*[:=]\s*[^\n\r|]*/giu, "[secret]")
    .replace(/\bBearer\s+[^\s|,;]+/giu, "[secret]")
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9]{12,96}|AKIA[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{10,96}|sk-[A-Za-z0-9_-]{12,96})\b/gu,
      "[secret]",
    )
    .replace(
      /\bapi[ \t]+key\s*[:=]\s*(?:"[^"\n\r]*"|'[^'\n\r]*'|[^\n\r,;|}\])<>]+)/giu,
      "[secret]",
    );
  return redactCompactJwts(redactCredentialAssignments(headersRedacted));
}

function redactEmails(input: string): string {
  return input.replace(
    /(?:"(?:[^"\\\n\r]|\\.){1,128}"|[\p{L}\p{N}\p{M}!#$%&'*+/=?^_`{|}~.-]{1,128})@(?:\[[^\]\s]{1,255}\]|[\p{L}\p{N}\p{M}-]+(?:\.[\p{L}\p{N}\p{M}-]+)+)/gu,
    "[email]",
  );
}

function safeUrl(input: string): string {
  try {
    const parsed = new URL(input);
    const parts = parsed.pathname.split("/").filter(Boolean);
    const basename = parts.at(-1);
    return `${parsed.protocol}//${parsed.host}${basename ? `/${basename}` : ""}`;
  } catch {
    return "[url]";
  }
}

function isPathBoundary(character: string | undefined): boolean {
  return (
    character === undefined ||
    /\s/u.test(character) ||
    PATH_BOUNDARY_CHARACTERS.has(character)
  );
}

function startsHomePath(input: string, index: number): boolean {
  const next = input[index + 1];
  if (next === "/" || next === "\\") return true;

  let cursor = index + 1;
  while (/[A-Za-z0-9._-]/u.test(input[cursor] ?? "")) cursor += 1;
  return (
    cursor > index + 1 &&
    (input[cursor] === "/" || input[cursor] === "\\")
  );
}

function startsLocalPath(input: string, index: number): boolean {
  if (!isPathBoundary(input[index - 1])) return false;
  const character = input[index];
  if (character === "/") return input[index + 1] !== undefined;
  if (character === "~") return startsHomePath(input, index);
  if (character === "\\") return input[index + 1] === "\\";
  return (
    /[A-Za-z]/u.test(character ?? "") &&
    input[index + 1] === ":" &&
    (input[index + 2] === "/" || input[index + 2] === "\\")
  );
}

function isPathTerminator(character: string | undefined): boolean {
  return (
    character === undefined ||
    character === "|" ||
    character === "\n" ||
    character === "\r" ||
    character === '"' ||
    character === "'" ||
    character === "<" ||
    character === ">"
  );
}

function redactLocalPaths(input: string): string {
  let result = "";
  let index = 0;
  while (index < input.length) {
    if (!startsLocalPath(input, index)) {
      result += input[index];
      index += 1;
      continue;
    }

    let end = index + 1;
    while (!isPathTerminator(input[end])) end += 1;
    let contentEnd = end;
    while (/\s/u.test(input[contentEnd - 1] ?? "")) contentEnd -= 1;
    result += `[local-path]${input.slice(contentEnd, end)}`;
    index = end;
  }
  return result;
}

function redactUrlsAndPaths(input: string): string {
  const urls: string[] = [];
  const withUrlPlaceholders = input.replace(/https?:\/\/[^\s<>"']+/giu, (candidate) => {
    const normalized = candidate.replace(/[|),.;!?]+$/u, "");
    const suffix = candidate.slice(normalized.length);
    const placeholder = `__CC_SAFE_URL_${urls.length}__`;
    urls.push(`${safeUrl(normalized)}${suffix}`);
    return placeholder;
  });
  let redacted = redactLocalPaths(withUrlPlaceholders);

  for (const [index, url] of urls.entries()) {
    redacted = redacted.replace(`__CC_SAFE_URL_${index}__`, url);
  }
  return redacted;
}

function normalizeText(input: string): string {
  return input
    .replace(/<[^>]*>/gu, " ")
    .replace(/[{}"]+/gu, " ")
    .replace(/\\[nrt]/gu, " ")
    .replace(/\s+/gu, " ")
    .replace(/([!?.,;:])\1+/gu, "$1")
    .replace(/(\[local-path\])(?:\s*[|,;]\s*\1)+/gu, "$1")
    .replace(/(\[secret\])(?:\s*[|,;]\s*\1)+/gu, "$1")
    .trim();
}

function capGraphemes(input: string): string {
  if (typeof Intl.Segmenter === "function") {
    const segments = new Intl.Segmenter("en", { granularity: "grapheme" }).segment(
      input,
    );
    let result = "";
    let count = 0;
    for (const { segment } of segments) {
      if (count >= MAX_FAILURE_GRAPHEMES) break;
      result += segment;
      count += 1;
    }
    return result.trim();
  }
  return Array.from(input).slice(0, MAX_FAILURE_GRAPHEMES).join("").trim();
}

export function sanitizeCCSubagentFailure(
  rawPayload: string,
  failureCode: CCSubagentFailureCode,
): string {
  const bounded = boundCCSubagentFailureInput(rawPayload);
  const controlled = stripTerminalControls(bounded.text);
  const extracted = extractReasonText(controlled, bounded.wasTruncated);
  const secretsRedacted = redactSecrets(extracted);
  const emailsRedacted = redactEmails(secretsRedacted);
  const pathsRedacted = redactUrlsAndPaths(emailsRedacted);
  const normalized = normalizeText(pathsRedacted);
  return capGraphemes(normalized) || GENERIC_FAILURE_SUMMARY[failureCode];
}

export function createCCSubagentFailureEvidence(
  rawPayload: string,
  failureCode: CCSubagentFailureCode,
  nextAction: CCSubagentNextAction,
): CCSubagentFailureEvidence {
  return {
    metadata: { failureCode, nextAction },
    protected: {
      failureSummary: sanitizeCCSubagentFailure(rawPayload, failureCode),
    },
  };
}
