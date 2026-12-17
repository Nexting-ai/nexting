// How many tokens a piece of work is expected to use, where the one doing it is asked to explain, and where a
// person is asked. Nothing here is a fixed allowance: every number comes from the plan, from what the owner said
// it expects, and from what earlier work on this computer actually used.
//
// Three things are learned from the record, each pulled toward "no correction" while there is little of it:
//   - how this project's work compares with the starting figures for a plan of its shape;
//   - how far each agent's own figure has been from what it then used;
//   - how far above the estimate work usually ends (which sets where the owner is asked to explain).

export type PlannedStep = { size: "S" | "M" | "L" };

/** Tokens one planned step of each size has typically used, measured on recorded runs of small projects. */
export const STEP_START: Record<PlannedStep["size"], number> = { S: 15_000, M: 80_000, L: 400_000 };
/** A whole piece of work has typically used this many times its planned steps: planning, the pledge, the check, rework. */
export const WORK_OVERHEAD = 1.6;
/** With no record, work is taken to end within this many times the estimate (the same work run twice differs about this much). */
export const DEFAULT_STRETCH = 2;
export const MIN_STRETCH = 1.3;
export const MAX_STRETCH = 4;
/** A person is asked once the work has used this many times the first explain line. */
export const ASK_FACTOR = 3;
/** A person is never asked before the work has used this many times the starting figure for its plan. */
export const MIN_ASK_STARTS = 2;
/** The owner explains this many times; after that the next stop is the person. */
export const MAX_EXPLAINS = 2;
/** The owner may move its own line to at most this many times the line it just crossed. */
export const MAX_RAISE = 2;
/** How many earlier pieces of work count as much as the starting figure. */
const PRIOR_WEIGHT = 3;
const RECENCY = 0.93;
const STRETCH_TARGET = 0.8;
const STRETCH_MIN_SAMPLES = 5;
const STRETCH_WINDOW = 40;

export type PastWork = {
  project: string;
  owner?: string;
  at: number;
  used: number;
  /** It ran to the end. Work that was stopped only shows that it used at least this much. */
  finished: boolean;
  /** `planStart` of its plan. */
  start: number;
  /** What its owner said it expected. */
  self?: number;
  /** The estimate it was given. */
  typical?: number;
};

export type TokenEstimate = {
  typical: number;
  /** Past this the owner is asked why and what it now expects. */
  line: number;
  /** Past this a person is asked. */
  ask: number;
  /** The owner's own figure, before correction. */
  self?: number;
  /** What its figures have had to be multiplied by. */
  selfFactor?: number;
  from: "owner" | "history" | "start";
  /** Finished work in this project the estimate could look at. */
  similar: number;
  /** Finished work by this owner whose own figure could be compared with what it used. */
  compared: number;
  stretch: number;
};

const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

/** Estimates are rough: two figures say as much as is known. */
function twoFigures(value: number): number {
  if (!(value > 0)) return 0;
  const unit = 10 ** Math.max(0, Math.floor(Math.log10(value)) - 1);
  return Math.round(value / unit) * unit;
}

export function planStart(steps: readonly PlannedStep[]): number {
  let sum = 0;
  for (const step of steps) sum += STEP_START[step.size] ?? STEP_START.S;
  return Math.round(Math.max(STEP_START.S, sum) * WORK_OVERHEAD);
}

/** The mean of `logs`, newest first, pulled toward `toward` as if `toward` had been seen PRIOR_WEIGHT times. */
function pulledMean(logs: readonly number[], toward: number): { mean: number; weight: number } {
  let weight = 0;
  let sum = 0;
  let w = 1;
  for (const value of logs) {
    sum += w * value;
    weight += w;
    w *= RECENCY;
  }
  return { mean: (PRIOR_WEIGHT * toward + sum) / (PRIOR_WEIGHT + weight), weight };
}

const newestFirst = (rows: readonly PastWork[]): PastWork[] => [...rows].sort((a, b) => b.at - a.at);

