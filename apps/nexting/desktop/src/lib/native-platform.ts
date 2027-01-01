type BridgeShape = { platform?: string; oauthTarget?: string };

function bridge(): BridgeShape | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { nexting?: BridgeShape }).nexting;
}

/** `process.platform` of the desktop main process, or undefined in a browser preview. */
export function nativePlatform(): string | undefined {
  return bridge()?.platform;
}
