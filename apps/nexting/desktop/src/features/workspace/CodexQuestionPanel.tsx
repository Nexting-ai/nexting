import { useEffect, useId, useRef, useState } from "react";
import { insertTextAtTextareaSelection } from "../../../../../../shared/dictation/web-dictation";
import { codexQuestionReply, type CodexQuestionBatch } from "../../../electron/shared/codex-question";
import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import Icon from "../../app/Icon";
import type { Language } from "../../lib/l10n";
import ComposerDictationButton from "../dictation/ComposerDictationButton";
import {
  questionAnswer,
  questionOutcomes,
  readQuestionDraft,
  saveQuestionOutcome,
  writeQuestionDraft,
  type QuestionDraft,
  type QuestionOutcome,
} from "./codex-question-state";

/** Native Codex questions. Codex keeps working meanwhile, so this never blocks
 * the composer. Choosing is not submitting, and Skip only hides it here. */
export default function CodexQuestionPanel({ batch, sessionId, language, disabled, onSend, onOpenChange }: {
  batch: CodexQuestionBatch;
  sessionId: string;
  language: Language;
  disabled: boolean;
  onSend: (text: string) => Promise<void>;
  /** Whether the panel currently stands in for the question in the transcript. */
  onOpenChange: (itemId: string | undefined) => void;
}) {
  const { t } = desktopI18n(language);
  const [outcomes, setOutcomes] = useState<Map<string, QuestionOutcome>>(() => questionOutcomes(sessionId, batch));
  const [drafts, setDrafts] = useState<Map<string, QuestionDraft>>(
    () => new Map(batch.questions.map(({ id }) => [id, readQuestionDraft(sessionId, id)])),
  );
  const [currentId, setCurrentId] = useState<string>();
  const [sending, setSending] = useState(false);
  const alive = useRef(true);
  const field = useRef<HTMLTextAreaElement>(null);
  const titleId = useId();
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const open = batch.questions.filter(({ id }) => !["sent", "skipped"].includes(outcomes.get(id) ?? ""));
  const visible = open.length > 0;
  useEffect(() => {
    onOpenChange(visible ? batch.itemId : undefined);
    return () => onOpenChange(undefined);
  }, [visible, batch.itemId, onOpenChange]);

  const settle = (ids: string[], outcome: QuestionOutcome) => {
    saveQuestionOutcome(sessionId, ids, outcome);
    if (alive.current) setOutcomes(prev => new Map([...prev, ...ids.map(id => [id, outcome] as const)]));
  };
  const answerOf = (id: string) => {
    const question = batch.questions.find(row => row.id === id)!;
    return questionAnswer(question, drafts.get(id) ?? { text: "" });
  };

  if (!visible) {
    const sent = batch.questions.filter(({ id }) => outcomes.get(id) === "sent");
    return sent.length ? (
      <div className="codex-question codex-question--sent">
        <span role="status">{t("workspace.codex.answerSent")}</span>
        <button type="button" className="codex-question__close" aria-label={t("text.close")} title={t("text.close")}
          onClick={() => settle(sent.map(({ id }) => id), "skipped")}>
          <Icon name="close" size={14} />
        </button>
      </div>
    ) : null;
  }

  const index = Math.max(0, open.findIndex(({ id }) => id === currentId));
  const question = open[index];
  const draft = drafts.get(question.id) ?? { text: "" };
  const pending = open.filter(({ id }) => !answerOf(id));
  const nextPending = pending.find(({ id }) => id !== question.id);
  const unconfirmed = !sending && open.some(({ id }) => outcomes.get(id) === "sending");
  const locked = disabled || sending;

  const edit = (next: QuestionDraft) => {
    writeQuestionDraft(sessionId, question.id, next);
    setDrafts(prev => new Map(prev).set(question.id, next));
  };
  const submit = async () => {
    if (locked || !answerOf(question.id)) return;
    if (nextPending) return setCurrentId(nextPending.id);
    const ids = open.map(({ id }) => id);
    setSending(true);
    // Recorded before dispatch, so a closed App can never look unsent.
    settle(ids, "sending");
    try {
      await onSend(codexQuestionReply(open.map(({ id, title }) => ({ id, title, answer: answerOf(id) }))));
      settle(ids, "sent");
    } catch {
      // Keep the question and draft. Only the user may send it again.
    } finally {
      if (alive.current) setSending(false);
    }
  };

  return (
    <section className="codex-question" role="group" aria-labelledby={titleId}>
      <header className="codex-question__head">
        <Icon name="help" size={14} />
        <span>{t("workspace.codex.question")}</span>
        {open.length > 1 && (
          <span className="codex-question__pager">
            <button type="button" aria-label={t("workspace.codex.previousQuestion")} title={t("workspace.codex.previousQuestion")}
              disabled={index === 0} onClick={() => setCurrentId(open[index - 1].id)}>
              <Icon name="chevron" size={12} />
            </button>
            <span>{index + 1}/{open.length}</span>
            <button type="button" aria-label={t("workspace.codex.nextQuestion")} title={t("workspace.codex.nextQuestion")}
              disabled={index === open.length - 1} onClick={() => setCurrentId(open[index + 1].id)}>
              <Icon name="chevron" size={12} />
            </button>
          </span>
        )}
        <button type="button" className="codex-question__close" aria-label={t("text.close")} title={t("text.close")}
          disabled={sending} onClick={() => settle(open.map(({ id }) => id), "skipped")}>
          <Icon name="close" size={14} />
        </button>
      </header>
      <div className="codex-question__body">
        <p id={titleId} className="codex-question__title" dir="auto">{question.title}</p>
        {question.options.length > 0 && (
          <div role="radiogroup" aria-labelledby={titleId} className="codex-question__options">
            {question.options.map((option, i) => {
              const selected = !draft.text.trim() && draft.choice === i;
              return (
                <button key={i} type="button" role="radio" aria-checked={selected} disabled={locked}
                  onClick={() => edit({ text: "", choice: selected ? undefined : i })}>
                  <span aria-hidden="true">{i + 1}</span>
                  <span dir="auto">{option}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>
      <form className="codex-question__reply" onSubmit={event => { event.preventDefault(); void submit(); }}>
        <Icon name="pencil" size={14} />
        <textarea ref={field} rows={1} value={draft.text} disabled={locked} data-dictation-context={sessionId}
          aria-label={t("workspace.codex.writeAnswer")} placeholder={t("workspace.codex.writeAnswer")}
          onChange={event => edit({ text: event.target.value })}
          onKeyDown={event => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            void submit();
          }} />
        <ComposerDictationButton language={language} disabled={locked} onFocusInput={() => field.current?.focus()}
          onInsertText={text => {
            edit({ text: insertTextAtTextareaSelection(field.current, draft.text, text).value });
            field.current?.focus();
          }} />
        <button type="button" className="codex-question__skip" disabled={sending} onClick={() => settle([question.id], "skipped")}>
          {t("file-transfer.skip")}
        </button>
        <button type="submit" className="codex-question__send" disabled={locked || !answerOf(question.id)}>
          {sending ? t("workspace.subagentWorkspacePane.sending") : nextPending ? t("network.next") : t("text.computerLinkSend")}
        </button>
      </form>
      {unconfirmed && (
        <p role="alert" className="codex-question__error">
          {t("workspace.subagentWorkspacePane.deliveryIsUnconfirmedRefreshTheTranscriptTo")}
        </p>
      )}
    </section>
  );
}
