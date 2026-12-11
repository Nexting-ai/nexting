import { bridgeStateDir } from "./bridge-profile.js";
// Static shell-rc egress evidence. Answers "does the user route this agent
// specially when they run it
// in a terminal, and through what?" by PARSING rc text — never sourcing it, never
// running a command substitution, never editing a file.
//
// A small quote-aware shell reader turns zsh / bash / sh and fish config into
// statements, then evaluates only assignments, exports, unsets, `source`, rc
// function calls and aliases. Evidence kinds:
//   - a wrapper for the agent command (rc function / alias named `claude`,
//     `codex`, …, or for a Claude provider the function that launches it) that
//     sets or strips proxy variables itself, through rc functions it calls, files
//     it sources, or shell scripts it runs (e.g. ~/.nexting/bin/codex-app-link);
//   - a proxy exported at rc top level, including through an rc function called
//     at top level (`proxy_on`), a conditionally sourced file or brace expansion.
// A value is resolved only when it is a literal or expands, through literal
// assignments, to one. `$(…)`, backticks, an unknown variable or branches that
// assign different values make the evidence unresolved. A proxy wrapper tool
// (proxychains, tsocks, graftcp …) is unresolved. Fail-safe: when the rc
// mentions a proxy variable, a proxy wrapper tool or `launchctl setenv *PROXY*`
// anywhere and nothing resolved, the global evidence is unresolved — the caller
// fails closed rather than guess "direct".

import {
  closeSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { shQuote } from "./platform/mac-daemon.js";

export type RcUnresolvedReason =
  | "dynamic"
  | "proxy-wrapper"
  | "mention"
  | "conflict";

export type RcEgressEvidence =
  | { kind: "none" }
  /** `env` holds proxy / locale keys; no proxy key = a deliberate direct run. */
  | { kind: "resolved"; env: Record<string, string> }
  | { kind: "unresolved"; reason: RcUnresolvedReason };

export type ShellRcDeps = {
  home?: string;
  readFile?: (file: string) => string | null;
  isScript?: (file: string) => boolean;
  listDir?: (dir: string) => string[];
  /** The user's login shell (default: os.userInfo().shell). */
  loginShell?: string | null;
};

type Family = "zsh" | "bash" | "fish";

const MAX_FILES = 40;
const MAX_DEPTH = 6;
const PROXY_URL_KEYS = ["https_proxy", "http_proxy", "all_proxy"];
const PROXY_KEYS = new Set(
  [...PROXY_URL_KEYS, "no_proxy"].flatMap((key) => [key, key.toUpperCase()]),
);
const LOCALE_KEYS = new Set(["TZ", "LANG", "LC_ALL"]);
const isEgressKey = (name: string) => PROXY_KEYS.has(name) || LOCALE_KEYS.has(name);
const isProxyUrlKey = (name: string) => PROXY_URL_KEYS.includes(name.toLowerCase());

/** Wrapper tools that tunnel a command through a proxy we cannot read. */
const PROXY_TOOL_RE = /^(?:proxychains[\w.-]*|tsocks|torsocks|torify|graftcp[\w-]*|proxify|proxifier)$/;
const isProxyTool = (word: string) => PROXY_TOOL_RE.test(path.basename(word));
/** Commands whose env never is the agent's: probes, helpers, shell builtins. */
const NON_LAUNCH = new Set([
  "echo", "printf", "print", "test", "[", "[[", "return", "exit", "true",
  "false", ":", "curl", "wget", "nc", "ping", "launchctl", "security", "grep",
  "egrep", "sed", "awk", "cat", "head", "tail", "mkdir", "rm", "cp", "mv", "ln",
  "touch", "chmod", "sleep", "kill", "pkill", "pgrep", "ps", "open",
  "osascript", "read", "shift", "set", "setopt", "unsetopt", "autoload",
  "compinit", "bindkey", "zstyle", "typeset", "emulate", "local", "cd",
  "pushd", "popd", "which", "type", "whence", "hash", "rehash", "trap", "wait",
  "jq", "plutil", "defaults", "scutil", "networksetup", "route", "date",
  "basename", "dirname", "realpath", "readlink", "tr", "cut", "sort", "uniq",
  "wc", "xargs", "tee", "id", "whoami", "uname", "logger", "command",
]);
const DECLARE_CMDS = new Set(["export", "typeset", "declare", "local", "readonly", "integer"]);
const CMD_MODIFIERS = new Set(["builtin", "exec", "noglob", "nocorrect", "nohup", "time"]);

// ---------------------------------------------------------------------------
// Reading (sh family)

type Tok = { w: string } | { op: string };
type Stmt = { kind: "cmd"; words: string[]; cond: boolean };
type FnDef = { kind: "fn"; name: string; body: Node[] };
type Node = Stmt | FnDef;

const OP_CHARS = new Set([";", "&", "|", "(", ")", "<", ">", "\n"]);

function skipQuoted(text: string, i: number): number {
  if (text[i] === "'") {
    const end = text.indexOf("'", i + 1);
    return end < 0 ? text.length : end + 1;
  }
  let j = i + 1;
  while (j < text.length && text[j] !== '"') {
    if (text[j] === "\\") j += 2;
    else if (text.startsWith("$(", j)) j = skipBalanced(text, j + 1, "(", ")");
    else if (text.startsWith("${", j)) j = skipBalanced(text, j + 1, "{", "}");
    else if (text[j] === "`") j = skipBacktick(text, j);
    else j++;
  }
  return j + 1;
}

function skipBacktick(text: string, i: number): number {
  let j = i + 1;
  while (j < text.length && text[j] !== "`") j += text[j] === "\\" ? 2 : 1;
  return j + 1;
}

/** `i` at the opening char; returns the index after its quote-aware match. */
function skipBalanced(text: string, i: number, open: string, close: string): number {
  let depth = 0;
  let j = i;
  while (j < text.length) {
    const c = text[j];
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === "'" || c === '"') {
      j = skipQuoted(text, j);
      continue;
    }
    if (c === "`") {
      j = skipBacktick(text, j);
      continue;
    }
    if (c === open) depth++;
    else if (c === close && --depth === 0) return j + 1;
    j++;
  }
  return j;
}

function readWord(text: string, i: number): number {
  let j = i;
  while (j < text.length) {
    const c = text[j];
    if (c === "(" && j > i && text[j - 1] === "=") {
      // `name=(…)` array assignment stays one word.
      j = skipBalanced(text, j, "(", ")");
      continue;
    }
    if (c === " " || c === "\t" || c === "\r" || OP_CHARS.has(c)) break;
    if (c === "\\") j += 2;
    else if (c === "'" || c === '"') j = skipQuoted(text, j);
    else if (c === "$" && text[j + 1] === "'") j = skipQuoted(text, j + 1);
    else if (c === "$" && text[j + 1] === "(") j = skipBalanced(text, j + 1, "(", ")");
    else if (c === "$" && text[j + 1] === "{") j = skipBalanced(text, j + 1, "{", "}");
    else if (c === "`") j = skipBacktick(text, j);
    else j++;
  }
  return Math.min(j, text.length);
}

