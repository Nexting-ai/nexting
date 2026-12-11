import fs from "node:fs";
import { createRequire } from "node:module";
import { cursorNativeHistoryPath } from "./cursor-native-history.js";

export type CursorContinuationSettings = { model: string; parameters: Record<string, string> };
const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function parseCursorContinuationSettings(value: unknown): CursorContinuationSettings {
  if (!record(value) || !record(value.modelConfig)) throw new Error("cursor_source_settings_unavailable");
  if (value.activeCustomMode || value.committedCustomMode || value.modelConfig.maxMode === true ||
      (value.unifiedMode !== undefined && value.unifiedMode !== "agent"))
    throw new Error("cursor_source_settings_unsupported");
  const config = value.modelConfig;
  const selected = config.selectedModels;
  if (selected !== undefined && (!Array.isArray(selected) || selected.length !== 1 || !record(selected[0])))
    throw new Error("cursor_source_settings_unsupported");
  const chosen = Array.isArray(selected) ? selected[0] as Record<string, unknown> : config;
  const model = chosen.modelId ?? config.modelName;
  if (typeof model !== "string" || !/^[a-zA-Z0-9._-]{1,200}$/.test(model))
    throw new Error("cursor_source_settings_unavailable");
  const parameters: Record<string, string> = Object.create(null);
  if (chosen.parameters !== undefined && !Array.isArray(chosen.parameters)) throw new Error("cursor_source_settings_unavailable");
  for (const parameter of (chosen.parameters as unknown[] | undefined) ?? []) {
    if (!record(parameter) || typeof parameter.id !== "string" || typeof parameter.value !== "string" ||
        !/^[a-zA-Z0-9_]{1,64}$/.test(parameter.id) || !/^[a-zA-Z0-9._-]{1,100}$/.test(parameter.value) ||
        Object.hasOwn(parameters, parameter.id)) throw new Error("cursor_source_settings_unavailable");
    parameters[parameter.id] = parameter.value;
  }
  return { model, parameters };
}

export function resolveCursorContinuationModel(settings: CursorContinuationSettings, advertised: string[]): string {
  const normalized = (params: Record<string, string>) => {
    const result: Record<string, string> = Object.create(null);
    for (const [key, value] of Object.entries(params)) {
      if (key === "fast" && value === "false") continue;
      const canonical = ["effort", "reasoning", "reasoning_effort"].includes(key) ? "effort" : key;
      if (Object.hasOwn(result, canonical)) throw new Error("cursor_source_settings_unsupported");
      result[canonical] = value;
    }
    return JSON.stringify(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)));
  };
  const expected = normalized(settings.parameters);
  const matches = [...new Set(advertised)].filter(id => {
    const parsed = /^([^\[\]]+)(?:\[([^\[\]]*)\])?$/.exec(id);
    if (!parsed || parsed[1] !== (settings.model === "auto" ? "default" : settings.model)) return false;
    const params: Record<string, string> = Object.create(null);
    for (const pair of parsed[2] ? parsed[2].split(",") : []) {
      const entry = /^([^=]+)=([^=]+)$/.exec(pair);
      if (!entry || Object.hasOwn(params, entry[1])) return false;
      params[entry[1]] = entry[2];
    }
    return normalized(params) === expected;
  });
  if (matches.length !== 1) throw new Error("cursor_source_settings_unsupported");
  return matches[0];
}

/** Exact native key, bounded read-only transaction; never scan history or use global defaults. */
export function readCursorContinuationSettings(nativeId: string, file = cursorNativeHistoryPath()): CursorContinuationSettings {
  if (!/^[0-9a-f-]{36}$/i.test(nativeId)) throw new Error("cursor_source_settings_unavailable");
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid()))
    throw new Error("cursor_source_settings_unavailable");
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=1000; BEGIN");
    const row = db.prepare("SELECT value FROM cursorDiskKV WHERE key=? AND length(value)<=8388608").get(`composerData:${nativeId}`);
    if (!row) throw new Error("cursor_source_settings_unavailable");
    const data: unknown = JSON.parse(typeof row.value === "string" ? row.value : Buffer.from(row.value as Uint8Array).toString("utf8"));
    if (!record(data) || data.composerId !== nativeId) throw new Error("cursor_source_settings_unavailable");
    return parseCursorContinuationSettings(data);
  } finally { db.close(); }
}
