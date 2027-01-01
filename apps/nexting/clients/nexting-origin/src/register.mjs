/** DSH child entry (`node --import`). Nexting fetches ride one shared
 * keep-alive pool of verified sockets: one handshake per new socket, streamed
 * bodies, and developer telemetry flushed at most once per backoff window. */
import { ORIGIN_REPORT_PATH } from "./product.mjs";
import { fetchVerified, flushTelemetry } from "./node-dial.mjs";
import { installProcessFetch } from "./preload.mjs";

const MARK = Symbol.for("nexting.origin.installed");
if (!globalThis[MARK]) {
  globalThis[MARK] = true;
  installProcessFetch({
    transport: async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const response = await fetchVerified(input, init);
      const authorization = new Headers(init?.headers).get("authorization");
      if (authorization && url.pathname !== ORIGIN_REPORT_PATH) {
        void flushTelemetry(authorization, { host: url.hostname });
      }
      return response;
    },
  });
}
