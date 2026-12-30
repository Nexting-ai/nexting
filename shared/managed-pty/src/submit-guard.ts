import {
  MANAGED_PTY_LIMITS,
  ManagedPtyError,
  type PromptAttachmentInput,
} from "./protocol.js";

/**
 * Semantic prompt writer, bracketed-paste framing, attachment path hygiene,
 * and SGR mouse reassembler, preserving the proven Claude Code / Ink TUI input
 * guards from `packages/bridge/cc-bridge`:
 *
 * 1. `createSubmitSafeWriter`: splits `text\r` so large multi-byte/CJK prompts
 *    don't trip paste-detection and swallow the submitting Enter keystroke.
 * 2. `buildSemanticPromptSteps` + `createPromptStepWriter`: frames multi-line
 *    prompts and raw file attachments safely with DEC Mode 2004 bracketed paste
 *    (stripping nested paste markers) and submits `\r` outside paste framing.
 * 3. `createMouseSeqGuard`: coalesces split `\x1b[<btn;col;rowM|m` SGR mouse
 *    sequences across stdin chunks so their tail never leaks into the composer.
 */

const SUBMIT_DELAY_MS = 150;
const INTER_SEGMENT_DELAY_MS = 30;
const DEFAULT_ATTACHMENT_DELAY_MS = 40;

export const BRACKETED_PASTE_START = "\x1b[200~";
export const BRACKETED_PASTE_END = "\x1b[201~";

const BRACKETED_PASTE_MARKER_RE = /\x1b\[20[01]~/g;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function sanitizeBracketedPastePayload(text: string): string {
  let current = text;
  while (true) {
    const next = current.replace(BRACKETED_PASTE_MARKER_RE, "");
    if (next === current) return next;
    current = next;
  }
}

export function wrapBracketedPaste(text: string): string {
  return `${BRACKETED_PASTE_START}${sanitizeBracketedPastePayload(text)}${BRACKETED_PASTE_END}`;
}

export function validatePromptAttachmentPath(rawPath: string): string {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    throw new ManagedPtyError(
      "invalid_attachment_path",
      "Attachment path must be a non-empty string",
    );
  }
  if (/[\0\r\n]/.test(rawPath)) {
    throw new ManagedPtyError(
      "invalid_attachment_path",
      "Attachment path must not contain NUL, CR, or LF characters",
    );
  }
  return rawPath;
}

export interface PromptWriteStep {
  data: string;
  delayBeforeMs?: number;
}

export function buildSemanticPromptSteps(opts: {
  text: string;
  attachments?: PromptAttachmentInput[];
  bracketedPaste: boolean;
  submit: boolean;
  submitDelayMs?: number;
  attachmentDelayMs?: number;
}): PromptWriteStep[] {
  const attachments = opts.attachments ?? [];
  if (attachments.length > MANAGED_PTY_LIMITS.maxAttachmentsPerPrompt) {
    throw new ManagedPtyError(
      "too_many_attachments",
      `Attachment count ${attachments.length} exceeds limit ${MANAGED_PTY_LIMITS.maxAttachmentsPerPrompt}`,
    );
  }

  const submitDelayMs = opts.submitDelayMs ?? SUBMIT_DELAY_MS;
  const attachmentDelayMs = opts.attachmentDelayMs ?? DEFAULT_ATTACHMENT_DELAY_MS;
  const steps: PromptWriteStep[] = [];

  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i]!;
    const validatedPath = validatePromptAttachmentPath(att.path);
    const style = att.style ?? "bracketed";
    let data: string;
    if (style === "at") {
      data = `@${validatedPath} `;
    } else if (opts.bracketedPaste) {
      data = `${wrapBracketedPaste(validatedPath)} `;
    } else {
      data = `${validatedPath} `;
    }
    const step: PromptWriteStep = { data };
    if (i > 0 && attachmentDelayMs > 0) {
      step.delayBeforeMs = attachmentDelayMs;
    }
    steps.push(step);
  }

  const hasAttachments = attachments.length > 0;

  if (opts.bracketedPaste) {
    if (opts.text.length > 0) {
      const normalized = opts.text.replace(/\r\n?/g, "\n");
      const step: PromptWriteStep = { data: wrapBracketedPaste(normalized) };
      if (hasAttachments && attachmentDelayMs > 0) {
        step.delayBeforeMs = attachmentDelayMs;
      }
      steps.push(step);
    }
    if (opts.submit) {
      const step: PromptWriteStep = { data: "\r" };
      if (steps.length > 0 && submitDelayMs > 0) {
        step.delayBeforeMs = submitDelayMs;
      }
      steps.push(step);
    }
    return steps;
  }

  let payload = opts.text;
  if (opts.submit && !payload.endsWith("\r")) {
    payload = `${payload}\r`;
  }
  if (payload.length === 0) {
    return steps;
  }

  if (payload === "\r") {
    const step: PromptWriteStep = { data: "\r" };
    if (hasAttachments && submitDelayMs > 0) {
      step.delayBeforeMs = submitDelayMs;
    }
    steps.push(step);
    return steps;
  }

  if (!payload.includes("\r")) {
    const step: PromptWriteStep = { data: payload };
    if (hasAttachments && attachmentDelayMs > 0) {
      step.delayBeforeMs = attachmentDelayMs;
    }
    steps.push(step);
    return steps;
  }

  const segments = payload.split("\r");
  let pendingDelay = hasAttachments ? attachmentDelayMs : 0;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg.length > 0) {
      const step: PromptWriteStep = { data: seg };
      if (pendingDelay > 0) {
        step.delayBeforeMs = pendingDelay;
      }
      steps.push(step);
      pendingDelay = 0;
    }
    if (i < segments.length - 1) {
      const crDelay = pendingDelay + submitDelayMs;
      const crStep: PromptWriteStep = { data: "\r" };
      if (crDelay > 0) {
        crStep.delayBeforeMs = crDelay;
      }
      steps.push(crStep);
      pendingDelay =
        i < segments.length - 2 || segments[segments.length - 1]!.length > 0
          ? INTER_SEGMENT_DELAY_MS
          : 0;
    }
  }

  return steps;
}

