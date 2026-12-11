import { bridgeStateDir } from "../bridge-profile.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CursorSidebarSurface } from "./cursor-desktop-sidebar.js";

export type CursorWritableTwinAction =
  | { action: "resume"; nativeThreadId: string }
  | { action: "spawn" };

export function cursorWritableTwinStorePath(home = os.homedir()): string {
  return path.join(bridgeStateDir(home), "cursor-writable-twins.json");
}

export function resolveWritableTwin(input: {
  surface: CursorSidebarSurface | string;
  nativeThreadId: string;
  twinNativeId?: string;
}): CursorWritableTwinAction {
  const native = input.nativeThreadId.trim();
  const twin = input.twinNativeId?.trim() ?? "";
  if (input.surface !== "desktop") {
    return { action: "resume", nativeThreadId: native };
  }
  if (twin && twin !== native) {
    return { action: "resume", nativeThreadId: twin };
  }
  return { action: "spawn" };
}

export function rememberWritableTwin(
  twins: Record<string, string>,
  desktopNativeId: string,
  acpNativeId: string,
): Record<string, string> {
  const desktop = desktopNativeId.trim();
  const acp = acpNativeId.trim();
  if (!desktop || !acp || desktop === acp) return twins;
  if (twins[desktop] === acp) return twins;
  return { ...twins, [desktop]: acp };
}

export function loadCursorWritableTwinStore(file: string): Record<string, string> {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [from, to] of Object.entries(parsed)) {
      if (typeof from !== "string" || typeof to !== "string") continue;
      Object.assign(out, rememberWritableTwin(out, from, to));
    }
    return out;
  } catch {
    return {};
  }
}

export function saveCursorWritableTwinStore(
  file: string,
  twins: Record<string, string>,
): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(twins)}\n`, { mode: 0o600 });
}
