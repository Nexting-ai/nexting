import { noteConnectionTermination } from "./connection-evidence.js";
import WebSocket from "ws";

/** Bound the whole dial, including a proxy Agent that never supplies a TCP
 * socket (outside ws's handshake timeout). This owns no execution resources. */
export function boundBridgeDial(
  socket: WebSocket,
  isCurrent: () => boolean,
  timeoutMs = 20_000,
  onTimeout?: () => void,
): () => void {
  let stopped = false;
  const cancel = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    socket.off("open", cancel);
    socket.off("close", cancel);
    socket.off("error", cancel);
  };
  const timer = setTimeout(() => {
    cancel();
    if (isCurrent() && socket.readyState === WebSocket.CONNECTING) {
      // ws emits error/close; the existing owner schedules the next attempt.
      noteConnectionTermination(socket, "network_dial_timeout");
      try { onTimeout?.(); } catch { /* Diagnostics cannot prevent the dial from terminating. */ }
      socket.terminate();
    }
  }, timeoutMs);
  // Keep the finite dial alive even when a stalled custom Agent owns no
  // active OS handle; otherwise the worker could exit before it can redial.
  socket.once("open", cancel);
  socket.once("close", cancel);
  socket.once("error", cancel);
  return cancel;
}
