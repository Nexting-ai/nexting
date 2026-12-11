/** Known official Codex macOS bundle layouts.
 *
 * ChatGPT 26.9 moved the CLI into `Resources/codex-cli`. The `bin/codex`
 * entry is a shell wrapper, while the nested CodexCLI.app binary is the
 * signed app-server executable. Keep these roles separate: callers that
 * spawn a CLI may use the wrapper; App Link callers must use a signed binary.
 */
export const CODEX_MACOS_CLI_BINS = [
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
  "/Applications/Codex.app/Contents/Resources/codex-cli/bin/codex",
  "/Applications/ChatGPT.app/Contents/Resources/codex",
  "/Applications/Codex.app/Contents/Resources/codex",
] as const;

export const CODEX_MACOS_APP_SERVER_MARKERS = [
  "Codex.app/Contents/Resources/codex",
  "ChatGPT.app/Contents/Resources/codex",
  "Codex.app/Contents/Resources/codex-cli/bin/codex",
  "Codex.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  "ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
  "ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
] as const;
