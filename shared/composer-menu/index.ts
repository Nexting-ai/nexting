/** Geometry in viewport coordinates. Both renderers portal the menu outside the composer. */
export function composerMenuPosition(
  rect: Pick<DOMRect, "left" | "top" | "width">,
  viewport: Window,
) {
  const width = Math.min(
    rect.width > 120 ? rect.width : 560,
    Math.max(260, viewport.innerWidth - 24),
  );
  return {
    width,
    left: Math.max(12, Math.min(rect.left, viewport.innerWidth - width - 12)),
    bottom: Math.max(12, viewport.innerHeight - rect.top + 8),
    maxHeight: Math.max(180, Math.min(380, rect.top - 24)),
  };
}

export function observeMenuAnchor(elements: (Element | null)[], update: () => void) {
  update();
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
  for (const element of elements) if (element) observer?.observe(element);
  window.addEventListener("resize", update);
  window.addEventListener("scroll", update, true);
  return () => {
    observer?.disconnect();
    window.removeEventListener("resize", update);
    window.removeEventListener("scroll", update, true);
  };
}

export function watchComposerMenu(
  anchor: HTMLElement,
  publish: (value: ReturnType<typeof composerMenuPosition>) => void,
) {
  let previous: ReturnType<typeof composerMenuPosition> | undefined;
  return observeMenuAnchor([anchor], () => {
    const next = composerMenuPosition(anchor.getBoundingClientRect(), window);
    if (
      previous &&
      previous.left === next.left &&
      previous.width === next.width &&
      previous.bottom === next.bottom &&
      previous.maxHeight === next.maxHeight
    )
      return;
    previous = next;
    publish(next);
  });
}

export function isComposingKey(event: {
  isComposing?: boolean;
  keyCode: number;
  nativeEvent?: KeyboardEvent;
}) {
  return event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229;
}

export function watchMenuDismissal(
  trigger: { current: HTMLElement | null },
  panel: { current: HTMLElement | null },
  close: () => void,
) {
  const outside = (event: PointerEvent) => {
    const target = event.target as Node | null;
    if (!panel.current?.contains(target) && !trigger.current?.contains(target)) close();
  };
  const escape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || isComposingKey(event)) return;
    event.preventDefault();
    close();
    trigger.current?.focus();
  };
  document.addEventListener("pointerdown", outside);
  document.addEventListener("keydown", escape);
  return () => {
    document.removeEventListener("pointerdown", outside);
    document.removeEventListener("keydown", escape);
  };
}