function lex(text: string): Tok[] {
  const toks: Tok[] = [];
  const heredocs: Array<{ term: string; strip: boolean }> = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === " " || c === "\t" || c === "\r") {
      i++;
      continue;
    }
    if (c === "\\" && text[i + 1] === "\n") {
      i += 2;
      continue;
    }
    if (c === "#") {
      while (i < n && text[i] !== "\n") i++;
      continue;
    }
    if (c === "\n") {
      toks.push({ op: "\n" });
      i++;
      for (const doc of heredocs.splice(0)) {
        while (i < n) {
          const end = text.indexOf("\n", i);
          const line = text.slice(i, end < 0 ? n : end);
          i = end < 0 ? n : end + 1;
          if ((doc.strip ? line.replace(/^\t+/, "") : line) === doc.term) break;
        }
      }
      continue;
    }
    if (c === "<" || c === ">" || (c === "&" && text[i + 1] === ">")) {
      const heredoc = /^<<(-?)[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/.exec(text.slice(i, i + 80));
      if (heredoc) {
        heredocs.push({ term: heredoc[3], strip: heredoc[1] === "-" });
        i += heredoc[0].length;
        continue;
      }
      if ((c === "<" || c === ">") && text[i + 1] === "(") {
        i = skipBalanced(text, i + 1, "(", ")");
        continue;
      }
      while (i < n && /[<>&|]/.test(text[i])) i++;
      while (i < n && (text[i] === " " || text[i] === "\t")) i++;
      if (i < n && !OP_CHARS.has(text[i])) i = readWord(text, i);
      continue;
    }
    const two = text.slice(i, i + 2);
    if (two === "&&" || two === "||" || two === ";;" || two === ";&" || two === "|&") {
      toks.push({ op: two });
      i += 2;
      continue;
    }
    if (OP_CHARS.has(c)) {
      toks.push({ op: c });
      i++;
      continue;
    }
    const end = readWord(text, i);
    const word = text.slice(i, end);
    i = end;
    // `2>/dev/null`: the fd number belongs to the redirection.
    if (/^\d+$/.test(word) && (text[i] === ">" || text[i] === "<")) continue;
    toks.push({ w: word });
  }
  return toks;
}

const OPENERS = new Set(["if", "case", "for", "while", "until", "select", "repeat"]);
const CLOSERS = new Set(["fi", "esac", "done"]);
const SKIP_WORDS = new Set(["then", "else", "elif", "do", "!", "time"]);

function parse(toks: Tok[]): Node[] {
  let pos = 0;
  const isOp = (tok: Tok | undefined, op: string) => !!tok && "op" in tok && tok.op === op;
  const skipNewlines = () => {
    while (isOp(toks[pos], "\n")) pos++;
  };
  const fnDef = (name: string): FnDef => {
    skipNewlines();
    const tok = toks[pos];
    if (tok && "w" in tok && tok.w === "{") {
      pos++;
      return { kind: "fn", name, body: block("}", false) };
    }
    if (isOp(tok, "(")) {
      pos++;
      return { kind: "fn", name, body: block(")", false) };
    }
    return { kind: "fn", name, body: [] };
  };
  /** `for v in A B; do …$v…; done` over literal words: one copy of the body
   * per item (the launcher form `export "$v=…"`). A dynamic list keeps the
   * body once, conditional. */
  const forLoop = (ctxCond: boolean): Node[] => {
    const nameTok = toks[pos];
    if (!nameTok || !("w" in nameTok) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(nameTok.w)) return [];
    pos++;
    const items: string[] = [];
    const inTok = toks[pos];
    if (inTok && "w" in inTok && inTok.w === "in") {
      pos++;
      for (let tok = toks[pos]; tok && "w" in tok; tok = toks[++pos]) items.push(tok.w);
    }
    while (isOp(toks[pos], ";") || isOp(toks[pos], "\n")) pos++;
    const doTok = toks[pos];
    if (!doTok || !("w" in doTok) || doTok.w !== "do") return [];
    pos++;
    const body = block("done", ctxCond);
    const literal = items.length > 0 && items.every((item) => /^[A-Za-z0-9_.:/@,+-]+$/.test(item));
    if (!literal) return body.map((node) => (node.kind === "cmd" ? { ...node, cond: true } : node));
    const name = nameTok.w;
    const ref = new RegExp(`\\$\\{${name}\\}|\\$${name}(?![A-Za-z0-9_])`, "g");
    return items.flatMap((item) =>
      body.map((node) => (node.kind === "cmd" ? { ...node, words: node.words.map((word) => word.replace(ref, item)) } : node)),
    );
  };
  const block = (until: "}" | ")" | "done" | null, ctxCond: boolean): Node[] => {
    const nodes: Node[] = [];
    let words: string[] = [];
    let depth = 0;
    let nextCond = false;
    const groups: boolean[] = [];
    const cond = () => ctxCond || depth > 0 || nextCond || groups.some(Boolean);
    const flush = () => {
      if (words.length) nodes.push({ kind: "cmd", words, cond: cond() });
      words = [];
    };
    while (pos < toks.length) {
      const tok = toks[pos++];
      if ("op" in tok) {
        const op = tok.op;
        if (op === "&&" || op === "||" || op === "|" || op === "|&") {
          flush();
          nextCond = true;
          continue;
        }
        if (op === "(") {
          if (words.length === 1 && isOp(toks[pos], ")")) {
            pos++;
            const name = words[0];
            words = [];
            nodes.push(fnDef(name));
            continue;
          }
          if (words.length === 0) {
            // Subshell: its assignments never reach the caller.
            nodes.push(...block(")", true));
            continue;
          }
          continue;
        }
        if (op === ")") {
          if (until === ")") {
            flush();
            return nodes;
          }
          // `case` pattern terminator: the pattern is not a command.
          if (depth > 0) words = [];
          continue;
        }
        flush();
        nextCond = false;
        continue;
      }
      const w = tok.w;
      if (words.length === 0) {
        if (w === "{") {
          groups.push(nextCond);
          continue;
        }
        if (w === "}") {
          if (groups.length) {
            groups.pop();
            continue;
          }
          if (until === "}") return nodes;
          continue;
        }
        if (w === "function") {
          const nameTok = toks[pos];
          if (nameTok && "w" in nameTok) {
            pos++;
            if (isOp(toks[pos], "(") && isOp(toks[pos + 1], ")")) pos += 2;
            nodes.push(fnDef(nameTok.w));
          }
          continue;
        }
        if (w === "done" && until === "done" && depth === 0) return nodes;
        if (w === "for") {
          nodes.push(...forLoop(cond()));
          continue;
        }
        if (OPENERS.has(w)) {
          depth++;
          continue;
        }
        if (CLOSERS.has(w)) {
          depth = Math.max(0, depth - 1);
          continue;
        }
        if (SKIP_WORDS.has(w)) continue;
      }
      words.push(w);
    }
    flush();
    return nodes;
  };
  return block(null, false);
}

// ---------------------------------------------------------------------------
// Reading (fish)

