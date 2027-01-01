// Keep this dependency-free. The VT responding to queries and the viewer must
// agree on the defaults before a program draws its own colours.
export const managedTerminalColors = {
  foreground: "#eceff4",
  background: "#17181c",
} as const;

export const macTerminalAgents = new Set(["codex", "claude", "cursor", "grok", "kimi", "opencode", "pi", "gemini", "antigravity"]);

const darkPalette = {
  black: "#1d1f21", red: "#cc6666", green: "#b5bd68", yellow: "#f0c674",
  blue: "#81a2be", magenta: "#b294bb", cyan: "#8abeb7", white: "#c5c8c6",
  brightBlack: "#666666", brightRed: "#d54e53", brightGreen: "#b9ca4a", brightYellow: "#e7c547",
  brightBlue: "#7aa6da", brightMagenta: "#c397d8", brightCyan: "#70c0b1", brightWhite: "#eaeaea",
};

export const agentLight = {
  background: "#fafafa", foreground: "#383a42", cursor: "#a5b4e5", cursorAccent: "#383a42",
  selectionBackground: "#bfceff",
  black: "#383a42", red: "#e45649", green: "#50a14f", yellow: "#c18401",
  blue: "#0184bc", magenta: "#a626a4", cyan: "#0997b3", white: "#bababa",
  brightBlack: "#4f525e", brightRed: "#e06c75", brightGreen: "#98c379", brightYellow: "#d8b36e",
  brightBlue: "#61afef", brightMagenta: "#c678dd", brightCyan: "#56b6c2", brightWhite: "#ffffff",
};

export function agentTerminalTheme(engine?: string, appearance?: "dark" | "light") {
  if (appearance === "light") return agentLight;
  // Pre-profile Codex and Claude PTYs answered OSC with the original
  // managed palette. Keep existing sessions on that base until they exit.
  const legacy = !appearance && (engine === "codex" || engine === "claude");
  const colors = !legacy && engine && macTerminalAgents.has(engine)
    ? { foreground: "#ffffff", background: "#282c34" }
    : managedTerminalColors;
  return { ...darkPalette, ...colors, cursor: colors.foreground, cursorAccent: colors.background };
}

// OSC 4 uses the ANSI index order, independent of the object's property order.
export const ansiKeys = [
  "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
  "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite",
] as const;
