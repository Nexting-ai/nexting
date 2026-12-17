import {
  canonicalJsonStringify, planDeterministicExecutionV2, type ExecutionPlanV2, type StructuredIntentFrom03,
  type PlannerContextFromHost, type PlanningInputs,
} from "../portable/contracts-v2.js";
import path from "node:path";
import type { StepKind, StepSize, WorkOrder } from "./types.js";

export type ProposedStep = {
  act: string;
  kind: Exclude<StepKind, "plan">;
  size: StepSize;
  brief: string;
  inputs: number[];
  acceptance: string;
  byCode?: boolean;
};
export type Proposal = { title: string; steps: ProposedStep[]; order?: WorkOrder };
export type DefectEvidence = { failedStepId?: string; failingInput: string; expected: string; actual: string };
export type Verdict = { counterexample?: DefectEvidence; pass: boolean; problems: string[]; asks?: string[] };

const ALLOWED_PROPOSED_KINDS = new Set(["research", "code", "write", "review", "test", "external"]);
const ALLOWED_STEP_SIZES = new Set(["S", "M", "L"]);
export const MAX_STEPS = 6;

function normalizeTextItems(raw: unknown, maxItems: number, maxChars: number): string[] {
  const source = Array.isArray(raw) ? raw : typeof raw === "string" && raw ? [raw] : [];
  const result: string[] = [];
  for (const item of source) {
    const collapsed = String(item ?? "").replace(/\s+/g, " ").trim();
    if (!collapsed) continue;
    result.push(collapsed.length > maxChars ? `${collapsed.slice(0, maxChars - 1)}…` : collapsed);
    if (result.length >= maxItems) break;
  }
  return result;
}

export function cleanScope(entry: unknown, workdir?: string): string | null {
  if (typeof entry !== "string" && typeof entry !== "number") return null;
  let normalized = String(entry).replace(/\\/g, "/");
  if (!normalized || !normalized.trim() || normalized.length > 200 || /[\0\r\n]/.test(normalized)) return null;
  // A sentence is not a path: a model that explains the scope in prose must not have that prose treated as a file.
  if (/[。，；：、！？]/.test(normalized)) return null;
  const trimmedLead = normalized.trimStart();
  if (trimmedLead.startsWith("~") || /^[a-z]:/i.test(trimmedLead)) return null;
  if (normalized.startsWith("/")) {
    if (!workdir) return null;
    const relative = path.relative(workdir, normalized);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
    normalized = relative.split(path.sep).join("/");
  }
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  normalized = normalized.replace(/\/+$/, "");
  if (!normalized || normalized === ".") return "**";
  const segments = normalized.split("/");
  return segments.some(seg => !seg || seg === "." || seg === "..") ? null : segments.join("/");
}

export function parseOrder(rawOrder: unknown, workdir?: string): WorkOrder | null {
  if (!rawOrder || typeof rawOrder !== "object" || Array.isArray(rawOrder)) return null;
  const fields = rawOrder as Record<string, unknown>;
  const goal = normalizeTextItems(fields.goal, 1, 120)[0] ?? "";
  const deliverable = normalizeTextItems(fields.deliverable, 1, 200)[0] ?? "";
  const done = normalizeTextItems(fields.done, 6, 120);
  if (!goal && !deliverable && done.length === 0) return null;
  const askWhen = normalizeTextItems(fields.askWhen, 5, 100);
  const dedupedScope: string[] = [];
  if (Array.isArray(fields.scope)) {
    for (const candidate of fields.scope.slice(0, 40)) {
      const cleaned = cleanScope(candidate, workdir);
      if (cleaned && !dedupedScope.includes(cleaned)) {
        dedupedScope.push(cleaned);
        if (dedupedScope.length >= 20) break;
      }
    }
  }
  return { goal, deliverable, done, scope: dedupedScope, askWhen };
}

