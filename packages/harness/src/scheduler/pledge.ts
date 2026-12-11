import { cleanScope } from "./planner.js";
import { ENGINE_NAME, isSchedulerEngine, type StepSize, type WorkOrder } from "./types.js";

export type BreachKind = "late" | "scope" | "check" | "you";

export type Pledge = {
  id: string;
  who: string;
  cwd: string;
  make: string;
  given: string[];
  madeAt: number;
  madeBy: "owner" | "next" | "you";
  status: "live" | "kept" | "dropped";
  breaches: Array<{ at: number; kind: BreachKind; text: string }>;
  revisions: Array<{ at: number; why: string; by: string }>;
  workId?: string;
  minutes?: number;
  by?: number;
  touch?: string[];
  keptAt?: number;
  usedMs?: number;
};

export type PledgeDraft = {
  make: string;
  minutes: number;
  given: string[];
  touch?: string[];
};

export type KeepRecord = {
  total: number;
  clean: number;
  late: number;
  ratio: number | null;
};

export function whoName(who: string): string {
  return isSchedulerEngine(who) ? ENGINE_NAME[who] : who;
}

function compactText(input: unknown, maxChars: number): string {
  if (input === null || input === undefined) return "";
  return String(input).replace(/\s+/g, " ").trim().slice(0, maxChars);
}

function extractItems(raw: unknown, maxItems: number, maxItemChars: number): string[] {
  const source: unknown[] = Array.isArray(raw)
    ? raw
    : typeof raw === "string" && raw.length > 0
      ? raw.split(/[,，;；\n]/)
      : [];
  const collected: string[] = [];
  for (const item of source) {
    const normalized = compactText(item, maxItemChars);
    if (normalized) collected.push(normalized);
    if (collected.length >= maxItems) break;
  }
  return collected;
}

export function cleanTouch(raw: unknown, workdir?: string): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const source: unknown[] = Array.isArray(raw)
    ? raw.slice(0, 40)
    : typeof raw === "string" && raw.length > 0
      ? raw.split(/[,，;；\n]/).slice(0, 40)
      : [];
  const deduped = new Set<string>();
  for (const entry of source) {
    const cleaned = cleanScope(entry, workdir);
    if (cleaned) deduped.add(cleaned);
    if (deduped.size >= 20) break;
  }
  return [...deduped];
}

export function refs(given: string[]): string[] {
  const seen = new Set<string>();
  for (const clause of given) {
    for (const hit of clause.matchAll(/(?<![a-z0-9])p(\d+)(?![a-z0-9])/gi)) {
      seen.add(`p${hit[1]!}`);
    }
  }
  return [...seen];
}

export type PledgePromptInput = {
  text: string;
  workdir: string;
  acts: string[];
  others: string;
  order?: WorkOrder;
  record?: string;
  again?: { said: string; before: string };
};

export function pledgePrompt(req: PledgePromptInput): string {
  const orderBlock = req.order
    ? [
        req.order.goal ? `目的：${req.order.goal}` : "",
        req.order.deliverable ? `做成什么样：${req.order.deliverable}` : "",
        `估计会动：${req.order.scope.join("、") || "（不改文件）"}`,
      ].filter(Boolean).join("\n")
    : "（没有）";

  const reopenSection = req.again
    ? `\n当时的承诺是：${req.again.before}\n用户看了结果后又说：${req.again.said}\n`
    : "";
  const historySection = req.record ? `\n守约记录：${req.record}` : "";

  return [
    "你将负责做这件事。动手之前先立一个承诺，不要改文件。",
    `交来的事：${req.text}`,
    `工作目录：${req.workdir}${reopenSection}`,
    `参考工单：\n${orderBlock}`,
    `节奏：${req.acts.join(" → ") || "一次做完"}`,
    `别人正在办的承诺：\n${req.others || "（没有）"}${historySection}`,
    '只输出 JSON：{"make":"让什么成真","minutes":分钟数,"touch":["相对路径"],"given":["前提"]}；做不了输出 {"cannot":"原因"}',
  ].join("\n");
}

