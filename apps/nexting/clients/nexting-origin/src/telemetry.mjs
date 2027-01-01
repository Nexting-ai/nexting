/** Developer events stay on disk until a verified connection can carry them.
 * The file is mode 0600. Tokens and mail never enter it. A flush runs at most
 * once per backoff window; a route that is not deployed (404) waits a day. */
import fs from "node:fs/promises";
import path from "node:path";
import { coalesceEvents, originEvent } from "./policy.mjs";

export const FLUSH_RETRY_MS = 10 * 60 * 1000;
export const FLUSH_RETRY_CAP_MS = 6 * 60 * 60 * 1000;
export const FLUSH_ABSENT_MS = 24 * 60 * 60 * 1000;
const ABSENT_ROUTE = new Set([404, 405, 410, 501]);

export function defaultTelemetryFile(env = process.env) {
  const home = env.HOME || env.USERPROFILE || "";
  return path.join(home, ".nexting", "origin-identity-pending.json");
}

function empty() {
  return { version: 1, events: [], nextFlushAt: 0, failures: 0 };
}

function count(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

async function readPending(file, io) {
  try {
    const parsed = JSON.parse(await io.readFile(file, "utf8"));
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.events)) return empty();
    return {
      version: 1,
      events: parsed.events.map((item) => originEvent(item)).filter(Boolean),
      nextFlushAt: count(parsed.nextFlushAt),
      failures: Math.floor(count(parsed.failures)),
    };
  } catch {
    return empty();
  }
}

async function writePending(file, book, io) {
  await io.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  const body = { version: 1, events: book.events, nextFlushAt: book.nextFlushAt ?? 0, failures: book.failures ?? 0 };
  await io.writeFile(tmp, `${JSON.stringify(body)}\n`, { mode: 0o600 });
  await io.chmod(tmp, 0o600);
  await io.rename(tmp, file);
  await io.chmod(file, 0o600);
}

/** Next allowed flush after a non-2xx status (or a thrown post). */
export function nextFlushDelay(status, failures) {
  if (ABSENT_ROUTE.has(status)) return FLUSH_ABSENT_MS;
  const exponent = Math.max(0, Math.min(10, failures - 1));
  return Math.min(FLUSH_RETRY_CAP_MS, FLUSH_RETRY_MS * 2 ** exponent);
}

export function createTelemetry({ file, now = () => Date.now(), io = fs } = {}) {
  return {
    async record(input) {
      const event = originEvent({ ...input, occurredAt: input?.occurredAt ?? now() });
      if (!event) return undefined;
      const book = await readPending(file, io);
      book.events = coalesceEvents(book.events, event, now());
      await writePending(file, book, io);
      return event;
    },
    async pending() {
      return readPending(file, io);
    },
    /** `post` receives the allow-listed body and returns an HTTP status.
     * Anything other than 2xx leaves the events and pushes the next attempt
     * out; nothing is posted before `nextFlushAt`. */
    async flush(post) {
      const book = await readPending(file, io);
      if (!book.events.length) return { posted: 0, nextFlushAt: 0 };
      const clock = now();
      if (clock < book.nextFlushAt) return { posted: 0, deferred: true, nextFlushAt: book.nextFlushAt };
      let status = 0;
      try {
        status = await post({ events: book.events });
      } catch {
        status = 0;
      }
      if (status >= 200 && status < 300) {
        await writePending(file, empty(), io);
        return { posted: book.events.length, status, nextFlushAt: 0 };
      }
      const failures = book.failures + 1;
      const nextFlushAt = clock + nextFlushDelay(status, failures);
      await writePending(file, { ...book, failures, nextFlushAt }, io);
      return { posted: 0, status, nextFlushAt };
    },
  };
}
