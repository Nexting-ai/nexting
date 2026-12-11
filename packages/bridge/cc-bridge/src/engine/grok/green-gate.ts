export type GrokGreenInput = {
  policyAck: boolean;
  snapshotStored: boolean;
  acpInitialized: boolean;
  authAvailable: boolean;
};

export type GrokNotReadyReason = "policy" | "snapshot" | "acp" | "auth";

export function grokGreen(input: GrokGreenInput): {
  ready: boolean;
  notReadyReason?: GrokNotReadyReason;
} {
  if (!input.policyAck) return { ready: false, notReadyReason: "policy" };
  if (!input.snapshotStored)
    return { ready: false, notReadyReason: "snapshot" };
  if (!input.acpInitialized) return { ready: false, notReadyReason: "acp" };
  if (!input.authAvailable) return { ready: false, notReadyReason: "auth" };
  return { ready: true };
}
