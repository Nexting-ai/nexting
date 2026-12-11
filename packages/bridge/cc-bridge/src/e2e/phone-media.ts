import { bridgeStateDir, isSelfHostedMediaUrl, selfHostedFetchUrl } from "../bridge-profile.js";
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { openBytes } from "./crypto.js";

const MARKER_PREFIX = "nexting-e2e-media:v1:";
const MARKER_PATTERN = /nexting-e2e-media:v1:([A-Za-z0-9_-]+)/g;
const MAX_ENCRYPTED_BYTES = 50 * 1024 * 1024 + 28;
const MATERIALIZED_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
// A hung media download must fail the send instead of holding the ordered
// phone-content queue (and every later message) forever.
const DOWNLOAD_TIMEOUT_MS = 60_000;
const lastOutputSweep = new Map<string, number>();
const OUTPUT_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** A media download answered with an HTTP status (e.g. an expired signed link). */
export class PhoneMediaDownloadError extends Error {
  constructor(readonly status: number) {
    super(`encrypted media download failed (${status})`);
  }
}

/** The ciphertext arrived but this session's key cannot open it (wrong or
 * rotated CEK, tampered/truncated body). Distinct from a download failure:
 * only this is an `encrypted_media_unavailable` for the phone. */
export class PhoneMediaDecryptError extends Error {
  constructor(cause: unknown) {
    super("encrypted media could not be decrypted", { cause });
    this.name = "PhoneMediaDecryptError";
  }
}

/** Stable phone-facing code for a failed materialization: key/decrypt
 * failures are `encrypted_media_unavailable`; an expired/missing link, a
 * network error, an old Cloud without re-sign, or a bad reference are
 * `attachment_unavailable` (the phone shows "attachment unavailable"). */
export function phoneMediaFailureCode(
  error: unknown,
): "encrypted_media_unavailable" | "attachment_unavailable" {
  return error instanceof PhoneMediaDecryptError
    ? "encrypted_media_unavailable"
    : "attachment_unavailable";
}

export type PhoneMediaReference = {
  url: string;
  filename: string;
  mimeType: string;
};

export function encodePhoneMediaReference(ref: PhoneMediaReference): string {
  const encoded = Buffer.from(JSON.stringify(ref), "utf8").toString(
    "base64url",
  );
  return `${MARKER_PREFIX}${encoded}`;
}

function decodeReference(encoded: string): PhoneMediaReference {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new Error("invalid encrypted media reference");
  }
  const ref = value as Partial<PhoneMediaReference>;
  if (
    typeof ref.url !== "string" ||
    typeof ref.filename !== "string" ||
    typeof ref.mimeType !== "string" ||
    !ref.url ||
    !ref.filename
  ) {
    throw new Error("invalid encrypted media reference");
  }
  return ref as PhoneMediaReference;
}

function trustedMediaUrl(raw: string): URL {
  const url = new URL(raw);
  if (!isSelfHostedMediaUrl(raw)) {
    throw new Error("untrusted media host");
  }
  return url;
}

export async function downloadAndOpenPhoneMedia(
  rawUrl: string,
  opts: {
    sessionId: string;
    cek: Buffer;
    fetchImpl?: typeof fetch;
    aadTag?: "media" | "voice_media";
    timeoutMs?: number;
  },
): Promise<Buffer> {
  const url = new URL(selfHostedFetchUrl(trustedMediaUrl(rawUrl).toString()));
  // The signal also bounds the body read below, not only the headers.
  const response = await (opts.fetchImpl ?? fetch)(url, {
    redirect: "error",
    signal: AbortSignal.timeout(opts.timeoutMs ?? DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new PhoneMediaDownloadError(response.status);
  }
  const declaredSize = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredSize) && declaredSize > MAX_ENCRYPTED_BYTES) {
    throw new Error("encrypted media exceeds size limit");
  }
  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("encrypted media response is empty");
  }
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      total += result.value.byteLength;
      if (total > MAX_ENCRYPTED_BYTES) {
        await reader.cancel();
        throw new Error("encrypted media exceeds size limit");
      }
      chunks.push(Buffer.from(result.value));
    }
  } finally {
    reader.releaseLock();
  }
  const encrypted = Buffer.concat(chunks, total);
  try {
    return openBytes(
      encrypted,
      opts.cek,
      `${opts.sessionId}|0|${opts.aadTag ?? "media"}`,
    );
  } catch (error) {
    throw new PhoneMediaDecryptError(error);
  }
}

