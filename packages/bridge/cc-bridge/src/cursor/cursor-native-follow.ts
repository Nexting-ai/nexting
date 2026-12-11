import type { CursorProtectedEvent } from "./acp-events.js";
import type {
  CursorDesktopHistoryCursor,
  CursorDesktopHistoryPage,
} from "./cursor-desktop-transcript.js";

export type CursorNativeFollowSnapshot = {
  events: CursorDesktopHistoryPage["events"];
  before: CursorDesktopHistoryCursor | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function eventId(event: CursorProtectedEvent): string {
  if (event.kind !== "content") return event.kind;
  const block = event.block;
  return isRecord(block) && typeof block.id === "string" ? block.id : "";
}

function contentLen(event: CursorProtectedEvent): number {
  if (event.kind !== "content") return 0;
  const block = event.block;
  if (!isRecord(block)) return 0;
  const content = block.content;
  if (isRecord(content) && typeof content.text === "string") return content.text.length;
  try {
    return JSON.stringify(block).length;
  } catch {
    return 0;
  }
}

export function cursorNativeFollowSignature(snapshot: CursorNativeFollowSnapshot): string {
  const events = snapshot.events;
  let chars = 0;
  for (const event of events) chars += contentLen(event);
  const last = events[events.length - 1];
  return [
    events.length,
    chars,
    last ? eventId(last) : "",
    last ? contentLen(last) : 0,
    snapshot.before?.inode ?? "",
    String(snapshot.before?.offset ?? ""),
  ].join("|");
}

function idsArePrefix(previous: CursorProtectedEvent[], next: CursorProtectedEvent[]): boolean {
  if (previous.length > next.length) return false;
  return previous.every((event, index) => eventId(event) === eventId(next[index]!));
}

export function cursorNativeFollowPage(
  previous: CursorNativeFollowSnapshot | null,
  next: CursorNativeFollowSnapshot,
): CursorDesktopHistoryPage | null {
  if (previous && cursorNativeFollowSignature(previous) === cursorNativeFollowSignature(next)) {
    return null;
  }
  const base: CursorDesktopHistoryPage = {
    inode: "0:0",
    nextOffset: 0,
    reset: false,
    eof: true,
    events: next.events,
  };
  if (!previous) {
    return { ...base, reconcile: { before: next.before } };
  }
  const sameWindow =
    (previous.before?.inode ?? "") === (next.before?.inode ?? "") &&
    (previous.before?.offset ?? 0) === (next.before?.offset ?? 0);
  // A window that moved forward (its oldest bubbles left the byte budget) is
  // still a continuation when the remaining published events lead the new
  // window: emit only what changed instead of republishing the whole window.
  // The phone keeps its earlier `before`, whose prefix identity stays valid.
  const firstId = next.events[0] ? eventId(next.events[0]) : "";
  const overlap = sameWindow ? 0
    : (next.before?.offset ?? 0) > (previous.before?.offset ?? 0) && firstId
      ? previous.events.findIndex((event) => eventId(event) === firstId)
      : -1;
  const kept = overlap >= 0 ? previous.events.slice(overlap) : undefined;
  if (kept && idsArePrefix(kept, next.events)) {
    let from = 0;
    while (
      from < kept.length &&
      contentLen(kept[from]!) === contentLen(next.events[from]!)
    ) {
      from += 1;
    }
    const events = next.events.slice(from);
    if (events.length === 0) return null;
    return { ...base, events };
  }
  return { ...base, reconcile: { before: next.before } };
}
