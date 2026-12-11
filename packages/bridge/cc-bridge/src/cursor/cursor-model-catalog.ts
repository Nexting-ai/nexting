import type { CursorContinuationSettings } from "./cursor-continuation-settings.js";

export const CURSOR_MODEL_EFFORTS = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type CursorModelEffort = (typeof CURSOR_MODEL_EFFORTS)[number];

export type CursorOfficialModel = {
  id: string;
  label: string;
  familyId: string;
  familyLabel: string;
  effort: CursorModelEffort | null;
  fast: boolean;
};

export type CursorModelFamily = {
  familyId: string;
  familyLabel: string;
  efforts: CursorModelEffort[];
  supportsFast: boolean;
  variants: CursorOfficialModel[];
};

const EFFORT_RE = new RegExp(
  `-(${CURSOR_MODEL_EFFORTS.slice().sort((a, b) => b.length - a.length).join("|")})$`,
);

const LABEL_SUFFIXES = [
  /\s*\(current, default\)\s*$/i,
  /\s*\(NO ZDR\)\s*$/i,
  /\s+Fast\s*$/i,
  /\s+Extra High\s*$/i,
  /\s+Thinking\s*$/i,
  /\s+1M\s*$/i,
  /\s+None\s*$/i,
  /\s+Low\s*$/i,
  /\s+Medium\s*$/i,
  /\s+High\s*$/i,
  /\s+Max\s*$/i,
];

export function parseCursorAgentModelLine(line: string): CursorOfficialModel | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("Available") || trimmed.startsWith("Tip:")) {
    return null;
  }
  const split = trimmed.indexOf(" - ");
  if (split <= 0) return null;
  const id = trimmed.slice(0, split).trim();
  const label = trimmed.slice(split + 3).trim();
  if (!id || !label) return null;
  return describeCursorModel(id, label);
}

export function parseCursorAgentModels(stdout: string): CursorOfficialModel[] {
  const seen = new Set<string>();
  const models: CursorOfficialModel[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const model = parseCursorAgentModelLine(line);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    models.push(model);
  }
  return models;
}

export function describeCursorModel(id: string, label: string): CursorOfficialModel {
  let rest = id;
  let fast = false;
  if (rest.endsWith("-fast")) {
    fast = true;
    rest = rest.slice(0, -5);
  }
  const match = rest.match(EFFORT_RE);
  const effort = match ? (match[1] as CursorModelEffort) : null;
  const familyId = match ? rest.slice(0, -match[0].length) : rest;
  return {
    id,
    label,
    familyId,
    familyLabel: familyLabelFromOfficial(label),
    effort,
    fast,
  };
}

/** The phone uses CLI aliases; ACP's parameterized picker uses native ids. */
export function cursorSettingsForModelSelector(requested: string): CursorContinuationSettings {
  const variant = /^([^\[\]]+)\[([^\[\]]*)\]$/.exec(requested);
  if (variant) {
    const parameters: Record<string, string> = Object.create(null);
    for (const entry of variant[2] ? variant[2].split(",") : []) {
      const pair = /^([^=]+)=([^=]+)$/.exec(entry);
      if (!pair || Object.hasOwn(parameters, pair[1])) throw new Error("cursor_model_unavailable");
      parameters[pair[1]] = pair[2];
    }
    return { model: variant[1], parameters };
  }
  const selection = describeCursorModel(requested.replace(/^cursor-/, ""), "");
  const thinking = selection.familyId.endsWith("-thinking");
  return {
    model: thinking ? selection.familyId.slice(0, -9) : selection.familyId,
    parameters: {
      ...(selection.effort ? { effort: selection.effort } : {}),
      ...(thinking ? { thinking: "true" } : {}),
      ...(selection.familyId !== "auto" ? { fast: String(selection.fast) } : {}),
    },
  };
}

/** CLI --model selectors and ACP config values use different namespaces.
 * Return only a value advertised by this ACP process; never fabricate a value
 * or silently substitute a different effort/speed/model. */
