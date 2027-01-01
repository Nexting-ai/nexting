export const BRIDGE_ENGINES = ["claude", "codex", "cursor", "grok", "kimi", "dsh", "antigravity", "opencode", "pi"] as const;
export type BridgeEngineName = typeof BRIDGE_ENGINES[number];
