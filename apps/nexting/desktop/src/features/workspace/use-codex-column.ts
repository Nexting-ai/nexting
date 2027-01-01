import { useLayoutEffect, type RefObject } from "react";

/** The input overlays the transcript. Reserve exactly the space taken by its
 * scrollbar, including when a resize or expanded disclosure makes it appear. */
export function useCodexColumn(enabled: boolean, scroll: RefObject<HTMLDivElement>) {
  useLayoutEffect(() => {
    const el = scroll.current;
    const host = el?.parentElement;
    if (!enabled || !el || !host) return;
    const sync = () => {
      host.style.setProperty("--codex-scrollbar", (el.offsetWidth - el.clientWidth) + "px");
    };
    sync();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(sync);
    observer?.observe(el);
    return () => {
      observer?.disconnect();
      host.style.removeProperty("--codex-scrollbar");
    };
  }, [enabled, scroll]);
}

export function useCodexComposerFocus(
  enabled: boolean,
  sessionKey: string,
  textarea: RefObject<HTMLTextAreaElement>,
) {
  useLayoutEffect(() => {
    const field = textarea.current;
    if (!enabled || !field?.getClientRects?.().length) return;
    // Only transfer focus from session navigation, never another editor or a dialog.
    const active = document.activeElement;
    if (active === document.body || active?.matches(
      ".hub-proto-spacelink, .hub-proto-branch.is-session.is-here, .hub-workspace-tabs [role=tab]",
    )) {
      field.focus({ preventScroll: true });
    }
  }, [enabled, sessionKey, textarea]);
}
