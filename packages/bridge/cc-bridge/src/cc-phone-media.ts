// Phone → Claude Code image preparation, shared by every CC send path.
//
// Media rule (user → Mac Agent): terminal
// input, official TUI / closed-session `/cc/send`, new turns, retries and
// queued turns all hand Claude Code a LOCAL file in the session's private media
// dir — never a raw signed URL (curl permission prompt; dies after its
// lifetime). Privacy-mode references are decrypted into that same dir, which is
// the one the phone PTY is granted via `--add-dir`. A failure throws; the
// bridge turns it into a failed receipt + visible error for the phone.

import { ccFileUrlsToLocalPaths, textHasTrustedMedia } from "./cc-media-localize.js";

export const PHONE_E2E_MEDIA_MARKER = "nexting-e2e-media:v1:";

/** Frame types whose text reaches Claude Code as a user turn. */
const CC_CONTENT_FRAMES = new Set(["cc_term_input", "cc_send", "cc_create_turn"]);

export async function prepareCcPhoneContent(input: {
  type: string;
  content: string;
  /** Lazily resolves (and creates, 0700) the target session's media dir. */
  mediaDir: () => string;
  /** Plaintext trusted media → local files in `dir` (throws on failure). */
  localize: (content: string, dir: string) => Promise<string>;
  /** Privacy-mode references → decrypted files in `dir` (throws on failure). */
  decrypt: (content: string, dir: string) => Promise<string>;
}): Promise<string> {
  const { content } = input;
  if (content.includes(PHONE_E2E_MEDIA_MARKER)) {
    const dir = input.mediaDir();
    return ccFileUrlsToLocalPaths(await input.decrypt(content, dir), dir);
  }
  if (CC_CONTENT_FRAMES.has(input.type) && textHasTrustedMedia(content)) {
    return input.localize(content, input.mediaDir());
  }
  return content;
}