function fishWords(line: string): string[] {
  const words: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i])) i++;
    if (i >= line.length || line[i] === "#") break;
    let raw = "";
    while (i < line.length && !/\s/.test(line[i])) {
      const c = line[i];
      if (c === "'" || c === '"') {
        const end = skipQuoted(line, i);
        raw += line.slice(i, end);
        i = end;
      } else if (c === "(") {
        // fish command substitution: dynamic by construction.
        const end = skipBalanced(line, i, "(", ")");
        raw += "$" + line.slice(i, end);
        i = end;
      } else if (c === "\\") {
        raw += line.slice(i, i + 2);
        i += 2;
      } else {
        raw += c;
        i++;
      }
    }
    words.push(raw);
  }
  return words;
}

function splitFishStatements(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    let start = 0;
    let i = 0;
    while (i < line.length) {
      const c = line[i];
      if (c === "'" || c === '"') i = skipQuoted(line, i);
      else if (c === "(") i = skipBalanced(line, i, "(", ")");
      else if (c === "#") break;
      else if (c === ";") {
        out.push(line.slice(start, i));
        start = ++i;
      } else i++;
    }
    out.push(line.slice(start, i));
  }
  return out;
}

const FISH_OPENERS = new Set(["if", "while", "for", "switch", "begin"]);

/** fish config → the same statements the sh evaluator understands. */
function parseFish(text: string): Node[] {
  type Frame = { nodes: Node[]; fn?: string; cond: boolean };
  const root: Frame = { nodes: [], cond: false };
  const stack: Frame[] = [root];
  for (const statement of splitFishStatements(text)) {
    let words = fishWords(statement);
    if (!words.length) continue;
    const top = stack[stack.length - 1];
    let cond = top.cond;
    if (words[0] === "and" || words[0] === "or") {
      cond = true;
      words = words.slice(1);
    }
    if (words[0] === "not") words = words.slice(1);
    const head = words[0];
    if (!head) continue;
    if (head === "end") {
      if (stack.length > 1) {
        const done = stack.pop()!;
        const parent = stack[stack.length - 1];
        if (done.fn) parent.nodes.push({ kind: "fn", name: done.fn, body: done.nodes });
        else parent.nodes.push(...done.nodes);
      }
      continue;
    }
    if (head === "function" && words[1]) {
      stack.push({ nodes: [], fn: words[1], cond: false });
      continue;
    }
    if (FISH_OPENERS.has(head)) {
      stack.push({ nodes: [], cond: true });
      if (head === "if" || head === "while") {
        const rest = words.slice(1);
        if (rest.length) stack[stack.length - 1].nodes.push({ kind: "cmd", words: rest, cond: true });
      }
      continue;
    }
    if (head === "else" || head === "case") continue;
    if (head === "set") {
      const flags: string[] = [];
      let k = 1;
      while (k < words.length && words[k].startsWith("-")) flags.push(words[k++]);
      const name = words[k];
      if (!name) continue;
      const flagText = flags.join(" ");
      const erase = /(^|\s)(-[a-zA-Z]*e[a-zA-Z]*|--erase)(\s|$)/.test(flagText);
      const exported = /(^|\s)(-[a-zA-Z]*x[a-zA-Z]*|--export)(\s|$)/.test(flagText);
      if (erase) {
        top.nodes.push({ kind: "cmd", words: ["unset", name], cond });
        continue;
      }
      const value = words.slice(k + 1).join(" ") || "''";
      top.nodes.push({
        kind: "cmd",
        words: exported ? ["export", `${name}=${value}`] : [`${name}=${value}`],
        cond,
      });
      continue;
    }
    if (head === "alias" && words[1]) {
      const def = words[1].includes("=") ? words[1] : `${words[1]}=${words.slice(2).join(" ")}`;
      top.nodes.push({ kind: "cmd", words: ["alias", def], cond });
      continue;
    }
    top.nodes.push({ kind: "cmd", words, cond });
  }
  while (stack.length > 1) {
    const done = stack.pop()!;
    stack[stack.length - 1].nodes.push(...done.nodes);
  }
  return root.nodes;
}

