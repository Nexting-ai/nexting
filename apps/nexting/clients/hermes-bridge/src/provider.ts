import { providerFailed } from "./terminal-evidence.js";

export type ChatRole = "system" | "user" | "assistant";

export type ChatMessage = {
  role: ChatRole;
  content: string;
};

export type ProviderErrorReason =
  | "timeout"
  | "unreachable"
  | "execution_failed"
  | "http_error"
  | "invalid_response"
  | "response_too_large"
  | "request_too_large"
  | "no_model";

export type ProbeResult =
  | { kind: "ready"; model: string }
  | { kind: "unavailable"; reason: ProviderErrorReason };

export type ChatResult =
  | { kind: "ok"; content: string }
  | { kind: "error"; reason: ProviderErrorReason };

export type HermesProviderOptions = {
  baseURL: string;
  apiKey?: string;
  model?: string;
  probeTimeoutMs?: number;
  chatTimeoutMs?: number;
};

const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_CHAT_TIMEOUT_MS = 60_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_REQUEST_BYTES = 256 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readBoundedBody(
  response: Response,
  maxBytes: number,
): Promise<{ kind: "ok"; text: string } | { kind: "too_large" }> {
  if (!response.body) return { kind: "ok", text: "" };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { kind: "too_large" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { kind: "ok", text: new TextDecoder().decode(merged) };
}

type FetchOutcome =
  | { kind: "response"; response: Response }
  | { kind: "failed"; reason: ProviderErrorReason };

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<FetchOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    return { kind: "response", response };
  } catch (error: unknown) {
    void error;
    if (controller.signal.aborted) return { kind: "failed", reason: "timeout" };
    return { kind: "failed", reason: "unreachable" };
  } finally {
    clearTimeout(timer);
  }
}

export class HermesProvider {
  private readonly baseURL: string;
  private readonly apiKey?: string;
  private readonly configuredModel?: string;
  private readonly probeTimeoutMs: number;
  private readonly chatTimeoutMs: number;
  private selectedModel: string | null = null;

  constructor(options: HermesProviderOptions) {
    this.baseURL = options.baseURL.replace(/\/+$/, "");
    if (options.apiKey !== undefined) this.apiKey = options.apiKey;
    if (options.model !== undefined) this.configuredModel = options.model;
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.chatTimeoutMs = options.chatTimeoutMs ?? DEFAULT_CHAT_TIMEOUT_MS;
  }

  get model(): string | null {
    return this.selectedModel;
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    return headers;
  }

  async probe(): Promise<ProbeResult> {
    const outcome = await fetchWithTimeout(
      `${this.baseURL}/v1/models`,
      { method: "GET", headers: this.headers() },
      this.probeTimeoutMs,
    );
    if (outcome.kind === "failed") {
      this.selectedModel = null;
      return { kind: "unavailable", reason: outcome.reason };
    }
    const { response } = outcome;
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      this.selectedModel = null;
      return { kind: "unavailable", reason: "http_error" };
    }
    const body = await readBoundedBody(response, MAX_RESPONSE_BYTES);
    if (body.kind === "too_large") {
      this.selectedModel = null;
      return { kind: "unavailable", reason: "response_too_large" };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.text);
    } catch {
      this.selectedModel = null;
      return { kind: "unavailable", reason: "invalid_response" };
    }
    const models = this.extractModelIds(parsed);
    if (models.length === 0) {
      this.selectedModel = null;
      return { kind: "unavailable", reason: "no_model" };
    }
    const chosen =
      this.configuredModel && models.includes(this.configuredModel)
        ? this.configuredModel
        : models[0];
    if (!chosen) {
      this.selectedModel = null;
      return { kind: "unavailable", reason: "no_model" };
    }
    this.selectedModel = chosen;
    return { kind: "ready", model: chosen };
  }

  private extractModelIds(value: unknown): string[] {
    if (!isRecord(value) || !Array.isArray(value.data)) return [];
    const ids: string[] = [];
    for (const entry of value.data) {
      if (isRecord(entry) && typeof entry.id === "string" && entry.id) {
        ids.push(entry.id);
      }
    }
    return ids;
  }

  async chat(messages: ChatMessage[]): Promise<ChatResult> {
    if (!this.selectedModel) {
      const probe = await this.probe();
      if (probe.kind !== "ready") {
        return { kind: "error", reason: probe.reason };
      }
    }
    const model = this.selectedModel;
    if (!model) return { kind: "error", reason: "no_model" };

    const payload = JSON.stringify({ model, messages, stream: false });
    if (Buffer.byteLength(payload, "utf8") > MAX_REQUEST_BYTES) {
      return { kind: "error", reason: "request_too_large" };
    }

    const started = Date.now();
    const outcome = await fetchWithTimeout(
      `${this.baseURL}/v1/chat/completions`,
      { method: "POST", headers: this.headers(), body: payload },
      this.chatTimeoutMs,
    );
    if (outcome.kind === "failed") {
      return { kind: "error", reason: outcome.reason };
    }
    const { response } = outcome;
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { kind: "error", reason: "http_error" };
    }
    const body = await readBoundedBody(response, MAX_RESPONSE_BYTES);
    if (body.kind === "too_large") {
      return { kind: "error", reason: "response_too_large" };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.text);
    } catch {
      return { kind: "error", reason: "invalid_response" };
    }
    const content = this.extractContent(parsed);
    if (content === null) return { kind: "error", reason: "invalid_response" };
    if (await providerFailed(response.headers.get("x-hermes-session-id"), started))
      return { kind: "error", reason: "execution_failed" };
    return { kind: "ok", content };
  }

  private extractContent(value: unknown): string | null {
    if (!isRecord(value) || !Array.isArray(value.choices)) return null;
    const first: unknown = value.choices[0];
    if (!isRecord(first) || !isRecord(first.message)) return null;
    const content: unknown = first.message.content;
    return typeof content === "string" ? content : null;
  }
}
