import { createHash } from "node:crypto";
import { byokRedactor } from "./byok.js";
import type { Usage } from "./scheduler/types.js";

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_ERROR_BODY_BYTES = 64 * 1024;
const MAX_COMPLETION_BODY_BYTES = 4 * 1024 * 1024;

// Apex domain SHA-256 digests for reserved first-party commercial gateways; standalone harness
// model connections must point to operator-supplied endpoints rather than managed product gateways.
const RESERVED_GATEWAY_APEX_HASHES = new Set([
  "cd9d3f557616ab6fa54a4f95439e2b6ca74a7eec0ffb74b8b69f62596a025281",
  "783dac39724d97229eea0b567ae1c210fa1482d2eaad1f3cfeb090f7da0fc789",
  "2e5b0ee25da714979d63c6983a13b1ced365211c30ce2aa26ab7df70b420529a",
]);

export type OperatorModelConfig = {
  baseUrl?: string; apiKey?: string; model?: string; headers?: Readonly<Record<string, string>>;
  timeoutMs?: number; maxTokens?: number; temperature?: number; maxResponseBytes?: number;
  env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; sanitizeCredential?: boolean;
};

export type ResolvedOperatorModelConfig = {
  endpointUrl: string; apiKey: string; model: string; headers: Record<string, string>;
  timeoutMs: number; maxResponseBytes: number; maxTokens?: number; temperature?: number; fetchImpl: typeof fetch;
};

export type ToolFunctionDefinition = { name: string; description: string; parameters: Record<string, unknown> };
export type ChatToolDefinition = { type: "function"; function: ToolFunctionDefinition };
export type ChatToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: readonly ChatToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export type ChatCompletionResult = {
  message: { role: "assistant"; content: string; toolCalls: ChatToolCall[] };
  finishReason: string | null; usage: Usage; usageEstimated: boolean; model: string;
};

export function isReservedGatewayHost(hostname: string): boolean {
  const labels = hostname.toLowerCase().replace(/\.+$/, "").split(".").filter(Boolean);
  if (labels.length < 2) return false;
  const apex = `${labels.at(-2)!}.${labels.at(-1)!}`;
  return RESERVED_GATEWAY_APEX_HASHES.has(createHash("sha256").update(apex, "utf8").digest("hex"));
}

function nonEmptyEnv(env: NodeJS.ProcessEnv, keys: readonly string[]): string | undefined {
  for (const key of keys) { const val = env[key]?.trim(); if (val) return val; }
  return undefined;
}

function assertNonNegFiniteNumber(val: unknown, label: string): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) throw new Error(`invalid_model_usage:${label}`);
  return Math.round(val);
}

