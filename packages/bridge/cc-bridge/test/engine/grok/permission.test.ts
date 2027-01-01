import { describe, expect, it } from "vitest";
import {
  GROK_PERMISSION_MODES,
  GROK_PERMISSION_SEED,
  grokEffectivePermission,
  grokLiveModeParams,
  grokReportedPermission,
  grokSessionMeta,
  isAlwaysApprove,
  isGrokLivePermissionMode,
} from "../../../src/engine/grok/permission.js";

describe("grok permission", () => {
  it("seeds first choice as always-approve", () => {
    expect(GROK_PERMISSION_SEED).toBe("always-approve");
    expect(GROK_PERMISSION_MODES).toEqual([
      "always-approve",
      "auto",
      "acceptEdits",
      "ask",
    ]);
  });

  it("maps always-approve to yoloMode and never to process flags", () => {
    expect(grokSessionMeta("always-approve")).toEqual({ yoloMode: true });
    expect(isAlwaysApprove("always-approve")).toBe(true);
  });

  it("maps auto / acceptEdits / ask without yoloMode", () => {
    expect(grokSessionMeta("auto")).toEqual({ autoMode: true });
    expect(grokSessionMeta("acceptEdits")).toEqual({
      permissionMode: "acceptEdits",
    });
    expect(grokSessionMeta("ask")).toEqual({ permissionMode: "default" });
  });

  it("rejects unknown modes", () => {
    expect(() => grokSessionMeta("dontAsk")).toThrow(/unknown grok permission/i);
  });
});

describe("grok mid-session permission", () => {
  it("records a legacy acceptEdits create as the ask Grok actually runs", () => {
    expect(grokEffectivePermission("acceptEdits")).toBe("ask");
    expect(grokEffectivePermission("auto")).toBe("auto");
  });

  it("offers only the modes the official TUI can switch to", () => {
    expect(isGrokLivePermissionMode("always-approve")).toBe(true);
    expect(isGrokLivePermissionMode("auto")).toBe(true);
    expect(isGrokLivePermissionMode("ask")).toBe(true);
    expect(isGrokLivePermissionMode("acceptEdits")).toBe(false);
  });

  it("maps each mode to the yolo_mode_changed params verified on Grok 1.0.89", () => {
    expect(grokLiveModeParams("always-approve")).toEqual({ yolo_mode: true });
    expect(grokLiveModeParams("auto")).toEqual({ yolo_mode: false, auto_mode: true });
    expect(grokLiveModeParams("ask")).toEqual({ yolo_mode: false, auto_mode: false });
  });

  it("reports a known mode until a newer Mac toggle supersedes it", () => {
    expect(grokReportedPermission(undefined, undefined)).toBeUndefined();
    expect(grokReportedPermission({ mode: "auto", atMs: 10 }, undefined)).toBe("auto");
    expect(grokReportedPermission({ mode: "auto", atMs: 10 }, { enabled: true, atMs: 5 })).toBe("auto");
    // Ctrl+O on the Mac after the phone chose ask.
    expect(grokReportedPermission({ mode: "ask", atMs: 10 }, { enabled: true, atMs: 20 })).toBe("always-approve");
    // A later turn without yolo keeps the non-yolo mode Nexting set.
    expect(grokReportedPermission({ mode: "auto", atMs: 10 }, { enabled: false, atMs: 20 })).toBe("auto");
    // Yolo turned off on the Mac: auto vs ask is not on disk, so unknown.
    expect(grokReportedPermission({ mode: "always-approve", atMs: 10 }, { enabled: false, atMs: 20 })).toBeUndefined();
    expect(grokReportedPermission(undefined, { enabled: true, atMs: 1 })).toBe("always-approve");
    expect(grokReportedPermission(undefined, { enabled: false, atMs: 1 })).toBeUndefined();
  });
});
