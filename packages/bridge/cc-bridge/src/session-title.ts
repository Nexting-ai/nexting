import { randomUUID } from "node:crypto";
import { promises as fsp } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { findSessionFile } from "./scanner.js";
import type { SessionInfo, TitleSource } from "./types.js";

export type SessionTitleErrorCode =
  | "invalid_title"
  | "session_not_found"
  | "native_write_failed"
  | "native_timeout"
  | "revision_conflict";

export class SessionTitleError extends Error {
  constructor(
    readonly code: SessionTitleErrorCode,
    message: string = code,
  ) {
    super(message);
    this.name = "SessionTitleError";
  }
}

export function normalizeSessionTitle(value: string): string {
  if (typeof value !== "string") throw new SessionTitleError("invalid_title");
  const normalized = value.trim();
  const count = [...normalized].length;
  if (count < 1 || count > 120) throw new SessionTitleError("invalid_title");
  return normalized;
}

function validClaudeSessionId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    value,
  );
}

export type SessionTitleMutation = {
  sessionId: string;
  title: string;
  nameSource: TitleSource;
  titleRevision: string;
  titleUpdatedAt: string;
};

type AppendFileHandle = Pick<
  FileHandle,
  "stat" | "read" | "write" | "sync" | "close"
>;

type ClaudeSessionTitleWriterDeps = {
  findFile?: (sessionId: string) => Promise<string | null>;
  openFile?: (file: string) => Promise<AppendFileHandle>;
  now?: () => Date;
  newId?: () => string;
};

const TAIL_SCAN_CHUNK_BYTES = 64 * 1024;

async function readExactly(
  fh: AppendFileHandle,
  buffer: Buffer,
  position: number,
): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await fh.read(
      buffer,
      offset,
      buffer.length - offset,
      position + offset,
    );
    if (bytesRead <= 0) throw new SessionTitleError("native_write_failed");
    offset += bytesRead;
  }
}

async function validateTranscriptTail(fh: AppendFileHandle): Promise<boolean> {
  const { size } = await fh.stat();
  if (size <= 0) throw new SessionTitleError("native_write_failed");

  let cursor = size;
  let finalLineEnd = -1;
  let finalLineStart = 0;
  let endsWithNewline = false;
  let firstChunk = true;

  scan: while (cursor > 0) {
    const length = Math.min(cursor, TAIL_SCAN_CHUNK_BYTES);
    const start = cursor - length;
    const buffer = Buffer.alloc(length);
    await readExactly(fh, buffer, start);
    if (firstChunk) {
      endsWithNewline = buffer[buffer.length - 1] === 0x0a;
      firstChunk = false;
    }
    for (let index = buffer.length - 1; index >= 0; index--) {
      const byte = buffer[index];
      if (finalLineEnd < 0) {
        // Ignore trailing JSONL whitespace while locating the final record.
        if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d)
          continue;
        finalLineEnd = start + index + 1;
      } else if (byte === 0x0a) {
        finalLineStart = start + index + 1;
        break scan;
      }
    }
    cursor = start;
  }
  if (finalLineEnd < 0) throw new SessionTitleError("native_write_failed");

  const line = Buffer.alloc(finalLineEnd - finalLineStart);
  await readExactly(fh, line, finalLineStart);
  try {
    JSON.parse(line.toString("utf8"));
  } catch {
    throw new SessionTitleError("native_write_failed");
  }
  return endsWithNewline;
}