/** `~/.config/fish/fish_variables`: universal variables (`set -Ux`). */
function parseFishVariables(text: string): Node[] {
  const nodes: Node[] = [];
  for (const line of text.split("\n")) {
    const match = line.match(/^SETUVAR\s+(--export\s+)?([A-Za-z_][A-Za-z0-9_]*):(.*)$/);
    if (!match) continue;
    const value = match[3].replace(/\\x([0-9a-fA-F]{2})/g, (_all, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    );
    const word = `${match[2]}=${shQuote(value)}`;
    nodes.push({ kind: "cmd", words: match[1] ? ["export", word] : [word], cond: false });
  }
  return nodes;
}

// ---------------------------------------------------------------------------
// Files (regular files only; parse cached per file identity)

type ParsedFile = { nodes: Node[] };
const fileTextCache = new Map<string, { id: string; text: string }>();
const parseCache = new Map<string, ParsedFile>();

function defaultReadFile(file: string): string | null {
  try {
    const stat = statSync(file);
    // Only regular files: never block on a FIFO or read a device rc names.
    if (!stat.isFile() || stat.size > 512 * 1024) return null;
    const id = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    const cached = fileTextCache.get(file);
    if (cached?.id === id) return cached.text;
    const text = readFileSync(file, "utf8");
    fileTextCache.set(file, { id, text });
    return text;
  } catch {
    return null;
  }
}

function defaultIsScript(file: string): boolean {
  let fd: number | undefined;
  try {
    if (!statSync(file).isFile()) return false;
    // Only the shebang matters; never read a whole binary rc happens to name.
    fd = openSync(file, "r");
    const buffer = Buffer.alloc(128);
    const head = buffer.toString("utf8", 0, readSync(fd, buffer, 0, 128, 0));
    return /^#!\S*\b(?:sh|bash|zsh|dash)\b|^#!\S*env\s+(?:sh|bash|zsh)\b/.test(head);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function defaultListDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}


const mentionCache = new WeakMap<Node, boolean>();

const isProxyName = (name: string) => /_proxy$/i.test(name) && name.toLowerCase() !== "no_proxy";
/** `https_proxy=…`, `"https_proxy=…"`, `{http,https}_proxy=…` */
const assignsProxy = (word: string) =>
  braceAssignments(word.replace(/^(["'])([A-Za-z_][A-Za-z0-9_]*=)/, "$2")).some((each) => {
    const assign = splitAssign(each);
    return !!assign && isProxyName(assign.name);
  });

/** Routing evidence in one statement: a proxy variable assigned or exported
 * (leading, `export`/`typeset`/… or `env` assignment), a proxy wrapper tool as
 * the command, or `launchctl setenv *PROXY*`. Reads (`[ -n "$https_proxy" ]`),
 * `unset`, `echo` text and comments are not evidence. */
function statementHasProxyEvidence(words: string[]): boolean {
  let i = 0;
  for (; i < words.length && splitAssign(words[i]); i++) if (assignsProxy(words[i])) return true;
  const plain = (word: string | undefined) => (word ?? "").replace(/^(["'])(.*)\1$/, "$2");
  while (i < words.length && ["command", "builtin", "exec", "nohup", "noglob", "sudo", "time"].includes(plain(words[i]))) i++;
  const cmd = plain(words[i]);
  const rest = words.slice(i + 1);
  if (isProxyTool(cmd)) return true;
  if (DECLARE_CMDS.has(cmd)) return rest.some(assignsProxy);
  if (cmd === "env") {
    for (const word of rest) {
      if (assignsProxy(word)) return true;
      if (isProxyTool(plain(word))) return true;
    }
    return false;
  }
  if (cmd === "launchctl") return plain(rest[0]) === "setenv" && /proxy/i.test(plain(rest[1]));
  if (cmd === "alias") {
    return rest.some((arg) => {
      const eq = arg.indexOf("=");
      return eq > 0 && mentionsProxy(parseText(arg.slice(eq + 1).replace(/^(["'])([\s\S]*)\1$/, "$2"), false).nodes);
    });
  }
  return false;
}

/** Routing evidence (statementHasProxyEvidence) anywhere in these statements. */
function mentionsProxy(nodes: Node[]): boolean {
  return nodes.some((node) => {
    let hit = mentionCache.get(node);
    if (hit === undefined) {
      hit = node.kind === "fn" ? mentionsProxy(node.body) : statementHasProxyEvidence(node.words);
      mentionCache.set(node, hit);
    }
    return hit;
  });
}

function parseText(text: string, fish: boolean, universal = false): ParsedFile {
  const key = `${fish ? (universal ? "u" : "f") : "s"}\0${text}`;
  const cached = parseCache.get(key);
  if (cached) return cached;
  const nodes = universal ? parseFishVariables(text) : fish ? parseFish(text) : parse(lex(text));
  const parsed = { nodes };
  if (parseCache.size > 128) parseCache.clear();
  parseCache.set(key, parsed);
  return parsed;
}

// ---------------------------------------------------------------------------
// Evaluation

type Value = { lit: string } | { dyn: true };
const DYN: Value = { dyn: true };
type Scope = Map<string, Value>;
type EnvEntry = Value | "unset";

type RcModel = {
  home: string;
  family: Family;
  functions: Map<string, Node[]>;
  aliases: Map<string, string>;
  vars: Scope;
  exported: Set<string>;
  /** A proxy mention the evaluation did not account for. */
  mention: boolean;
  /** rc functions run at top level. */
  called: Set<string>;
  files: number;
  deps: Required<Omit<ShellRcDeps, "loginShell">>;
};

/** One evaluation context; `locals` innermost first. Body mode carries the
 * env the launched command would see (proxy / locale keys only). */
type Frame = {
  model: RcModel;
  locals: Scope[];
  depth: number;
  visiting: Set<string>;
  env?: Map<string, EnvEntry>;
  touched?: { proxy: boolean };
};

function lookup(frame: Frame, name: string): string | null | undefined {
  if (name === "HOME") return frame.model.home;
  for (const scope of frame.locals) {
    const value = scope.get(name);
    if (value) return "lit" in value ? value.lit : null;
  }
  const value = frame.model.vars.get(name);
  if (!value) return undefined;
  return "lit" in value ? value.lit : null;
}

const VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*/;

function expandDollar(
  raw: string,
  i: number,
  frame: Frame,
): { value: string; next: number } | null {
  const next = raw[i + 1];
  if (next === "(" || next === "'") return null;
  if (next === "{") {
    const end = skipBalanced(raw, i + 1, "{", "}");
    const inner = raw.slice(i + 2, end - 1);
    const match = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:?)([-=])([\s\S]*))?$/.exec(inner);
    if (!match) return null;
    const value = lookup(frame, match[1]);
    if (value === null) return null;
    if (value !== undefined && !(value === "" && match[2])) return { value, next: end };
    if (match[3] === undefined) return null;
    const fallback = expandWord(match[4], frame);
    return fallback == null ? null : { value: fallback, next: end };
  }
  const name = VAR_RE.exec(raw.slice(i + 1))?.[0];
  if (!name) {
    // `$1`, `$@`, `$$` … are dynamic; a trailing / quoted `$` is literal.
    if (next === undefined || next === '"' || next === "/" || next === ":") return { value: "$", next: i + 1 };
    return null;
  }
  const value = lookup(frame, name);
  return value == null ? null : { value, next: i + 1 + name.length };
}

/** Expand one shell word to a literal, or null when it is dynamic/unknown. */
function expandWord(raw: string, frame: Frame): string | null {
  let out = "";
  let i = 0;
  if (raw[0] === "~" && (raw.length === 1 || raw[1] === "/")) {
    out = frame.model.home;
    i = 1;
  }
  while (i < raw.length) {
    const c = raw[i];
    if (c === "'") {
      const end = raw.indexOf("'", i + 1);
      if (end < 0) return null;
      out += raw.slice(i + 1, end);
      i = end + 1;
    } else if (c === '"') {
      i++;
      while (i < raw.length && raw[i] !== '"') {
        const d = raw[i];
        if (d === "\\" && '"\\$`'.includes(raw[i + 1] ?? "")) {
          out += raw[i + 1];
          i += 2;
        } else if (d === "$") {
          const part = expandDollar(raw, i, frame);
          if (!part) return null;
          out += part.value;
          i = part.next;
        } else if (d === "`") {
          return null;
        } else {
          out += d;
          i++;
        }
      }
      i++;
    } else if (c === "\\") {
      out += raw[i + 1] ?? "";
      i += 2;
    } else if (c === "$") {
      const part = expandDollar(raw, i, frame);
      if (!part) return null;
      out += part.value;
      i = part.next;
    } else if (c === "`") {
      return null;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

function valueOf(raw: string, frame: Frame): Value {
  const lit = expandWord(raw, frame);
  return lit == null ? DYN : { lit };
}

function sameValue(a: Value, b: Value): boolean {
  return "lit" in a && "lit" in b && a.lit === b.lit;
}

/** Conditional writes are evidence; inconsistent branches become dynamic. */
function write<T extends Value | EnvEntry>(map: Map<string, T>, name: string, value: T, cond: boolean, prior?: T): void {
  if (!cond) {
    map.set(name, value);
    return;
  }
  const prev = map.get(name) ?? prior;
  if (prev === undefined || (prev === "unset" && value === "unset")) {
    map.set(name, value);
    return;
  }
  if (prev !== "unset" && value !== "unset" && sameValue(prev as Value, value as Value)) return;
  map.set(name, DYN as T);
}

function splitAssign(word: string): { name: string; raw: string; append: boolean } | null {
  const match = /^([A-Za-z_][A-Za-z0-9_]*)(\+?)=([\s\S]*)$/.exec(word);
  return match ? { name: match[1], raw: match[3], append: match[2] === "+" } : null;
}

/** `{http,https,all}_proxy=V` → one assignment per name. */
function braceAssignments(word: string): string[] {
  const match = /^([A-Za-z0-9_]*)\{([A-Za-z0-9_,]+)\}([A-Za-z0-9_]*)(\+?=[\s\S]*)$/.exec(word);
  if (!match || !match[2].includes(",")) return [word];
  return match[2].split(",").map((part) => `${match[1]}${part}${match[3]}${match[4]}`);
}

/** `"NAME=value"` (one quoted word) is an assignment once expanded. */
function quotedAssign(word: string, frame: Frame): { name: string; raw: string; append: boolean } | null {
  if (!/^["']/.test(word)) return null;
  const lit = expandWord(word, frame);
  const match = lit == null ? null : /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(lit);
  return match ? { name: match[1], raw: shQuote(match[2]), append: false } : null;
}

function literalWord(raw: string | undefined, frame: Frame): string | null {
  if (raw === undefined) return null;
  return expandWord(raw, frame);
}

function setVar(frame: Frame, name: string, value: Value, cond: boolean, local: boolean): void {
  if (local && frame.locals.length) {
    write(frame.locals[0], name, value, cond);
    return;
  }
  write(ownerScope(frame, name), name, value, cond);
}

/** Body analysis never writes the rc model: its outermost local is the
 * analysis-wide scope. */
function ownerScope(frame: Frame, name: string): Scope {
  return (
    frame.locals.find((scope) => scope.has(name)) ??
    (frame.env ? frame.locals[frame.locals.length - 1] : frame.model.vars)
  );
}

function setEnv(frame: Frame, name: string, value: EnvEntry, cond: boolean): void {
  if (!frame.env || !isEgressKey(name)) return;
  write(frame.env, name, value, cond);
  if (isProxyUrlKey(name) && frame.touched) frame.touched.proxy = true;
}

function unquoteAlias(raw: string, frame: Frame): string {
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1);
  if (raw.startsWith('"') && raw.endsWith('"')) return raw.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
  return expandWord(raw, frame) ?? raw;
}

function filePath(raw: string | undefined, frame: Frame): string | null {
  const expanded = literalWord(raw, frame);
  if (!expanded || !path.isAbsolute(expanded)) return null;
  return expanded;
}

function parseFile(model: RcModel, file: string): ParsedFile | null {
  const text = model.deps.readFile(file);
  if (text == null) return null;
  const fish = model.family === "fish" || file.endsWith(".fish");
  return parseText(text, fish, path.basename(file) === "fish_variables");
}

type Declared = { cmd: string; args: string[] };

/** `export` / `typeset` / `declare` / `local` / `readonly` argument handling. */
function declare(frame: Frame, decl: Declared, cond: boolean, global: boolean): void {
  const flags = decl.args.filter((arg) => /^[-+][A-Za-z]+$/.test(arg)).join("");
  const exported = decl.cmd === "export" || /x/.test(flags);
  const local =
    !global || decl.cmd === "local" || ((decl.cmd === "typeset" || decl.cmd === "declare") && !/g/.test(flags));
  for (const arg of decl.args) {
    if (/^[-+][A-Za-z]+$/.test(arg)) continue;
    for (const word of braceAssignments(arg)) {
      const assign = splitAssign(word) ?? quotedAssign(word, frame);
      if (assign) {
        const value = assign.append ? DYN : valueOf(assign.raw, frame);
        setVar(frame, assign.name, value, cond, local && frame.locals.length > 0);
        if (exported || frame.model.exported.has(assign.name) || frame.env) {
          if (global && exported) frame.model.exported.add(assign.name);
          setEnv(frame, assign.name, value, cond);
        }
      } else if (exported && /^[A-Za-z_][A-Za-z0-9_]*$/.test(word)) {
        if (global) frame.model.exported.add(word);
        const current = lookup(frame, word);
        if (current !== undefined) setEnv(frame, word, current === null ? DYN : { lit: current }, cond);
      }
    }
  }
}

function unsetNames(frame: Frame, args: string[], cond: boolean): void {
  if (args.includes("-f")) return;
  for (const name of args) {
    if (name.startsWith("-")) continue;
    const owner = ownerScope(frame, name);
    if (cond) {
      if (owner.has(name) || lookup(frame, name) !== undefined) owner.set(name, DYN);
    } else if (frame.env) {
      owner.set(name, { lit: "" });
    } else {
      owner.delete(name);
      frame.model.exported.delete(name);
    }
    setEnv(frame, name, "unset", cond);
  }
}

/** Leading assignments, then the command (after `command` / `exec` …). */
function splitCommand(
  words: string[],
  frame: Frame,
): { assigns: Array<{ name: string; raw: string }>; cmd: string | null; rest: string[]; bypass: boolean; at: number } {
  const assigns: Array<{ name: string; raw: string }> = [];
  let i = 0;
  for (; i < words.length; i++) {
    const assign = splitAssign(words[i]);
    if (!assign) break;
    for (const word of braceAssignments(words[i])) {
      const each = splitAssign(word);
      if (each) assigns.push(each);
    }
  }
  let bypass = false;
  while (i < words.length) {
    const head = literalWord(words[i], frame);
    if (head === "command") {
      if ((words[i + 1] ?? "").startsWith("-")) return { assigns, cmd: "command", rest: [], bypass: true, at: i };
      bypass = true;
      i++;
      continue;
    }
    if (head && CMD_MODIFIERS.has(head)) {
      i++;
      continue;
    }
    break;
  }
  const cmd = i < words.length ? literalWord(words[i], frame) : null;
  return { assigns, cmd, rest: words.slice(i + 1), bypass, at: i };
}

// --- global (rc top level) -------------------------------------------------

function visitFile(model: RcModel, file: string, cond: boolean, depth: number, seen: Set<string>): void {
  if (seen.has(file) || seen.size >= MAX_FILES || depth > MAX_DEPTH) return;
  seen.add(file);
  const parsed = parseFile(model, file);
  if (!parsed) return;
  model.files++;
  runGlobal(parsed.nodes, { model, locals: [], depth, visiting: new Set() }, cond, seen);
}

function runGlobal(nodes: Node[], frame: Frame, outerCond: boolean, seen: Set<string>): void {
  const model = frame.model;
  for (const node of nodes) {
    if (node.kind === "fn") {
      model.functions.set(node.name, node.body);
      continue;
    }
    const cond = outerCond || node.cond;
    const { assigns, cmd, rest, bypass } = splitCommand(node.words, frame);
    if (cmd === null && assigns.length && rest.length === 0 && node.words.every((word) => splitAssign(word))) {
      for (const assign of assigns) {
        setVar(frame, assign.name, valueOf(assign.raw, frame), cond, false);
      }
      continue;
    }
    if (cmd && DECLARE_CMDS.has(cmd)) {
      declare(frame, { cmd, args: rest }, cond, true);
      continue;
    }
    if (cmd === "unset") {
      unsetNames(frame, rest, cond);
      continue;
    }
    if (cmd === "source" || cmd === ".") {
      const target = filePath(rest[0], frame);
      if (target) visitFile(model, target, cond, frame.depth + 1, seen);
      continue;
    }
    if (cmd && !bypass && model.functions.has(cmd) && frame.depth < MAX_DEPTH && !frame.visiting.has(cmd)) {
      // A function called at rc top level (`proxy_on`) runs in this shell.
      model.called.add(cmd);
      const visiting = new Set(frame.visiting).add(cmd);
      runGlobal(model.functions.get(cmd)!, { model, locals: [new Map(), ...frame.locals], depth: frame.depth + 1, visiting }, cond, seen);
      continue;
    }
    if (cmd === "alias") {
      for (const arg of rest) {
        const eq = arg.indexOf("=");
        if (arg.startsWith("-") || eq <= 0) continue;
        model.aliases.set(arg.slice(0, eq), unquoteAlias(arg.slice(eq + 1), frame));
      }
    }
    // Routing evidence not evaluated above (a proxy tool, `launchctl setenv`,
    // an alias through a proxy tool) cannot be reproduced.
    if (mentionsProxy([node])) model.mention = true;
  }
}

/** Functions never run at top level may still be run by hand before the
 * agent (`proxy_on; cursor-agent`): a proxy they set is evidence. One that
 * only unsets or reads proxies is not. */
function finishModel(model: RcModel): void {
  for (const [name, body] of model.functions) {
    if (!model.called.has(name) && mentionsProxy(body)) model.mention = true;
  }
}

function zshDir(model: RcModel): string | null {
  const value = model.vars.get("ZDOTDIR");
  if (!value) return model.home;
  if (!("lit" in value)) return null;
  const dir = value.lit.replace(/^~(?=\/|$)/, model.home);
  return path.isAbsolute(dir) ? dir : null;
}

function familyOf(shell: string | null | undefined): Family | null {
  const name = path.basename(shell ?? "");
  if (name === "zsh") return "zsh";
  if (name === "bash" || name === "sh" || name === "dash") return "bash";
  if (name === "fish") return "fish";
  return null;
}

function defaultLoginShell(): string | null {
  try {
    return os.userInfo().shell ?? null;
  } catch {
    return null;
  }
}

function newModel(family: Family, deps: ShellRcDeps): RcModel {
  return {
    home: deps.home ?? os.homedir(),
    family,
    functions: new Map(),
    aliases: new Map(),
    vars: new Map(),
    exported: new Set(),
    mention: false,
    called: new Set(),
    files: 0,
    deps: {
      home: deps.home ?? os.homedir(),
      readFile: deps.readFile ?? defaultReadFile,
      isScript: deps.isScript ?? defaultIsScript,
      listDir: deps.listDir ?? defaultListDir,
    },
  };
}

export type RcModels = { models: RcModel[]; primary: Family | null };

/** Every shell family's startup files, evaluated separately (zsh honours a
 * literal ZDOTDIR from ~/.zshenv). */
export function loadRcModels(deps: ShellRcDeps = {}): RcModels {
  const home = deps.home ?? os.homedir();
  const models: RcModel[] = [];
  const zsh = newModel("zsh", deps);
  const zshSeen = new Set<string>();
  visitFile(zsh, path.join(home, ".zshenv"), false, 0, zshSeen);
  const dir = zshDir(zsh);
  if (dir == null) zsh.mention = true;
  for (const name of [".zprofile", ".zshrc", ".zlogin"]) {
    visitFile(zsh, path.join(dir ?? home, name), false, 0, zshSeen);
  }
  models.push(zsh);
  const bash = newModel("bash", deps);
  const bashSeen = new Set<string>();
  for (const name of [".profile", ".bash_profile", ".bash_login", ".bashrc"]) {
    visitFile(bash, path.join(home, name), false, 0, bashSeen);
  }
  models.push(bash);
  const fish = newModel("fish", deps);
  const fishSeen = new Set<string>();
  const fishDir = path.join(home, ".config", "fish");
  visitFile(fish, path.join(fishDir, "fish_variables"), false, 0, fishSeen);
  for (const name of fish.deps.listDir(path.join(fishDir, "conf.d")).filter((f) => f.endsWith(".fish")).sort()) {
    visitFile(fish, path.join(fishDir, "conf.d", name), false, 0, fishSeen);
  }
  visitFile(fish, path.join(fishDir, "config.fish"), false, 0, fishSeen);
  models.push(fish);
  const shell = deps.loginShell !== undefined ? deps.loginShell : defaultLoginShell();
  const present = models.filter((model) => model.files > 0);
  for (const model of present) finishModel(model);
  return { models: present, primary: familyOf(shell) };
}

function sameEvidence(a: RcEgressEvidence, b: RcEgressEvidence): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "resolved" && b.kind === "resolved") {
    const keys = (env: Record<string, string>) => JSON.stringify(Object.entries(env).sort());
    return keys(a.env) === keys(b.env);
  }
  return true;
}

/** Login shell's evidence wins; otherwise families must agree. */
function combine(results: Array<{ family: Family; evidence: RcEgressEvidence }>, primary: Family | null): RcEgressEvidence {
  // The user's terminal runs the login shell: another shell's rc (a bash
  // profile left from before a zsh migration) never speaks for it.
  if (primary) return results.find((result) => result.family === primary)?.evidence ?? { kind: "none" };
  const some = results.filter((result) => result.evidence.kind !== "none");
  if (!some.length) return { kind: "none" };
  const first = some[0].evidence;
  return some.every((result) => sameEvidence(result.evidence, first)) ? first : { kind: "unresolved", reason: "conflict" };
}

// --- body (wrapper) --------------------------------------------------------

function evidenceFrom(env: Map<string, EnvEntry>): RcEgressEvidence {
  const out: Record<string, string> = {};
  for (const [key, value] of env) {
    if (value === "unset") continue;
    if (!("lit" in value)) {
      if (PROXY_KEYS.has(key)) return { kind: "unresolved", reason: "dynamic" };
      continue;
    }
    out[key] = value.lit;
  }
  return { kind: "resolved", env: out };
}

/** The env a terminal command sees before any wrapper: rc exports. */
function baselineEnv(model: RcModel): Map<string, EnvEntry> {
  const env = new Map<string, EnvEntry>();
  for (const name of model.exported) {
    const value = model.vars.get(name);
    if (value && isEgressKey(name)) env.set(name, value);
  }
  return env;
}

/** `env -u K A=B cmd …` → overrides, then the real command. */
function parseEnvCommand(
  words: string[],
  frame: Frame,
): { overrides: Array<[string, EnvEntry]>; cmd: string | null; rest: string[] } {
  const overrides: Array<[string, EnvEntry]> = [];
  let i = 0;
  while (i < words.length) {
    const word = literalWord(words[i], frame);
    if (word === "-u" || word === "--unset") {
      const name = literalWord(words[i + 1], frame);
      if (name) overrides.push([name, "unset"]);
      i += 2;
    } else if (word?.startsWith("--unset=")) {
      overrides.push([word.slice(8), "unset"]);
      i++;
    } else if (word === "-i" || word === "-" || word === "--ignore-environment") {
      for (const key of [...PROXY_KEYS, ...LOCALE_KEYS]) overrides.push([key, "unset"]);
      i++;
    } else if (word?.startsWith("-")) {
      i++;
    } else if (splitAssign(words[i])) {
      for (const each of braceAssignments(words[i])) {
        const assign = splitAssign(each);
        if (assign) overrides.push([assign.name, valueOf(assign.raw, frame)]);
      }
      i++;
    } else break;
  }
  return { overrides, cmd: literalWord(words[i], frame), rest: words.slice(i + 1) };
}

function withOverrides(frame: Frame, overrides: Array<[string, EnvEntry]>): Map<string, EnvEntry> {
  const env = new Map(frame.env);
  for (const [name, value] of overrides) if (isEgressKey(name)) env.set(name, value);
  return env;
}

function runScriptFile(frame: Frame, file: string, overrides: Array<[string, EnvEntry]>): RcEgressEvidence {
  const parsed = parseFile(frame.model, file);
  if (!parsed) return { kind: "none" };
  const touched = { proxy: overrides.some(([name]) => isProxyUrlKey(name)) || frame.touched!.proxy };
  const env = withOverrides(frame, overrides);
  // A script is a new shell: only exported variables cross over.
  const vars: Scope = new Map();
  for (const name of frame.model.exported) {
    const value = lookup(frame, name);
    if (value !== undefined) vars.set(name, value === null ? DYN : { lit: value });
  }
  for (const [name, value] of env) if (value !== "unset") vars.set(name, value);
  const model: RcModel = { ...frame.model, vars, functions: new Map() };
  const child: Frame = { model, locals: [new Map()], depth: frame.depth + 1, visiting: frame.visiting, env, touched };
  return runBody(parsed.nodes, child, false, true);
}

function runBody(nodes: Node[], frame: Frame, outerCond: boolean, outer: boolean): RcEgressEvidence {
  const model = frame.model;
  for (const node of nodes) {
    if (node.kind === "fn") {
      model.functions.set(node.name, node.body);
      continue;
    }
    const cond = outerCond || node.cond;
    let { assigns, cmd, rest, bypass } = splitCommand(node.words, frame);
    let overrides: Array<[string, EnvEntry]> = assigns.map((a) => [a.name, valueOf(a.raw, frame)]);
    if (cmd === null && assigns.length && node.words.every((word) => splitAssign(word))) {
      for (const assign of assigns) {
        const value = valueOf(assign.raw, frame);
        setVar(frame, assign.name, value, cond, false);
        setEnv(frame, assign.name, value, cond);
      }
      continue;
    }
    if (!cmd) {
      // Dynamic command word (`"$shim" …`): a launch when proxies changed.
      if (node.words.length && (frame.touched!.proxy || overrides.some(([name]) => isProxyUrlKey(name)))) {
        return evidenceFrom(withOverrides(frame, overrides));
      }
      continue;
    }
    if (cmd === "env") {
      const parsed = parseEnvCommand(rest, frame);
      overrides = [...overrides, ...parsed.overrides];
      cmd = parsed.cmd;
      rest = parsed.rest;
      bypass = true;
      // `env … command grok` / `env … exec claude`
      while (cmd === "command" || (cmd !== null && CMD_MODIFIERS.has(cmd))) {
        cmd = literalWord(rest[0], frame);
        rest = rest.slice(1);
      }
      if (!cmd) {
        if (overrides.some(([name]) => isProxyUrlKey(name)) || frame.touched!.proxy) {
          return evidenceFrom(withOverrides(frame, overrides));
        }
        continue;
      }
    }
    const base = path.basename(cmd);
    if (isProxyTool(base)) return { kind: "unresolved", reason: "proxy-wrapper" };
    if (DECLARE_CMDS.has(cmd)) {
      declare(frame, { cmd, args: rest }, cond, false);
      continue;
    }
    if (cmd === "unset") {
      unsetNames(frame, rest, cond);
      continue;
    }
    if (cmd === "source" || cmd === ".") {
      const target = filePath(rest[0], frame);
      if (!target || frame.depth >= MAX_DEPTH || frame.visiting.has(`file:${target}`)) continue;
      const parsed = parseFile(model, target);
      if (!parsed) continue;
      frame.visiting.add(`file:${target}`);
      const result = runBody(parsed.nodes, { ...frame, depth: frame.depth + 1 }, cond, false);
      if (result.kind !== "none") return result;
      continue;
    }
    if (cmd === "eval") {
      if (rest.some((word) => /proxy/i.test(word))) return { kind: "unresolved", reason: "dynamic" };
      continue;
    }
    if (cmd === "alias" || cmd === "unalias") continue;
    if (!bypass && frame.depth < MAX_DEPTH) {
      const fn = model.functions.get(cmd);
      if (fn && !frame.visiting.has(`fn:${cmd}`)) {
        frame.visiting.add(`fn:${cmd}`);
        const scope: Scope = new Map();
        const env = withOverrides(frame, overrides);
        const child: Frame = { ...frame, locals: [scope, ...frame.locals], depth: frame.depth + 1, env, touched: { proxy: frame.touched!.proxy } };
        const result = runBody(fn, child, cond, false);
        frame.visiting.delete(`fn:${cmd}`);
        if (result.kind !== "none") return result;
        // Same shell: the callee's non-local exports reach later commands;
        // its `local` variables and command-scoped prefixes do not.
        for (const [name, value] of env) {
          if (scope.has(name) || overrides.some(([key]) => key === name)) continue;
          if (frame.env!.get(name) === value) continue;
          frame.env!.set(name, value);
          if (isProxyUrlKey(name)) frame.touched!.proxy = true;
        }
        continue;
      }
      const alias = model.aliases.get(cmd);
      if (alias !== undefined && !frame.visiting.has(`alias:${cmd}`)) {
        frame.visiting.add(`alias:${cmd}`);
        const parsed = parseText(alias, model.family === "fish");
        const result = runBody(parsed.nodes, { ...frame, depth: frame.depth + 1 }, cond, false);
        if (result.kind !== "none") return result;
        continue;
      }
    }
    // A shell script it runs (`exec ~/.nexting/bin/launcher`, `sh script`).
    const scriptArg = ["sh", "bash", "zsh", "dash"].includes(base) ? rest.find((word) => !word.startsWith("-")) : undefined;
    const script = scriptArg !== undefined ? filePath(scriptArg, frame) : path.isAbsolute(cmd) ? cmd : null;
    if (script && !frame.visiting.has(`file:${script}`) && frame.depth < MAX_DEPTH && (scriptArg !== undefined || model.deps.isScript(script))) {
      frame.visiting.add(`file:${script}`);
      const result = runScriptFile(frame, script, overrides);
      if (result.kind !== "none") return result;
      continue;
    }
    if (NON_LAUNCH.has(base)) continue;
    // Any other command is a launch candidate: it sees this wrapper's env.
    if (frame.touched!.proxy || overrides.some(([name]) => isProxyUrlKey(name))) {
      return evidenceFrom(withOverrides(frame, overrides));
    }
  }
  if (outer && frame.touched!.proxy) return evidenceFrom(frame.env!);
  return { kind: "none" };
}

function analyzeWrapper(model: RcModel, nodes: Node[], name: string): RcEgressEvidence {
  const frame: Frame = {
    model,
    locals: [new Map()],
    depth: 0,
    visiting: new Set([`fn:${name}`, `alias:${name}`]),
    env: baselineEnv(model),
    touched: { proxy: false },
  };
  return runBody(nodes, frame, false, true);
}

function wrapperNodes(model: RcModel, command: string): Node[] | null {
  const fn = model.functions.get(command);
  if (fn) return fn;
  const alias = model.aliases.get(command);
  return alias === undefined ? null : parseText(alias, model.family === "fish").nodes;
}

const AGENT_COMMANDS: Record<string, string[]> = {
  claude: ["claude"],
  codex: ["codex"],
  cursor: ["cursor-agent", "agent"],
  grok: ["grok"],
  kimi: ["kimi"],
};

function nodeMentions(nodes: Node[], needles: string[]): boolean {
  return nodes.some((node) =>
    node.kind === "fn"
      ? nodeMentions(node.body, needles)
      : node.words.some((word) => needles.some((needle) => word.includes(needle))),
  );
}

export type RcWrapperOptions = {
  /** Claude provider routing: the wrapper is the rc function / alias whose
   * own body names the provider's settings file or base URL host. */
  providerNeedles?: string[];
};

function wrapperIn(model: RcModel, engine: string, options: RcWrapperOptions): RcEgressEvidence {
  if (options.providerNeedles) {
    const needles = options.providerNeedles.filter((needle) => needle.length >= 4);
    if (!needles.length) return { kind: "none" };
    const results: RcEgressEvidence[] = [];
    const candidates: Array<[string, Node[]]> = [
      ...model.functions,
      ...[...model.aliases].map(([name, text]): [string, Node[]] => [name, parseText(text, model.family === "fish").nodes]),
    ];
    for (const [name, nodes] of candidates) {
      if (!nodeMentions(nodes, needles)) continue;
      const result = analyzeWrapper(model, nodes, name);
      if (result.kind !== "none") results.push(result);
    }
    if (!results.length) return { kind: "none" };
    return results.every((result) => sameEvidence(result, results[0])) ? results[0] : { kind: "unresolved", reason: "conflict" };
  }
  for (const command of AGENT_COMMANDS[engine] ?? []) {
    const nodes = wrapperNodes(model, command);
    if (!nodes) continue;
    const result = analyzeWrapper(model, nodes, command);
    if (result.kind !== "none") return result;
  }
  return { kind: "none" };
}

/** How the user's terminal command for `engine` routes, from its wrapper. */
export function rcAgentWrapperEgress(
  engine: keyof typeof AGENT_COMMANDS,
  deps: ShellRcDeps | RcModels = {},
  options: RcWrapperOptions = {},
): RcEgressEvidence {
  const loaded = "models" in deps ? deps : loadRcModels(deps);
  return combine(
    loaded.models.map((model) => ({ family: model.family, evidence: wrapperIn(model, engine, options) })),
    loaded.primary,
  );
}

/** A proxy exported at rc top level applies to every terminal run. With
 * none resolved, any proxy mention in the rc is unresolved evidence. */
export function rcGlobalExportEgress(deps: ShellRcDeps | RcModels = {}): RcEgressEvidence {
  const loaded = "models" in deps ? deps : loadRcModels(deps);
  return combine(
    loaded.models.map((model) => {
      const env = baselineEnv(model);
      const proxied = [...env.keys()].some(isProxyUrlKey);
      const evidence: RcEgressEvidence = proxied
        ? evidenceFrom(env)
        : model.mention
          ? { kind: "unresolved", reason: "mention" }
          : { kind: "none" };
      return { family: model.family, evidence };
    }),
    loaded.primary,
  );
}

/** The Nexting-installed launcher desktop Codex runs through (CODEX_CLI_PATH),
 * including the user-owned egress file it sources. */
export function codexAppLinkEgress(deps: ShellRcDeps = {}): RcEgressEvidence {
  // The launcher is exec'd by the App, not by a terminal: no rc baseline.
  const model = newModel("zsh", deps);
  const file = path.join(bridgeStateDir(model.home), "bin", "codex-app-link");
  if (!model.deps.isScript(file)) return { kind: "none" };
  const parsed = parseFile(model, file);
  if (!parsed) return { kind: "none" };
  const frame: Frame = {
    model,
    locals: [new Map()],
    depth: 0,
    visiting: new Set([`file:${file}`]),
    env: new Map(),
    touched: { proxy: false },
  };
  return runBody(parsed.nodes, frame, false, true);
}

// ---------------------------------------------------------------------------
// Windows PowerShell profile (static `$env:NAME = 'literal'`)

const PS_PROFILES = [
  ["Documents", "PowerShell", "Microsoft.PowerShell_profile.ps1"],
  ["Documents", "PowerShell", "profile.ps1"],
  ["Documents", "WindowsPowerShell", "Microsoft.PowerShell_profile.ps1"],
  ["Documents", "WindowsPowerShell", "profile.ps1"],
];

/** Top-level `$env:HTTPS_PROXY = "…"` in the user's PowerShell profiles. A
 * proxy set dynamically, inside a function or block, or any other proxy
 * mention without a static value is unresolved. */
export function powershellProfileEgress(deps: ShellRcDeps = {}): RcEgressEvidence {
  const home = deps.home ?? os.homedir();
  const read = deps.readFile ?? defaultReadFile;
  const env = new Map<string, EnvEntry>();
  let mention = false;
  let any = false;
  for (const root of ["", "OneDrive"]) {
    for (const parts of PS_PROFILES) {
      const text = read(path.join(home, root, ...parts));
      if (text == null) continue;
      any = true;
      let depth = 0;
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.replace(/(^|\s)#.*$/, "").trim();
        if (/proxy/i.test(line)) mention = true;
        const set = /^\$env:([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+?)\s*;?$/i.exec(line);
        if (set && depth === 0) {
          const name = PROXY_KEYS.has(set[1]) || LOCALE_KEYS.has(set[1]) ? set[1] : set[1].toLowerCase();
          if (isEgressKey(name)) {
            const literal = /^'([^']*)'$/.exec(set[2]) ?? /^"([^"`$]*)"$/.exec(set[2]);
            if (/^\$null$/i.test(set[2])) env.set(name, "unset");
            else env.set(name, literal ? { lit: literal[1] } : DYN);
          }
        }
        const remove = /^Remove-Item\s+(?:-Path\s+)?Env:\\?([A-Za-z_][A-Za-z0-9_]*)/i.exec(line);
        if (remove && depth === 0 && isEgressKey(remove[1])) env.set(remove[1], "unset");
        for (const ch of line.replace(/'[^']*'|"(?:[^"`]|`.)*"/g, "")) {
          if (ch === "{") depth++;
          else if (ch === "}") depth = Math.max(0, depth - 1);
        }
      }
    }
  }
  if (!any) return { kind: "none" };
  if ([...env.entries()].some(([key, value]) => isProxyUrlKey(key) && value !== "unset")) return evidenceFrom(env);
  return mention ? { kind: "unresolved", reason: "mention" } : { kind: "none" };
}
