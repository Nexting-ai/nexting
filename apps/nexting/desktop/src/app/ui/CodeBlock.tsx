import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import { Children, isValidElement, useEffect, useRef, useState, type ReactNode } from "react";
import { t, type Language } from "../../lib/l10n";
import Icon from "../Icon";
import "./code-block.css";

type CodeBlockProps = {
  children: ReactNode;
  language?: Language;
  codeLanguage?: string;
  className?: string;
};

function fenceLanguage(children: ReactNode) {
  for (const child of Children.toArray(children)) {
    if (isValidElement<{ className?: string }>(child) && child.type === "code") {
      return child.props.className?.match(/language-([^\s]+)/)?.[1];
    }
  }
}

export default function CodeBlock({ children, language = "zh-Hans", codeLanguage, className }: CodeBlockProps) {
  const preRef = useRef<HTMLPreElement>(null);
  const copyPending = useRef(false);
  const resetTimer = useRef<ReturnType<typeof setTimeout>>();
  const [state, setState] = useState<"idle" | "copying" | "copied" | "failed">("idle");
  useEffect(() => () => clearTimeout(resetTimer.current), []);

  async function copy() {
    if (copyPending.current) return;
    copyPending.current = true;
    clearTimeout(resetTimer.current);
    setState("copying");
    try {
      await navigator.clipboard.writeText(preRef.current?.textContent ?? "");
      if (!preRef.current) return;
      setState("copied");
      resetTimer.current = setTimeout(() => setState("idle"), 1500);
    } catch {
      if (preRef.current) setState("failed");
    } finally {
      copyPending.current = false;
    }
  }

  const label = {
    idle: t("historyCopy", language),
    copying: desktopI18n(language).t("workspace.code.copying"),
    copied: t("nextingAgentCopied", language),
    failed: desktopI18n(language).t("workspace.code.copyFailedRetry"),
  }[state];
  const displayLang = codeLanguage ?? fenceLanguage(children) ?? desktopI18n(language).t("workspace.code.title");
  return (
    <div className={["ui-code-block", className].filter(Boolean).join(" ")}>
      <div className="ui-code-block__bar">
        <span className="ui-code-block__lang">{displayLang}</span>
        <button type="button" className={"ctl ctl--sm ui-code-block__copy" + (state === "failed" ? " is-failed" : "")}
          aria-label={state === "failed" ? desktopI18n(language).t("workspace.code.copyFailedLabel")
            : state === "idle" ? desktopI18n(language).t("workspace.code.copy") : label}
          aria-disabled={state === "copying" || undefined} onClick={copy}>
          <Icon name={state === "copied" ? "check" : state === "failed" ? "alertCircle" : "copy"} size={14} />
          <span>{label}</span>
        </button>
        <span className="ui-code-block__status" role="status" aria-live="polite">
          {state === "copied" || state === "failed" ? label : ""}
        </span>
      </div>
      <pre ref={preRef} tabIndex={0}>{children}</pre>
    </div>
  );
}
