import { createHash } from "node:crypto";
import type { AskQuestionAnswer } from "./prompt-detector.js";

type Receipt = { ok: boolean; status: string };
/** All terminal answers share one claim, including older phone requests without
 * responseId. A partial write is never replayed into a subsequent prompt. */
export function createTermControlResponder(ports: {
  sessionForTerm: (termId: string) => string | undefined;
  answer: (termId: string, promptId: string, index: number) => string[] | null;
  answerAsk?: (termId: string, promptId: string, answers: AskQuestionAnswer[]) => Promise<boolean>;
  inject: (termId: string, key: string) => boolean | Promise<boolean>;
}) {
  const claims = new Map<string, { responseId: string; hash: string; promise: Promise<Receipt>; settled: boolean }>();
  return async (input: { termId: string; sessionId: string; promptId: string; responseId?: string; optionIndex?: number; answers?: AskQuestionAnswer[] }): Promise<Receipt> => {
    const key = JSON.stringify([input.termId, input.sessionId, input.promptId]);
    const hash = createHash("sha256").update(JSON.stringify([input.optionIndex, input.answers])).digest("hex");
    const responseId = input.responseId || `legacy-${hash}`;
    const prior = claims.get(key);
    if (prior) return prior.responseId === responseId && prior.hash === hash ? prior.promise : { ok: false, status: "rejected" };
    if (ports.sessionForTerm(input.termId) !== input.sessionId) return { ok: false, status: "stale_route" };
    const sequence = input.answers ? null : ports.answer(input.termId, input.promptId, Number(input.optionIndex));
    if (input.answers ? !ports.answerAsk : !sequence?.length) return { ok: false, status: "stale" };
    if (claims.size >= 512) {
      for (const [id, entry] of claims) if (entry.settled) { claims.delete(id); break; }
      if (claims.size >= 512) return { ok: false, status: "capacity" };
    }
    const claim = { responseId, hash, promise: Promise.resolve<Receipt>({ ok: false, status: "unconfirmed" }), settled: false };
    claims.set(key, claim);
    // Begin after installing the shared promise, before any asynchronous input.
    claim.promise = Promise.resolve().then(async () => {
      let ok = true;
      if (input.answers) ok = await ports.answerAsk!(input.termId, input.promptId, input.answers);
      else for (const key of sequence!) {
        if (!await ports.inject(input.termId, key)) { ok = false; break; }
      }
      return { ok, status: ok ? "accepted" : "unconfirmed" };
    }).catch(() => ({ ok: false, status: "unconfirmed" })).finally(() => { claim.settled = true; });
    return claim.promise;
  };
}
