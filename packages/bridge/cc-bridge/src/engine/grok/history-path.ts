import path from "node:path";
import { fileURLToPath } from "node:url";

export type GrokPathReason = "decode_failed" | "unsupported";

export type GrokResolvedPath =
  | { ok: true; path: string }
  | { ok: false; reason: GrokPathReason };

function hasNul(value: string): boolean {
  return value.includes("\0");
}

function isAmbiguousFileUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return Boolean(url.hash) || Boolean(url.search);
  } catch {
    return /[?#]/.test(value.replace(/^file:/i, ""));
  }
}

/** Literal Grok-log path: keep `%2F` as a directory name, never decodeURIComponent. */
function grokLiteralFilePath(value: string): string | null {
  let rest: string;
  if (value.startsWith("file://")) rest = value.slice("file://".length);
  else if (value.startsWith("file:")) rest = value.slice("file:".length);
  else return null;

  let pathname: string;
  if (rest.startsWith("/")) {
    pathname = rest;
  } else if (/^localhost\//i.test(rest)) {
    pathname = rest.slice(rest.indexOf("/"));
  } else {
    return null;
  }
  if (!pathname.startsWith("/") || hasNul(pathname)) return null;
  return pathname;
}

export function grokFilenameFromUri(value: string): string | undefined {
  const cut = value.split(/[?#]/, 1)[0] ?? value;
  const base = path.posix.basename(cut);
  if (!base || base === "/" || base === ".") return undefined;
  try {
    return decodeURIComponent(base);
  } catch {
    return base;
  }
}

/**
 * Standard `file:` URLs first. Only Grok-log URIs that fail that parse
 * (encoded slash in a directory segment) use the literal local path.
 */
export function grokResolveLocalPath(value: string): GrokResolvedPath {
  const trimmed = value.trim();
  if (!trimmed || hasNul(trimmed)) return { ok: false, reason: "decode_failed" };

  if (!trimmed.startsWith("file:")) {
    if (path.isAbsolute(trimmed)) return { ok: true, path: trimmed };
    return { ok: false, reason: "unsupported" };
  }

  if (isAmbiguousFileUrl(trimmed)) {
    return { ok: false, reason: "decode_failed" };
  }

  try {
    const standard = fileURLToPath(trimmed);
    if (!path.isAbsolute(standard) || hasNul(standard)) {
      return { ok: false, reason: "decode_failed" };
    }
    return { ok: true, path: standard };
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ERR_INVALID_FILE_URL_HOST") {
      return { ok: false, reason: "decode_failed" };
    }
    const literal = grokLiteralFilePath(trimmed);
    if (literal) return { ok: true, path: literal };
    return { ok: false, reason: "decode_failed" };
  }
}
