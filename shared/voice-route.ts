/** Reserved transport address. Never a paper, title, transcript marker or DSH prompt. */
export const MOBILE_VOICE_MAX_LENGTH = 16_384;
export const VOICE_ROUTE_ADDRESS = "nexting-voice-router-v1";

export type MobileVoiceRoute = {
  v: 1;
  id: string;
  machineId: string;
  utterance: string;
  confirmedHighRisk: boolean;
} & (
  | { kind: "target"; engine: "computer" | "claude" | "codex"; targetId: string }
  | { kind: "new_chat" | "auto" }
);

export function parseMobileVoiceRoute(value: unknown, deviceId: string): MobileVoiceRoute | null {
  if (!value || typeof value !== "object" || !deviceId) return null;
  const row = value as Record<string, unknown>;
  const { id, kind, machineId, targetId, engine, utterance, confirmedHighRisk } = row;
  if (row.v !== 1 || typeof id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ||
    machineId !== deviceId || typeof confirmedHighRisk !== "boolean" ||
    typeof utterance !== "string" || !utterance.trim() || utterance.length > MOBILE_VOICE_MAX_LENGTH) return null;
  const base = { v: 1 as const, id: id.toLowerCase(), machineId, utterance: utterance.trim(), confirmedHighRisk };
  if (kind === "target") {
    if (typeof targetId !== "string" || !targetId || targetId.length > 512 || targetId.trim() !== targetId ||
        /[\r\n\0]/.test(targetId) || (engine !== "computer" && engine !== "codex" && engine !== "claude")) return null;
    return { ...base, kind, engine, targetId };
  }
  if (targetId !== undefined || engine !== undefined) return null;
  // A confirmation cannot be inherited by a target picked later.
  if (kind === "new_chat" || (kind === "auto" && !confirmedHighRisk)) return { ...base, kind };
  return null;
}
