export type FontSizeShortcut = "increase" | "decrease" | "reset";

export function desktopFontSizeShortcut(
  event: Pick<
    KeyboardEvent,
    | "key"
    | "code"
    | "metaKey"
    | "ctrlKey"
    | "altKey"
    | "shiftKey"
    | "isComposing"
    | "defaultPrevented"
    | "repeat"
  >,
  platform: string | undefined,
): FontSizeShortcut | null {
  if (event.defaultPrevented || event.isComposing || event.altKey) return null;
  const primary =
    platform === "darwin" ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (!primary) return null;
  if (event.key === "+" || (event.key === "=" && !event.shiftKey) || event.code === "NumpadAdd") {
    return "increase";
  }
  if ((event.key === "-" && !event.shiftKey) || event.code === "NumpadSubtract") {
    return "decrease";
  }
  if ((event.key === "0" && !event.shiftKey) || event.code === "Numpad0") {
    return "reset";
  }
  return null;
}
