import { useLayoutEffect, useRef } from "react";

/** Keep React in charge of dismissal while Chromium makes the background inert. */
export function useModalDialog(visible = true) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!visible || !dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, [visible]);
  return ref;
}
