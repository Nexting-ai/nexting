import { useEffect, useState, type ReactNode } from "react";
import MatrixLoader from "../../app/ui/MatrixLoader";
import { useIsMacCleanStyle } from "../../lib/preferences";
import { clockText } from "./live-status";

/** NextingAgentTurnStatusRow: shimmering activity label, clock from 15 s. */
export default function LiveStatusRow({
  label,
  startedAt,
  figure = null,
  visualOnly = false,
  codexThinking,
}: {
  label: string;
  visualOnly?: boolean;
  codexThinking?: string;
  startedAt: number | null;
  /** Next's figure for this row, when the paper gives it the figure. */
  figure?: ReactNode;
}) {
  const clean = useIsMacCleanStyle();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === null || codexThinking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt, codexThinking]);
  if (codexThinking) return (
    <div className="paper-working" role="status" aria-label={label}>
      <span className="codex-working">{codexThinking}</span>
    </div>
  );
  const clock = startedAt === null ? null : clockText(now - startedAt);
  return (
    <div className="paper-working" role="status" aria-label={visualOnly ? label : undefined}>
      {clean ? <span className="live-status__dot" aria-hidden="true" /> : (figure ?? <MatrixLoader variant="think" />)}
      {!visualOnly && <span className="live-status__label">{label}</span>}
      {clock && <span className="live-status__clock">{clock}</span>}
    </div>
  );
}
