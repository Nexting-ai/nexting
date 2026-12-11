/** Computer Use pixels belong to a private media path, never chat projections. */
export function withoutComputerUsePixels(item: Record<string, unknown>): Record<string, unknown> {
  // Do not require toolSurface: partial snapshots and newer surface schemas
  // must retain the same privacy boundary. Other MCP tools keep their result.
  const server = typeof item.server === "string" ? item.server : item.serverName;
  const tool = typeof item.tool === "string" ? item.tool : item.toolName;
  if (server !== "cua_repl" || tool !== "js") return item;
  if (item.result === undefined || item.result === null) return item;
  let value = item.result;
  if (typeof value === "string") {
    // Older MCP envelopes can be serialized. Bound parsing and never fall
    // back to printable JSON when the envelope could contain image blocks.
    if (value.length > 1024 * 1024) return { ...item, result: { content: [] } };
    if (/^\s*[\[{]/.test(value)) {
      try { value = JSON.parse(value); } catch { return { ...item, result: { content: [] } }; }
    } else return { ...item, result: redactImageUrls(value) };
  }
  const result = object(value);
  const blocks = Array.isArray(value) ? value : result?.content;
  const content = Array.isArray(blocks) ? blocks.flatMap(raw => {
    const block = object(raw);
    if (!block || !["text", "input_text", "output_text"].includes(String(block.type)) || typeof block.text !== "string") return [];
    return [{ type: "text", text: redactImageUrls(block.text) }];
  }) : [];
  return { ...item, result: { content, ...(result?.isError === true ? { isError: true } : {}) } };
}

function redactImageUrls(text: string): string {
  return text.replace(/data:image\/[A-Za-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, "[image]");
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}
