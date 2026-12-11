import { createHash } from "node:crypto";

type Fields = Map<number, (Buffer | bigint)[]>;
export type NativeHeader = { bubbleId: string; type: number; serverBubbleId?: string;
  startedAtMs?: number; grouping?: { hasThinking?: boolean; hasText?: boolean; toolCallId?: string; toolCallCase?: string } };
type Step = { hash: Buffer; serverId: string };
const incomplete = () => new Error("cursor_desktop_history_incomplete");

/** Narrow, read-only schema adapter for Cursor's agent.v1 storage. Field numbers
 * verified against Cursor 3.20.21's ConversationStateStructure / ConversationStep.
 * Unknown protobuf fields are skipped, never decoded into user-visible content. */
function fields(bytes: Buffer): Fields {
  let offset = 0;
  const result: Fields = new Map();
  const varint = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n && offset < bytes.length; shift += 7n) {
      const byte = bytes[offset++]; value |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) return value;
    }
    throw incomplete();
  };
  while (offset < bytes.length) {
    const tag = Number(varint()); const key = tag >>> 3; const wire = tag & 7;
    if (!key || result.size > 256) throw incomplete();
    let value: Buffer | bigint;
    if (wire === 0) value = varint();
    else if (wire === 2 || wire === 1 || wire === 5) {
      const count = wire === 2 ? Number(varint()) : wire === 1 ? 8 : 4;
      if (!Number.isSafeInteger(count) || count < 0 || count > bytes.length - offset) throw incomplete();
      value = bytes.subarray(offset, offset + count); offset += count;
    } else throw incomplete();
    const list = result.get(key) ?? []; list.push(value); result.set(key, list);
    if (list.length > 100_000) throw incomplete();
  }
  return result;
}
function bytes(f: Fields, n: number): Buffer {
  const value = f.get(n)?.[0]; return Buffer.isBuffer(value) ? value : Buffer.alloc(0);
}
function string(f: Fields, n: number): string { return bytes(f, n).toString("utf8"); }
function number(f: Fields, n: number): number | undefined {
  const value = f.get(n)?.[0]; return typeof value === "bigint" && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : undefined;
}
function uuid5(name: string, namespace: string): string {
  const value = createHash("sha1").update(Buffer.from(namespace.replaceAll("-", ""), "hex")).update(name).digest().subarray(0, 16);
  value[6] = (value[6] & 15) | 80; value[8] = (value[8] & 63) | 128;
  const hex = value.toString("hex"); return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}
const namespace = uuid5("anysphere-populate-conversation-bubble:v2", "00000000-0000-0000-0000-000000000000");

export function nativeStepReader(
  state: string, headers: NativeHeader[], read: (key: string) => unknown,
): (headerIndex: number) => Record<string, unknown> {
  if (!state.startsWith("~")) throw incomplete();
  const root = fields(Buffer.from(state.slice(1), "base64"));
  let totalBytes = 0;
  const blob = (hash: Buffer) => {
    if (hash.length !== 32) throw incomplete();
    const stored = read(`agentKv:blob:${hash.toString("hex")}`);
    const result = typeof stored === "string" ? Buffer.from(stored, "base64")
      : stored instanceof Uint8Array ? Buffer.from(stored) : undefined;
    if (!result || (totalBytes += result.length) > 32 * 1024 * 1024 ||
        !createHash("sha256").update(result).digest().equals(hash)) throw incomplete();
    return result;
  };
  const turns = root.get(8) ?? [];
  if (turns.length > 2_048) throw incomplete();
  const steps: Step[] = [];
  const byServerId = new Map<string, number>();
  for (const [turnIndex, hash] of turns.entries()) {
    if (!Buffer.isBuffer(hash)) throw incomplete();
    const turn = fields(blob(hash));
    const agent = bytes(turn, 1);
    if (!agent.length) continue;
    for (const [stepIndex, stepHash] of (fields(agent).get(2) ?? []).entries()) {
      if (!Buffer.isBuffer(stepHash) || steps.length >= 100_000) throw incomplete();
      const serverId = uuid5(`${turnIndex}:${stepHash.toString("hex")}:${stepIndex}`, namespace);
      byServerId.set(serverId, steps.length); steps.push({ hash: stepHash, serverId });
    }
  }
  return (index) => {
    const h = headers[index];
    let stepIndex = h.serverBubbleId ? byServerId.get(h.serverBubbleId) : undefined;
    if (h.serverBubbleId && stepIndex === undefined) throw incomplete();
    const needsIdentityCheck = stepIndex === undefined;
    if (needsIdentityCheck) {
      // Uncommitted display bubbles can lack server IDs. Require an adjacent
      // anchored run AND exact native timestamp/tool identity, never text/title.
      for (let previous = index - 1; previous >= 0 && index - previous <= 40; previous--) {
        if (headers[previous].type !== 2) break;
        const anchor = byServerId.get(headers[previous].serverBubbleId ?? "");
        if (anchor !== undefined) { stepIndex = anchor + index - previous; break; }
      }
    }
    if (h.type !== 2 || stepIndex === undefined || !steps[stepIndex]) throw incomplete();
    const step = fields(blob(steps[stepIndex].hash));
    const kind = [1, 2, 3].find(k => step.has(k));
    if (!kind || [1, 2, 3].filter(k => step.has(k)).length !== 1) throw incomplete();
    const content = fields(bytes(step, kind));
    if (needsIdentityCheck) {
      const timestamp = number(content, kind === 2 ? 59 : kind === 3 ? 3 : 2);
      if (!h.startedAtMs || timestamp !== h.startedAtMs ||
          (kind === 3 && !h.grouping?.hasThinking) || (kind === 1 && !h.grouping?.hasText) ||
          (kind === 2 && (!h.grouping?.toolCallId || string(content, 57) !== h.grouping.toolCallId))) throw incomplete();
    }
    const base = { bubbleId: h.bubbleId, type: 2 };
    if (kind === 1) return { ...base, text: string(content, 1) };
    if (kind === 3) return { ...base, thinking: { text: string(content, 1) } };
    const name = h.grouping?.toolCallCase?.replace(/ToolCall$/, "") ?? "tool";
    const toolType = [...content.keys()].find(k => ![54, 57, 59, 60].includes(k));
    const args = toolType === undefined ? new Map() : fields(bytes(fields(bytes(content, toolType)), 1));
    // Only known public argument fields. Tool results, hooks and credentials stay local.
    const params = toolType === 1 ? { command: string(args, 1) }
      : toolType === 8 || toolType === 3 ? { path: string(args, 1) } : {};
    return { ...base, toolFormerData: { name: toolType === 15 ? string(args, 1) || name : name, params: JSON.stringify(params) } };
  };
}
