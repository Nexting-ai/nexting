import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

// Read only simple, static preferences. Never execute a shell, follow includes,
// or pass config contents, paths or commands to the renderer.
async function readProfile(path: string): Promise<string | undefined> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 256 * 1024) return;
      const data = Buffer.alloc(stat.size);
      const { bytesRead } = await file.read(data, 0, data.length, 0);
      if (bytesRead === stat.size) return data.toString("utf8");
    } finally {
      await file.close();
    }
  } catch {
    // Other terminals and a fresh Ghostty install have no explicit preference.
    return;
  }
}

export async function macTerminalAppearance(
  home = homedir(),
  themes = "/Applications/Ghostty.app/Contents/Resources/ghostty/themes",
): Promise<"light" | "dark"> {
  let theme = "";
  let background = "";
  for (const dir of [".config/ghostty", "Library/Application Support/com.mitchellh.ghostty"]) {
    const config = await readProfile(join(home, dir, "config.ghostty"))
      ?? await readProfile(join(home, dir, "config"));
    for (const line of config?.split(/\r?\n/) ?? []) {
      const setting = /^\s*(theme|background)\s*=\s*(.*?)\s*$/.exec(line);
      if (!setting || setting[2] === undefined) continue;
      if (setting[1] === "theme") theme = setting[2].replace(/^"(.*)"$/, "$1");
      if (setting[1] === "background") background = setting[2];
    }
  }
  // Only bundled theme names, never an include, path or dynamic light/dark pair.
  if (!background && /^[a-z0-9][a-z0-9 _()-]{0,100}$/i.test(theme)) {
    const preset = await readProfile(join(themes, theme));
    background = /^\s*background\s*=\s*(#?[0-9a-f]{6})\s*$/im.exec(preset ?? "")?.[1] ?? "";
  }
  const hex = /^#?([0-9a-f]{6})$/i.exec(background)?.[1];
  if (!hex) return "dark";
  const value = Number.parseInt(hex, 16);
  const luminance = (value >> 16) * 299 + ((value >> 8) & 255) * 587 + (value & 255) * 114;
  return luminance >= 128000 ? "light" : "dark";
}
