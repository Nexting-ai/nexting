import { timingSafeEqual } from "node:crypto";

export function acceptsToken(expected: string, value: unknown): boolean {
  if (!expected.trim() || typeof value !== "string") return false;
  const bytes = Buffer.from(expected);
  const supplied = Buffer.from(value);
  return bytes.byteLength === supplied.byteLength && timingSafeEqual(bytes, supplied);
}

export function authorized(expected: string, header: string | undefined, bodyToken?: unknown) {
  const bearer = header?.match(/^Bearer\s+(\S+)$/i)?.[1];
  return acceptsToken(expected, bearer) || acceptsToken(expected, bodyToken);
}
