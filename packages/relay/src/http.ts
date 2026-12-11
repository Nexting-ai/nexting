import { createPublicKey } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type Json, isRecord } from "./types.js";

export class HttpError extends Error { constructor(readonly status: number, readonly code: string) { super(code); } }
export function requireThat(condition: unknown, status: number, code: string): asserts condition { if (!condition) throw new HttpError(status, code); }
export function positive(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) > 0; }
export function bearer(req: IncomingMessage): string { return /^Bearer ([A-Za-z0-9_-]+)$/.exec(req.headers.authorization ?? "")?.[1] ?? ""; }
export function response(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify(body));
}
export async function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  const size = Number(req.headers["content-length"]);
  requireThat(!Number.isFinite(size) || size <= max, 413, "body_too_large");
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += bytes.length;
    requireThat(total <= max, 413, "body_too_large");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, total);
}
export async function jsonBody(req: IncomingMessage, max = 256 * 1024): Promise<Json> {
  requireThat(req.headers["content-type"]?.split(";")[0] === "application/json", 415, "json_required");
  let body: unknown;
  try { body = JSON.parse((await readBody(req, max)).toString("utf8")); }
  catch (error) { if (error instanceof HttpError) throw error; throw new HttpError(400, "invalid_json"); }
  requireThat(isRecord(body), 400, "object_required");
  return body;
}
/** Native X25519 SPKI public key in standard base64 (44 bytes). */
export function validPublicKey(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 128) return false;
  try {
    const bytes = Buffer.from(value, "base64");
    return bytes.length === 44 && bytes.toString("base64") === value && createPublicKey({ key: bytes, format: "der", type: "spki" }).asymmetricKeyType === "x25519";
  } catch { return false; }
}
