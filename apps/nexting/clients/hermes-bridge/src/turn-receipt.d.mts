export declare function startTurn(engine: "hermes" | "openclaw", domain: string, key: string):
  ((status: "completed" | "failed" | "interrupted" | "unknown") => void) | undefined;