export function withReview(proposal: Proposal, indexOffset = 0, collaboration?: StructuredIntentFrom03["explicitCollaboration"]): Proposal {
  // Explicit read-only single-step small lookups (scope: []) skip an extra independent review step
  // so quick questions do not pay double coordination latency and tokens.
  if (
    !collaboration && proposal.order
    && proposal.order.scope.length === 0
    && proposal.steps.length === 1
    && proposal.steps[0]!.size === "S"
    && proposal.steps[0]!.kind === "research"
  ) {
    return proposal;
  }
  let targetIdx = -1;
  for (let i = 0; i < proposal.steps.length; i++) {
    const kind = proposal.steps[i]!.kind;
    if (kind !== "review" && kind !== "external") targetIdx = i;
  }
  if (targetIdx < 0) return proposal;
  for (let i = targetIdx + 1; i < proposal.steps.length; i++) {
    if (proposal.steps[i]!.kind === "review") return proposal;
  }
  const insertPos = targetIdx + 1;
  const bumpDeps = (deps: number[]) => deps.map(dep => (dep >= indexOffset + insertPos ? dep + 1 : dep));
  const injectedReview: ProposedStep = {
    act: "独立审查",
    kind: "review",
    size: "S",
    brief: "对照工单检查交付物、完成标准与改动范围。",
    inputs: [indexOffset + targetIdx],
    acceptance: "按工单逐条给出结论",
    byCode: true,
  };
  const head = proposal.steps.slice(0, insertPos).map(st => ({ ...st, inputs: bumpDeps(st.inputs) }));
  const tail = proposal.steps.slice(insertPos).map(st => ({ ...st, inputs: bumpDeps(st.inputs) }));
  return { ...proposal, steps: [...head, injectedReview, ...tail] };
}

export function parseProposal(rawText: string, indexOffset = 0, workdir?: string): Proposal {
  const openBrace = rawText.indexOf("{");
  const closeBrace = rawText.lastIndexOf("}");
  if (openBrace < 0 || closeBrace < openBrace) throw new Error("规划结果里没有 JSON");
  const parsed = JSON.parse(rawText.slice(openBrace, closeBrace + 1));
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.steps) || parsed.steps.length === 0) {
    throw new Error("规划结果没有步骤");
  }
  const normalizedSteps: ProposedStep[] = parsed.steps.slice(0, MAX_STEPS).map((entry: unknown, idx: number) => {
    const obj = entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as Record<string, unknown>) : {};
    const kindVal = typeof obj.kind === "string" && ALLOWED_PROPOSED_KINDS.has(obj.kind) ? obj.kind : "research";
    const sizeVal = typeof obj.size === "string" && ALLOWED_STEP_SIZES.has(obj.size) ? obj.size : "M";
    const actVal = typeof obj.act === "string" && obj.act.trim() ? obj.act.trim().slice(0, 40) : `第 ${idx + 1} 步`;
    const briefVal = typeof obj.brief === "string" ? obj.brief.slice(0, 4000) : actVal;
    const accVal = typeof obj.acceptance === "string" ? obj.acceptance.slice(0, 600) : "";
    const deps = Array.isArray(obj.inputs)
      ? obj.inputs.filter((n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n < indexOffset + idx)
      : [];
    return {
      act: actVal,
      kind: kindVal as ProposedStep["kind"],
      size: sizeVal as StepSize,
      brief: briefVal,
      acceptance: accVal,
      inputs: deps,
    };
  });
  const parsedOrder = parseOrder(parsed.order, workdir);
  const rawTitle = typeof parsed.title === "string" ? parsed.title.trim().slice(0, 30) : "";
  return {
    title: rawTitle || normalizedSteps[0]!.act,
    steps: normalizedSteps,
    ...(parsedOrder ? { order: parsedOrder } : {}),
  };
}

