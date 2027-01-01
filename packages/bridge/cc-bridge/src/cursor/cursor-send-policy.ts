// Only an explicitly owned CLI may be launched in a dedicated terminal.
export function cursorGhosttyTabName(nativeThreadId: string): string {
  return `nexting-cu-${nativeThreadId.slice(0, 7)}`;
}

export function cursorGhosttyStableCwd(nativeThreadId: string): string {
  return `/tmp/nexting-cu-${nativeThreadId.slice(0, 7)}`;
}
