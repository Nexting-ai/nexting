export type ChatGPTFailure = { code: string; diagnostic: string; requestId?: string; source?: "openai-api" };

/** Decode native failures, including saved records from before structured diagnostics. */
export function decodeChatGPTFailure(error: Record<string, unknown>): ChatGPTFailure | undefined {
  if (typeof error.message !== "string") return;
  const match = /^(chatgpt|openai_api)_([a-z0-9_]{1,128})(?: request=[A-Za-z0-9_-]{1,100})?(?: stage=(?:credentials|route|images|request|stream))?(?: cause=[A-Z0-9_]{1,64})?$/.exec(error.message);
  if (!match) return;
  return { code: match[2].replace(/_http_\d{3}$/, ""), diagnostic: error.message, ...(match[1] === "openai_api" ? { source: "openai-api" as const } : {}),
    ...(typeof error.requestId === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(error.requestId) ? { requestId: error.requestId } : {}) };
}
