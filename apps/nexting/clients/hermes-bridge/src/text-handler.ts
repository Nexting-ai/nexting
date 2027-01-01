import { startTurn } from "./turn-receipt.mjs";
import type { ChatResult } from "./provider.js";
import type { IncomingText, TextReply } from "./relay-client.js";
import type { SessionMessage, SessionStore } from "./session-store.js";

/** Structural subset of HermesProvider used by the text handler. */
export type TextProvider = {
  chat: (messages: SessionMessage[]) => Promise<ChatResult>;
};

/**
 * Build the onText handler wired to the session store and provider.
 *
 * Reply-redelivery contract (paired with the relay client's reply cache):
 * - A successful assistant reply is `final` (default) — the client caches it
 *   per msgId and resends it if the cloud redelivers before the send landed.
 * - A provider failure frees the msgId (and rolls back the user message) so a
 *   redelivery retries the provider call; the transient error notice is
 *   non-final and never cached.
 */
export function createTextHandler(
  store: SessionStore,
  provider: TextProvider,
  subdomain?: string,
): (message: IncomingText) => Promise<TextReply> {
  return (message) =>
    store.runExclusive(message.sessionKey, async (): Promise<TextReply> => {
      const appended = store.append(
        message.sessionKey,
        "user",
        message.content,
        message.msgId,
      );
      if (appended.kind === "duplicate") return { kind: "skip" };
      if (appended.kind === "rejected") {
        return {
          kind: "reply",
          content: `Message rejected (${appended.reason}).`,
        };
      }
      const settle = subdomain ? startTurn("hermes", subdomain, message.sessionKey) : undefined;
      let result: ChatResult;
      try {
        result = await provider.chat(store.history(message.sessionKey));
      } catch (error) {
        settle?.("unknown");
        throw error;
      }
      // A lost connection / timeout cannot prove the remote run failed.
      settle?.(result.kind === "ok" ? "completed" :
        result.reason === "timeout" || result.reason === "unreachable" ? "unknown" : "failed");
      if (result.kind === "ok") {
        store.append(message.sessionKey, "assistant", result.content);
        return { kind: "reply", content: result.content };
      }
      if (message.msgId) store.discard(message.sessionKey, message.msgId);
      return {
        kind: "reply",
        content: `Hermes is unavailable right now (${result.reason}). Please try again in a moment.`,
        final: false,
      };
    });
}
