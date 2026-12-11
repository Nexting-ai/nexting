import { bridgeStateDir } from "../bridge-profile.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type SessionTitleBook = {
  grok: Record<string, string>;
  claude: Record<string, string>;
};

const EMPTY: SessionTitleBook = { grok: {}, claude: {} };

export function sessionTitleStorePath(home = os.homedir()): string {
  return path.join(bridgeStateDir(home), "session-tab-titles.json");
}

export function readSessionTitleBook(
  filePath = sessionTitleStorePath(),
): SessionTitleBook {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<SessionTitleBook>;
    return {
      grok: asTitleMap(raw.grok),
      claude: asTitleMap(raw.claude),
    };
  } catch {
    return { grok: {}, claude: {} };
  }
}

export function writeSessionTitleBook(
  book: SessionTitleBook,
  filePath = sessionTitleStorePath(),
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(book, null, 2), { mode: 0o600 });
}

function asTitleMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object") return {};
  const out: Record<string, string> = {};
  for (const [key, title] of Object.entries(value as Record<string, unknown>)) {
    if (typeof title === "string" && title.trim()) out[key] = title.trim();
  }
  return out;
}

export function emptyTitleBook(): SessionTitleBook {
  return { grok: { ...EMPTY.grok }, claude: { ...EMPTY.claude } };
}
