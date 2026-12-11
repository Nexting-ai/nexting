import { isEnvelope, openEnvelope, sealEnvelope } from "../../e2e/crypto.js";

export function grokSendAad(sessionId: string): string {
  return `${sessionId}|0|send`;
}

export function grokTextAad(sessionId: string): string {
  return `${sessionId}|0|text`;
}

export function grokTitleAad(sessionId: string): string {
  return `${sessionId}|0|title`;
}

export function openGrokField(
  value: string,
  cek: Buffer | null,
  aad: string,
  required: boolean,
): string {
  if (!isEnvelope(value)) {
    if (required) throw new Error("plaintext rejected");
    return value;
  }
  if (!cek) throw new Error("session key unavailable");
  return openEnvelope(value, cek, aad);
}

export function sealGrokField(
  value: string,
  cek: Buffer | null,
  aad: string,
  enabled: boolean,
): string {
  if (!enabled) return value;
  if (!cek) throw new Error("session key unavailable");
  return sealEnvelope(value, cek, aad);
}

/** Transcript aliases travel in the same frame. Encrypt all of them rather
 * than leaving a plaintext copy next to content.text. Controls have no body. */
export function sealGrokTranscriptPayload(payload: unknown, sessionId: string, cek: Buffer | null, enabled: boolean): unknown {
  if (!enabled || !payload || typeof payload !== "object") return payload;
  const rec = { ...(payload as Record<string, unknown>) };
  const content = rec.content as { text?: unknown } | undefined;
  if (typeof content?.text !== "string" && typeof rec.text !== "string") return payload;
  const seal = (value: string) => sealGrokField(value, cek, grokTextAad(sessionId), true);
  if (typeof content?.text === "string" && content.text) rec.content = { ...content, text: seal(content.text) };
  for (const key of ["text", "title", "error"]) {
    const value = rec[key];
    if (typeof value === "string" && value) rec[key] = seal(value);
  }
  return rec;
}
