export const cursorBridgeContract = Object.freeze({
  engine: "cursor" as const,
  e2eEngine: "cursor" as const,
  connectPath: "/api/v1/cursor-bridge/connect" as const,
  helloType: "cursor_hello" as const,
  snapshotType: "cursor_snapshot" as const,
  eventType: "cursor_event" as const,
  revokedType: "cursor_bridge_revoked" as const,
  updateType: "cursor_update" as const,
});

export type CursorRuntimeKind = "desktop" | "legacy_acp";

export type CursorDesktopCapabilitySnapshot = {
  desktopCanList: boolean;
  desktopCanSend: boolean;
  desktopCanCreate: boolean;
  desktopCanCancel: boolean;
  desktopCanRespondToPermission: false;
  desktopCanRespondToQuestion: false;
  desktopCanRespondToPlan: false;
};

export const cursorDesktopUnsupportedCapabilities = Object.freeze({
  desktopCanRespondToPermission: false,
  desktopCanRespondToQuestion: false,
  desktopCanRespondToPlan: false,
} satisfies Pick<
  CursorDesktopCapabilitySnapshot,
  | "desktopCanRespondToPermission"
  | "desktopCanRespondToQuestion"
  | "desktopCanRespondToPlan"
>);

/** Desktop catalog/history is read-only for these frames. Stop is ACP. */
export const cursorDesktopBlockedOperations = Object.freeze({
  cursor_control_response: "cursor_desktop_control_unsupported",
  cursor_close: "cursor_desktop_close_unsupported",
  cursor_set_config: "cursor_desktop_config_unsupported",
  cursor_scm_request: "cursor_desktop_scm_unsupported",
  cursor_get_file: "cursor_desktop_file_unsupported",
  cursor_file_stream_start: "cursor_desktop_file_unsupported",
} as const);

export function cursorDesktopBlockedReason(type: string): string | undefined {
  return cursorDesktopBlockedOperations[
    type as keyof typeof cursorDesktopBlockedOperations
  ];
}

export function normalizeCursorBridgeUrl(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error("cursor_bridge_url_invalid");
  }
  url.pathname = cursorBridgeContract.connectPath;
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

export function assertCursorSourceDevice(
  sourceDeviceId: string,
  currentDeviceId: string,
): void {
  if (!sourceDeviceId || !currentDeviceId) {
    throw new Error("cursor_source_device_required");
  }
  if (sourceDeviceId !== currentDeviceId) {
    throw new Error("cursor_source_device_mismatch");
  }
}
