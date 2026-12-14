import {
  probeLinuxBwrap,
  probeLinuxLandlock,
  wrapLinuxBwrap,
  wrapLinuxLandlock,
  type LinuxSandboxDeps,
} from "./linux.js";
import {
  probeMacOsSeatbelt,
  wrapMacOsSeatbelt,
  type MacOsSeatbeltDeps,
} from "./macos.js";
import {
  makeUnavailableCapability,
  type OsSandboxCapability,
  type OsSandboxDetectOptions,
  type OsSandboxPolicy,
  type OsSandboxWrapResult,
} from "./types.js";
import {
  detectWindowsSandboxCapability,
  wrapWindowsElevated,
  wrapWindowsMxc,
  wrapWindowsRestrictedToken,
  type WindowsSandboxDeps,
} from "./windows.js";

export * from "./types.js";
export * from "./macos.js";
export * from "./linux.js";
export * from "./windows.js";

export type OsSandboxDetectDeps = MacOsSeatbeltDeps & LinuxSandboxDeps & WindowsSandboxDeps & {
  /** Optional explicit Linux backend override for diagnostics/testing. */
  linuxPreferBackend?: "bwrap" | "landlock";
};

export type OsSandboxWrapDeps = OsSandboxDetectDeps & {
  /** Pre-detected capability to avoid re-probing per command. */
  capability?: OsSandboxCapability;
};

export function detectOsSandbox(
  options: OsSandboxDetectOptions = {},
  deps: OsSandboxDetectDeps = {},
): OsSandboxCapability {
  const platform = options.platform ?? deps.platform ?? process.platform;
  const scopedDeps = {
    ...deps,
    platform,
    ...(options.env ? { env: options.env } : {}),
  };

  if (platform === "darwin") {
    return probeMacOsSeatbelt(scopedDeps);
  }

  if (platform === "linux") {
    if (deps.linuxPreferBackend === "bwrap") {
      return probeLinuxBwrap(scopedDeps);
    }
    if (deps.linuxPreferBackend === "landlock") {
      return probeLinuxLandlock(scopedDeps);
    }
    const bwrap = probeLinuxBwrap(scopedDeps);
    if (bwrap.available) return bwrap;
    const landlock = probeLinuxLandlock(scopedDeps);
    if (landlock.available) {
      return {
        ...landlock,
        fallbackReason: bwrap.fallbackReason,
      };
    }
    return makeUnavailableCapability(
      "linux",
      `No Linux OS sandbox available (bwrap: ${bwrap.detail}; landlock: ${landlock.detail})`,
      bwrap.fallbackReason ?? landlock.fallbackReason ?? "linux_sandbox_unavailable",
      { diagnosticCode: bwrap.diagnosticCode ?? landlock.diagnosticCode },
    );
  }

  if (platform === "win32") {
    return detectWindowsSandboxCapability(options, scopedDeps);
  }

  return makeUnavailableCapability(
    platform,
    `No OS-native sandbox backend implemented for platform "${platform}"`,
    "unsupported_platform",
    { diagnosticCode: "UNSUPPORTED_PLATFORM" },
  );
}

export function wrapCommandWithOsSandbox(
  command: string,
  args: readonly string[],
  policy: OsSandboxPolicy,
  deps: OsSandboxWrapDeps = {},
): OsSandboxWrapResult {
  const platform = deps.platform ?? process.platform;
  const capability = deps.capability ?? detectOsSandbox(
    {
      platform,
      windowsPreferTier: policy.windowsPreferTier,
      windowsElevatedState: policy.windowsElevatedState,
      networkAccess: policy.networkAccess,
      env: deps.env,
    },
    deps,
  );

  if (!capability.available || capability.backend === "none") {
    return { command, args: [...args], capability };
  }

  const wrapDeps = { ...deps, platform, capability };
  switch (capability.backend) {
    case "macos-seatbelt":
      return wrapMacOsSeatbelt(command, args, policy, wrapDeps);
    case "linux-bwrap":
      return wrapLinuxBwrap(command, args, policy, wrapDeps);
    case "linux-landlock":
      return wrapLinuxLandlock(command, args, policy, wrapDeps);
    case "windows-mxc":
      return wrapWindowsMxc(command, args, policy, wrapDeps);
    case "windows-restricted-token":
      return wrapWindowsRestrictedToken(command, args, policy, wrapDeps);
    case "windows-elevated":
      return wrapWindowsElevated(command, args, policy, wrapDeps);
  }
}
