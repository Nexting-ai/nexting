/**
 * Bundled official vendor logos. Provenance and hashes live beside this module
 * in connected-app-logo-sources.json; the Electron assets are the only copy.
 */
const files = import.meta.glob("../../assets/connected-apps/*.{png,svg}", {
  eager: true,
  query: "?url",
  import: "default",
}) as Record<string, string>;

export const APP_ICONS: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(
    Object.entries(files).flatMap(([path, url]) => {
      const match = /\/([^/]+)\.(?:png|svg)$/.exec(path);
      return match ? [[match[1], url]] : [];
    }),
  ),
);

/** A custom MCP connection has no bundled logo. */
export function appIcon(id: string): string | null {
  return APP_ICONS[id] ?? null;
}