function safeFilename(filename: string): string {
  const basename = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, "_");
  return basename && basename !== "." && basename !== ".."
    ? basename.slice(0, 180)
    : "attachment.bin";
}

export async function materializePhoneMediaReferences(
  content: string,
  opts: {
    sessionId: string;
    cek: Buffer;
    engine?: "cc" | "codex" | "cursor" | "grok";
    outputDir?: string;
    fetchImpl?: typeof fetch;
    /** Fresh signed URL for a refused (expired) link of this account's own
     * object; null = gone. Omitted: the refusal is final. */
    refreshUrl?: (url: string) => Promise<string | null>;
    timeoutMs?: number;
  },
): Promise<string> {
  const matches = [...content.matchAll(MARKER_PATTERN)];
  if (matches.length === 0) return content;

  const outputDir =
    opts.outputDir ?? path.join(bridgeStateDir(os.homedir()), "e2e-media");
  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  await chmod(outputDir, 0o700);
  const lastSweep = lastOutputSweep.get(outputDir) ?? 0;
  if (Date.now() - lastSweep >= OUTPUT_SWEEP_INTERVAL_MS) {
    lastOutputSweep.set(outputDir, Date.now());
    const names = await readdir(outputDir).catch(() => []);
    await Promise.all(
      names.map(async (name) => {
        const candidate = path.join(outputDir, name);
        const info = await stat(candidate).catch(() => null);
        if (info && Date.now() - info.mtimeMs > MATERIALIZED_MAX_AGE_MS) {
          await rm(candidate, { force: true }).catch(() => undefined);
        }
      }),
    );
  }
  const fetchImpl = opts.fetchImpl ?? fetch;
  let materialized = content;

  for (const match of matches) {
    const marker = match[0];
    const ref = decodeReference(match[1]);
    const open = (url: string) => downloadAndOpenPhoneMedia(url, {
      sessionId: opts.sessionId,
      cek: opts.cek,
      fetchImpl,
      timeoutMs: opts.timeoutMs,
    });
    let plaintext: Buffer;
    try {
      plaintext = await open(ref.url);
    } catch (error) {
      if (!(error instanceof PhoneMediaDownloadError) || !opts.refreshUrl) throw error;
      const fresh = await opts.refreshUrl(ref.url);
      if (!fresh) throw error;
      plaintext = await open(fresh);
    }
    const name = safeFilename(ref.filename);
    const digest = createHash("sha256")
      // Omission preserves the legacy CC/Codex filename contract. New callers
      // provide an engine so identical session ids cannot collide cross-mode.
      .update(opts.engine ? `${opts.engine}\0` : "")
      .update(opts.sessionId)
      .update("\0")
      .update(ref.url)
      .digest("hex")
      .slice(0, 20);
    const destination = path.join(outputDir, `${digest}-${name}`);
    const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, plaintext, { mode: 0o600, flag: "wx" });
    try {
      await rename(temporary, destination);
    } catch (error) {
      // POSIX rename replaces atomically. Windows may instead reject when a
      // concurrent materialization has already committed the same deterministic
      // destination; in that case the completed destination is safe to reuse.
      const committedByAnotherCall = await stat(destination)
        .then((entry) => entry.isFile())
        .catch(() => false);
      await rm(temporary, { force: true }).catch(() => undefined);
      if (!committedByAnotherCall) throw error;
    }
    materialized = materialized.replace(
      marker,
      pathToFileURL(destination).toString(),
    );
  }

  return materialized;
}
