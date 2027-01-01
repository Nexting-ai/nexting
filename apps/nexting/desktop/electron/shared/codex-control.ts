export const codexProfiles = [":read-only", ":workspace", ":danger-full-access"] as const;
export type CodexProfile = typeof codexProfiles[number];
export type CodexSpeed = { id: string; name?: string };
export type CodexModel = {
  model: string;
  label: string;
  /** The slider only ever contains ordinary efforts, in the owner's order. */
  efforts: string[];
  defaultEffort?: string;
  persistent: boolean;
  serviceTiers: CodexSpeed[];
  tiersByEffort?: Record<string, string[]>;
};
export type CodexSelection = { model: string; effort?: string; serviceTier?: string };
export type CodexActive = CodexSelection & {
  turnId: string;
  startedAt?: number;
  sleeping?: { id: string; wakeAt?: number };
  waiting?: boolean;
};
export type CodexOutcome = {
  requestId: string;
  next: "saved" | "unchanged" | "unknown" | "rejected";
  active?: "accepted" | "ended" | "unknown" | "rejected";
  turnId?: string;
};
export type CodexLive = CodexSelection & {
  epoch: string;
  profile?: CodexProfile;
  reviewer?: "user" | "auto_review";
  reviewers: string[];
  turnId?: string;
  active?: CodexActive;
  canUpdateActive?: boolean;
  outcome?: CodexOutcome;
  models: CodexModel[];
  profiles: CodexProfile[];
};
export type CodexEdit = Partial<CodexSelection>;
export type CodexSettingsUpdate = {
  epoch: string;
  requestId: string;
  patch: CodexEdit;
} & ({ action: "update" } | { action: "update_active_and_next"; turnId: string });

export type CodexControl =
  | { action: "inspect" }
  | CodexSettingsUpdate
  | { action: "model"; epoch: string; model: string; effort: string; turnId?: string; priority?: boolean }
  | { action: "permissions"; epoch: string; profile: CodexProfile; reviewer?: "user" | "auto_review"; confirmed?: boolean }
  | { action: "interrupt"; epoch: string; turnId: string };

export function codexSpeeds(model: CodexModel, effort?: string) {
  if (!model.tiersByEffort) return model.serviceTiers;
  const target = effort ?? model.defaultEffort;
  if (!target || (effort == null && !model.efforts.includes(target)))
    return model.serviceTiers.filter(t => t.id === "default");
  const allowed = Object.hasOwn(model.tiersByEffort, target) ? model.tiersByEffort[target] : undefined;
  return allowed ? model.serviceTiers.filter(t => allowed.includes(t.id)) : model.serviceTiers;
}

export function ordinaryEffort(model: CodexModel, previous?: string) {
  return previous && model.efforts.includes(previous) ? previous
    : model.defaultEffort && model.efforts.includes(model.defaultEffort) ? model.defaultEffort : undefined;
}

export function codexSelectionAllowed(models: CodexModel[], selection: CodexSelection) {
  const m = models.find(entry => entry.model === selection.model);
  const { effort, serviceTier } = selection;
  if (!m || (effort !== undefined && (effort === "persistent" ? !m.persistent : !m.efforts.includes(effort))))
    return false;
  return serviceTier === undefined || codexSpeeds(m, effort).some(t => t.id === serviceTier);
}

/** Switching model is a fresh, ordinary selection. Never carry ∞ across. */
export function codexModelChange(model: CodexModel, previous: CodexSelection): CodexEdit | undefined {
  const effort = ordinaryEffort(model, previous.effort);
  if (!effort) return;
  const compatible = codexSpeeds(model, effort).some(t => t.id === previous.serviceTier);
  return { model: model.model, effort, ...(!compatible ? { serviceTier: "default" } : {}) };
}
