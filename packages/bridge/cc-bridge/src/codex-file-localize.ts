import { bridgeStateDir, isSelfHostedMediaUrl } from "./bridge-profile.js";
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readdir, rename, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { acquireCodexFileCacheLock } from "./codex-file-cache-lock.js";

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_CACHE_BYTES = 200 * 1024 * 1024;
const MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
const OWNED_FILE = /^[a-f0-9]{64}-[a-zA-Z0-9._-]{1,120}(?:\.[a-f0-9-]{36}\.tmp)?$/;
const transactions = new Map<string, Promise<unknown>>();

export interface CodexFileOptions {
  accountScope: string;
  sessionId: string;
  /** Captured session transport, never global fetch or an IP fallback. */
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
  isCurrent?: () => boolean;
  outputDir?: string;
  /** Tests may lower, but never raise, production bounds. */
  limits?: { fileBytes?: number; cacheBytes?: number; timeoutMs?: number };
}

function fail(reason: string): Error {
  // Deliberately exclude the URL, filename, transport errors and file contents.
  return new Error(`phone_attachment_${reason}`);
}

function attachmentUrl(raw: string): URL | undefined {
  let url: URL;
  try { url = new URL(raw); } catch { return; }
  // Only signed `/media/` file links on the operator's own service origin;
  // any other link (including the relay's encrypted `/selfhost/media/`
  // objects, which arrive as E2E markers) stays text.
  if (!isSelfHostedMediaUrl(raw) || !url.pathname.startsWith("/media/")) return;
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash ||
      !/^\/media\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[a-zA-Z0-9._-]+$/i.test(url.pathname) ||
      url.searchParams.getAll("exp").length !== 1 ||
      !/^\d{1,16}$/.test(url.searchParams.get("exp") ?? "") ||
      url.searchParams.getAll("sig").length !== 1 ||
      !/^[a-f0-9]{64}$/i.test(url.searchParams.get("sig") ?? "")) {
    throw fail("invalid_reference");
  }
  return url;
}