export function orderText(order: WorkOrder | undefined, workText: string): string {
  if (!order) return `整件事：${workText}`;
  const sections: string[] = [`整件事：${workText}`, "工单："];
  if (order.goal) sections.push(`目的：${order.goal}`);
  if (order.deliverable) sections.push(`做成什么样：${order.deliverable}`);
  if (order.done.length > 0) sections.push(`怎样算完成：\n${order.done.map(item => `- ${item}`).join("\n")}`);
  sections.push(`会动的文件：${order.scope.length > 0 ? order.scope.join("、") : "（不改文件）"}`);
  if (order.askWhen.length > 0) sections.push(`需要你定的边界：\n${order.askWhen.map(item => `- ${item}`).join("\n")}`);
  return sections.join("\n");
}

export const planPrompt = (text: string, cwd: string): string =>
  `你是规划员。用户交来一件事，你写一张工单再拆成步骤，不要改文件。\n这件事：${text}\n工作目录：${cwd}\n规则：最多 ${MAX_STEPS} 步；不用排 review；离开本机的动作 kind 填 external；scope 只填会改动的文件或目录相对工作目录的路径，一项一个路径，不写说明，不改文件就填 []；只输出 JSON：{"title":"","order":{"goal":"","deliverable":"","done":[""],"scope":[""],"askWhen":[""]},"steps":[{"act":"","kind":"research|code|write|review|test|external","size":"S|M|L","brief":"","inputs":[],"acceptance":""}]}`;

export const stepBrief = (ctx: {
  fullDelivery?: boolean;
  kind?: string;
  workText: string;
  act: string;
  brief: string;
  acceptance: string;
  workdir: string;
  inputs: { n: number; who: string; act: string; out: string }[];
  order?: WorkOrder;
  pledge?: string;
  others?: string;
  /** This agent cannot run commands in this step (no sandbox for it); asking for one ends its turn. */
  noCommands?: "read" | "write";
}): string => {
  const commandRule = ctx.noCommands === "write"
    ? "\n这一步只能读写文件，不能运行任何命令或测试（会被拒绝并中断）。不要尝试运行；测试会另外安排能跑命令的 Agent 来跑。"
    : ctx.noCommands === "read"
      ? "\n这一步只读：只能打开和搜索文件，不能运行任何命令（会被拒绝并中断），也不能改文件。需要命令才能确认的，写明还需要确认什么。"
      : "";
  const pledgeSection = ctx.pledge
    ? `\n你立的承诺（系统按它核对）：${ctx.pledge}\n守不住时单独写一行「改承诺：总共要多少分钟或改成什么，以及原因」。`
    : "";
  const peerSection = ctx.others ? `\n别人正在办的承诺：\n${ctx.others}` : "";
  const priorSection = ctx.inputs.length > 0
    ? `\n前序结果：\n${ctx.inputs.map(x => `- 第 ${x.n} 步（${x.who}，${x.act}）：${x.out}`).join("\n")}`
    : "";
  return `你是负责人，只做当前一步。\n\n${orderText(ctx.order, ctx.workText)}${pledgeSection}${peerSection}\n\n这一步：${ctx.act}\n要求：${ctx.brief}\n标准：${ctx.acceptance || "按要求完成"}${priorSection}${commandRule}\n工作目录：${ctx.workdir}\n${ctx.fullDelivery ? "按要求直接输出完整交付正文，保留原格式，不附加摘要或交回行。" : "最后一行写：交回：一句话说结果"}`;
};

