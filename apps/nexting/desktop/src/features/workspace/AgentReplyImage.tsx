import { createContext, useCallback, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { Language } from "../../lib/l10n";
import { invoke } from "../../lib/native";
import type { ComputerIdentity } from "./computer-api";
import ImageViewer from "./ImageViewer";
import PaperImage from "./PaperImage";
import type { ImageReference, ImageSource, ViewerImage } from "./paper-images";

export type ReplyImageScope = ComputerIdentity & { sessionId: string; cwd?: string | null };
export const ReplyImages = createContext<ReplyImageScope | null>(null);

export function ReplyImageProvider({ value, children }: { value: ReplyImageScope | null; children: ReactNode }) {
  const { accountId, sourceDeviceId, sessionId, cwd } = value ?? {};
  const scope = useMemo(() => accountId && sourceDeviceId && sessionId
    ? { accountId, sourceDeviceId, sessionId, cwd } : null,
  [accountId, sourceDeviceId, sessionId, cwd]);
  return <ReplyImages.Provider value={scope}>{children}</ReplyImages.Provider>;
}

// Only explicit raster references in a local reply. The main process still
// checks the account, computer and current grants for every read.
export function replyImagePath(src?: string, cwd?: string | null): string | undefined {
  if (!src || /[?#\\\x00-\x1f\x7f]/.test(src)) return;
  const raw = src.replace(/^file:\/\/(?=\/)/i, "");
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { return; }
  if (!decoded || decoded.startsWith("//") || /[\\:?#\x00-\x1f\x7f]/.test(decoded)) return;
  const path = decoded.startsWith("/") ? decoded :
    cwd?.startsWith("/") ? cwd.replace(/\/$/, "") + "/" + decoded.replace(/^\.\//, "") : "";
  if (!/\.(?:png|jpe?g|gif|webp|bmp)$/i.test(path) || /[\\:?#\x00-\x1f\x7f]/.test(path)) return;
  const parts = path.slice(1).split("/");
  if (parts.length < 2 || parts.some(part => !part || part === ".." || part === ".")) return;
  return path;
}

export async function openImageFile(path: string) {
  const separator = path.lastIndexOf("/");
  await invoke("workspace_open_external", {
    root: path.slice(0, separator), relativePath: path.slice(separator + 1), imageOnly: true,
  });
}

export async function saveAgentImage({ accountId, sourceDeviceId }: ComputerIdentity, image: ImageSource) {
  const result = await invoke<{ saved: boolean }>("computer_save_image", { accountId, sourceDeviceId, ...image });
  return result.saved;
}

export function AgentReplyImage({ scope, path, alt, language }: {
  scope: ReplyImageScope; path: string; alt?: string; language: Language;
}) {
  const { accountId, sourceDeviceId } = scope;
  const [viewer, setViewer] = useState<ViewerImage>();
  const read = useCallback(async (ref: ImageReference, maxEdge?: number) => {
    const image = await invoke<{ mediaType: string; data: string }>("computer_read_image", {
      accountId, sourceDeviceId, path: ref.source, ...(maxEdge ? { maxEdge } : {}),
    });
    if (!image?.data || !/^image\/(?:png|jpeg|webp|gif|bmp)$/.test(image.mediaType))
      throw new Error("image_unavailable");
    return "data:" + image.mediaType + ";base64," + image.data;
  }, [accountId, sourceDeviceId]);

  return <span className="agent-reply-image" onClick={event => {
    if (event.currentTarget.contains(event.target as Node)) event.preventDefault();
    event.stopPropagation();
  }}>
    <PaperImage reference={{ source: path, attachment: false }} language={language}
      alt={alt} load={read} onOpen={setViewer} />
    {viewer && createPortal(<ImageViewer image={viewer} language={language} loadOriginal={read}
      onSave={image => saveAgentImage(scope, image)} onOpenOriginal={() => openImageFile(path)}
      onClose={() => setViewer(undefined)} />, document.body)}
  </span>;
}
