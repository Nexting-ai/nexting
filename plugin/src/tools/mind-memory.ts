/**
 * mind-memory — persistent memory for Nexting with MIND (https://m-i-n-d.ai).
 *
 * Lets the agent recall what it knows about the user and save things the user
 * says ("remember that ...") into the user's own MIND, the same memory their
 * other agents and apps (Claude, Cursor, the MIND app) read and write.
 *
 * Opt-in: the tool only registers when MIND_API_KEY is set in the gateway's
 * environment (create a key at m-i-n-d.ai → Settings → Developer → API Keys).
 * Optional: MIND_BASE_URL (default https://m-i-n-d.ai).
 *
 * Uses the public MIND REST API: POST /developer/v1/entries (save),
 * GET /developer/v1/entries/search and POST /developer/v1/query (recall).
 */

import type { ServerToolDef } from "./types.js";

type FetchLike = typeof fetch;

export interface MindMemoryOptions {
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: FetchLike;
  source?: string;
}

const MAX_RESULT_CHARS = 3000;

export function createMindMemoryTool(opts: MindMemoryOptions = {}): ServerToolDef {
  const source = opts.source ?? "nexting";

  async function call(method: string, path: string, body?: unknown): Promise<any> {
    const apiKey = opts.apiKey ?? process.env.MIND_API_KEY;
    if (!apiKey) {
      throw new Error(
        "MIND_API_KEY is not set. Create one at https://m-i-n-d.ai → Settings → Developer → API Keys.",
      );
    }
    const base = (opts.baseUrl ?? process.env.MIND_BASE_URL ?? "https://m-i-n-d.ai").replace(/\/+$/, "");
    const doFetch = opts.fetchImpl ?? fetch;
    const res = await doFetch(`${base}/developer/v1${path}`, {
      method,
      headers: {
        "X-API-Key": apiKey,
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data: any = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    if (!res.ok) {
      const detail = typeof data?.detail === "string" ? data.detail : text.slice(0, 200);
      throw new Error(`MIND API ${res.status}: ${detail}`);
    }
    return data;
  }

  async function remember(text: string, title?: string): Promise<string> {
    const firstLine = text.trim().split("\n")[0] ?? "";
    const entry = await call("POST", "/entries", {
      title: title?.trim() || firstLine.slice(0, 90) || "Voice note",
      content: text,
      tags: [source, "voice"],
      source,
    });
    return `Saved to MIND: "${entry.title}" (id ${entry.entry_id ?? entry.id})`;
  }

  async function recall(query: string): Promise<string> {
    const params = new URLSearchParams({ query, limit: "5" });
    const [search, graph] = await Promise.allSettled([
      call("GET", `/entries/search?${params}`),
      call("POST", "/query", { query, mode: "mix", retrieve_only: true }),
    ]);
    if (search.status === "rejected" && graph.status === "rejected") throw search.reason;

    const lines: string[] = [];
    if (search.status === "fulfilled") {
      for (const e of (search.value.entries ?? []).slice(0, 5)) {
        const id = e.entry_id ?? e.id;
        let content: string = e.content ?? "";
        if (!content && id) {
          try {
            content = (await call("GET", `/entries/${encodeURIComponent(id)}`)).content ?? "";
          } catch {
            /* title only */
          }
        }
        const body = content.replace(/\s+/g, " ").slice(0, 400);
        lines.push(`- ${e.title ?? "(untitled)"}${body ? `: ${body}` : ""}`);
      }
    }
    let out = lines.length ? `Matching memories:\n${lines.join("\n")}` : "";
    if (graph.status === "fulfilled") {
      const ctx = String(graph.value.response ?? graph.value.answer ?? "").trim();
      if (ctx) out += `${out ? "\n\n" : ""}Knowledge graph context:\n${ctx}`;
    }
    if (!out) return "No memories found in MIND for that.";
    return out.length > MAX_RESULT_CHARS ? `${out.slice(0, MAX_RESULT_CHARS)}\n...[truncated]` : out;
  }

  return {
    name: "mind_memory",
    description:
      "The user's persistent memory in MIND (shared with their other AI apps). " +
      'action "recall": search what is known about the user, their people, projects and past decisions — use before answering personal questions. ' +
      'action "remember": save something the user asks you to remember or a decision they made, as one self-contained note.',
    parameters: [
      { name: "action", type: "string", required: true, description: '"recall" or "remember"' },
      {
        name: "text",
        type: "string",
        required: true,
        description: "The question to recall, or the note to remember",
      },
      { name: "title", type: "string", required: false, description: "Short title for a remembered note" },
    ],
    async execute(params, context) {
      const action = String(params.action ?? "").toLowerCase();
      const text = String(params.text ?? "").trim();
      if (!text) return "mind_memory: 'text' is required.";
      try {
        if (action === "remember") return await remember(text, params.title);
        if (action === "recall") return await recall(text);
        return `mind_memory: unknown action "${params.action}". Use "recall" or "remember".`;
      } catch (err: any) {
        context.log.warn(`[mind_memory] ${action} failed: ${err.message}`);
        return `mind_memory ${action} failed: ${err.message}`;
      }
    },
  };
}

// Only register with the Nexting tool registry when the user has opted in.
const tool: ServerToolDef | undefined = process.env.MIND_API_KEY ? createMindMemoryTool() : undefined;

export default tool;