export const reviewBrief = (ctx: {
  workText: string;
  act: string;
  brief: string;
  acceptance: string;
  workdir: string;
  order?: WorkOrder;
  handBacks: { n: number; who: string; act: string; out: string; report?: string }[];
  changed: string[];
  pledge?: string;
  previous?: string[];
}): string => {
  const prevIssues = ctx.previous?.length ? `\n复查上次问题：\n${ctx.previous.map(p => `- ${p}`).join("\n")}\n` : "";
  const ownerPledge = ctx.pledge ? `\n负责人承诺：${ctx.pledge}` : "";
  const handbackLines = ctx.handBacks.length > 0
    ? ctx.handBacks.map(x => `- 第 ${x.n} 步（${x.who}，${x.act}）：${x.out}${x.report && x.report.trim() !== x.out ? `\n  ${x.report.trim()}` : ""}`).join("\n")
    : "（没有）";
  return `你是检查员，独立审查交付物，只检查不改文件。本步只能读文件，不能运行命令或测试：读代码核对，测试结果以负责人交回和系统记录为准，认为必须重跑才能确认的写进问题里。${prevIssues}\n${orderText(ctx.order, ctx.workText)}${ownerPledge}\n这一步：${ctx.act}\n要求：${ctx.brief}\n负责人交回：\n${handbackLines}\n改动的文件（系统记录）：\n${ctx.changed.join("\n") || "（没有改文件）"}\n工作目录：${ctx.workdir}\n独立推演边界输入，不采信自报通过。若发现反例，逐行给出 failingInput、expected、actual 三个字段及其值，用冒号分隔。回复格式：第一行「结论：通过」或「结论：不通过」，问题以「- 」开头，需用户拍板的写「需要你定：……」，最后一行「交回：……」`;
};

const HEADER_LABEL_RE = /^(?:结论|检查结论|verdict|result|conclusion)\s*[:：]/i;
const BARE_DECISION_RE = /^(不通过|未通过|没通过|通过|不合格|合格|pass(?:ed)?|fail(?:ed)?)[。.!！]?$/i;
const LABELED_DECISION_RE = /^(?:结论|检查结论|verdict|result|conclusion)?\s*[:：]?\s*(不通过|未通过|没通过|通过|不合格|合格|pass(?:ed)?|fail(?:ed)?)/i;

export function parsePrompt(text: string): DefectEvidence | undefined {
  const render = (v: unknown) => typeof v === "string" ? v : canonicalJsonStringify(v);
  function evidence(value: unknown): DefectEvidence | undefined {
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = evidence(item);
        if (found) return found;
      }
    } else if (value && typeof value === "object") {
      const row = value as Record<string, unknown>;
      if ("failingInput" in row && "expected" in row && "actual" in row &&
          canonicalJsonStringify(row.expected) !== canonicalJsonStringify(row.actual))
        return { ...(typeof row.failedStepId === "string" && { failedStepId: row.failedStepId }), failingInput: render(row.failingInput), expected: render(row.expected), actual: render(row.actual) };
      return evidence(row.counterexamples ?? row.counterexample);
    }
  }
  const records: unknown[] = [];
  const block = text.match(/^\s*[[{][\s\S]*[\]}]\s*$/m)?.[0] ?? "";
  for (const candidate of [text, block, ...Array.from(text.matchAll(/\x60{3}(?:json)?\s*([\s\S]*?)\x60{3}/gi), m => m[1]), ...text.split(/\r?\n/)]) {
    if (!/^\s*[[{]/.test(candidate)) continue;
    try {
      const parsed = JSON.parse(candidate);
      records.push(...(Array.isArray(parsed) ? parsed : [parsed]));
    } catch { /* a prose line */ }
  }
  let row: Record<string, unknown> = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = line.replace(/\*\*|\x60/g, "").trim().match(/^[-*]?\s*(failedStepId|failingInput|expected|actual)\s*[:：=]\s*(.+)$/);
    if (!match) { records.push(row); row = {}; continue; }
    const [, key, raw] = match;
    if (key in row) { records.push(row); row = {}; }
    try { row[key] = JSON.parse(raw); } catch { row[key] = raw; }
  }
  records.push(row);
  const valid = records.map(evidence).filter((item): item is DefectEvidence => !!item);
  return valid.find(item => item.failedStepId?.trim()) ?? valid[0];
}