export function parsePledge(raw: string, workdir?: string): PledgeDraft | { cannot: string } | null {
  const openBrace = raw.indexOf("{");
  const closeBrace = raw.lastIndexOf("}");
  if (openBrace < 0 || closeBrace < openBrace) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(openBrace, closeBrace + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const obj = parsed as Record<string, unknown>;
  if (typeof obj.cannot === "string" && obj.cannot.trim()) {
    return { cannot: compactText(obj.cannot, 120) };
  }

  const make = compactText(obj.make, 100);
  const minutes = Math.round(Number(obj.minutes));
  if (!make || !Number.isFinite(minutes) || minutes < 1) return null;

  const touch = cleanTouch(obj.touch, workdir);
  return {
    make,
    minutes: Math.min(minutes, 600),
    given: extractItems(obj.given, 4, 80),
    ...(touch !== undefined ? { touch } : {}),
  };
}

export function parseRevision(text: string): { why: string; minutes?: number } | null {
  const match = text.match(/^\s*改承诺\s*[:：]\s*(.+)$/m);
  if (!match) return null;
  const why = compactText(match[1], 160);
  const minMatch = why.match(/(\d+)\s*分钟/);
  const parsedMin = minMatch ? Math.min(600, Math.max(1, Number(minMatch[1]))) : undefined;
  return {
    why,
    ...(parsedMin !== undefined ? { minutes: parsedMin } : {}),
  };
}

function formatClockHm(epochMs: number): string {
  return new Date(epochMs).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function pledgeLine(pledge: Pledge, now: number): string {
  const deadlineSegment = pledge.by !== undefined
    ? `${formatClockHm(pledge.by)} 前${now > pledge.by && pledge.status === "live" ? "（已过）" : ""}`
    : pledge.minutes !== undefined
      ? `${pledge.minutes} 分钟内`
      : "";
  const touchSegment = pledge.touch === undefined
    ? ""
    : pledge.touch.length > 0
      ? `动 ${pledge.touch.join("、")}`
      : "不改文件";
  const givenSegment = pledge.given.length > 0 ? `前提：${pledge.given.join("；")}` : "";

  return [
    `${pledge.id} ${whoName(pledge.who)}`,
    pledge.make,
    deadlineSegment,
    touchSegment,
    givenSegment,
  ].filter(Boolean).join(" · ");
}

export function keepRecord(pledges: Iterable<Pledge>): Record<string, KeepRecord> {
  const summary: Record<string, KeepRecord> = {};
  const durationRatios = new Map<string, number[]>();

  for (const item of pledges) {
    if (item.status !== "kept" || item.madeBy !== "owner") continue;
    const bucket = (summary[item.who] ??= { total: 0, clean: 0, late: 0, ratio: null });
    bucket.total += 1;
    if (item.breaches.length === 0) bucket.clean += 1;
    if (item.breaches.some((b) => b.kind === "late")) bucket.late += 1;
    if (item.minutes && item.usedMs !== undefined) {
      let arr = durationRatios.get(item.who);
      if (!arr) {
        arr = [];
        durationRatios.set(item.who, arr);
      }
      arr.push(item.usedMs / (item.minutes * 60_000));
    }
  }

  for (const [actor, values] of durationRatios.entries()) {
    if (values.length < 2) continue;
    const sorted = [...values].sort((a, b) => a - b);
    summary[actor]!.ratio = sorted[Math.floor(sorted.length / 2)]!;
  }
  return summary;
}

export function recordText(rec?: KeepRecord): string {
  if (!rec || rec.total === 0) return "";
  const cleanClause = `立过 ${rec.total} 次承诺，${rec.clean === rec.total ? "都守住了" : `守住 ${rec.clean} 次`}`;
  const paceClause = rec.ratio !== null && (rec.ratio > 1.15 || rec.ratio < 0.6)
    ? `实际用时通常是承诺的 ${Math.round(rec.ratio * 100)}%`
    : "";
  return paceClause ? `${cleanClause}，${paceClause}` : cleanClause;
}

const STEP_SIZE_MINUTES: Record<StepSize, number> = { S: 10, M: 30, L: 60 };

export function fallbackDraft(opts: {
  title: string;
  text: string;
  sizes: StepSize[];
  order?: WorkOrder;
}): PledgeDraft {
  const targetMake = compactText(opts.order?.deliverable || opts.order?.goal || opts.title || opts.text, 160);
  const totalMinutes = opts.sizes.reduce((acc, sz) => acc + STEP_SIZE_MINUTES[sz], 0);
  return {
    make: targetMake,
    minutes: Math.max(10, totalMinutes),
    given: [],
    ...(opts.order ? { touch: opts.order.scope } : {}),
  };
}
