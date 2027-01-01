import type { ImageCache } from "../../../electron/shared/image-cache";
import { desktopI18n } from "../../../electron/shared/desktop-i18n";
import { useEffect, useRef, useState } from "react";
import Icon from "../../app/Icon";
import type { Language } from "../../lib/l10n";
import { errorCode } from "./send-policy";
import {
  imageFailureCaption,
  PAPER_THUMBNAIL_EDGE,
  type ImageReference,
  type ImageSource,
  type ViewerImage,
} from "./paper-images";

type LoadState =
  | { kind: "loading" }
  | { kind: "ready"; src: string }
  | { kind: "failed"; code: string };

/** NextingAgentImageReference.name / NextingAgentImageThumbnail.displayName. */
export function imageDisplayName(reference: ImageReference, language: Language): string {
  if (reference.attachment) return desktopI18n(language).t("dialogs.image-filter");
  return reference.source.split("/").filter(Boolean).at(-1) ?? reference.source;
}

/**
 * NextingAgentImageThumbnail (NextingAgentImageView.swift): ≤ 520×360, radius 10; loading and
 * failure show the name with a caption, failure offers Retry; a click opens the viewer.
 */
type PaperImageProps = {
  language: Language;
  onOpen: (image: ViewerImage) => void;
  defer?: boolean;
  alt?: string;
  attachmentCache?: { cache: ImageCache; sessionId: string };
} & (
  | {
      reference: ImageReference;
      load: (reference: ImageReference, maxEdge: number) => Promise<string>;
      inline?: never;
    }
  | { inline: ImageSource; reference?: never; load?: never }
);

export default function PaperImage({
  reference,
  language,
  load,
  inline,
  onOpen,
  defer = false,
  alt,
  attachmentCache,
}: PaperImageProps) {
  // Only immutable attachment IDs from a ready paper. A path always goes to main for authorization.
  const cache = attachmentCache?.cache;
  const cacheKey = !defer && attachmentCache && reference?.attachment && /^sha256:[a-f0-9]{64}$/.test(reference.source)
    ? JSON.stringify(["next", attachmentCache.sessionId, reference.source, PAPER_THUMBNAIL_EDGE]) : undefined;
  const [state, setState] = useState<LoadState>(() => {
    const src = cacheKey && cache?.peek(cacheKey);
    return src ? { kind: "ready", src } : { kind: "loading" };
  });
  const [attempt, setAttempt] = useState(0);
  const placeholder = useRef<HTMLSpanElement>(null);
  const name = inline ? inline.name : imageDisplayName(reference, language);
  useEffect(() => {
    if (defer) return;
    if (inline) {
      setState({ kind: "ready", src: inline.src });
      return;
    }
    const cached = cacheKey && cache?.get(cacheKey);
    if (cached) {
      setState({ kind: "ready", src: cached });
      return;
    }
    let live = true;
    let started = false;
    setState({ kind: "loading" });
    const start = () => {
      if (!live || started) return;
      started = true;
      observer?.disconnect();
      load(reference, PAPER_THUMBNAIL_EDGE).then(
        (src) => {
          if (!live) return;
          if (cacheKey && /^data:image\/(png|jpeg|webp|gif);base64,/i.test(src)) cache?.set(cacheKey, src);
          setState({ kind: "ready", src });
        },
        (failure: unknown) => {
          if (live) setState({ kind: "failed", code: errorCode(failure) });
        },
      );
    };
    const node = placeholder.current;
    const observer =
      typeof IntersectionObserver !== "undefined" && node
        ? new IntersectionObserver(
            (entries) => {
              if (entries.some((entry) => entry.isIntersecting)) start();
            },
            { root: node.closest(".paper-scroll"), rootMargin: "200px" },
          )
        : null;
    if (observer && node) observer.observe(node);
    else start();
    return () => {
      live = false;
      observer?.disconnect();
    };
    // The reference identity is its source; `load` changes with every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inline?.src, reference?.source, reference?.attachment, attempt, defer, cache, cacheKey]);
  if (state.kind === "ready")
    return (
      <button
        type="button"
        className="paper-image ctl"
        title={name}
        aria-label={alt ? desktopI18n(language).t("workspace.images.enlargeImage") + " · " + alt : desktopI18n(language).t("workspace.images.enlargeImage")}
        onClick={() => onOpen({ src: state.src, name, ...(reference && { reference }) })}
      >
        <img
          src={state.src}
          alt={alt || ""}
          onError={() => {
            if (cacheKey) cache?.delete(cacheKey);
            setState({ kind: "failed", code: "image_unavailable" });
          }}
        />
      </button>
    );
  return (
    <span
      ref={placeholder}
      className={
        "paper-image paper-image--status" + (state.kind === "failed" ? " is-failed" : " is-loading")
      }
    >
      <Icon name="attachment" size={14} />
      <span className="paper-image__caption">
        <span className="paper-image__name">{name}</span>
        {!defer && (
          <span>
            {state.kind === "failed"
              ? imageFailureCaption(state.code, language)
              : desktopI18n(language).t("workspace.images.loadingImage")}
          </span>
        )}
      </span>
      {!defer &&
        state.kind === "failed" &&
        ((state.code === "image_thumbnail_unavailable" ||
          state.code === "image_thumbnail_too_large") &&
        reference ? (
          <button type="button" className="ctl ctl--sm" onClick={() => onOpen({ src: "", name, reference })}>
            {desktopI18n(language).t("workspace.images.enlargeImage")}
          </button>
        ) : (
          <button type="button" className="ctl ctl--sm" onClick={() => setAttempt((n) => n + 1)}>
            {desktopI18n(language).t("common.retry")}
          </button>
        ))}
    </span>
  );
}
