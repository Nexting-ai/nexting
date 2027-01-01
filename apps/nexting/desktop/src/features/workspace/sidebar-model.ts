function cleanText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Made for one run by a script or test. Its name tells nobody anything, and it is often gone already. */
export function isTemporaryPath(path: string): boolean {
  return /^(?:\/private)?\/(?:tmp|var\/folders|var\/tmp)(?:\/|$)/.test(path) ||
    /^[a-z]:[\\/]users[\\/][^\\/]+[\\/]appdata[\\/]local[\\/]temp(?:[\\/]|$)/i.test(path);
}

export function pathBase(path: string): string {
  const normalized = cleanText(path).replaceAll("\\", "/").replace(/\/+$/, "");
  return normalized.split("/").filter(Boolean).at(-1) ?? "/";
}
