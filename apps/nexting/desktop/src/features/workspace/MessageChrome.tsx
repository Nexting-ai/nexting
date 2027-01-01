import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import { useEffect, useRef, useState } from "react";
import Icon from "../../app/Icon";
import { t, type Language } from "../../lib/l10n";

type Props = {
  text: string;
  language: Language;
};

export default function MessageChrome({ text, language }: Props) {
  const [copyState, setCopyState] = useState<"idle" | "copying" | "copied" | "failed">("idle");
  const alive = useRef(true);
  const copyLocked = useRef(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout>>();
  const { t: words } = desktopI18n(language);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      clearTimeout(copyTimer.current);
    };
  }, []);
  const copy = async () => {
    if (copyLocked.current) return;
    copyLocked.current = true;
    clearTimeout(copyTimer.current);
    setCopyState("copying");
    try {
      await navigator.clipboard.writeText(text);
      if (alive.current) {
        setCopyState("copied");
        copyTimer.current = setTimeout(() => setCopyState("idle"), 1500);
      }
    } catch {
      if (alive.current) setCopyState("failed");
    } finally {
      copyLocked.current = false;
    }
  };
  const copyLabel =
    copyState === "copied"
      ? t("nextingAgentCopied", language)
      : copyState === "failed"
        ? words("workspace.message.copyFailed")
        : t("historyCopy", language);
  return (
    <div className="message-actions">
      <div
        className="message-chrome"
        aria-label={words("workspace.message.responseActions")}
      >
        <button
          type="button"
          className="ctl ctl--sm ctl--icon"
          aria-label={copyLabel}
          title={copyLabel}
          disabled={copyState === "copying"}
          onClick={() => void copy()}
        >
          <Icon
            name={
              copyState === "copied"
                ? "check"
                : copyState === "failed"
                  ? "close"
                  : "copy"
            }
            size={15}
          />
        </button>
        <span className="message-action-status" role="status">
          {copyState === "failed"
            ? words("workspace.message.copyFailedRetry")
            : copyState === "copied"
              ? t("nextingAgentCopied", language)
              : ""}
        </span>
      </div>
    </div>
  );
}
