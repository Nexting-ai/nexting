import os from "node:os";

export function sanitizeBridgeLog(
  text: string,
  home: string = os.homedir(),
): string {
  let out = text;
  // 1. JWT-shaped triples (header.payload.sig) — before the generic b64 pass.
  out = out.replace(
    /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b/g,
    "[REDACTED_JWT]",
  );
  // 2. Bearer <token>
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]");
  // 3. key=value / key: value / "key":"value" secrets (also query strings:
  //    ?token=xyz matches via the `=` branch).
  out = out.replace(
    /\b((?:access[_-]?token|refresh[_-]?token|token|secret|password|passwd|api[_-]?key|apikey|authorization|auth|cookie|session[_-]?key)["']?\s*[=:]\s*["']?)[^\s"'&,;)\]}]+/gi,
    "$1[REDACTED]",
  );
  // 4. long bare hex runs (≥32). UUIDs keep their dashes → untouched.
  out = out.replace(/\b[A-Fa-f0-9]{32,}\b/g, "[REDACTED_HEX]");
  // 5. long base64url runs (≥40). No `/` or `+` in the class so file paths
  //    and standard-b64-with-slashes inside URLs are left alone.
  out = out.replace(/\b[A-Za-z0-9_-]{40,}\b/g, "[REDACTED_B64]");
  // 6. emails
  out = out.replace(
    /\b[\w.+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+\b/g,
    "[REDACTED_EMAIL]",
  );
  // 7. home dir → "~" (hides the OS username; keeps paths readable).
  if (home && home !== "/") out = out.split(home).join("~");
  return out;
}
