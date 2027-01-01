// The Codex app-server and the managed PTY both accept at most 5 MiB per image.
export const CODEX_IMAGE_BYTES = 5 * 1024 * 1024;
export const CODEX_IMAGE_COUNT = 8;
export const CODEX_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
