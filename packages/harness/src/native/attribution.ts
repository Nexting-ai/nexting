import path from "node:path";
import { normalizeWorkspacePath, type AmbiguousFile } from "../snapshot.js";

// File attribution rules for native sessions:
// 1. Files written by editing tools (Edit/Write/apply_patch) always belong to the session.
// 2. Shell commands that name their write targets explicitly (redirects, sed -i, tee, mv, cp, rm, touch)
//    attribute exactly those files, resolved against the command's working directory.
// 3. Any other directory change is attributed only when this session was the sole session working in
//    that directory during the turn; otherwise it is reported as ambiguous with every candidate session.

const UNRESOLVABLE_RE = /[$`*?[\]{}~]|^-|^\/dev\/|^\d+$/;

function resolveTarget(token: string, cwd: string): string | null {
  const t = token.trim();
  if (!t || UNRESOLVABLE_RE.test(t) || t === "." || t === "..") return null;
  if (!path.posix.isAbsolute(t) && !path.posix.isAbsolute(cwd)) return null;
  return normalizeWorkspacePath(path.posix.resolve(cwd, t));
}

/** Splits a shell script into words per simple command, honouring quotes and dropping heredoc bodies. */
function shellCommands(script: string): string[][] {
  const lines = script.split("\n"), kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    kept.push(line);
    for (const m of line.matchAll(/(?<!<)<<-?(?!<)\s*(['"]?)([\w.-]+)\1/g)) {
      const end = m[2]!;
      while (i + 1 < lines.length && lines[i + 1]!.replace(/^\t+/, "") !== end) i++;
      if (i + 1 < lines.length) i++;
    }
  }
  const src = kept.join("\n"), commands: string[][] = [];
  let words: string[] = [], word = "", inWord = false, quote: string | null = null;
  const endWord = () => { if (inWord) words.push(word); word = ""; inWord = false; };
  const endCommand = () => { endWord(); if (words.length) commands.push(words); words = []; };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === "\"" && i + 1 < src.length) word += src[++i];
      else word += ch;
      continue;
    }
    if (ch === "'" || ch === "\"") { quote = ch; inWord = true; continue; }
    if (ch === "\\" && i + 1 < src.length) { word += src[++i]; inWord = true; continue; }
    if (ch === "\n" || ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")") {
      if (ch === "&" && src[i + 1] === ">") { endWord(); words.push(src[i + 2] === ">" ? "&>>" : "&>"); i += src[i + 2] === ">" ? 2 : 1; continue; }
      if (ch === "&" && word.endsWith(">")) { word += ch; inWord = true; continue; }
      endCommand(); continue;
    }
    if (ch === " " || ch === "\t") { endWord(); continue; }
    if (ch === ">" || ch === "<") {
      const fd = /^\d$/.test(word) ? word : "";
      if (inWord && !fd) endWord(); else { word = ""; inWord = false; }
      let op = fd + ch;
      while (src[i + 1] === ">" || src[i + 1] === "<" || src[i + 1] === "|") op += src[++i];
      if (src[i + 1] === "&") { op += src[++i]; while (/\d|-/.test(src[i + 1] ?? "")) op += src[++i]; }
      words.push(op); continue;
    }
    word += ch; inWord = true;
  }
  endCommand();
  return commands;
}

const WRAPPERS = new Set(["sudo", "env", "command", "nohup", "time", "xargs", "exec"]);

/** Files a shell command explicitly names as write targets; unresolved names (variables, globs) are skipped, never guessed. */
export function extractShellWriteTargets(script: string, cwd: string): string[] {
  const out = new Set<string>();
  let dir = cwd;
  const add = (tok: string | undefined) => { const r = tok === undefined ? null : resolveTarget(tok, dir); if (r) out.add(r); };
  for (let words of shellCommands(script)) {
    const operands: string[] = [];
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!;
      if (/^\d?(?:>|>>|>\||&>|&>>)$/.test(w)) { add(words[++i]); continue; }
      if (/^\d?(?:<|<<|<<-|<<<|>&\d*-?|<&\d*-?)$/.test(w)) { i++; continue; }
      if (/^\d?>&\d+$/.test(w)) continue;
      operands.push(w);
    }
    words = operands;
    while (words.length && (WRAPPERS.has(words[0]!) || /^\w+=/.test(words[0]!))) words = words.slice(1);
    if (words[0] === "git" && (words[1] === "mv" || words[1] === "rm")) words = [words[1]!, ...words.slice(2)];
    const [cmd, ...args] = words;
    if (!cmd) continue;
    const plain = args.filter(a => !a.startsWith("-"));
    if (cmd === "cd") { const next = args[0] ? resolveTarget(args[0], dir) : null; if (next) dir = next; continue; }
    if (cmd === "tee" || cmd === "touch" || cmd === "rm" || cmd === "truncate" || cmd === "mv") {
      for (const a of plain) add(a);
    } else if (cmd === "cp" || cmd === "install" || cmd === "ln") {
      if (plain.length >= 2 && !args.includes("-t")) add(plain[plain.length - 1]);
    } else if (cmd === "sed" || cmd === "perl" || cmd === "gsed") {
      if (!args.some(a => /^-[a-zA-Z]*i/.test(a) || a.startsWith("--in-place"))) continue;
      const files: string[] = [];
      let scriptSeen = false;
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a === "-e" || a === "-f" || a === "--expression") { i++; scriptSeen = true; continue; }
        if (a === "-i" && cmd === "sed" && args[i + 1] === "") { i++; continue; }
        if (a.startsWith("-")) continue;
        if (!scriptSeen) { scriptSeen = true; continue; }
        files.push(a);
      }
      files.forEach(add);
    }
  }
  return [...out];
}

/** File paths named by apply_patch headers (`*** Add/Update/Delete File:` and `*** Move to:`), resolved against cwd. */
export function extractApplyPatchFiles(patch: string, cwd: string): string[] {
  const out = new Set<string>();
  for (const m of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/gm)) {
    const r = resolveTarget(m[1]!, cwd);
    if (r) out.add(r);
  }
  return [...out];
}

export type ConcurrentSessionWindow = {
  sessionId: string; workspaceDir: string; activeFrom: number; activeTo: number; explicitFiles?: readonly string[];
};

export type ShellAttributionInput = {
  sessionId: string; workspaceDir: string; turnStart: number; turnEnd: number;
  /** Files observed to change inside the directory during the turn (absolute, or relative to workspaceDir). */
  changedFiles: readonly string[];
  /** Other sessions on the same computer with their activity windows. */
  concurrentSessions: readonly ConcurrentSessionWindow[];
  /** Files this session's own commands named explicitly; always attributed. */
  explicitFiles?: readonly string[];
};

const within = (file: string, dir: string) => file === dir || file.startsWith(dir === "/" ? "/" : `${dir}/`);

export function attributeShellChanges(input: ShellAttributionInput): { attributed: string[]; ambiguous: AmbiguousFile[] } {
  const ws = normalizeWorkspacePath(input.workspaceDir);
  const abs = (f: string) => normalizeWorkspacePath(path.posix.resolve(ws, f.replace(/\\/g, "/")));
  const explicit = new Set((input.explicitFiles ?? []).map(abs));
  const attributed = new Set<string>(explicit), ambiguous: AmbiguousFile[] = [];
  const others = input.concurrentSessions.filter(s =>
    s.sessionId !== input.sessionId && s.activeFrom <= input.turnEnd && s.activeTo >= input.turnStart);
  for (const file of new Set(input.changedFiles.map(abs))) {
    if (attributed.has(file) || !within(file, ws)) continue;
    const owners = others.filter(s => (s.explicitFiles ?? []).some(f => normalizeWorkspacePath(path.posix.resolve(normalizeWorkspacePath(s.workspaceDir), f)) === file));
    if (owners.length) continue;
    const rivals = others.filter(s => within(file, normalizeWorkspacePath(s.workspaceDir)));
    if (rivals.length === 0) attributed.add(file);
    else ambiguous.push({ path: file, candidateSessionIds: [input.sessionId, ...rivals.map(s => s.sessionId)].sort() });
  }
  return { attributed: [...attributed], ambiguous };
}