export function parseVerdict(rawReply: string): Verdict | null {
  const counterexample = parsePrompt(rawReply);
  if (counterexample) return { pass: false, problems: [JSON.stringify(counterexample)], counterexample };
  const splitPrepared = rawReply
    .replace(/(?<!^|\n)\s*((?:检查)?结论\s*[:：]|交回\s*[:：])/g, "\n$1")
    .split(/\r?\n/)
    .map(row => row.replace(/\*\*|`/g, "").replace(/^[#>\s]+/, "").trim());

  for (let rowIdx = 0; rowIdx < splitPrepared.length; rowIdx++) {
    const candidate = splitPrepared[rowIdx]!;
    if (!candidate) continue;
    const hasHeader = HEADER_LABEL_RE.test(candidate);
    const matched = candidate.match(LABELED_DECISION_RE);
    if (!matched || (!hasHeader && !BARE_DECISION_RE.test(candidate))) continue;

    const token = matched[1]!.toLowerCase();
    let passed = !(/^(?:不|未|没)/.test(token) || token.startsWith("fail"));
    const blockingItems: string[] = [];
    const userQuestions: string[] = [];
    const trailingNotes: string[] = [];
    let sawAdvisoryOnly = false;

    for (let nextIdx = rowIdx + 1; nextIdx < splitPrepared.length; nextIdx++) {
      const textLine = splitPrepared[nextIdx]!;
      if (/^交回[:：]/.test(textLine)) break;
      if (!textLine) continue;
      const bulletMatch = textLine.match(/^(?:[-•·*]|\d+[.、)]|（?\d+）)\s*(.+)/);
      const content = (bulletMatch ? bulletMatch[1]! : textLine).trim();
      if (/^建议\s*[:：]/.test(content)) {
        sawAdvisoryOnly = true;
        continue;
      }
      const questionMatch = content.match(/^需要你定\s*[:：]\s*(.+)/);
      if (questionMatch?.[1]) {
        userQuestions.push(questionMatch[1].slice(0, 300));
      } else if (bulletMatch) {
        blockingItems.push(content.slice(0, 300));
      } else {
        trailingNotes.push(textLine.slice(0, 300));
      }
    }

    if (!passed && blockingItems.length === 0) {
      if (userQuestions.length > 0 || (sawAdvisoryOnly && trailingNotes.length === 0)) {
        passed = true;
      } else {
        blockingItems.push(...trailingNotes.slice(0, 5));
      }
    }

    const cappedProblems = blockingItems.slice(0, 20);
    return userQuestions.length > 0
      ? { pass: passed, problems: cappedProblems, asks: userQuestions }
      : { pass: passed, problems: cappedProblems };
  }
  return null;
}

export const verdictRetryPrompt = (previous: string): string =>
  `你上一条回复没有按格式给出检查结论。请只重写结论（第一行「结论：通过」或「结论：不通过」，问题以 - 开头）：\n${previous.slice(0, 3000)}`;

export function handBack(text: string): string {
  const match = text.match(/交回[:：]\s*(.+)/);
  const summary = (match ? match[1]! : text).replace(/\s+/g, " ").trim();
  return summary.length > 120 ? `${summary.slice(0, 119)}…` : summary;
}

export type HostPlanningRequest = {
  intent: StructuredIntentFrom03;
  context: PlannerContextFromHost;
  inputs?: PlanningInputs;
};

export function planFromHost(request: HostPlanningRequest, workspaceDir: string, now: number): ExecutionPlanV2 {
  return planDeterministicExecutionV2(request.intent, request.context, now, { ...request.inputs, workspaceDir });
}

export function proposalFromPlan(plan: ExecutionPlanV2): Proposal {
  const active = plan.steps.filter(s => s.cancelledInRevision === undefined);
  const indices = new Map(active.map((s, i) => [s.index, i]));
  return {
    title: plan.title,
    order: { ...plan.workOrder, scope: [...plan.workOrder.scope], done: [...plan.workOrder.done], askWhen: [...plan.workOrder.askWhen] },
    steps: active.map(s => ({
      act: s.act, kind: s.kind, size: s.size,
      brief: [s.brief, ...s.hardConstraints, ...s.forbiddenActions.map(a => "禁止 " + a)].join("\n"),
      acceptance: s.acceptanceCriteria.join("\n"), inputs: s.inputs.map(i => indices.get(i)!),
    })),
  };
}
