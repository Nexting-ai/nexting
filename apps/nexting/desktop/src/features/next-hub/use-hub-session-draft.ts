import { useLayoutEffect, useState } from "react";
import type { AgentFile } from "../workspace/agent-files";
import type { HubComposerAttachment } from "./HubComposerAttachments";

export type HubSessionDrafts = Map<
  string | null,
  {
    text: string;
    attachments: HubComposerAttachment[];
    files?: AgentFile[];
    photos?: File[];
    attachmentSend?: Promise<string | null>;
  }
>;

// The owner creates a fresh cache per account, device, workspace and run.
// Keep only unsent input, without keeping inactive agents or terminals mounted.
export function useHubSessionDraft(drafts: HubSessionDrafts | undefined, id: string | null) {
  const [draft, setDraft] = useState(() => drafts?.get(id)?.text ?? "");
  const [files, setFiles] = useState<AgentFile[]>(() => drafts?.get(id)?.files ?? []);
  const [photos, setPhotos] = useState<File[]>(() => drafts?.get(id)?.photos ?? []);
  const [attachmentSend, setAttachmentSend] = useState(() => drafts?.get(id)?.attachmentSend);
  const [attachments, setAttachments] = useState<HubComposerAttachment[]>(
    () => drafts?.get(id)?.attachments ?? [],
  );
  useLayoutEffect(() => {
    if (!drafts) return;
    if (draft || attachments.length || photos.length || files.length) drafts.set(id, {
      text: draft, attachments, ...(photos.length || files.length ? { photos, files, attachmentSend } : {}),
    });
    else drafts.delete(id);
  }, [drafts, id, draft, attachments, photos, files, attachmentSend]);
  return { draft, setDraft, attachments, setAttachments, files, setFiles, photos, setPhotos, attachmentSend, setAttachmentSend };
}