/** How far above its estimate work has ended: the level 4 in 5 stayed under, or the default while the record is short. */
export function stretchFrom(past: readonly PastWork[]): number {
  const ratios: number[] = [];
  for (const row of newestFirst(past)) {
    if (!positive(row.typical) || !positive(row.used)) continue;
    const ratio = row.used / row.typical;
    // Stopped work counts only when it had already gone past the default: that much is known.
    if (!row.finished && ratio <= DEFAULT_STRETCH) continue;
    ratios.push(ratio);
    if (ratios.length >= STRETCH_WINDOW) break;
  }
  if (ratios.length < STRETCH_MIN_SAMPLES) return DEFAULT_STRETCH;
  ratios.sort((a, b) => a - b);
  const rank = Math.min(ratios.length, Math.ceil(STRETCH_TARGET * (ratios.length + 1)));
  return Math.min(MAX_STRETCH, Math.max(MIN_STRETCH, ratios[rank - 1]!));
}

/** What an agent's own figures have had to be multiplied by, and how many of them that rests on. */
export function selfFactorFor(owner: string | undefined, past: readonly PastWork[]): { factor: number; compared: number } {
  const logs = newestFirst(past)
    .filter(row => row.finished && row.owner === owner && positive(row.self) && positive(row.used))
    .map(row => Math.log(row.used / row.self!));
  const factor = Math.exp(pulledMean(logs, 0).mean);
  return { factor: Math.min(6, Math.max(0.5, factor)), compared: logs.length };
}

export function estimateTokens(input: {
  project: string;
  owner?: string;
  steps: readonly PlannedStep[];
  /** What the owner said it expects for the whole work. */
  self?: number;
  past: readonly PastWork[];
}): TokenEstimate {
  const start = planStart(input.steps);
  const finished = newestFirst(input.past).filter(row => row.finished && positive(row.used) && positive(row.start));
  const here = finished.filter(row => row.project === input.project);
  const everywhere = pulledMean(finished.map(row => Math.log(row.used / row.start)), 0);
  const project = pulledMean(here.map(row => Math.log(row.used / row.start)), everywhere.mean);
  const fromHistory = start * Math.exp(project.mean);

  const { factor, compared } = selfFactorFor(input.owner, input.past);
  const self = positive(input.self) ? input.self : undefined;
  let typical = fromHistory;
  let from: TokenEstimate["from"] = finished.length > 0 ? "history" : "start";
  if (self !== undefined) {
    // The owner's figure carries its weight plus one for each time it could be checked; this project's record
    // carries the work it holds. With no record the owner's figure stands alone.
    const ownWeight = PRIOR_WEIGHT + Math.min(compared, 6);
    const recordWeight = Math.min(project.weight, 6);
    typical = Math.exp((ownWeight * Math.log(self * factor) + recordWeight * Math.log(fromHistory)) / (ownWeight + recordWeight));
    from = "owner";
  }
  typical = twoFigures(typical);
  const stretch = stretchFrom(input.past);
  const line = twoFigures(typical * stretch);
  return {
    typical,
    line,
    // A figure far below what a plan of this shape starts at does not bring the person in early.
    ask: Math.max(line * ASK_FACTOR, start * MIN_ASK_STARTS),
    ...(self !== undefined ? { self, selfFactor: factor } : {}),
    from,
    similar: here.length,
    compared,
    stretch,
  };
}

/**
 * Where the explain line goes after the owner has said what it now expects for the whole work. It always moves
 * past what is already used, never more than MAX_RAISE times the line just crossed, and never past where a person is asked.
 */
export function raisedLine(input: { line: number; ask: number; used: number; expects?: number; explainedBefore?: number }): number {
  if ((input.explainedBefore ?? 0) >= MAX_EXPLAINS - 1) return input.ask;
  const floor = Math.max(input.line, input.used) * 1.2;
  const wanted = positive(input.expects) ? input.expects : input.used * 1.5;
  const ceiling = Math.max(input.line * MAX_RAISE, floor);
  return Math.round(Math.min(input.ask, Math.min(ceiling, Math.max(floor, wanted))));
}
