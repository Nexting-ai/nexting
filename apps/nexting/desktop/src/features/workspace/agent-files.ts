import { CODEX_IMAGE_BYTES, CODEX_IMAGE_TYPES } from "../../../electron/shared/codex-images";
import type { NextingBridge } from "../../../electron/shared/ipc-contract";

export type AgentFile = { path: string; name: string; size: number };

// Keep user-selected previews out of the file references and wire payload.
const previews = new WeakMap<AgentFile, File>();
export const previewForAgentFile = (item: AgentFile) => previews.get(item);

// Only a native File chosen by the user has a path. Never turn a browser
// filename, a text/uri-list, or a pasted URL into a local reference.
export function splitAgentFiles(picked: File[], previous: AgentFile[], nativeImages: boolean) {
  const bridge = (globalThis as { nexting?: NextingBridge }).nexting;
  const documents = [...previous];
  const images: File[] = [];
  for (const file of picked) {
    if (nativeImages && file.type.startsWith("image/")) {
      images.push(file);
      continue;
    }
    const path = bridge?.files?.pathFor(file);
    if (!path || /[\u0000-\u001f`\u007f]/.test(path)) throw new Error("file_unavailable");
    if (documents.some(item => item.path === path)) continue;
    if (documents.length >= 50) throw new Error("attachment_too_large");
    const item = { path, name: file.name, size: file.size };
    if (file.size > 0 && file.size <= CODEX_IMAGE_BYTES && CODEX_IMAGE_TYPES.includes(file.type))
      previews.set(item, file);
    documents.push(item);
  }
  return { documents, images };
}
