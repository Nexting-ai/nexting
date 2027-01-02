import { randomUUID } from "node:crypto";

type Sender = {
  sendToDevice(deviceId: string, text: string): Promise<{ ok: boolean }>;
};

type Outbound = { accountId?: string | null; to?: string; text?: string; mediaUrl?: string };

// Cron delivery tags affect visibility, never recipient selection.
export function deviceOutbound<Channel extends string>(
  currentServer: (accountId?: string) => Sender | null, channel: Channel, defaultDevice: string,
) {
  async function send(ctx: Outbound, withMedia: boolean) {
    const content = ctx.text ?? "";
    const match = /^\[DELIVERY:(NOTIFY|SILENT|RESULT)\]\s*/i.exec(content);
    const kind = match?.[1].toUpperCase();
    const body = match ? content.slice(match[0].length) : content;
    if (kind !== "SILENT" && !(kind === "RESULT" && /\[NO_REPLY\]/i.test(body))) {
      const server = currentServer(ctx.accountId ?? undefined);
      const text = withMedia && ctx.mediaUrl ? body + "\n[media: " + ctx.mediaUrl + "]" : body;
      const destination = ctx.to ?? defaultDevice;
      if (!server || !destination.trim() || !(await server.sendToDevice(destination, text)).ok) {
        throw new Error("Destination device unavailable");
      }
    }
    return { channel, messageId: channel + "-" + randomUUID() };
  }
  return {
    deliveryMode: "direct" as const,
    textChunkLimit: 4096,
    sendText: (ctx: Outbound) => send(ctx, false),
    sendMedia: (ctx: Outbound) => send(ctx, true),
  };
}
