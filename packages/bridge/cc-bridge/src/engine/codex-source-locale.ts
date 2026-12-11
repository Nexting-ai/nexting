import { execFileSync } from "node:child_process";

export type DefaultsReader = (args: readonly string[]) => string;

function readDefaults(args: readonly string[]): string {
  return execFileSync("/usr/bin/defaults", [...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 1_000,
  });
}

export function normalizeCodexSourceLocale(raw: string): string | null {
  const match = raw.match(/[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]+)*/);
  return match ? (match[0].split(/[-_]/, 1)[0]?.toLowerCase() ?? null) : null;
}

export function resolveCodexSourceLocale(
  read: DefaultsReader = readDefaults,
): string {
  const preferences: readonly (readonly string[])[] = [
    ["read", "com.openai.codex", "AppleLanguages"],
    ["read", "-g", "AppleLanguages"],
  ];
  for (const args of preferences) {
    try {
      const locale = normalizeCodexSourceLocale(read(args));
      if (locale) return locale;
    } catch {
      // Missing per-app preferences are expected; continue to the global one.
    }
  }
  return "en";
}
