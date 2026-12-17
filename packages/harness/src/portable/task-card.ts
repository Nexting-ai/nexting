// What a piece of work looks like to the user, decided once for every interface.
//
// A page, a desktop app and a phone app each draw a card for a piece of work. If each worked out for itself
// which line to show and which button is live, they would drift apart. So this module says it once: given the
// work and the scheduler's state, here are the lines and the actions. An interface only draws what it is given
// and sends back the command named on the action it was given.

import { ENGINE_NAME, type Prefs, type SchedulerEngineId } from "./engines.js";

/** The fields of a piece of work the card is made from. The scheduler's own `Work` has all of them. */
export type CardWork = {
  id: string;
  text: string;
  title: string;
  status: "planning" | "planned" | "running" | "queued" | "waiting_you" | "done" | "failed" | "cancelled";
  go: boolean;
  matterId?: string;
  matterRevision?: number;
  clarificationQuestions?: readonly string[];
  executionPlan?: { matterId: string; matterRevision: number; clarificationQuestions?: readonly string[] };
  report?: { text: string };
  owner?: SchedulerEngineId;
  ownerWhy?: string;
  error?: string;
  routeRating?: "up" | "down";
  routeWant?: SchedulerEngineId;
  steps: readonly { act: string; kind: string; status: string; live?: string; out?: string; changed?: readonly string[]; superseded?: boolean }[];
};
type Work = CardWork;

export type TaskCardCommand =
  | { type: "go"; workId: string }
  | { type: "cancel"; workId: string }
  | { type: "follow_up"; workId: string; matterId?: string; matterRevision?: number }
  | { type: "give"; workId: string; to: SchedulerEngineId }
  | { type: "rate"; workId: string; rating: "up" | "down" | null; want?: SchedulerEngineId };

export type TaskCardAgent = { id: SchedulerEngineId; name: string };

export type TaskCard = {
  workId: string;
  title: string;
  status: Work["status"];
  /** Who it was given to and why; absent until an owner is named. */
  owner?: { id: SchedulerEngineId; name: string; why: string };
  error?: string;
  /** While it is not finished: each step and where it stands. */
  steps: { act: string; state: "done" | "working" | "failed" | "waiting"; live?: string }[];
  /** Once finished: what the owner handed back and the files it changed. */
  result?: { text: string; changed: string[] };
  /** The plan is ready and waits for the user's go. */
  go?: TaskCardCommand;
  cancel?: TaskCardCommand;
  followUp?: TaskCardCommand;
  /** Hand it to another agent: one command per agent it could go to. */
  giveTo: (TaskCardAgent & { command: TaskCardCommand })[];
  /** The user's say on who it was given to (not on the result). Present once it is finished and has an owner. */
  rating?: {
    value?: "up" | "down";
    up: TaskCardCommand;
    down: TaskCardCommand;
    /** After a thumbs down: who they would rather have had; `chosen` marks the one already named. */
    wantChoices: (TaskCardAgent & { chosen: boolean; command: TaskCardCommand })[];
    want?: TaskCardAgent;
  };
};

const LIVE = new Set<Work["status"]>(["planning", "planned", "running", "queued", "waiting_you"]);

/**
 * The card for one piece of work. `canAct` is false when the interface may only look (not connected, a command is
 * in flight); `dryrun` when the scheduler only rehearses. Actions that would do nothing are left out, not disabled:
 * an interface never has to know the rules.
 */
export function taskCard(work: Work, state: { prefs: Prefs; mode: "dryrun" | "confirm" | "auto"; canAct: boolean }): TaskCard {
  const mayRun = state.canAct && state.mode !== "dryrun";
  const others: TaskCardAgent[] = state.prefs.order
    .filter((id) => id !== work.owner && !state.prefs.off.includes(id))
    .map((id) => ({ id, name: ENGINE_NAME[id] }));
  const steps = work.steps.filter((s) => s.kind !== "gate" && !s.superseded);
  const done = work.status === "done";
  const last = done ? [...steps].reverse().find((s) => s.kind !== "review" && s.out) : undefined;

  const card: TaskCard = {
    workId: work.id,
    title: work.title || work.text,
    status: work.status,
    ...(work.owner ? { owner: { id: work.owner, name: ENGINE_NAME[work.owner], why: work.ownerWhy ?? "" } } : {}),
    ...(work.error ? { error: work.error } : {}),
    steps: done ? [] : steps.map((s) => ({
      act: s.act,
      state: s.status === "done" ? "done" : s.status === "run" ? "working" : s.status === "failed" ? "failed" : "waiting",
      ...(s.status === "run" && s.live ? { live: s.live } : {}),
    })),
    ...(last?.out ? { result: { text: work.report?.text ?? last.out, changed: [...new Set(steps.flatMap((s) => s.changed ?? []))] } } : {}),
    giveTo: [],
  };

  if (work.status === "planned" && !work.go && mayRun) card.go = { type: "go", workId: work.id };
  if (LIVE.has(work.status) && state.canAct) card.cancel = { type: "cancel", workId: work.id };
  const { matterId, matterRevision, clarificationQuestions } = work.executionPlan ?? work;
  if ((done || (matterId && ["running", "waiting_you", "planned", "queued"].includes(work.status)) || (work.status === "waiting_you" && clarificationQuestions?.length)) && mayRun)
    card.followUp = { type: "follow_up", workId: work.id, ...(matterId && { matterId, matterRevision }) };
  if (!matterId && work.owner && mayRun && work.status !== "cancelled" && work.status !== "failed") {
    card.giveTo = others.map((a) => ({ ...a, command: { type: "give", workId: work.id, to: a.id } }));
  }
  if (done && work.owner && state.canAct) {
    const value = work.routeRating;
    const want = value === "down" && work.routeWant ? { id: work.routeWant, name: ENGINE_NAME[work.routeWant] } : undefined;
    card.rating = {
      ...(value ? { value } : {}),
      // Tapping the thumb that is already on takes the rating back.
      up: { type: "rate", workId: work.id, rating: value === "up" ? null : "up" },
      down: { type: "rate", workId: work.id, rating: value === "down" ? null : "down" },
      wantChoices: value === "down"
        ? others.map((a) => ({ ...a, chosen: a.id === work.routeWant, command: { type: "rate", workId: work.id, rating: "down", ...(a.id === work.routeWant ? {} : { want: a.id }) } }))
        : [],
      ...(want ? { want } : {}),
    };
  }
  return card;
}
