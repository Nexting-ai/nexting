import type { CodexRequest } from "./codex-observer-contract.js";

export type CodexTrackedRequest = CodexRequest & {
  sourceItemId?: string;
  questionIndex?: number;
};

export type CodexRequestDraft = {
  answers: Record<string, string[]>;
};

function isAsyncQuestion(request: CodexTrackedRequest): boolean {
  return (
    typeof request.sourceItemId === "string" &&
    request.sourceItemId.length > 0 &&
    typeof request.questionIndex === "number" &&
    Number.isFinite(request.questionIndex)
  );
}

// Approvals: namespace+requestId. Async questions: sourceItemId+questionIndex. Never itemId.
export function requestKey(request: CodexTrackedRequest): string {
  if (isAsyncQuestion(request)) {
    return `${request.sourceItemId}\0${String(request.questionIndex)}`;
  }
  return `${request.namespace}\0${request.requestId}`;
}

// Multi-select values stay string[]; a comma inside a label is not a separator.
export function encodeStructuredAnswers(
  selected: Record<string, string | readonly string[]>,
): Record<string, { answers: string[] }> {
  const encoded: Record<string, { answers: string[] }> = {};
  for (const [id, value] of Object.entries(selected)) {
    encoded[id] = { answers: Array.isArray(value) ? [...value] : [value] };
  }
  return encoded;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function cloneRequest(request: CodexTrackedRequest): CodexTrackedRequest {
  const cloned: CodexTrackedRequest = {
    requestId: request.requestId,
    namespace: request.namespace,
    blocking: request.blocking,
  };
  if (request.ownerEntityId !== undefined) cloned.ownerEntityId = request.ownerEntityId;
  if (request.questions !== undefined) cloned.questions = cloneJson(request.questions);
  if (request.availableDecisions !== undefined) {
    cloned.availableDecisions = cloneJson(request.availableDecisions);
  }
  if (request.resolved) cloned.resolved = { evidence: request.resolved.evidence };
  if (request.sourceItemId !== undefined) cloned.sourceItemId = request.sourceItemId;
  if (request.questionIndex !== undefined) cloned.questionIndex = request.questionIndex;
  return cloned;
}

function cloneDraft(draft: CodexRequestDraft): CodexRequestDraft {
  const answers: Record<string, string[]> = {};
  for (const [id, values] of Object.entries(draft.answers)) answers[id] = [...values];
  return { answers };
}

export class CodexRequestMap {
  private readonly requests = new Map<string, CodexTrackedRequest>();
  private readonly drafts = new Map<string, CodexRequestDraft>();
  private readonly resolved = new Map<string, { evidence: string }>();

  apply(request: CodexTrackedRequest): void {
    const key = requestKey(request);
    if (request.resolved) {
      this.resolved.set(key, { evidence: request.resolved.evidence });
      this.requests.delete(key);
      return;
    }
    if (this.resolved.has(key)) return;
    this.requests.set(key, cloneRequest(request));
  }

  ingest(requests: readonly CodexRequest[]): void {
    for (const request of requests) this.apply(request);
  }

  unresolvedMap(): Map<string, CodexTrackedRequest> {
    return new Map([...this.requests].map(([key, request]) => [key, cloneRequest(request)]));
  }

  getDraft(request: CodexTrackedRequest): CodexRequestDraft | undefined {
    const draft = this.drafts.get(requestKey(request));
    return draft ? cloneDraft(draft) : undefined;
  }

  prepareAnswer(
    request: CodexTrackedRequest,
    selected: Record<string, string | readonly string[]>,
  ): CodexRequestDraft {
    const key = requestKey(request);
    const encoded = encodeStructuredAnswers(selected);
    const answers: Record<string, string[]> = {};
    for (const [id, wrap] of Object.entries(encoded)) answers[id] = [...wrap.answers];
    const draft: CodexRequestDraft = { answers };
    this.drafts.set(key, cloneDraft(draft));
    if (!this.resolved.has(key) && !this.requests.has(key)) {
      this.requests.set(key, cloneRequest(request));
    }
    return cloneDraft(draft);
  }

  isEmpty(): boolean {
    return this.requests.size === 0 && this.drafts.size === 0 && this.resolved.size === 0;
  }

  clear(): void {
    this.requests.clear();
    this.drafts.clear();
    this.resolved.clear();
  }

  clone(): CodexRequestMap {
    const copy = new CodexRequestMap();
    copy.replaceFrom(this);
    return copy;
  }

  replaceFrom(other: CodexRequestMap): void {
    this.clear();
    for (const [key, request] of other.requests) this.requests.set(key, cloneRequest(request));
    for (const [key, draft] of other.drafts) this.drafts.set(key, cloneDraft(draft));
    for (const [key, evidence] of other.resolved) {
      this.resolved.set(key, { evidence: evidence.evidence });
    }
  }

  mergeFrom(other: CodexRequestMap): void {
    for (const request of other.requests.values()) this.apply(request);
    for (const [key, draft] of other.drafts) this.drafts.set(key, cloneDraft(draft));
    for (const [key, evidence] of other.resolved) {
      this.resolved.set(key, { evidence: evidence.evidence });
      this.requests.delete(key);
    }
  }
}