function attachments(content: string): Array<{ start: number; end: number; url: URL; filename: string }> {
  const found: Array<{ start: number; end: number; url: URL; filename: string }> = [];
  let fence = "";
  let offset = 0;
  for (const line of content.split("\n")) {
    const delimiter = line.match(/^\s*(`{3,}|~{3,})/);
    if (delimiter) {
      if (!fence) fence = delimiter[1];
      else if (delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length) fence = "";
    } else if (!fence) {
      // Phone file attachments occupy their own line. Images, inline prose,
      // bare URLs and quoted/code examples are not download instructions.
      const match = line.match(/^ {0,3}\[((?:\\[^\r\n]|[^\[\]\\\r\n])+)\]\((https?:\/\/[^\s()]+)\)\s*$/);
      if (match) {
        const url = attachmentUrl(match[2]);
        if (url) {
          const urlStart = offset + line.indexOf(match[2], match[1].length);
          found.push({ start: urlStart, end: urlStart + match[2].length, url, filename: match[1] });
        }
      }
    }
    offset += line.length + 1;
  }
  return found;
}

/** Identify queue entries owned by file preparation without interpreting prose. */
export function hasCodexPhoneFileAttachments(content: string): boolean {
  try { return attachments(content).length > 0; }
  catch { return true; } // Malformed trusted references must fail in the queue.
}

async function serial<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const previous = transactions.get(dir) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(run);
  transactions.set(dir, next);
  try { return await next; }
  finally { if (transactions.get(dir) === next) transactions.delete(dir); }
}

/** Only phone-originated Codex content calls this boundary, before either native mouth. */
export async function localizeCodexPhoneFiles(content: string, opts: CodexFileOptions): Promise<string> {
  const refs = attachments(content);
  if (!refs.length) return content;
  if (!opts.accountScope || !opts.sessionId) throw fail("missing_scope");
  const fileLimit = Math.max(0, Math.min(opts.limits?.fileBytes ?? MAX_FILE_BYTES, MAX_FILE_BYTES));
  const cacheLimit = Math.max(0, Math.min(opts.limits?.cacheBytes ?? MAX_CACHE_BYTES, MAX_CACHE_BYTES));
  const timeout = Math.max(1, Math.min(opts.limits?.timeoutMs ?? 30_000, 30_000));
  const controller = new AbortController();
  const abort = () => controller.abort();
  opts.signal?.addEventListener("abort", abort, { once: true });
  if (opts.signal?.aborted) abort();
  const timer = setTimeout(abort, timeout);
  const check = () => {
    if (controller.signal.aborted || opts.isCurrent?.() === false) throw fail("cancelled");
  };
  // Race even transports/streams that fail to honor the abort signal. Late
  // completion cannot continue to the filesystem or native dispatch.
  async function bounded<T>(promise: Promise<T>): Promise<T> {
    check();
    let onAbort: () => void = () => {};
    try {
      const value = await Promise.race([promise, new Promise<never>((_, reject) => {
        onAbort = () => reject(fail("cancelled"));
        controller.signal.addEventListener("abort", onAbort, { once: true });
      })]);
      check();
      return value;
    } finally { controller.signal.removeEventListener("abort", onAbort); }
  }
  const dir = opts.outputDir ?? path.join(bridgeStateDir(os.homedir()), "codex-phone-files");
  try {
    return await serial(dir, async () => {
      check();
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (!(await lstat(dir)).isDirectory()) throw fail("unsafe_cache");
      await chmod(dir, 0o700);
      check();
      // A second Bridge process must not race quota scan/commit. Kernel
      // ownership disappears on process exit, even if its sentinel remains.
      const lockPath = path.join(dir, ".admission.lock");
      const releaseLock = await acquireCodexFileCacheLock(lockPath, controller.signal);
      if (!releaseLock) throw fail("cache_busy");
      try {
        let total = 0;
        for (const name of await readdir(dir)) {
          if (!OWNED_FILE.test(name)) continue;
          const candidate = path.join(dir, name);
          const info = await lstat(candidate);
          if (!info.isFile()) continue;
          if (Date.now() - info.mtimeMs > MAX_AGE_MS) {
            check();
            await rm(candidate);
          } else total += info.size;
        }
        let rewritten = "";
        let offset = 0;
        for (const ref of refs) {
          check();
          const filename = path.basename(ref.filename).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "attachment.bin";
          const digest = createHash("sha256").update(JSON.stringify(["codex", opts.accountScope, opts.sessionId, ref.url.href])).digest("hex");
          const destination = path.join(dir, `${digest}-${filename}`);
          const cached = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return undefined;
          });
          if (cached && (!cached.isFile() || cached.size > fileLimit)) throw fail("unsafe_cache");
          if (!cached) {
            check();
            const download = opts.fetchImpl(ref.url, { redirect: "error", signal: controller.signal }).then(response => {
              if (controller.signal.aborted || opts.isCurrent?.() === false) {
                void response.body?.cancel().catch(() => undefined);
              }
              return response;
            });
            const response = await bounded(download);
            if (!response.ok || response.redirected) {
              void response.body?.cancel().catch(() => undefined);
              throw fail("download_failed");
            }
            const length = response.headers.get("content-length");
            const declared = length === null ? undefined : Number(length);
            if (declared !== undefined && (!Number.isSafeInteger(declared) || declared < 0 || declared > fileLimit)) {
              void response.body?.cancel().catch(() => undefined);
              throw fail("size_limit");
            }
            const reader = response.body?.getReader();
            if (!reader) throw fail("empty_response");
            const chunks: Buffer[] = [];
            let size = 0;
            try {
              while (true) {
                const chunk = await bounded(reader.read());
                if (chunk.done) break;
                size += chunk.value.byteLength;
                if (size > fileLimit || total + size > cacheLimit) throw fail("size_limit");
                chunks.push(Buffer.from(chunk.value));
              }
              // Encoded HTTP bodies may have a compressed Content-Length.
              if (declared !== undefined && !response.headers.get("content-encoding") && declared !== size) throw fail("truncated_response");
            } finally {
              void reader.cancel().catch(() => undefined);
              reader.releaseLock();
            }
            check();
            const temporary = `${destination}.${randomUUID()}.tmp`;
            try {
              await writeFile(temporary, Buffer.concat(chunks, size), { mode: 0o600, flag: "wx", signal: controller.signal });
              check();
              await rename(temporary, destination);
              total += size;
            } finally { await rm(temporary, { force: true }); }
          }
          check();
          await chmod(destination, 0o600);
          await utimes(destination, new Date(), new Date());
          check();
          rewritten += content.slice(offset, ref.start) + pathToFileURL(destination).href;
          offset = ref.end;
        }
        return rewritten + content.slice(offset);
      } finally {
        await releaseLock();
      }
    });
  } catch (error) {
    if (error instanceof Error && /^phone_attachment_[a-z_]+$/.test(error.message)) throw error;
    throw fail("unavailable");
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", abort);
  }
}
