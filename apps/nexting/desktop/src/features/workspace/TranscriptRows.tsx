import { ReplyImages, saveAgentImage } from "./AgentReplyImage";
import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import type { Language } from "../../lib/l10n";
import { AgentImage } from "./AgentImage";
import { useConversationImages } from "./ConversationImages";
import type { ImageCache } from "../../../electron/shared/image-cache";
import type { PaperRow } from "./workspace-model";

type Props = {
  rows: PaperRow[];
  keepStepTargets?: boolean;
  scroller: RefObject<HTMLElement>;
  follow: RefObject<boolean>;
  children: (row: PaperRow, index: number) => ReactNode;
};

type Embedded = NonNullable<PaperRow["detailImage"]>;

export function TranscriptImage({ image, language }: { image: Embedded; language: Language }) {
  const scope = useContext(ReplyImages);
  const cache = useConversationImages(scope);
  if (scope && scope.sessionId !== image.sessionId) return null;
  const id = JSON.stringify([image.engine, image.sessionId, image.digest]);
  const key = JSON.stringify([scope?.accountId, scope?.sourceDeviceId, !!cache, id]);
  return <EmbeddedImage key={key} id={id} cache={cache} read={image.read} language={language} />;
}

function EmbeddedImage({ id, cache, read, language }: {
  id: string; cache?: ImageCache; read: Embedded["read"]; language: Language;
}) {
  const scope = useContext(ReplyImages);
  const button = useRef<HTMLButtonElement>(null);
  const [src, setSrc] = useState(() => cache?.peek(id) ?? "");
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const i18n = desktopI18n(language);
  const label = i18n.t("dialogs.image-filter");
  const reader = useRef(read);
  reader.current = read;
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (src) {
      cache?.get(id);
      return;
    }
    const node = button.current;
    if (!node || failed) return;
    let active = true;
    let started = false;
    async function load() {
      if (!active || started) return;
      started = true;
      observer?.disconnect();
      setPending(true);
      try {
        const fetchImage = async () => {
          const value = await reader.current();
          if (!/^data:image\/(png|jpeg|webp|gif);base64,/i.test(value)) throw new Error("invalid_image");
          return value;
        };
        const value = await (cache ? cache.read(id, fetchImage) : fetchImage());
        if (active) setSrc(value);
      } catch { if (active) setFailed(true); }
      finally { if (active) setPending(false); }
    }
    // Only disclose embedded bytes near the viewport, never the entire log.
    const observer = !attempt && scope && typeof IntersectionObserver !== "undefined"
      ? new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) void load();
      }) : null;
    if (observer) observer.observe(node);
    else if (attempt) void load();
    return () => { active = false; observer?.disconnect(); };
  }, [attempt, scope, src, failed, cache, id]);
  if (src) return <AgentImage history src={src} name={label} language={language}
    onSave={scope ? image => saveAgentImage(scope, image) : undefined}
    onError={() => { cache?.delete(id); setSrc(""); setFailed(true); }} />;
  return <button ref={button} className="ctl ctl--sm" type="button" disabled={pending}
    onClick={() => { setFailed(false); setAttempt(n => n + 1); }}>
    {failed ? i18n.t("workspace.imageViewer.imageUnavailable") : label}{pending ? "…" : ""}
  </button>;
}

const BLOCK = 16;

// Keep a measured space in the scroll track when a block leaves the viewport.
// Markdown, diffs and tool components only exist near the reading position.
function Block({ rows, scroller, follow, children, start, end }: Props & { start: number; end: number }) {
  const node = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const height = useRef<number>();
  const pinnedAt = useRef<number>();
  const mounted = near || end === rows.length;
  useEffect(() => {
    const el = node.current;
    const root = scroller.current;
    if (!el || !root) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting && (el.contains(document.activeElement) || el.querySelector("details[open]"))) return;
      if (!entry.isIntersecting && el.clientHeight) height.current = el.offsetHeight;
      // Capture before several blocks swap their placeholders in one commit.
      pinnedAt.current = root.scrollHeight - root.clientHeight - root.scrollTop < 36 ? root.scrollTop : undefined;
      setNear(entry.isIntersecting);
    }, { root, rootMargin: "1200px 0px" });
    observer.observe(el);
    return () => observer.disconnect();
  }, [scroller]);

  const estimate = (end - start) * 64;
  useLayoutEffect(() => {
    const el = node.current;
    const viewport = scroller.current;
    if (!mounted || !el || !viewport || !viewport.clientHeight) return;
    const measured = el.offsetHeight;
    const before = height.current ?? estimate;
    height.current = measured;
    // A fast scrollbar drag may arrive before React's scroll handler. Never
    // jump to the tail just because the new block changed the document height.
    const top = el.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
    if (follow.current && pinnedAt.current === viewport.scrollTop) {
      viewport.scrollTop = viewport.scrollHeight;
    } else if (!follow.current && top + before <= 0) {
      viewport.scrollTop += measured - before;
    }
  }, [mounted, estimate, scroller, follow]);

  return <div ref={node} style={{ display: "flow-root", height: mounted ? undefined : height.current ?? estimate }}>
    {mounted && rows.slice(start, end).map((row, i) => children(row, start + i))}
  </div>;
}

export default function TranscriptRows(props: Props) {
  const { rows, children } = props;
  const origin = useRef<string>();
  // Align blocks to a surviving row so prepends and live appends don't remount
  // the middle of the document, including open tools and selected text.
  const index = origin.current ? rows.findIndex(row => row.id === origin.current) : -1;
  const offset = index > 0 ? index % BLOCK : 0;
  useLayoutEffect(() => { origin.current = rows[offset]?.id; }, [rows, offset]);
  if (props.keepStepTargets || rows.length <= BLOCK * 12 || typeof IntersectionObserver === "undefined") return <>{rows.map(children)}</>;
  const blocks: ReactNode[] = [];
  for (let start = 0; start < rows.length;) {
    const end = Math.min(rows.length, start === 0 && offset ? offset : start + BLOCK);
    blocks.push(<Block key={rows[start].id} {...props} start={start} end={end} />);
    start = end;
  }
  return <>{blocks}</>;
}