export function resolveCursorAcpModelId(
  requested: string,
  advertised: string[],
): string {
  if (advertised.includes(requested)) return requested;
  const selection = describeCursorModel(requested.replace(/^cursor-/, ""), "");
  const thinking = selection.familyId.endsWith("-thinking");
  const family = thinking ? selection.familyId.slice(0, -9) : selection.familyId;
  const matches = [...new Set(advertised)].filter((value) => {
    const match = /^([^\[\]]+)\[([^\[\]]*)\]$/.exec(value);
    if (!match) return false;
    const [, model, encoded] = match;
    if (requested === "auto") return model === "default" && encoded === "";
    if (model !== family) return false;
    const parameters = new Map<string, string>();
    for (const pair of encoded ? encoded.split(",") : []) {
      const parts = /^([^=]+)=([^=]+)$/.exec(pair);
      if (!parts || parameters.has(parts[1])) return false;
      parameters.set(parts[1], parts[2]);
    }
    const effort = parameters.get("effort")
      ?? parameters.get("reasoning")
      ?? parameters.get("reasoning_effort");
    return (
      (!selection.effort || effort === selection.effort) &&
      selection.fast === (parameters.get("fast") === "true") &&
      (!thinking || parameters.get("thinking") === "true")
    );
  });
  if (matches.length !== 1) throw new Error("cursor_model_unavailable");
  return matches[0];
}

export function cursorModelFamilies(
  models: CursorOfficialModel[],
): CursorModelFamily[] {
  const order: string[] = [];
  const map = new Map<string, CursorOfficialModel[]>();
  for (const model of models) {
    if (!map.has(model.familyId)) order.push(model.familyId);
    map.get(model.familyId)?.push(model) ?? map.set(model.familyId, [model]);
  }
  return order.map((familyId) => {
    const variants = map.get(familyId) ?? [];
    const efforts = CURSOR_MODEL_EFFORTS.filter((effort) =>
      variants.some((variant) => variant.effort === effort),
    );
    return {
      familyId,
      familyLabel: variants[0]?.familyLabel ?? familyId,
      efforts,
      supportsFast: variants.some((variant) => variant.fast),
      variants,
    };
  });
}

export function composeCursorModelId(input: {
  familyId: string;
  effort: CursorModelEffort | null;
  fast: boolean;
  models: CursorOfficialModel[];
}): string | null {
  const family = cursorModelFamilies(input.models).find(
    (row) => row.familyId === input.familyId,
  );
  if (!family) return null;
  const exact = family.variants.find(
    (variant) =>
      variant.effort === input.effort && variant.fast === input.fast,
  );
  if (exact) return exact.id;
  const sameEffort = family.variants.find(
    (variant) => variant.effort === input.effort,
  );
  if (sameEffort) return sameEffort.id;
  return family.variants[0]?.id ?? null;
}

export function cursorModelChipText(input: {
  effort: CursorModelEffort | null;
  fast: boolean;
  familyId?: string;
}): string {
  if (input.familyId === "auto") return "Auto";
  const effort = effortChipLabel(input.effort);
  if (effort && input.fast) return `${effort} Fast`;
  if (input.fast) return "Fast";
  return effort ?? "Auto";
}

export function effortChipLabel(effort: CursorModelEffort | null): string | null {
  switch (effort) {
    case "none":
      return "None";
    case "low":
      return "Low";
    case "medium":
      return "Medium";
    case "high":
      return "High";
    case "xhigh":
      return "Extra High";
    case "max":
      return "Max";
    default:
      return null;
  }
}

function familyLabelFromOfficial(label: string): string {
  let next = label.trim();
  let changed = true;
  while (changed) {
    changed = false;
    for (const suffix of LABEL_SUFFIXES) {
      const stripped = next.replace(suffix, "").trim();
      if (stripped !== next && stripped.length > 0) {
        next = stripped;
        changed = true;
      }
    }
  }
  return next;
}
