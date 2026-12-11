export type DisplayTitleSource = "manual" | "tab" | "generated" | "fallback";

export type DisplayTitleInput = {
  manualTitle?: string | null;
  tabTitle?: string | null;
  generatedTitle?: string | null;
  fallback: string;
};

const ENGINE_SUFFIX = /\s+-\s+(grok|claude|claude code|codex)\s*$/i;
// Claude Code prefixes its OSC title with ✳ when idle and a ◐◑◒◓ / ✻✶✢✽
// spinner while working; Grok uses braille dots.
const SPINNER_PREFIX =
  /^(?:[\u2800-\u28FF●○◉◎◌◐◑◒◓∙·⋅:∷⸬⁙✳✱✻✶✢✽*….\-–—]+\s*)+(?:-\s*)?/;
const TRANSIENT =
  /^(thinking|thinki|preparing|prepar|responding|loading|working|compacting|session hi|waiting for response|waiting)/i;

function clean(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Ghostty truncates OSC titles with `…` / `...`. */
export function sessionTitleStem(value: string | null | undefined): string {
  return grokOscSessionTitle(value)
    .toLowerCase()
    .replace(/[.…]+$/u, "")
    .replace(/[,;:\-–—]+\s*$/u, "")
    .trim();
}

/** OSC is often `Thinking - Generated title… - grok`. Keep the generated tail. */
export function grokOscSessionTitle(raw: string | null | undefined): string {
  let title = sanitizeTerminalTitle(raw);
  if (!title) return "";
  title = title
    .replace(
      /^(thinking|thinki|preparing|prepar|responding|loading|working|compacting|waiting for response|waiting|running:[^-]*)\s*[.…]*\s*-\s*/i,
      "",
    )
    .trim();
  const parts = title.split(" - ");
  if (parts.length >= 2) {
    const last = parts[parts.length - 1].trim();
    if (last && !isTransientTerminalTitle(last)) return last;
  }
  return title;
}

export function sessionTitlesMatch(
  leftRaw: string | null | undefined,
  rightRaw: string | null | undefined,
): boolean {
  const left = grokOscSessionTitle(leftRaw).toLowerCase();
  const right = grokOscSessionTitle(rightRaw).toLowerCase();
  if (!left || !right) return false;
  if (left === right || left.startsWith(right) || right.startsWith(left)) {
    return true;
  }
  const ls = sessionTitleStem(leftRaw);
  const rs = sessionTitleStem(rightRaw);
  if (!ls || !rs) return false;
  return ls === rs || ls.startsWith(rs) || rs.startsWith(ls);
}

export function sanitizeTerminalTitle(raw: string | null | undefined): string {
  let title = clean(raw);
  if (!title) return "";
  title = title.replace(SPINNER_PREFIX, "").trim();
  title = title.replace(ENGINE_SUFFIX, "").trim();
  return title;
}

export type TerminalWorkPhase =
  | "preparing"
  | "thinking"
  | "responding"
  | "working";

export function classifyTerminalWorkPhase(
  raw: string | null | undefined,
): TerminalWorkPhase | null {
  const title = sanitizeTerminalTitle(raw);
  if (!title) return null;
  if (/^prepar/i.test(title)) return "preparing";
  if (/^think/i.test(title)) return "thinking";
  if (/^respond/i.test(title) || /waiting for response/i.test(title)) {
    return "responding";
  }
  if (/^(working|loading|compacting|waiting)/i.test(title)) return "working";
  return null;
}

export function isTransientTerminalTitle(
  raw: string | null | undefined,
): boolean {
  const title = sanitizeTerminalTitle(raw);
  if (!title) return true;
  return TRANSIENT.test(title);
}

export function resolveSessionDisplayTitle(input: DisplayTitleInput): {
  title: string;
  source: DisplayTitleSource;
} {
  const manual = clean(input.manualTitle);
  if (manual) return { title: manual, source: "manual" };

  const tab = sanitizeTerminalTitle(input.tabTitle);
  if (tab && !isTransientTerminalTitle(tab)) {
    return { title: tab, source: "tab" };
  }

  const generated = clean(input.generatedTitle);
  if (generated) return { title: generated, source: "generated" };

  return { title: input.fallback, source: "fallback" };
}