async function readBoundedResponseText(response: Response, maxBytes: number, truncateOnOverflow = false): Promise<string> {
  const declaredLen = Number(response.headers.get("content-length"));
  if (!truncateOnOverflow && Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error("response_too_large");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        if (truncateOnOverflow) {
          chunks.push(Buffer.from(value.buffer, value.byteOffset, maxBytes - total));
          await reader.cancel().catch(() => {});
          break;
        }
        await reader.cancel().catch(() => {});
        throw new Error("response_too_large");
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function resolveOperatorModelConfig(config: OperatorModelConfig = {}): ResolvedOperatorModelConfig {
  const env = config.env ?? process.env;
  const rawBaseUrl = (config.baseUrl ?? nonEmptyEnv(env, ["HARNESS_MODEL_BASE_URL", "OPENAI_BASE_URL"]) ?? "").trim();
  if (!rawBaseUrl) throw new Error("operator_model_base_url_required");
  let parsed: URL;
  try { parsed = new URL(rawBaseUrl); } catch { throw new Error("operator_model_base_url_invalid"); }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password || parsed.hash || parsed.search) {
    throw new Error("operator_model_base_url_invalid");
  }
  if (isReservedGatewayHost(parsed.hostname)) throw new Error("reserved_gateway_host_forbidden");

  const model = (config.model ?? nonEmptyEnv(env, ["HARNESS_MODEL_NAME", "OPENAI_MODEL"]) ?? "").trim();
  if (!model || /[\x00-\x1f\x7f]/.test(model)) throw new Error("operator_model_name_required");
  const apiKey = (config.apiKey ?? nonEmptyEnv(env, ["HARNESS_MODEL_API_KEY", "OPENAI_API_KEY"]) ?? "").trim();
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new RangeError("timeoutMs must be a finite positive number");
  const maxResponseBytes = config.maxResponseBytes ?? MAX_COMPLETION_BODY_BYTES;
  if (typeof maxResponseBytes !== "number" || !Number.isFinite(maxResponseBytes) || maxResponseBytes <= 0) {
    throw new RangeError("maxResponseBytes must be a finite positive number");
  }
  if (config.maxTokens !== undefined && (typeof config.maxTokens !== "number" || !Number.isFinite(config.maxTokens) || config.maxTokens <= 0)) {
    throw new RangeError("maxTokens must be a finite positive number");
  }
  if (config.temperature !== undefined && (typeof config.temperature !== "number" || !Number.isFinite(config.temperature) || config.temperature < 0 || config.temperature > 2)) {
    throw new RangeError("temperature must be between 0 and 2");
  }

  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = trimmedPath.endsWith("/chat/completions") ? trimmedPath : `${trimmedPath || "/v1"}/chat/completions`;
  const headers: Record<string, string> = { ...(config.headers ?? {}), "Content-Type": "application/json" };
  if (apiKey && !Object.keys(headers).some(k => k.toLowerCase() === "authorization")) headers.Authorization = `Bearer ${apiKey}`;

  return {
    endpointUrl: parsed.toString(), apiKey, model, headers,
    timeoutMs: Math.round(timeoutMs), maxResponseBytes: Math.round(maxResponseBytes),
    ...(config.maxTokens !== undefined ? { maxTokens: Math.round(config.maxTokens) } : {}),
    ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
    fetchImpl: config.fetchImpl ?? globalThis.fetch,
  };
}

export class OperatorModelClient {
  readonly resolved: ResolvedOperatorModelConfig;
  readonly #redact: (text: string) => string;
  readonly #managed: boolean;

  constructor(config: OperatorModelConfig = {}) {
    this.resolved = resolveOperatorModelConfig(config);
    this.#managed = config.sanitizeCredential === true;
    this.#redact = this.#managed && this.resolved.apiKey ? byokRedactor(this.resolved.apiKey) : text => text;
  }

  async complete(request: {
    messages: readonly ChatMessage[]; tools?: readonly ChatToolDefinition[]; maxTokens?: number; signal?: AbortSignal;
  }): Promise<ChatCompletionResult> {
    const effectiveMaxTokens = request.maxTokens ?? this.resolved.maxTokens;
    if (effectiveMaxTokens !== undefined && (!Number.isFinite(effectiveMaxTokens) || effectiveMaxTokens <= 0)) {
      throw new RangeError("maxTokens must be a finite positive number");
    }
    const timeoutSignal = AbortSignal.timeout(this.resolved.timeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, timeoutSignal]) : timeoutSignal;
    const serializedBody = JSON.stringify({
      model: this.resolved.model, messages: request.messages,
      ...(request.tools && request.tools.length > 0 ? { tools: request.tools, tool_choice: "auto" } : {}),
      ...(effectiveMaxTokens !== undefined ? { max_tokens: Math.round(effectiveMaxTokens) } : {}),
      ...(this.resolved.temperature !== undefined ? { temperature: this.resolved.temperature } : {}),
    });

    const response = await this.resolved.fetchImpl(this.resolved.endpointUrl, {
      method: "POST", headers: this.resolved.headers, body: serializedBody, redirect: "error", signal,
    }).catch(error => {
      if (this.#managed) throw new Error("operator_model_request_failed");
      throw error;
    });
    if (!response.ok) {
      const errBody = this.#managed
        ? "" : (await readBoundedResponseText(response, MAX_ERROR_BODY_BYTES, true).catch(() => "")).slice(0, 1_024);
      if (this.#managed) await response.body?.cancel().catch(() => {});
      throw new Error(`operator_model_http_${response.status}${errBody ? `: ${errBody}` : ""}`);
    }

    const rawText = await readBoundedResponseText(response, this.resolved.maxResponseBytes, false);
    let body: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid_model_response");
      body = parsed as Record<string, unknown>;
    } catch {
      throw new Error("invalid_model_response");
    }
    if (body.error !== undefined && body.error !== null) throw new Error("invalid_model_response");
    if (!Array.isArray(body.choices) || body.choices.length === 0) throw new Error("invalid_model_response");
    const first = body.choices[0];
    if (!first || typeof first !== "object" || Array.isArray(first)) throw new Error("invalid_model_response");
    const rawMsg = (first as Record<string, unknown>).message;
    if (!rawMsg || typeof rawMsg !== "object" || Array.isArray(rawMsg)) throw new Error("invalid_model_response");
    const msgObj = rawMsg as Record<string, unknown>;

    const toolCalls: ChatToolCall[] = [];
    if (msgObj.tool_calls !== undefined && msgObj.tool_calls !== null) {
      if (!Array.isArray(msgObj.tool_calls)) throw new Error("invalid_model_response");
      for (let i = 0; i < msgObj.tool_calls.length; i++) {
        const tc = msgObj.tool_calls[i] as Record<string, unknown> | undefined;
        const fn = tc?.function as Record<string, unknown> | undefined;
        if (!tc || typeof fn?.name !== "string" || !fn.name.trim()) throw new Error("invalid_model_response");
        const argStr = typeof fn.arguments === "string" ? fn.arguments : fn.arguments && typeof fn.arguments === "object" ? JSON.stringify(fn.arguments) : null;
        if (argStr === null) throw new Error("invalid_model_response");
        toolCalls.push({
          id: typeof tc.id === "string" && tc.id.trim() ? this.#redact(tc.id) : `call_${i + 1}`,
          type: "function",
          function: { name: this.#redact(fn.name.trim()), arguments: this.#redact(argStr) },
        });
      }
    }

    let content = "";
    if (typeof msgObj.content === "string") {
      content = msgObj.content;
    } else if (Array.isArray(msgObj.content)) {
      content = msgObj.content.map(p => (p && typeof p === "object" && typeof (p as Record<string, unknown>).text === "string" ? String((p as Record<string, unknown>).text) : "")).join("");
    } else if (msgObj.content !== null && msgObj.content !== undefined) {
      throw new Error("invalid_model_response");
    }
    content = this.#redact(content);
    if (toolCalls.length === 0 && !content.trim()) throw new Error("invalid_model_response");

    const fallbackPrompt = Math.max(1, Math.ceil(Buffer.byteLength(serializedBody, "utf8") / 4));
    const fallbackCompletion = Math.max(1, Math.ceil(Buffer.byteLength(content + (toolCalls.length ? JSON.stringify(toolCalls) : ""), "utf8") / 4));
    let usage: Usage;
    let usageEstimated = false;
    if (body.usage !== undefined && body.usage !== null) {
      if (typeof body.usage !== "object" || Array.isArray(body.usage)) throw new Error("invalid_model_usage");
      const rawU = body.usage as Record<string, unknown>;
      if (rawU.prompt_tokens !== undefined) assertNonNegFiniteNumber(rawU.prompt_tokens, "prompt_tokens");
      if (rawU.completion_tokens !== undefined) assertNonNegFiniteNumber(rawU.completion_tokens, "completion_tokens");
      const details = rawU.prompt_tokens_details;
      if (details !== undefined && details !== null && (typeof details !== "object" || Array.isArray(details))) throw new Error("invalid_model_usage");
      const cachedRaw = (details as Record<string, unknown> | undefined)?.cached_tokens;
      if (cachedRaw !== undefined) assertNonNegFiniteNumber(cachedRaw, "cached_tokens");

      const hasPositivePrompt = typeof rawU.prompt_tokens === "number" && Math.round(rawU.prompt_tokens) > 0;
      const hasPositiveCompletion = typeof rawU.completion_tokens === "number" && Math.round(rawU.completion_tokens) > 0;
      const promptTokens = hasPositivePrompt ? Math.round(rawU.prompt_tokens as number) : fallbackPrompt;
      const completionTokens = hasPositiveCompletion ? Math.round(rawU.completion_tokens as number) : fallbackCompletion;
      usageEstimated = !hasPositivePrompt || !hasPositiveCompletion;
      const cachedTokens = hasPositivePrompt ? Math.min(promptTokens, typeof cachedRaw === "number" ? Math.round(cachedRaw) : 0) : 0;
      usage = { input: Math.max(0, promptTokens - cachedTokens), cacheRead: cachedTokens, cacheWrite: 0, output: completionTokens };
    } else {
      usageEstimated = true;
      usage = { input: fallbackPrompt, cacheRead: 0, cacheWrite: 0, output: fallbackCompletion };
    }

    return {
      message: { role: "assistant", content, toolCalls },
      finishReason: typeof (first as Record<string, unknown>).finish_reason === "string" ? this.#redact(String((first as Record<string, unknown>).finish_reason)) : null,
      usage, usageEstimated,
      model: typeof body.model === "string" ? this.#redact(body.model) : this.resolved.model,
    };
  }
}