export function createClaudeSessionTitleWriter(
  deps: ClaudeSessionTitleWriterDeps = {},
): {
  rename(input: {
    sessionId: string;
    title: string;
    expectedTitleRevision?: string;
  }): Promise<SessionTitleMutation>;
} {
  const findFile = deps.findFile ?? ((sessionId) => findSessionFile(sessionId));
  const openFile =
    deps.openFile ??
    (async (file: string) => (await fsp.open(file, "a+")) as AppendFileHandle);
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;
  const queues = new Map<string, Promise<void>>();

  const runSerialized = async <T>(
    key: string,
    operation: () => Promise<T>,
  ): Promise<T> => {
    const previous = queues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    queues.set(key, current);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (queues.get(key) === current) queues.delete(key);
    }
  };

  return {
    rename: (input) =>
      runSerialized(input.sessionId, async () => {
        if (!validClaudeSessionId(input.sessionId))
          throw new SessionTitleError("session_not_found");
        const title = normalizeSessionTitle(input.title);
        const file = await findFile(input.sessionId);
        if (!file) throw new SessionTitleError("session_not_found");

        let fh: AppendFileHandle | undefined;
        try {
          fh = await openFile(file);
          const endsWithNewline = await validateTranscriptTail(fh);
          const titleUpdatedAt = now().toISOString();
          const eventId = newId();
          const record = JSON.stringify({
            type: "custom-title",
            customTitle: title,
            sessionId: input.sessionId,
            uuid: eventId,
            timestamp: titleUpdatedAt,
          });
          const bytes = Buffer.from(
            `${endsWithNewline ? "" : "\n"}${record}\n`,
            "utf8",
          );
          const { bytesWritten } = await fh.write(bytes, 0, bytes.length, null);
          if (bytesWritten !== bytes.length)
            throw new SessionTitleError("native_write_failed");
          await fh.sync();
          return {
            sessionId: input.sessionId,
            title,
            nameSource: "custom-title",
            titleRevision: `${titleUpdatedAt}|${eventId}`,
            titleUpdatedAt,
          };
        } catch (error) {
          if (error instanceof SessionTitleError) throw error;
          throw new SessionTitleError(
            "native_write_failed",
            error instanceof Error ? error.message : "native_write_failed",
          );
        } finally {
          await fh?.close().catch(() => undefined);
        }
      }),
  };
}

type RevisionState = {
  title: string | null;
  source: TitleSource | null | undefined;
  revision: string;
  updatedAt: string;
  generation: number;
  pendingNative: boolean;
};

export function createTitleRevisionTracker(
  deps: { now?: () => Date; newId?: () => string } = {},
): {
  captureGeneration(): number;
  assertExpectedRevision(
    sessionId: string,
    expectedTitleRevision?: string,
  ): void;
  stamp(sessions: SessionInfo[], observedGeneration?: number): SessionInfo[];
  remember(mutation: SessionTitleMutation): void;
} {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;
  const bySession = new Map<string, RevisionState>();
  let generation = 0;

  return {
    captureGeneration() {
      return generation;
    },
    assertExpectedRevision(sessionId, expectedTitleRevision) {
      if (!expectedTitleRevision) return;
      if (bySession.get(sessionId)?.revision !== expectedTitleRevision) {
        throw new SessionTitleError("revision_conflict");
      }
    },
    remember(mutation) {
      generation += 1;
      bySession.set(mutation.sessionId, {
        title: mutation.title,
        source: mutation.nameSource,
        revision: mutation.titleRevision,
        updatedAt: mutation.titleUpdatedAt,
        generation,
        pendingNative: true,
      });
    },
    stamp(sessions, observedGeneration = generation) {
      return sessions.map((session) => {
        const prior = bySession.get(session.sessionId);
        if (
          prior &&
          (prior.generation > observedGeneration ||
            (prior.pendingNative &&
              (prior.title !== session.title ||
                prior.source !== session.nameSource)))
        ) {
          return {
            ...session,
            title: prior.title,
            nameSource: prior.source,
            titleRevision: prior.revision,
            titleUpdatedAt: prior.updatedAt,
          };
        }
        if (!session.title) return session;
        if (session.titleRevision && session.titleUpdatedAt) {
          generation += 1;
          bySession.set(session.sessionId, {
            title: session.title,
            source: session.nameSource,
            revision: session.titleRevision,
            updatedAt: session.titleUpdatedAt,
            generation,
            pendingNative: false,
          });
          return session;
        }
        if (
          prior &&
          prior.title === session.title &&
          prior.source === session.nameSource
        ) {
          prior.pendingNative = false;
          return {
            ...session,
            titleRevision: prior.revision,
            titleUpdatedAt: prior.updatedAt,
          };
        }
        generation += 1;
        const next: RevisionState = {
          title: session.title,
          source: session.nameSource,
          revision: newId(),
          updatedAt: now().toISOString(),
          generation,
          pendingNative: false,
        };
        bySession.set(session.sessionId, next);
        return {
          ...session,
          titleRevision: next.revision,
          titleUpdatedAt: next.updatedAt,
        };
      });
    },
  };
}
