export type SessionRole = "user" | "assistant";

export type SessionMessage = {
  role: SessionRole;
  content: string;
};

export type SessionSummary = {
  sessionKey: string;
  messageCount: number;
  updatedAt: string;
};

export type AppendResult =
  | { kind: "appended" }
  | { kind: "duplicate" }
  | { kind: "rejected"; reason: "content_too_large" | "invalid" };

export type SessionStoreOptions = {
  maxSessions?: number;
  maxMessagesPerSession?: number;
  maxContentBytes?: number;
  maxMessageIdsPerSession?: number;
};

type StoredMessage = SessionMessage & { msgId?: string };

type Session = {
  messages: StoredMessage[];
  messageIds: Set<string>;
  messageIdOrder: string[];
  updatedAtMs: number;
};

const DEFAULT_MAX_SESSIONS = 50;
const DEFAULT_MAX_MESSAGES = 40;
const DEFAULT_MAX_CONTENT_BYTES = 64 * 1024;
const DEFAULT_MAX_MESSAGE_IDS = 128;
const MAX_SESSION_KEY_LENGTH = 128;
const SESSION_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;

export class SessionStore {
  private readonly maxSessions: number;
  private readonly maxMessages: number;
  private readonly maxContentBytes: number;
  private readonly maxMessageIds: number;
  private readonly sessions = new Map<string, Session>();
  private readonly queues = new Map<string, Promise<void>>();

  constructor(options: SessionStoreOptions = {}) {
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.maxMessages = options.maxMessagesPerSession ?? DEFAULT_MAX_MESSAGES;
    this.maxContentBytes = options.maxContentBytes ?? DEFAULT_MAX_CONTENT_BYTES;
    this.maxMessageIds =
      options.maxMessageIdsPerSession ?? DEFAULT_MAX_MESSAGE_IDS;
  }

  append(
    sessionKey: string,
    role: SessionRole,
    content: string,
    msgId?: string,
  ): AppendResult {
    if (
      typeof sessionKey !== "string" ||
      sessionKey.length === 0 ||
      sessionKey.length > MAX_SESSION_KEY_LENGTH ||
      !SESSION_KEY_PATTERN.test(sessionKey) ||
      typeof content !== "string"
    ) {
      return { kind: "rejected", reason: "invalid" };
    }
    if (Buffer.byteLength(content, "utf8") > this.maxContentBytes) {
      return { kind: "rejected", reason: "content_too_large" };
    }

    const session = this.getOrCreateSession(sessionKey);
    if (msgId !== undefined) {
      if (session.messageIds.has(msgId)) return { kind: "duplicate" };
      session.messageIds.add(msgId);
      session.messageIdOrder.push(msgId);
      while (session.messageIdOrder.length > this.maxMessageIds) {
        const oldest = session.messageIdOrder.shift();
        if (oldest !== undefined) session.messageIds.delete(oldest);
      }
    }
    session.messages.push({
      role,
      content,
      ...(msgId !== undefined ? { msgId } : {}),
    });
    while (session.messages.length > this.maxMessages) {
      session.messages.shift();
    }
    session.updatedAtMs = Date.now();
    return { kind: "appended" };
  }

  /**
   * Undo an append that carried msgId: free the id from the dedup set and
   * remove the message it was appended with. Used when the provider call
   * fails so a cloud redelivery of the same msgId retries instead of being
   * swallowed as a duplicate.
   */
  discard(sessionKey: string, msgId: string): boolean {
    const session = this.sessions.get(sessionKey);
    if (!session || !session.messageIds.has(msgId)) return false;
    session.messageIds.delete(msgId);
    const orderIndex = session.messageIdOrder.lastIndexOf(msgId);
    if (orderIndex !== -1) session.messageIdOrder.splice(orderIndex, 1);
    for (let i = session.messages.length - 1; i >= 0; i -= 1) {
      if (session.messages[i]?.msgId === msgId) {
        session.messages.splice(i, 1);
        break;
      }
    }
    return true;
  }

  history(sessionKey: string, limit?: number): SessionMessage[] {
    const session = this.sessions.get(sessionKey);
    if (!session) return [];
    const messages = session.messages;
    const strip = (m: StoredMessage): SessionMessage => ({
      role: m.role,
      content: m.content,
    });
    if (limit === undefined || limit >= messages.length) {
      return messages.map(strip);
    }
    const bounded = Math.max(0, Math.floor(limit));
    return messages.slice(messages.length - bounded).map(strip);
  }

  listSessions(): SessionSummary[] {
    const summaries: SessionSummary[] = [];
    for (const [sessionKey, session] of this.sessions) {
      summaries.push({
        sessionKey,
        messageCount: session.messages.length,
        updatedAt: new Date(session.updatedAtMs).toISOString(),
      });
    }
    summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return summaries;
  }

  /** Serialize async work per session; different sessions run concurrently. */
  runExclusive<T>(sessionKey: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(sessionKey) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    const tracked = next.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(sessionKey, tracked);
    tracked.finally(() => {
      if (this.queues.get(sessionKey) === tracked) {
        this.queues.delete(sessionKey);
      }
    });
    return next;
  }

  private getOrCreateSession(sessionKey: string): Session {
    let session = this.sessions.get(sessionKey);
    if (session) return session;
    if (this.sessions.size >= this.maxSessions) {
      this.evictOldest();
    }
    session = {
      messages: [],
      messageIds: new Set(),
      messageIdOrder: [],
      updatedAtMs: Date.now(),
    };
    this.sessions.set(sessionKey, session);
    return session;
  }

  private evictOldest(): void {
    let oldestKey: string | null = null;
    let oldestMs = Number.POSITIVE_INFINITY;
    for (const [key, session] of this.sessions) {
      if (session.updatedAtMs < oldestMs) {
        oldestMs = session.updatedAtMs;
        oldestKey = key;
      }
    }
    if (oldestKey !== null) this.sessions.delete(oldestKey);
  }
}