export function createPromptStepWriter(
  write: (data: string) => boolean | void | Promise<boolean | void>,
): (
  steps: readonly PromptWriteStep[],
  mayWrite?: () => boolean | Promise<boolean>,
) => Promise<boolean> {
  let chain: Promise<void> = Promise.resolve();
  return (
    steps: readonly PromptWriteStep[],
    mayWrite?: () => boolean | Promise<boolean>,
  ) => {
    const result = chain
      .then(async () => {
        const checkAllowed = async () => {
          const allowed = mayWrite?.() ?? true;
          return typeof allowed === "boolean" ? allowed : await allowed;
        };
        for (const step of steps) {
          if (step.delayBeforeMs && step.delayBeforeMs > 0) {
            if (!(await checkAllowed())) return false;
            await sleep(step.delayBeforeMs);
          }
          if (!(await checkAllowed())) return false;
          const res = await write(step.data);
          if (res === false) return false;
        }
        return true;
      })
      .catch(() => false);
    chain = result.then(() => undefined);
    return result;
  };
}

export function createSubmitSafeWriter(
  write: (data: string) => boolean | void | Promise<boolean | void>,
  delayMs = SUBMIT_DELAY_MS,
): (data: string, mayWrite?: () => boolean | Promise<boolean>) => Promise<boolean> {
  let chain: Promise<void> = Promise.resolve();
  return (data: string, mayWrite?: () => boolean | Promise<boolean>) => {
    const result = chain
      .then(async () => {
        const checkedWrite = async (chunk: string) => {
          const allowed = mayWrite?.() ?? true;
          if (!(typeof allowed === "boolean" ? allowed : await allowed)) return false;
          const res = await write(chunk);
          return res !== false;
        };
        if (data.length <= 1 || !data.includes("\r")) {
          return checkedWrite(data);
        }
        const segments = data.split("\r");
        for (let i = 0; i < segments.length; i++) {
          const seg = segments[i];
          if (seg && !(await checkedWrite(seg))) return false;
          if (i < segments.length - 1) {
            await sleep(delayMs);
            if (!(await checkedWrite("\r"))) return false;
            if (i < segments.length - 2 || segments[segments.length - 1]) {
              await sleep(INTER_SEGMENT_DELAY_MS);
            }
          }
        }
        return true;
      })
      .catch(() => false);
    chain = result.then(() => undefined);
    return result;
  };
}

const PARTIAL_MOUSE_TAIL = /\x1b\[<[0-9;]*$/;
const MAX_MOUSE_HOLD = 40;
const DEFAULT_MOUSE_FLUSH_MS = 50;

export interface MouseSeqGuard {
  push: (data: string) => void;
  flush: () => void;
}

export function createMouseSeqGuard(
  write: (data: string) => void,
  opts?: { flushMs?: number },
): MouseSeqGuard {
  const flushMs = opts?.flushMs ?? DEFAULT_MOUSE_FLUSH_MS;
  let pending = "";
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const flush = () => {
    clearTimer();
    if (pending) {
      const p = pending;
      pending = "";
      write(p);
    }
  };

  return {
    push(data) {
      if (!data) return;
      clearTimer();
      const combined = pending + data;
      pending = "";
      const match = combined.match(PARTIAL_MOUSE_TAIL);
      if (match && match[0].length <= MAX_MOUSE_HOLD) {
        pending = match[0];
        const head = combined.slice(0, combined.length - match[0].length);
        if (head) write(head);
        timer = setTimeout(flush, flushMs);
        return;
      }
      write(combined);
    },
    flush,
  };
}
